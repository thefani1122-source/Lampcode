/**
 * Which files a browser-render repair should be handed.
 *
 * WHY THIS EXISTS. The selection used to be written inline in the render-repair
 * loop and was React/Vite-shaped:
 *
 *     if (allFiles["src/App.tsx"]) affected.add("src/App.tsx");
 *     for (const p of Object.keys(allFiles))
 *       if (p.startsWith("src/") && errText.includes(basename(p))) affected.add(p);
 *     if (affectedFiles.length === 0) break;
 *
 * `DEFAULT_BUILD_FRAMEWORK` is **nextjs** (CLAUDE.md bite #10), and a Next.js
 * app has `app/page.tsx`, `app/layout.tsx`, `app/api/<name>/route.ts` — nothing
 * under `src/`. So on the DEFAULT build shape the set came back empty every
 * time and the loop broke out without dispatching anything: the browser-render
 * repair has never run on a Next.js build. Measured 2026-12-05 against a live
 * Next.js build whose preview failed to render.
 *
 * Pure and exported so the rule is covered by cases instead of living inside a
 * 5,000-line route where only a real build could exercise it.
 */

/** Files a render repair may be given. Everything else is noise or baked. */
const SOURCE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"] as const;

/**
 * Entry points worth sending even when the error names no file at all — a
 * blank page usually reports a console error with no stack we can attribute.
 * Ordered most-likely-first; each is sent only if the project actually has it.
 */
const ENTRY_CANDIDATES = [
  // Next.js App Router
  "app/page.tsx",
  "app/layout.tsx",
  // React / Vite
  "src/App.tsx",
  "src/main.tsx",
  // Next.js Pages Router
  "pages/index.tsx",
  "pages/_app.tsx",
] as const;

/** How many files one render-fix dispatch may carry. */
export const MAX_RENDER_FIX_FILES = 6;

function isSourceFile(path: string): boolean {
  return SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext));
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

/**
 * Pick the files to send with a browser-render error.
 *
 * Two sources, in this order:
 *
 *  1. Files the ERROR NAMES. A console error that mentions `discovery/route.ts`
 *     or `MovieCard.tsx` is pointing at the file to fix, whatever directory it
 *     lives in. Matched on the basename because a browser reports a bundled or
 *     mapped path, not the repository one.
 *  2. The project's ENTRY POINT, when it has one. A blank page often reports an
 *     error with nothing attributable, and the entry is where a render failure
 *     usually is.
 *
 * `isBaked` is passed in rather than imported: the template-owned list lives in
 * `e2b-service.ts`, which cannot be imported outside the server process
 * (CLAUDE.md bite #9), and this module is covered by tests.
 */
export function pickRenderFixFiles(opts: {
  files: Record<string, string>;
  errText: string;
  isBaked: (path: string) => boolean;
  limit?: number;
}): string[] {
  const limit = opts.limit ?? MAX_RENDER_FIX_FILES;
  const eligible = (path: string): boolean =>
    isSourceFile(path) && !opts.isBaked(path) && (opts.files[path] ?? "").trim().length > 0;

  const picked: string[] = [];
  const add = (path: string): void => {
    if (picked.length < limit && !picked.includes(path) && eligible(path)) picked.push(path);
  };

  // (1) Named by the error. A bare basename like "page.tsx" appears in a dozen
  // Next.js routes, so a name that matches several files identifies none of
  // them and is skipped rather than sending six unrelated routes.
  const named: string[] = [];
  for (const path of Object.keys(opts.files)) {
    if (!eligible(path)) continue;
    if (opts.errText.includes(path)) {
      named.unshift(path); // a full path is a stronger signal than a basename
      continue;
    }
    const base = basename(path);
    if (base.length >= 5 && opts.errText.includes(base)) named.push(path);
  }
  const ambiguous = new Set<string>();
  const byBase = new Map<string, number>();
  for (const p of named) byBase.set(basename(p), (byBase.get(basename(p)) ?? 0) + 1);
  for (const [base, count] of byBase) if (count > 1) ambiguous.add(base);
  for (const p of named) {
    if (opts.errText.includes(p) || !ambiguous.has(basename(p))) add(p);
  }

  // (2) The entry point, so an unattributable error still has somewhere to go.
  for (const candidate of ENTRY_CANDIDATES) add(candidate);

  return picked;
}
