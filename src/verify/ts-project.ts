import ts from "typescript";
import { createHash } from "node:crypto";

/**
 * One cached, incremental TypeScript project per LampCode project.
 *
 * WHY THIS EXISTS — measured on this repo, 2026-11-30, before the change:
 *
 *     files   bytes   1st call   2nd call
 *        25    467K      252ms      130ms
 *       100   1014K      224ms      213ms
 *       187   2235K      739ms      494ms
 *
 * The second call costs the same as the first. `codeIntel` built a whole
 * `ts.createProgram` on every invocation and threw it away, so every
 * `code_intel` and `impact_analysis` call re-parsed and re-bound the entire
 * project from scratch. At LampCode's own app sizes that is a fifth of a
 * second nobody notices. On a user's existing repository — the thing this is
 * being built for — it is linear in repository size and paid again on every
 * question the model asks.
 *
 * `ts.LanguageService` is the primitive meant for repeated queries. Backed by
 * a `DocumentRegistry`, it re-parses only the files whose version changed and
 * reuses every other AST, which is exactly the shape of an agent's workload:
 * many reads, few edits, repeat.
 *
 * Three rules this module holds to:
 *
 *  1. Content decides versions. A file's version is a hash of its text, so an
 *     edit that reverts to earlier content is correctly a cache HIT, and a
 *     caller that re-sends identical text never invalidates anything.
 *  2. The file set is allowed to change inside one project. Files added and
 *     removed mid-build must not force a full rebuild, because during a build
 *     that is most turns.
 *  3. Bounded memory. A handful of projects are kept, least-recently-used
 *     evicted, and the registry is released on eviction so the compiler can
 *     drop the ASTs. An unbounded cache in a multi-tenant server is a leak
 *     with a nice name.
 */

/** Files whose content this layer will parse. */
const SOURCE_FILE_RE = /\.(?:ts|tsx|js|jsx)$/i;

/**
 * How many projects stay warm. Each entry holds parsed ASTs and type state for
 * one project — tens of MB for a large repository — so this is a memory budget,
 * not a performance dial. Raising it trades RSS for cross-project hit rate.
 */
const MAX_PROJECTS = 4;

const VIRTUAL_ROOT = "/__lampcode_memory__";

/**
 * Shared across every project: two projects that contain a byte-identical file
 * parse it once. Common in practice, since generated apps repeat scaffolding.
 */
const documentRegistry = ts.createDocumentRegistry(true, VIRTUAL_ROOT);

const COMPILER_OPTIONS: ts.CompilerOptions = {
  allowJs: true,
  checkJs: false,
  noLib: true,
  noResolve: false,
  skipLibCheck: true,
  strict: false,
  target: ts.ScriptTarget.Latest,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
};

export function normalizeProjectPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function hashText(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

interface Entry {
  key: string;
  /** virtual file name → the project path, its text and its content version. */
  files: Map<string, { path: string; text: string; version: string }>;
  service: ts.LanguageService;
  lastUsed: number;
}

/** What a caller gets: a live program plus the identity to read it with. */
export interface ProjectView {
  program: ts.Program;
  checker: ts.TypeChecker;
  /** Project source files only — never a lib or a phantom. */
  sourceFiles: ts.SourceFile[];
  /** Project-relative path for a source file in this view. */
  pathOf(source: ts.SourceFile): string;
  /** Paths whose text did not parse; symbol identity is unreliable for these. */
  broken: Set<string>;
  /** Virtual file name for a project-relative path, when present. */
  virtualOf(path: string): string | undefined;
  /**
   * True only when this view re-parsed NOTHING: the project was already warm
   * and not one file's content differed from the last call. A revert to
   * earlier content is therefore `false` — it is a change relative to the
   * previous call, even though the registry may still hold that text's AST.
   */
  warm: boolean;
}

const projects = new Map<string, Entry>();
let clock = 0;

/** Drop the least-recently-used projects until the budget is met. */
function evictIfNeeded(): void {
  while (projects.size > MAX_PROJECTS) {
    let oldest: Entry | undefined;
    for (const entry of projects.values()) {
      if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry;
    }
    if (!oldest) return;
    projects.delete(oldest.key);
    // Hand the ASTs back so the registry can forget them; without this the
    // registry keeps every document the evicted service ever acquired.
    oldest.service.dispose();
  }
}

function createEntry(key: string): Entry {
  const files = new Map<string, { path: string; text: string; version: string }>();
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => COMPILER_OPTIONS,
    getScriptFileNames: () => [...files.keys()].sort((a, b) => a.localeCompare(b)),
    getScriptVersion: (fileName) => files.get(normalizeVirtual(fileName))?.version ?? "",
    getScriptSnapshot: (fileName) => {
      const item = files.get(normalizeVirtual(fileName));
      return item ? ts.ScriptSnapshot.fromString(item.text) : undefined;
    },
    getCurrentDirectory: () => VIRTUAL_ROOT,
    // noLib is set, so no lib file is ever loaded. The host must still answer,
    // and the name it gives must not exist, or the compiler looks for it.
    getDefaultLibFileName: () => `${VIRTUAL_ROOT}/__no_lib__.d.ts`,
    // No getCanonicalFileName here: it is not part of LanguageServiceHost.
    // The DocumentRegistry was constructed with case-sensitive names, which is
    // what decides document identity.
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (fileName) => files.has(normalizeVirtual(fileName)),
    readFile: (fileName) => files.get(normalizeVirtual(fileName))?.text,
    directoryExists: (directoryName) => {
      const prefix = `${normalizeVirtual(directoryName).replace(/\/$/, "")}/`;
      for (const fileName of files.keys()) if (fileName.startsWith(prefix)) return true;
      return false;
    },
    getDirectories: () => [],
    realpath: (fileName) => normalizeVirtual(fileName),
  };
  return {
    key,
    files,
    service: ts.createLanguageService(host, documentRegistry),
    lastUsed: ++clock,
  };
}

function normalizeVirtual(fileName: string): string {
  return fileName.replace(/\\/g, "/");
}

/**
 * Get a program for `files`, reusing the warm project under `key` and
 * re-parsing only what changed.
 *
 * `key` identifies the PROJECT, never its contents: keying on content would
 * mean every edit built a fresh program, which is the cost this module exists
 * to remove. Callers pass a project id; callers that have none share one slot,
 * which is correct but thrashes if two such projects interleave.
 */
export function acquireProject(
  files: Record<string, string>,
  key = "__default__",
): ProjectView {
  let entry = projects.get(key);
  const fresh = entry === undefined;
  if (!entry) {
    entry = createEntry(key);
    projects.set(key, entry);
    evictIfNeeded();
  }
  entry.lastUsed = ++clock;

  // Reconcile the file set in place. Unchanged text keeps its version, so the
  // registry hands back the AST it already holds.
  const seen = new Set<string>();
  let changed = 0;
  for (const [rawPath, text] of Object.entries(files)) {
    const path = normalizeProjectPath(rawPath);
    if (!SOURCE_FILE_RE.test(path)) continue;
    const virtual = `${VIRTUAL_ROOT}/${path}`;
    seen.add(virtual);
    const existing = entry.files.get(virtual);
    const version = hashText(text);
    if (existing?.version === version) continue;
    entry.files.set(virtual, { path, text, version });
    changed++;
  }
  for (const virtual of [...entry.files.keys()]) {
    if (!seen.has(virtual)) {
      entry.files.delete(virtual);
      changed++;
    }
  }

  const program = entry.service.getProgram();
  if (!program) throw new Error("the TypeScript language service returned no program");
  const checker = program.getTypeChecker();
  const byVirtual = entry.files;
  const sourceFiles = program
    .getSourceFiles()
    .filter((source) => byVirtual.has(normalizeVirtual(source.fileName)));
  const pathOf = (source: ts.SourceFile): string =>
    byVirtual.get(normalizeVirtual(source.fileName))?.path ?? "";
  const broken = new Set(
    sourceFiles
      .filter(
        (source) =>
          ((source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] })
            .parseDiagnostics?.length ?? 0) > 0,
      )
      .map(pathOf),
  );

  return {
    program,
    checker,
    sourceFiles,
    pathOf,
    broken,
    virtualOf: (path) => {
      const virtual = `${VIRTUAL_ROOT}/${normalizeProjectPath(path)}`;
      return byVirtual.has(virtual) ? virtual : undefined;
    },
    warm: !fresh && changed === 0,
  };
}

/** Test seam, and the way a caller drops a project it will not ask about again. */
export function releaseProject(key = "__default__"): void {
  const entry = projects.get(key);
  if (!entry) return;
  projects.delete(key);
  entry.service.dispose();
}

/** Test seam. */
export function projectCacheSize(): number {
  return projects.size;
}
