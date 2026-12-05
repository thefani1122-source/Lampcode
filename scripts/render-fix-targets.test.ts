/**
 * Which files a browser-render repair is handed.
 *
 * The rule this covers was React/Vite-shaped and lived inline in the repair
 * loop: `src/App.tsx` plus paths under `src/`. The DEFAULT build shape is
 * Next.js, whose files live under `app/`, so the set came back empty and the
 * loop broke out without dispatching — the render repair had never run on a
 * Next.js build. The first case here is that build.
 */
import { pickRenderFixFiles, MAX_RENDER_FIX_FILES } from "../src/verify/render-fix-targets.js";

let failed = 0;
function ok(name: string, cond: boolean, why = ""): void {
  if (cond) { console.log(`✔ ${name}`); return; }
  failed += 1;
  console.log(`✘ ${name}`);
  if (why) console.log(`    ${why}`);
}

const BAKED = new Set(["src/styles.css", "vite.config.ts", "next.config.ts", "package.json", "index.html"]);
const isBaked = (p: string): boolean => BAKED.has(p);

const NEXT_APP: Record<string, string> = {
  "app/page.tsx": "export default function Page() { return <main/>; }",
  "app/layout.tsx": "export default function Layout() { return <html/>; }",
  "app/movies/[id]/page.tsx": "export default function Movie() { return <article/>; }",
  "app/api/discovery/route.ts": "export async function GET() { return Response.json({}); }",
  "lib/tmdb.ts": "export const parseMovie = (x: unknown) => x;",
  "package.json": "{}",
  // A baked file that IS a source file, so the baked rule is what excludes it
  // rather than the extension check doing the work by accident.
  "next.config.ts": "export default { reactStrictMode: true };",
};

const VITE_APP: Record<string, string> = {
  "src/App.tsx": "export default function App() { return <div/>; }",
  "src/main.tsx": "import App from './App';",
  "src/components/MovieCard.tsx": "export const MovieCard = () => <div/>;",
  "src/styles.css": "body{}",
  "vite.config.ts": "export default {}",
};

// ── The build that found this ────────────────────────────────────────────────
{
  const picked = pickRenderFixFiles({
    files: NEXT_APP,
    errText: "Console errors on load: Failed to load resource: the server responded with a status of 503 (Service Unavailable)",
    isBaked,
  });
  ok("a Next.js render error gets files to fix, not an empty set",
     picked.length > 0,
     "an empty set is what made the render repair break out without dispatching on every Next.js build");
  ok("and the entry point is among them",
     picked.includes("app/page.tsx"),
     "a console error with nothing attributable still has to go somewhere, and the entry is where a blank page usually is");
  ok("a baked file is never sent to be rewritten",
     !picked.some((p) => BAKED.has(p)),
     "the template owns these; a repair that rewrites one is refused and the round is wasted");
  ok("and neither is a non-source file", !picked.some((p) => p.endsWith(".json")));
}

// A baked file the error NAMES is still refused. Without this the exclusion is
// only ever exercised against files the extension check drops anyway.
{
  const picked = pickRenderFixFiles({
    files: NEXT_APP,
    errText: "Build error occurred: next.config.ts is invalid",
    isBaked,
  });
  ok("a baked source file named by the error is still not sent",
     !picked.includes("next.config.ts"),
     "the template owns it; a repair that rewrites it is refused and the round is paid for nothing");
  ok("and the entry point is sent instead of nothing", picked.includes("app/page.tsx"));
}

// ── The error names a file: that file wins, wherever it lives ────────────────
{
  const picked = pickRenderFixFiles({
    files: NEXT_APP,
    errText: "TypeError: Cannot read properties of undefined (reading 'map') at lib/tmdb.ts:14",
    isBaked,
  });
  ok("a file named by the error is picked even outside src/ and app/",
     picked.includes("lib/tmdb.ts"),
     "the old rule required a src/ prefix, so a repo-root module could never be attributed");
  ok("and it is sent FIRST, ahead of the entry point",
     picked[0] === "lib/tmdb.ts",
     "the named file is the stronger signal; ordering matters because the list is capped");
}

// A browser reports a bundled path, so matching on basename is the point.
{
  const picked = pickRenderFixFiles({
    files: VITE_APP,
    errText: "Uncaught ReferenceError in MovieCard.tsx",
    isBaked,
  });
  ok("a basename in the error attributes the file", picked.includes("src/components/MovieCard.tsx"));
  ok("and React/Vite still gets its own entry point", picked.includes("src/App.tsx"),
     "this rule replaced the Vite-only one; breaking Vite to fix Next.js would trade one bug for another");
}

// ── An ambiguous basename identifies nothing ────────────────────────────────
{
  const picked = pickRenderFixFiles({
    files: NEXT_APP,
    errText: "Error thrown in page.tsx during render",
    isBaked,
  });
  ok("a basename shared by several routes does not drag them all in",
     !picked.includes("app/movies/[id]/page.tsx"),
     '"page.tsx" names a dozen files in a Next.js app, so it identifies none of them');
  ok("but the entry point is still offered", picked.includes("app/page.tsx"));
}

// ── Bounds and emptiness ────────────────────────────────────────────────────
{
  const many: Record<string, string> = {};
  for (let i = 0; i < 40; i += 1) many[`app/f${i}/route${i}.ts`] = "export const GET = () => {};";
  const picked = pickRenderFixFiles({
    files: many,
    errText: Object.keys(many).join(" "),
    isBaked,
  });
  ok("one dispatch is never handed the whole project",
     picked.length === MAX_RENDER_FIX_FILES,
     "a render fix must return every file it is given COMPLETE, so an unbounded list is an unbounded output");

  ok("an empty project yields nothing to fix",
     pickRenderFixFiles({ files: {}, errText: "boom", isBaked }).length === 0);
  ok("a project of nothing but baked files yields nothing either",
     pickRenderFixFiles({
       files: { "package.json": "{}", "vite.config.ts": "export default {}" },
       errText: "boom", isBaked,
     }).length === 0,
     "returning something here would dispatch a fix for files the repair is not allowed to write");
  ok("an empty file is not offered as something to repair",
     !pickRenderFixFiles({
       files: { "app/page.tsx": "   " },
       errText: "boom", isBaked,
     }).includes("app/page.tsx"));
}

console.log(failed === 0 ? "\nAll render-fix target cases passed." : `\n${failed} case(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
