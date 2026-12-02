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

/**
 * Files whose content this layer will parse.
 *
 * Must stay at least as wide as every caller's own idea of "source". dead-code.ts
 * counts `.mts` and `.mjs` as code; while this pattern did not, those files were
 * invisible to the compiler but visible to the text rules, so a reference made
 * FROM one of them was missing from the reference graph — and an export used
 * only there would have been reported dead. A narrower filter here is a
 * false-positive generator two modules away.
 */
const SOURCE_FILE_RE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;

/**
 * How many projects stay warm, and how much source they may hold between them.
 *
 * The count alone was a bug, and measurement found it. On the apps LampCode
 * generates (tens of files, well under a megabyte) four warm projects are
 * nothing. Measured 2026-12-02 on real TypeScript, RSS grows by roughly 37 MB
 * per megabyte of source:
 *
 *      source    files    RSS
 *      2.2 MB      189    230 MB
 *      8.8 MB      756    511 MB
 *     17.6 MB     1512    790 MB
 *
 * The Railway container's MEMORY_LIMIT_GB is 1. So four warm projects of a
 * user's actual repository is upwards of 2 GB and the container is killed,
 * while four generated apps are harmless. A count cannot tell those apart; a
 * byte budget can, so both bound it and bytes bind first.
 */
const MAX_PROJECTS = 4;

/**
 * Source bytes kept warm across ALL projects. ~12 MB of source is ~450 MB of
 * RSS by the table above, which leaves room under a 1 GB limit for the rest of
 * the server (measured idle 143 MB, peak 377 MB).
 */
const WARM_BYTES_BUDGET = 12 * 1024 * 1024;

const VIRTUAL_ROOT = "/__lampcode_memory__";

/**
 * Shared across every project: two projects that contain a byte-identical file
 * parse it once. Common in practice, since generated apps repeat scaffolding.
 */
const documentRegistry = ts.createDocumentRegistry(true, VIRTUAL_ROOT);

/**
 * Path aliases to try when the project does not ship a tsconfig of its own.
 *
 * MEASURED 2026-12-02, and this was a silent correctness bug, not a tuning
 * choice. Both sandbox templates define an alias — the Vite one maps `@/*` to
 * `./src/*` (e2b-template/template.ts) and the Next.js one maps it to `./*`
 * (template-nextjs-ubuntu.ts) — and generated code uses it throughout. The
 * compiler options here had no `paths`, so every `@/...` import was
 * unresolvable, and the same two-file project answered:
 *
 *     import style                 references found
 *     "@/lib/queryClient"                        0
 *     "./lib/queryClient.js"                     1
 *
 * with `degraded: false` both times. So `code_intel` and `impact_analysis`
 * reported "no references" — confidently, with no warning — for the import
 * style the templates actually emit. "Nothing calls this" and "I cannot see
 * what calls this" came back identical, which is the failure this codebase has
 * now fixed at three other layers.
 *
 * Both template shapes are listed under one key because TypeScript tries path
 * candidates IN ORDER and takes the first that exists. Extra candidates can
 * therefore only resolve specifiers that would otherwise resolve to nothing;
 * they cannot redirect one that already resolved.
 */
const DEFAULT_PATHS: Record<string, string[]> = {
  "@/*": ["./src/*", "./*"],
  "~/*": ["./src/*", "./*"],
};

const BASE_COMPILER_OPTIONS: ts.CompilerOptions = {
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

/** tsconfig/jsconfig files whose `paths` this layer will honour, nearest first. */
const CONFIG_FILE_RE = /(?:^|\/)(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json$/;

/**
 * Read `compilerOptions.paths` out of the project's own config, if it ships
 * one, and append the defaults as extra candidates per key.
 *
 * A generated app usually does NOT ship one — tsconfig.json is a baked file the
 * template owns, so it never enters the file set — which is why the defaults
 * are the primary mechanism rather than a fallback. An INGESTED repository, on
 * the other hand, brings its own, and its aliases are whatever that project
 * chose.
 *
 * Parsed with TypeScript's own reader because a tsconfig is not strict JSON:
 * it may carry comments and trailing commas, and JSON.parse rejects both.
 */
function resolvePaths(files: Record<string, string>): Record<string, string[]> {
  let shallowest: { depth: number; text: string } | undefined;
  for (const [rawPath, text] of Object.entries(files)) {
    const path = normalizeProjectPath(rawPath);
    if (!CONFIG_FILE_RE.test(path)) continue;
    if (typeof text !== "string") continue;
    const depth = path.split("/").length;
    if (!shallowest || depth < shallowest.depth) shallowest = { depth, text };
  }

  const merged: Record<string, string[]> = {};
  if (shallowest) {
    const parsed = ts.parseConfigFileTextToJson("tsconfig.json", shallowest.text);
    const options = (parsed.config as { compilerOptions?: { paths?: unknown } } | undefined)
      ?.compilerOptions;
    const paths = options?.paths;
    if (paths && typeof paths === "object") {
      for (const [key, value] of Object.entries(paths as Record<string, unknown>)) {
        if (!Array.isArray(value)) continue;
        const candidates = value.filter((v): v is string => typeof v === "string");
        if (candidates.length > 0) merged[key] = candidates;
      }
    }
  }
  // Appended, never substituted: an extra candidate cannot redirect a
  // specifier that already resolved, so this only widens what can be seen.
  for (const [key, candidates] of Object.entries(DEFAULT_PATHS)) {
    merged[key] = [...(merged[key] ?? []), ...candidates];
  }
  return merged;
}

function compilerOptionsFor(files: Record<string, string>): ts.CompilerOptions {
  return {
    ...BASE_COMPILER_OPTIONS,
    baseUrl: VIRTUAL_ROOT,
    paths: resolvePaths(files),
  };
}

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
  /**
   * Held in a box because the host closes over it: a project's own tsconfig can
   * appear or change mid-session, and the language service must then be using
   * the new `paths` rather than the ones captured when the entry was made.
   */
  state: { options: ts.CompilerOptions };
  /** Serialized `paths`, to notice an actual change without comparing objects. */
  optionsKey: string;
  /** Source bytes held, so eviction can bound MEMORY and not just a count. */
  bytes: number;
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

/** Total source bytes currently held warm. */
function warmBytes(): number {
  let total = 0;
  for (const entry of projects.values()) total += entry.bytes;
  return total;
}

/**
 * Drop least-recently-used projects until BOTH budgets are met.
 *
 * `keep` is never evicted: it is the project the caller is asking about, and
 * evicting it would dispose the service whose program is about to be read.
 * Without that guard a single project larger than the whole byte budget would
 * evict itself on every call and the cache would be worse than none.
 */
function evictIfNeeded(keep?: string): void {
  for (;;) {
    const overCount = projects.size > MAX_PROJECTS;
    const overBytes = warmBytes() > WARM_BYTES_BUDGET;
    if (!overCount && !overBytes) return;
    let oldest: Entry | undefined;
    for (const entry of projects.values()) {
      if (entry.key === keep) continue;
      if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry;
    }
    // Only the kept project is left: it may exceed the byte budget on its own,
    // which is a fact to live with rather than a loop to spin on.
    if (!oldest) return;
    projects.delete(oldest.key);
    // Hand the ASTs back so the registry can forget them; without this the
    // registry keeps every document the evicted service ever acquired.
    oldest.service.dispose();
  }
}

function createEntry(key: string, options: ts.CompilerOptions, optionsKey: string): Entry {
  const files = new Map<string, { path: string; text: string; version: string }>();
  const state = { options };
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => state.options,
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
    state,
    optionsKey,
    bytes: 0,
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
  // Recomputed every call: a project's own tsconfig can be written, changed or
  // removed between calls, and its `paths` decide whether an aliased import
  // resolves at all. Cheap — a regex over path strings, not over content.
  const options = compilerOptionsFor(files);
  const optionsKey = JSON.stringify(options.paths ?? {});

  let entry = projects.get(key);
  const fresh = entry === undefined;
  if (!entry) {
    entry = createEntry(key, options, optionsKey);
    projects.set(key, entry);
  }
  entry.lastUsed = ++clock;

  // Module resolution changed, so nothing parsed under the old settings can be
  // reused and this view is not warm.
  let optionsChanged = false;
  if (entry.optionsKey !== optionsKey) {
    entry.state.options = options;
    entry.optionsKey = optionsKey;
    optionsChanged = !fresh;
  }

  // Reconcile the file set in place. Unchanged text keeps its version, so the
  // registry hands back the AST it already holds.
  const seen = new Set<string>();
  let changed = 0;
  let bytes = 0;
  for (const [rawPath, text] of Object.entries(files)) {
    const path = normalizeProjectPath(rawPath);
    if (!SOURCE_FILE_RE.test(path)) continue;
    const virtual = `${VIRTUAL_ROOT}/${path}`;
    seen.add(virtual);
    bytes += text.length;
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
  entry.bytes = bytes;
  // After this entry's size is known, never before: evicting on a stale size
  // would drop the wrong project. `key` is held back because its program is
  // about to be read.
  evictIfNeeded(key);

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
    warm: !fresh && changed === 0 && !optionsChanged,
  };
}

/**
 * The symbol an identifier really means, following an import alias to the
 * declaration it points at.
 *
 * An import binding is its own symbol, distinct from the thing it imports, so
 * without this a use in one file and the export in another never compare equal
 * and every cross-file reference is missed. `getAliasedSymbol` throws for a
 * binding whose target does not resolve, which is a normal state here (a bare
 * package specifier resolves to nothing under `noLib`), so a throw means
 * "unknown", not "broken".
 */
export function aliasedSymbolAt(
  checker: ts.TypeChecker,
  node: ts.Identifier,
): ts.Symbol | undefined {
  let symbol = checker.getSymbolAtLocation(node);
  if (symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
    try {
      symbol = checker.getAliasedSymbol(symbol);
    } catch {
      return undefined;
    }
  }
  return symbol;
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

/** Test seam: source bytes held warm, and the budget they are held against. */
export function warmCacheBytes(): { bytes: number; budget: number; maxProjects: number } {
  return { bytes: warmBytes(), budget: WARM_BYTES_BUDGET, maxProjects: MAX_PROJECTS };
}
