/**
 * Deterministic file manifest generator — no LLM, no AST library.
 * Extracts exports, route handlers, and infers purpose from path patterns.
 * Output is ~100-300 tokens and injected into the system prompt for edits.
 */

import { resolveSpecifier } from "../verify/import-graph.js";

// ── Regex patterns ────────────────────────────────────────────────────────────

// export function/const/class/type/interface Foo
const EXPORT_RE = /export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g;

// export { Foo, Bar as Baz } — named export lists, including re-exports
// (`export { Foo } from "./other"`). The name importers see is what's after
// `as` when present, otherwise the bare name.
const EXPORT_LIST_RE = /export\s+(?:type\s+)?\{([^}]+)\}/g;

// export default Foo; — bare identifier re-export (requires the trailing
// semicolon so `export default function Foo`/`export default class Foo` —
// already caught by EXPORT_RE — don't double-match here).
const EXPORT_DEFAULT_BARE_RE = /export\s+default\s+([A-Za-z_$][\w$]*)\s*;/g;

// Hono: app.get('/path', ...) or api.post('/path', ...)
const HONO_ROUTE_RE = /(?:app|api|router)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/g;

// Next.js App Router: export async function GET(
const NEXTJS_HANDLER_RE = /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\s*\(/g;

// FastAPI: @app.get('/path')
const FASTAPI_ROUTE_RE = /@app\s*\.\s*(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/g;

// import { A, B as C } from "./x"  |  import X from "./x"  — project specifiers
// only: relative, or the `@/` alias (bare-package imports like "react" are
// irrelevant to intra-project wiring). `@/` was left out until 2026-12-23, so an
// export consumed only through `@/` — the import style the prompt teaches —
// read as an orphan and drew a tool-less repair at working code.
const IMPORT_RE = /import\s+(?:type\s+)?(?:\{([^}]+)\}|(\w+))\s+from\s+['"]((?:\.|@\/)[^'"]+)['"]/g;
/** `import Default, { A, B } from "./x"` — both halves name exports. */
const COMBINED_RE = /import\s+(\w+)\s*,\s*\{([^}]+)\}\s*from\s+['"]((?:\.|@\/)[^'"]+)['"]/g;
/** `import * as ns from "./x"`, `export * from "./x"`, `export * as ns from "./x"`. */
const OTHER_ALL_RE = /(?:import\s+\*\s+as\s+\w+|export\s+\*(?:\s+as\s+\w+)?)\s+from\s+['"]((?:\.|@\/)[^'"]+)['"]/g;
/** `import("./x")` and `require("./x")`, anywhere in the file. */
const DYNAMIC_IMPORT_RE = /\b(?:import|require)\s*\(\s*['"`]((?:\.|@\/)[^'"`]+)['"`]\s*\)/g;
/** `export { A, B as C } from "./x"` — a barrel passes these names on. */
const REEXPORT_RE = /export\s+(?:type\s+)?\{([^}]+)\}\s*from\s+['"]((?:\.|@\/)[^'"]+)['"]/g;
/** Stands for every export of a module; see extractImportedNames. */
const ALL_EXPORTS = "*";

// ── Path → purpose inference ──────────────────────────────────────────────────

function inferPurpose(relPath: string): string {
  const lower = relPath.toLowerCase();
  const base = relPath.split("/").pop() ?? relPath;
  const name = base.replace(/\.[^.]+$/, "");

  if (lower.includes("app.tsx") || lower.includes("app.jsx")) return "Main app layout & routing";
  if (lower.includes("main.tsx") || lower.includes("main.jsx")) return "React entry point";
  if (lower.includes("index.tsx") || lower.includes("index.jsx")) return "Root entry";
  if (lower.includes("layout")) return "Layout wrapper";
  if (lower.includes("page")) return `Page — ${name}`;
  if (lower.includes("route") || lower.includes("router")) return "Route definitions";
  if (lower.includes("middleware")) return "Middleware";
  if (lower.includes("auth")) return "Authentication";
  if (lower.includes("db") || lower.includes("database") || lower.includes("schema")) return "Database schema / client";
  if (lower.includes("store") || lower.includes("state")) return "State management";
  if (lower.includes("hook")) return "React hook";
  if (lower.includes("context")) return "React context";
  if (lower.includes("util") || lower.includes("helper")) return "Utilities";
  if (lower.includes("type") || lower.includes("interface")) return "Type definitions";
  if (lower.includes("config")) return "Configuration";
  if (lower.includes("component") || /\/components\//i.test(relPath)) return `UI component — ${name}`;
  if (lower.includes("service")) return `Service — ${name}`;
  if (lower.includes("api") || lower.includes("server")) return `API handler — ${name}`;
  if (lower.endsWith(".css") || lower.endsWith(".scss")) return "Styles";
  if (lower.endsWith(".sql")) return "SQL migration";
  return name;
}

// ── Per-file extraction ───────────────────────────────────────────────────────

function extractExports(content: string): string[] {
  const names: string[] = [];
  const add = (name: string | undefined) => {
    if (name && !names.includes(name)) names.push(name);
  };

  let m: RegExpExecArray | null;
  EXPORT_RE.lastIndex = 0;
  while ((m = EXPORT_RE.exec(content)) !== null) add(m[1]);

  EXPORT_LIST_RE.lastIndex = 0;
  while ((m = EXPORT_LIST_RE.exec(content)) !== null) {
    for (const part of (m[1] as string).split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const segments = trimmed.split(/\s+as\s+/);
      add(segments[segments.length - 1]?.trim());
    }
  }

  EXPORT_DEFAULT_BARE_RE.lastIndex = 0;
  while ((m = EXPORT_DEFAULT_BARE_RE.exec(content)) !== null) add(m[1]);

  return names.slice(0, 6); // cap per-file to keep manifest compact
}

/**
 * Every route a file declares, uncapped.
 *
 * Exported because the Brain's API_CONTRACTS record needs the whole endpoint
 * surface, and a second copy of these three regexes somewhere else is the exact
 * drift CLAUDE.md calls the #1 bug class here. The manifest's own four-per-file
 * cap stays where it belongs — in the manifest.
 */
export function extractAllRoutes(content: string): string[] {
  const routes: string[] = [];
  let m: RegExpExecArray | null;

  HONO_ROUTE_RE.lastIndex = 0;
  while ((m = HONO_ROUTE_RE.exec(content)) !== null) {
    routes.push(`${(m[1] as string).toUpperCase()} ${m[2]}`);
  }

  NEXTJS_HANDLER_RE.lastIndex = 0;
  while ((m = NEXTJS_HANDLER_RE.exec(content)) !== null) {
    routes.push(m[1] as string);
  }

  FASTAPI_ROUTE_RE.lastIndex = 0;
  while ((m = FASTAPI_ROUTE_RE.exec(content)) !== null) {
    routes.push(`${(m[1] as string).toUpperCase()} ${m[2]}`);
  }

  return routes;
}

function extractRoutes(content: string): string[] {
  return extractAllRoutes(content).slice(0, 4);
}

// ── Orphan-export detection ─────────────────────────────────────────────────────
// "Component added but never wired in": a UI component file exports a name
// that no other file in the project ever imports. Deterministic, regex-based —
// no AST, consistent with the rest of this module.

interface ImportedNames {
  names: string[];
  specifier: string;
}

/** Every `import ... from "./relative/specifier"` in a file, with the imported names. */
function extractImportedNames(content: string): ImportedNames[] {
  const results: ImportedNames[] = [];
  let m: RegExpExecArray | null;
  IMPORT_RE.lastIndex = 0;
  while ((m = IMPORT_RE.exec(content)) !== null) {
    const named = m[1];
    const defaultName = m[2];
    const specifier = m[3];
    if (!specifier) continue;

    const names: string[] = [];
    if (named) {
      // "Foo, Bar as Baz" -> use the ORIGINAL exported name (Foo, Bar), not the local alias.
      for (const part of named.split(",")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const original = trimmed.split(/\s+as\s+/)[0]?.trim();
        if (original) names.push(original);
      }
    }
    if (defaultName) names.push(defaultName);
    if (names.length > 0) results.push({ names, specifier });
  }
  // The other ways a module is consumed. `ALL_EXPORTS` stands for every
  // export of the target: a namespace import, an `export *`, or a module
  // opened at run time (`next/dynamic(() => import("@/components/chart"))`,
  // which is how a Next.js app keeps a heavy client component out of the
  // server bundle) can reach any name, and which ones is not knowable from
  // text. Measured 2026-12-24: all three, plus `export { X } from`, read as
  // "unwired" — and each such report paid for a repair at working code and
  // told the user a component was not wired in.
  for (const re of [OTHER_ALL_RE, DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(content)) !== null) {
      if (m[1]) results.push({ names: [ALL_EXPORTS], specifier: m[1] });
    }
  }
  REEXPORT_RE.lastIndex = 0;
  while ((m = REEXPORT_RE.exec(content)) !== null) {
    const specifier = m[2];
    if (!specifier) continue;
    const names = (m[1] ?? "").split(",")
      .map((part) => part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim() ?? "")
      .filter(Boolean);
    if (names.length > 0) results.push({ names, specifier });
  }
  COMBINED_RE.lastIndex = 0;
  while ((m = COMBINED_RE.exec(content)) !== null) {
    const specifier = m[3];
    if (!specifier) continue;
    const names = [m[1] ?? "", ...(m[2] ?? "").split(",").map((part) => part.trim().split(/\s+as\s+/)[0]?.trim() ?? "")]
      .filter(Boolean);
    if (names.length > 0) results.push({ names, specifier });
  }
  return results;
}

/**
 * Resolve a relative import specifier to a known project file path.
 * "src/App.tsx" importing "./components/Header" -> tries
 * "src/components/Header", "src/components/Header.tsx", ".../Header/index.tsx", etc.
 */
function resolveImportSpecifier(
  fromPath: string,
  specifier: string,
  knownPaths: Set<string>,
): string | null {
  // `@/` is an alias, not a relative path: walking it as one gives `<dir>/@/x`,
  // which never exists. One resolver decides it, for every caller.
  if (specifier.startsWith("@/")) return resolveSpecifier(fromPath, specifier, knownPaths);
  const fromDir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
  const stack = fromDir ? fromDir.split("/") : [];
  for (const part of specifier.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  const base = stack.join("/");

  const candidates = [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    `${base}.jsx`,
    `${base}.js`,
    `${base}/index.tsx`,
    `${base}/index.ts`,
  ];
  for (const c of candidates) {
    if (knownPaths.has(c)) return c;
  }
  return null;
}

export interface OrphanExport {
  path: string;
  name: string;
}

/**
 * Exported names from UI-component files that no other file in the project
 * imports. Scoped to files inferPurpose() classifies as "UI component —" —
 * entry points (App.tsx/main.tsx), backend handlers (registered via routes,
 * not imports), and utility/type files (legitimately different consumption
 * patterns) are excluded to keep false positives cheap.
 */
/** `export type X` / `export interface X` / `export enum X` in this file. A
 *  type cannot be rendered, so it can never be an unwired component — and
 *  `ButtonProps` was being reported as one. */
function typeOnlyExports(content: string): Set<string> {
  const names = new Set<string>();
  const re = /export\s+(?:declare\s+)?(?:type|interface|enum)\s+([A-Za-z_$][\w$]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) if (m[1]) names.add(m[1]);
  // `export type { Foo }` — a type-only re-export list.
  const listRe = /export\s+type\s*\{([^}]+)\}/g;
  while ((m = listRe.exec(content)) !== null) {
    for (const part of (m[1] ?? "").split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * A design-system primitive, not a feature component.
 *
 * `src/components/ui/*` is a LIBRARY: button.tsx exports Button, ButtonProps
 * and buttonVariants, and an app that uses only Button is behaving correctly.
 * Treating the rest as unwired reported 29 "unwired components" against a
 * working calorie tracker — Card, CardHeader, DialogPortal, SelectGroup and so
 * on — and, worse, drove a repair dispatch at code that was never broken.
 * Seen in production 2026-10-23.
 */
function isDesignSystemPrimitive(path: string): boolean {
  return /(^|\/)components\/ui\//i.test(path);
}

export function findOrphanExports(files: Record<string, string>): OrphanExport[] {
  const paths = Object.keys(files);
  const knownPaths = new Set(paths);

  // Every imported name, keyed by the file it resolves to.
  const importedByFile = new Map<string, Set<string>>();
  for (const p of paths) {
    for (const { names, specifier } of extractImportedNames(files[p] ?? "")) {
      const resolved = resolveImportSpecifier(p, specifier, knownPaths);
      if (!resolved) continue;
      let set = importedByFile.get(resolved);
      if (!set) importedByFile.set(resolved, (set = new Set()));
      for (const n of names) set.add(n);
    }
  }

  const orphans: OrphanExport[] = [];
  for (const p of paths) {
    if (!inferPurpose(p).startsWith("UI component")) continue;
    if (isDesignSystemPrimitive(p)) continue;

    const content = files[p] ?? "";
    const exported = extractExports(content);
    const types = typeOnlyExports(content);
    const imported = importedByFile.get(p) ?? new Set<string>();
    if (imported.has(ALL_EXPORTS)) continue;

    for (const name of exported) {
      if (imported.has(name)) continue;
      // A React component is PascalCase. A lowercase export is a helper —
      // `buttonVariants`, `cn` — and nothing renders it, by design.
      if (!/^[A-Z]/.test(name)) continue;
      if (types.has(name)) continue;
      orphans.push({ path: p, name });
    }
  }
  return orphans;
}

// ── Public API ────────────────────────────────────────────────────────────────

const MANIFEST_HEADER = "FILE MANIFEST (auto-generated, current state):";

// Files to skip — build artifacts or large lock files
const SKIP_EXTENSIONS = new Set([".lock", ".log", ".map"]);
const SKIP_NAMES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml"]);

/**
 * Generate a compact file manifest from project files.
 * Format: one line per file — path — purpose | exports: X, Y | routes: GET /x
 */
export function generateFileManifest(files: Record<string, string>): string {
  const lines: string[] = [MANIFEST_HEADER];

  const sorted = Object.keys(files).sort();

  for (const relPath of sorted) {
    const base = relPath.split("/").pop() ?? relPath;
    const ext = base.includes(".") ? `.${base.split(".").pop()}` : "";

    if (SKIP_EXTENSIONS.has(ext) || SKIP_NAMES.has(base)) continue;

    const content = files[relPath] ?? "";
    const purpose = inferPurpose(relPath);
    const exports = extractExports(content);
    const routes = extractRoutes(content);

    const parts: string[] = [`${relPath} — ${purpose}`];
    if (exports.length > 0) parts.push(`exports: ${exports.join(", ")}`);
    if (routes.length > 0) parts.push(`routes: ${routes.join(", ")}`);

    lines.push(parts.join(" | "));
  }

  return lines.join("\n");
}
