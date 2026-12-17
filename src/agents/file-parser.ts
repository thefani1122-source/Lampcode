import { stripPseudoToolMarkup } from "./pseudo-tools.js";

export interface ParsedFile {
  path: string;
  code: string;
}

export type ApplyParsedOptions = {
  /** May this write CREATE a file? A narrow repair should say no: a fix that
   *  invents a file has usually misunderstood the finding, and letting it
   *  through turns a one-line correction into an unreviewed rewrite. The
   *  broken-import loop is the exception — writing the missing file IS the fix. */
  allowNew: boolean;
  /** When given, only these paths may be written — the files a finding named. */
  only?: ReadonlySet<string>;
  /** Paths to refuse outright. `build.ts` passes the template-owned set: the
   *  sandbox owns vite.config.ts and writing it breaks the preview. */
  refuse?: (path: string) => boolean;
};

/**
 * Apply parsed files to a file map, and return the paths actually written.
 *
 * ONE TESTED PATH, because four hand-rolled copies of this loop produced three
 * silent no-ops. Each of them did `for (const [p, code] of Object.entries(…))`
 * over the ARRAY this parser returns, so `p` was "0", "1", "2" and `code` was a
 * {path, code} object — making the `typeof code === "string"` guard that
 * followed permanently false. Nothing was ever written.
 *
 * TypeScript could not catch it: after `typeof code === "string"` the value
 * narrows to `never`, and `never` is assignable to `string`, so the broken
 * assignment type-checks. The three loops it killed were the fake-persistence
 * removal, the broken-import repair and the dead-code cut — and the
 * `dead=23 touched=0` measurement from 2026-10-18 was this bug, not a model
 * that replied in prose.
 */
export function applyParsedFiles(
  target: Record<string, string>,
  parsed: ParsedFile[],
  opts: ApplyParsedOptions,
): string[] {
  const written: string[] = [];
  for (const file of parsed) {
    // The input is a parse of model output, so the shape is checked rather
    // than trusted — and this is the guard the dead loops THOUGHT they had.
    if (!file || typeof file.path !== "string" || typeof file.code !== "string") continue;
    if (file.path.length === 0) continue;
    // An empty file is not a fix. Writing one turns a missing feature into a
    // blank screen, which is harder to diagnose than the original.
    if (file.code.trim().length === 0) continue;
    if (opts.only && !opts.only.has(file.path)) continue;
    if (!opts.allowNew && target[file.path] === undefined) continue;
    if (opts.refuse?.(file.path)) continue;
    target[file.path] = file.code;
    written.push(file.path);
  }
  return written;
}

// ── Constants ─────────────────────────────────────────────────────────────────

// Single-word language hints that appear after ``` but are NOT file paths
const LANG_HINTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs",
  "json", "json5", "jsonc",
  "css", "scss", "sass", "less",
  "html", "xml", "svg",
  "md", "mdx", "markdown",
  "bash", "sh", "zsh", "shell",
  "python", "py", "rb", "ruby", "go", "rust", "java", "c", "cpp", "cs",
  "yaml", "yml", "toml", "ini", "env",
  "sql", "graphql", "gql",
  "plaintext", "text", "txt", "diff", "patch",
]);

// Backend / full-stack files. These run server-side (Node), NOT in Sandpack,
// so the Sandpack validator must NOT flag their server-side imports as errors.
const BACKEND_FILES = new Set([
  // Legacy Drizzle-based names (kept so old builds still parse correctly)
  "src/db/seed.ts",
  // Supabase mode: TypeScript interfaces + SQL migration
  "src/db/types.ts",
  "src/db/schema.sql",
  // MongoDB mode: Mongoose schemas (also covers legacy Drizzle schema.ts path)
  "src/db/schema.ts",
  // Shared DB client — imports service keys / mongoose; must not reach Sandpack
  "src/lib/db.ts",
  // API routes and auth (server-side in all modes)
  "src/server/routes/api.ts",
  "src/server/auth.ts",
]);

// Non-source files generated for the deployment artifact but not needed by Sandpack.
const SANDPACK_EXCLUDED = new Set(["README.md", ".env.example", ".env"]);

/** True when a path is a server-side full-stack file (not bundled by Sandpack). */
export function isBackendFile(path: string): boolean {
  return (
    BACKEND_FILES.has(path) ||
    path.startsWith("src/server/") ||
    path.startsWith("src/db/") ||
    // Next.js Route Handlers live under app/api/ — they import next/server and
    // run only on the server. Sandpack can't bundle them and errors on them.
    path.startsWith("app/api/") ||
    // Non-Node backends (e.g. FastAPI) requested by the user for fullstack
    // builds — these run in the E2B sandbox, never in the browser bundler.
    path.endsWith(".py") ||
    path === "requirements.txt"
  );
}

/** True when a path should be excluded from the Sandpack file set entirely. */
export function isSandpackExcluded(path: string): boolean {
  return SANDPACK_EXCLUDED.has(path) || path.startsWith(".env");
}

// Files that belong at project root, not under src/
const ROOT_FILES = new Set([
  "package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
  "index.html", "vite.config.ts", "vite.config.js",
  "tsconfig.json", "tsconfig.node.json", "tsconfig.app.json",
  ".env", ".env.local", ".gitignore", ".eslintrc", ".eslintrc.json",
  "README.md", "tailwind.config.ts", "tailwind.config.js",
  "postcss.config.js", "postcss.config.ts",
  // Next.js config — must stay at root so BAKED_FILES correctly blocks AI writes.
  // Without this, normalizePath would promote "next.config.ts" to "src/next.config.ts"
  // which bypasses the BAKED_FILES check entirely.
  "next.config.ts", "next.config.js", "next.config.mjs",
  // TanStack Start / Vinxi config — same reason
  "app.config.ts",
]);

// ── Default generated file contents ──────────────────────────────────────────

// ── Path helpers ──────────────────────────────────────────────────────────────

/**
 * Extract a file path from the opening fence line, e.g.:
 *   ```filename:src/App.tsx   → "src/App.tsx"
 *   ```src/App.tsx            → "src/App.tsx"
 *   ```tsx                    → null  (language hint only)
 */
function extractFencePath(fenceLine: string): string | null {
  const after = fenceLine.replace(/^(?:```|~~~)/, "").trim();
  if (!after) return null;

  // filename: prefix is unambiguous
  if (after.startsWith("filename:")) {
    return after.slice("filename:".length).trim() || null;
  }

  // Pure language hint → not a path
  if (LANG_HINTS.has(after.toLowerCase())) return null;

  // "```tsx:src/App.tsx" / "```json:package.json" — a language hint and the
  // path, which is a form the model uses regularly despite being told to write
  // "filename:". Without this the whole prefix became part of the path
  // ("tsx:src/App.tsx"), so src/App.tsx was never found and the build failed
  // with "The AI did not produce a valid src/App.tsx" — even though it had
  // written the file perfectly well. Confirmed from a real build whose output
  // opened with "```json:package.json" and parsed to nothing.
  const colon = after.indexOf(":");
  if (colon > 0 && LANG_HINTS.has(after.slice(0, colon).toLowerCase())) {
    return after.slice(colon + 1).trim() || null;
  }

  // Contains a slash → definitely a path
  if (after.includes("/")) return after;

  // Bare name with a recognisable extension → treat as path
  if (/\.[a-zA-Z0-9]{1,10}$/.test(after)) return after;

  return null;
}

/**
 * Normalise a raw path extracted from LLM output:
 *   "/src/App.tsx" → "src/App.tsx"   (strip leading slash)
 *   "App.tsx"      → "src/App.tsx"   (add src/ for bare source files)
 *   "package.json" → "package.json"  (root file, unchanged)
 */
function normalizePath(raw: string): string {
  let p = raw.trim().replace(/^\/+/, "").replace(/^\.\//, "");
  // Bare filename with no directory: promote source files to src/
  if (
    !p.includes("/") &&
    !ROOT_FILES.has(p) &&
    /\.(tsx|ts|jsx|js|css|scss|sass|less)$/.test(p)
  ) {
    p = `src/${p}`;
  }
  return p;
}

// ── Main parser ───────────────────────────────────────────────────────────────

export function parseFilesFromContent(content: string): ParsedFile[] {
  console.log('[parser] input length:', content.length)
  console.log('[parser] fence count:', (content.match(/```/g) ?? []).length)
  console.log('[parser] first 500 chars:', content.slice(0, 500))
  const rawFiles: ParsedFile[] = [];
  const lines = content.split("\n");
  let i = 0;

  // Regex for a heading line before a fence that looks like a file path
  const pathLineRe =
    /^(?:#{1,4}\s+(?:File:\s+)?|>\s*)?[`*_]{0,3}([^\s`*_<>|]+\.[a-zA-Z0-9]{1,10})[`*_]{0,3}:?\s*$/;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (/^(?:```|~~~)/.test(line)) {
      // 1. Try to extract path from the fence line itself (```filename:path or ```path)
      let filePath: string | null = extractFencePath(line);

      // 2. If fence has no path, look backwards up to 3 lines for a heading
      if (filePath === null) {
        for (let back = 1; back <= 3; back++) {
          const prevLine = lines[i - back] ?? "";
          if (prevLine.trim() === "") continue;
          const m = pathLineRe.exec(prevLine.trim());
          if (m?.[1]) { filePath = m[1]; break; }
          if (/^(?:```|~~~)/.test(prevLine) || back === 1) break;
        }
      }

      // Collect code until closing fence
      i++;
      const codeLines: string[] = [];
      while (i < lines.length) {
        const codeLine = lines[i] ?? "";
        if (/^(?:```|~~~)/.test(codeLine)) { i++; break; }
        codeLines.push(codeLine);
        i++;
      }
      const code = codeLines.join("\n").trim();
      if (code.length === 0) continue;

      // 3. Fallback: first line of code block as a comment path.
      // Handles trailing descriptions: "// src/db/types.ts — TypeScript interfaces"
      // Also handles block-comment style: "/* src/db/types.ts */"
      if (filePath === null) {
        const firstCodeLine = codeLines[0] ?? "";
        const commentMatch =
          // Priority: explicit src/ prefix (catches trailing description text, including SQL -- comments)
          firstCodeLine.match(/^(?:\/\/|\/\*|--)\s*(src\/[\w./\-]+\.\w+)/) ??
          // General single-line comment — allow trailing content after path (JS/TS // or SQL --)
          firstCodeLine.match(/^(?:\/\/|--)\s*([^\s]+\.[a-zA-Z0-9]{1,10})(?:\s|$)/) ??
          // Shell / Python comment style
          firstCodeLine.match(/^#\s*([^\s]+\.[a-zA-Z0-9]{1,10})(?:\s|$)/);
        if (commentMatch?.[1]) {
          filePath = commentMatch[1];
          const trimmedCode = codeLines.slice(1).join("\n").trim();
          if (trimmedCode.length > 0) {
            rawFiles.push({ path: normalizePath(filePath), code: trimmedCode });
          }
          continue;
        }
      }

      // 4. Orphan block heuristic: no path found anywhere, but the code looks
      //    like a React component — claim it as src/App.tsx if not yet seen.
      if (filePath === null) {
        const looksLikeAppComponent =
          /export\s+default\s+function\s+App\b/.test(code) ||
          /export\s+default\s+App\b/.test(code) ||
          (/export\s+default/.test(code) && /React|jsx|tsx/.test(code) && code.length > 200);
        if (looksLikeAppComponent) {
          filePath = "src/App.tsx";
          console.log('[parser] orphan block assigned to src/App.tsx (heuristic match)')
        }
      }

      if (filePath !== null) {
        rawFiles.push({ path: normalizePath(filePath), code });
      }
      continue;
    }

    i++;
  }

  // ── Post-process: ensure Sandpack required files exist ────────────────────

  const fileMap = new Map<string, string>(rawFiles.map((f) => [f.path, f.code]));

  // Promote bare App.tsx to src/App.tsx if src/App.tsx is absent
  if (!fileMap.has("src/App.tsx") && fileMap.has("App.tsx")) {
    fileMap.set("src/App.tsx", fileMap.get("App.tsx")!);
    fileMap.delete("App.tsx");
  }

  // NOTE: We deliberately do NOT inject a placeholder src/App.tsx when parsing
  // fails to find one — doing so let broken builds silently report "success"
  // with a fake "could not be extracted" component. The caller (runFastBuild)
  // is responsible for detecting a missing entry point on new builds via
  // findMissingFullstackFiles() (framework-aware) and failing with a real error.

  // NOTE: src/index.tsx is NOT auto-injected either, and used to be — deleted
  // 2026-12-14. The note above about src/App.tsx was written and then not
  // applied one line further down.
  //
  // What it cost, measured on build 9275a67b (a Next.js project): four
  // `[e2b] generated entry point dropped the stylesheet import — re-added
  // filename="src/index.tsx"` warnings, on a build whose model never wrote
  // that file and whose prompt forbids it from writing it. The injected copy
  // was `DEFAULT_INDEX_TSX`, which is `template.ts`'s own `INDEX_TSX` minus
  // its `import './styles.css'` line — so on React the parser overwrote the
  // template's working entry point with a worse one that `patchEntryStylesheet`
  // then had to repair, and on Next.js it wrote a file Next never compiles
  // whose repaired import points at a `src/styles.css` that template does not
  // have (it has `app/globals.css`).
  //
  // Nothing needed it. BOTH templates write their own entry point —
  // `e2b-template/template.ts` line 334 writes `/home/user/app/src/index.tsx`
  // from `INDEX_TSX`, stylesheet import included — and the Sandpack preview
  // this was "ensuring required files" for no longer exists; the only
  // surviving mentions of it in src/ are comments.
  //
  // And it reached twenty callers while exactly ONE of them guarded against it
  // (`build.ts` filtered the path back out for non-react frameworks, on the
  // first parse only). Every repair loop — syntax, orphan, wiring, type-check,
  // audit — parsed its reply through here and was handed the file again. Bite
  // 23, word for word: guard every caller, not the obvious one. The honest fix
  // is for the parser not to invent files at all.

  // NOTE: package.json is NOT auto-injected. E2B bakes the correct package.json
  // (React 19, Tailwind v4, shadcn) into the template image; BAKED_FILES blocks
  // any LLM-generated override. Injecting "sandpack-app"/React-18 here would
  // show the wrong package.json in the file tree.

  const result = Array.from(fileMap.entries()).map(([path, code]) => ({ path, code }));
  console.log('[parser] extracted:', result.map((f) => f.path))
  return result;
}

// ── Surgical edit parser ──────────────────────────────────────────────────────

export interface SurgicalEdit {
  description: string;
  content: string;
}

/**
 * Extract BEGIN_EDIT/END_EDIT blocks from a parsed file's code.
 * Returns empty array when the file uses full-file output (no markers).
 */
export function parseSurgicalEdits(code: string): SurgicalEdit[] {
  const edits: SurgicalEdit[] = [];
  const lines = code.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const beginMatch = /^\s*\/\/\s*BEGIN_EDIT\s*:?\s*(.*)$/.exec(line);
    if (beginMatch) {
      const description = (beginMatch[1] ?? "").trim();
      const contentLines: string[] = [];
      i++;
      while (i < lines.length) {
        const cl = lines[i] ?? "";
        if (/^\s*\/\/\s*END_EDIT\s*/.test(cl)) { i++; break; }
        contentLines.push(cl);
        i++;
      }
      const content = contentLines.join("\n").trim();
      if (content.length > 0) edits.push({ description, content });
    } else {
      i++;
    }
  }

  return edits;
}

/**
 * Apply one surgical edit to existing file content.
 * Finds the anchor (first non-comment, non-empty line of the new content) in the
 * existing file, then replaces the matching block using brace-depth counting.
 * Falls back to appending if the anchor is not found — no data is ever lost.
 */
export function applySurgicalEdit(
  existingContent: string,
  edit: SurgicalEdit,
): string {
  const newLines = edit.content.split("\n");
  if (newLines.length === 0 || edit.content.trim() === "") return existingContent;

  // Anchor: first non-empty, non-comment line
  const anchorLine = newLines.find((l) => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith("//");
  });
  if (!anchorLine) return existingContent;

  const existingLines = existingContent.split("\n");
  const anchorIdx = existingLines.findIndex((l) => l.trim() === anchorLine.trim());

  if (anchorIdx === -1) {
    // Section not found — append as a new block (safe: no data loss)
    return existingContent.trimEnd() + "\n\n" + edit.content + "\n";
  }

  // Walk forward from the anchor to find the end of the block using brace depth.
  // Works for CSS rules (:root { }) and TS/JS function bodies.
  let depth = 0;
  let foundOpen = false;
  let endIdx = anchorIdx;

  for (let i = anchorIdx; i < existingLines.length; i++) {
    for (const ch of (existingLines[i] ?? "")) {
      if (ch === "{") { depth++; foundOpen = true; }
      if (ch === "}") depth--;
    }
    if (foundOpen && depth <= 0) { endIdx = i; break; }
    // No braces found at all: treat anchor as a single-line section
    if (!foundOpen && i > anchorIdx) { endIdx = anchorIdx; break; }
  }

  return [
    ...existingLines.slice(0, anchorIdx),
    ...newLines,
    ...existingLines.slice(endIdx + 1),
  ].join("\n");
}

// ── Component addition parser ─────────────────────────────────────────────────

export interface ComponentAddition {
  componentName: string;
  componentCode: string;   // complete function body
  integrationTag: string;  // e.g. "<ProfileSection />"
  insertAfter: string | null; // PascalCase component name, or null = append
}

/**
 * Parse a component-addition code block that contains // NEW COMPONENT: and
 * // INTEGRATION: markers. Returns null when neither marker is present.
 */
export function parseComponentAddition(code: string): ComponentAddition | null {
  // Must start with the marker (LLM is instructed to output it first)
  const compRe = /\/\/\s*NEW COMPONENT:\s*(\w+)[^\n]*\n([\s\S]+?)(?=\/\/\s*INTEGRATION:)/i;
  const compMatch = compRe.exec(code);
  if (!compMatch) return null;

  const componentName = (compMatch[1] ?? "").trim();
  const componentCode = (compMatch[2] ?? "").trim();
  if (!componentName || !componentCode) return null;

  // Extract the JSX tag that follows // INTEGRATION:
  const intRe = /\/\/\s*INTEGRATION:[^\n]*\n([^\n]+)/i;
  const intMatch = intRe.exec(code);
  const integrationTag = (intMatch?.[1] ?? "").trim();

  // Extract "after <SomeComponent" from the integration comment
  const afterMatch = /\/\/\s*INTEGRATION:[^\n]*after\s+<([A-Z][A-Za-z0-9]+)/i.exec(code);
  const insertAfter = afterMatch?.[1] ?? null;

  return { componentName, componentCode, integrationTag, insertAfter };
}

/**
 * Splice a new component into an existing App.tsx string.
 *
 * Step 1: Insert the function body immediately before "export default function App".
 * Step 2: Insert the JSX tag after the specified sibling component (or before the
 *         last closing tag of the root element if no sibling is named).
 *
 * Returns null when the existing file structure can't be parsed safely.
 */
export function applyComponentAddition(
  existingAppTsx: string,
  addition: ComponentAddition,
): string | null {
  // ── Step 1: insert function before "export default function App" ────────────
  const exportDefaultRe = /(\nexport\s+default\s+function\s+App\b)/;
  if (!exportDefaultRe.test(existingAppTsx)) return null;

  let result = existingAppTsx.replace(
    exportDefaultRe,
    `\n// ${addition.componentName}\n${addition.componentCode}\n$1`,
  );

  // ── Step 2: insert JSX tag ──────────────────────────────────────────────────
  if (addition.integrationTag) {
    let inserted = false;

    if (addition.insertAfter) {
      // Insert on the line immediately after the named sibling component tag
      const siblingRe = new RegExp(
        `(<${addition.insertAfter}\\b[^>]*(?:\\/>|>[^<]*<\\/${addition.insertAfter}>))`,
        "s",
      );
      if (siblingRe.test(result)) {
        result = result.replace(siblingRe, `$1\n          ${addition.integrationTag}`);
        inserted = true;
      }
    }

    if (!inserted) {
      // Fallback: prepend the new tag immediately before the first
      // "          </div>);" style closing line of the App's return block.
      const closingTagRe = /([ \t]{2,})<\/[a-z][A-Za-z0-9]*>\s*\)\s*;/;
      result = result.replace(closingTagRe, (m, indent) =>
        `${indent}${addition.integrationTag}\n${m}`,
      );
    }
  }

  return result;
}

/**
 * Remove any stray BEGIN_EDIT / END_EDIT / CHANGED: comment lines from code.
 * Called on every file before it is written to disk so no edit markers
 * ever reach Sandpack, even if the LLM scattered them outside proper blocks.
 */
export function stripEditMarkers(code: string): string {
  return code
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return (
        !/^\/\/\s*BEGIN_EDIT\b/.test(t) &&
        !/^\/\/\s*END_EDIT\b/.test(t) &&
        !/^\/\/\s*CHANGED:/.test(t)
      );
    })
    .join("\n");
}

// ── Empty / required-file validator ───────────────────────────────────────────

// Fullstack builds must produce these with real content. Empty or whitespace-only
// output here is the root cause of blank previews (missing types/db client/server).
// Real-backend apps ship a Hono server the sandbox runs on :3001. The
// load-bearing files are the server entry, its routes, and the shared types.
const REQUIRED_FULLSTACK_FILES = [
  "src/db/types.ts",
  "src/db/schema.sql",
  "src/server/index.ts",
  "src/server/routes/api.ts",
] as const;

// A file is "empty" if it has no meaningful content — blank, or only comments /
// punctuation the LLM emitted as a placeholder.
export function isEffectivelyEmpty(code: string | undefined): boolean {
  if (code === undefined) return true;
  const stripped = code
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("//") && !l.startsWith("#") && !l.startsWith("/*") && !l.startsWith("*"))
    .join("");
  return stripped.length === 0;
}

/**
 * Validate that a fullstack build produced non-empty content for every required
 * file. Returns the list of files that are missing or effectively empty so the
 * caller can decide whether to re-prompt the model.
 */
export function findMissingFullstackFiles(
  files: Record<string, string>,
  framework: string = "react",
  database: "supabase" | "mongodb" | "none" = "supabase",
  backendRuntime: "node" | "python" = "node",
): string[] {
  // Backend runtime is selected by the build pipeline. Do not infer Python
  // from the presence of main.py: the point of this gate is to catch it missing.
  // src/index.tsx was on all three python lists and is on none of them now
  // (2026-12-14). It only ever passed because parseFilesFromContent injected
  // it; with that gone, a python build whose model omitted the entry point
  // would report it missing, pay for a focused retry dispatch, and then tell
  // the user "Some files could not be generated: src/index.tsx" — about a file
  // `e2b-template/template.ts` has already written to the sandbox. The node
  // lists below have never required it, for that reason. This changes nothing
  // about src/App.tsx, which the template also writes but which the model must
  // replace to build anything at all.
  const required = backendRuntime === "python"
    ? (database === "none"
        ? ["src/server/main.py", "requirements.txt", "src/lib/api.ts", "src/App.tsx"]
        : database === "supabase"
          ? ["src/server/main.py", "requirements.txt", "src/db/types.ts", "src/db/schema.sql", "src/lib/api.ts", "src/App.tsx"]
          : ["src/server/main.py", "requirements.txt", "src/db/types.ts", "src/lib/api.ts", "src/App.tsx"])
    : framework === "nextjs"
      ? [
          "app/page.tsx",
          "app/layout.tsx",
          "app/api/health/route.ts",
          ...(database === "supabase" ? ["src/db/types.ts", "src/db/schema.sql"] : []),
          ...(database === "mongodb" ? ["lib/db.ts"] : []),
        ]
      : framework === "tanstack"
        ? [
            "app/routes/index.tsx",
            ...(database === "supabase" ? ["src/db/types.ts", "src/db/schema.sql"] : []),
            ...(database === "mongodb" ? ["src/db/schema.ts", "src/lib/db.ts"] : []),
          ]
        : (database === "none"
            ? ["src/App.tsx", "src/server/app.ts", "src/server/index.ts", "src/server/routes/api.ts"]
            : REQUIRED_FULLSTACK_FILES);
  return required.filter((path) => isEffectivelyEmpty(files[path]));
}

// ── Sandpack validator ────────────────────────────────────────────────────────

const SERVER_IMPORT_RE =
  /from\s+['"](?:fs|path|os|crypto|child_process|net|dns|tls|stream|buffer|util|events|assert|url|querystring|http|https|http2)['"]/;

/**
 * Validate that a file map is safe to load into Sandpack.
 * Returns the (possibly unmodified) files alongside any errors found.
 */
export function validateSandpackFiles(
  files: Record<string, string>,
  /**
   * The entry point THIS build's framework actually has. Required, not
   * defaulted: the hardcoded `src/App.tsx` it replaced is a React/Vite path,
   * and `nextjs` — which is DEFAULT_BUILD_FRAMEWORK — has `app/page.tsx` and no
   * `src/App.tsx` at all, so every Next.js build through here was told it was
   * missing a file its framework does not use (bite 4, on the default
   * framework). The caller already computes this as `expectedEntryPoint`.
   */
  entryPoint: string,
): {
  valid: boolean;
  errors: string[];
  files: Record<string, string>;
} {
  const errors: string[] = [];

  if (!files[entryPoint]) errors.push(`Missing ${entryPoint}`);
  // `src/index.tsx` and `package.json` are NOT asserted, for the same reason:
  // the template writes both, `BAKED_FILES` protects `package.json` from being
  // overwritten at all, and a build that emits neither is CORRECT. Asserting
  // them told a user their intact project was missing files the sandbox had had
  // since the image was built — and a generated `package.json` is read only for
  // its `dependencies` anyway. `src/index.tsx` was dropped on 2026-12-14 with a
  // note saying the two beside it were "adjacent and still standing";
  // `package.json` was the last of them, removed 2026-12-17 on the same
  // evidence, which was true of it all along.
  //
  // What stays is validation of what the model DID write, which is the only
  // thing this function can honestly speak about.

  // TanStack routes export `const Route = createFileRoute(...)`, not a default,
  // so demanding one there would be the same false claim in a new costume. The
  // framework cannot currently run (selectTemplate("tanstack") throws), which is
  // exactly why this is written down rather than discovered later.
  const expectsDefaultExport = !entryPoint.startsWith("app/routes/");
  if (expectsDefaultExport && files[entryPoint] && !/export\s+default/.test(files[entryPoint])) {
    errors.push(`${entryPoint} has no default export`);
  }

  for (const [filePath, content] of Object.entries(files)) {
    if (filePath === "package.json") continue;
    // Backend files legitimately import fs/path/etc. — they run in Node, not Sandpack.
    if (isBackendFile(filePath)) continue;
    if (SERVER_IMPORT_RE.test(content)) {
      errors.push(`${filePath} contains a server-side import`);
    }
  }

  return { valid: errors.length === 0, errors, files };
}

// ── Build summary extraction ──────────────────────────────────────────────────

/**
 * Pull the model's own words out of a code response — everything that isn't a
 * fenced block or a filename heading announcing one.
 *
 * This replaces a separate Haiku call that existed only to describe a build the
 * model had just finished describing itself. That call cost money per build,
 * added latency on the critical path, and told the user about an app it had
 * never seen — it was handed a prompt and a list of filenames. The model that
 * actually wrote the code is the one that knows what it built.
 */
export function extractBuildSummary(content: string): string {
  // Typed tool-call syntax never belongs in the closing message. The narration
  // path filters it on the way to the chat; this is the other door into the
  // user's chat, and the ShopHub leak came through both.
  const lines = stripPseudoToolMarkup(content).text.split("\n");
  const out: string[] = [];
  let inFence = false;

  // Matches the heading a model writes above a fence ("### src/App.tsx",
  // "**package.json**", "src/lib/api.ts:") — same shape parseFilesFromContent
  // looks backwards for, so it's announcing a file rather than saying anything.
  const fileHeadingRe =
    /^(?:#{1,4}\s+(?:File:\s+)?|>\s*|[-*]\s+)?[`*_]{0,3}[^\s`*_<>|]+\.[a-zA-Z0-9]{1,10}[`*_]{0,3}:?\s*$/;

  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (fileHeadingRe.test(trimmed)) continue;
    // Drop section headings outright ("## Summary", "### What I built").
    // The bubble already sits under the user's message in a chat — a document
    // heading above one paragraph reads like a report, not a reply.
    if (/^#{1,6}\s/.test(trimmed)) continue;
    out.push(line);
  }

  // Collapse the blank runs left behind by the removed blocks, then flatten the
  // markdown. The chat bubble renders plain text, so leaving the syntax in
  // means the reader literally sees "**Momentum** — ... (indigo `#7c6cf5`)".
  const prose = out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\*\*(.+?)\*\*/g, "$1")   // bold
    .replace(/(^|[\s(])\*(?!\s)(.+?)(?<!\s)\*/g, "$1$2") // italic, not bullets
    .replace(/`([^`]+)`/g, "$1")       // inline code
    .replace(/^\s*[-*]\s+/gm, "• ")    // bullets → a real bullet character
    .trim();
  if (prose.length < 15) return "";

  // Keep it to the first paragraph or two — the model sometimes continues into
  // setup notes that belong in the README, not in a chat bubble.
  const paragraphs = prose.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  const summary = paragraphs.slice(0, 2).join("\n\n").trim();
  return summary.length > 600 ? `${summary.slice(0, 600).trimEnd()}…` : summary;
}
