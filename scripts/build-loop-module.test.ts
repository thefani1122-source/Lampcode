/**
 * The build loop lives in its own module, and no surface reaches it through an
 * HTTP route.
 *
 * WHAT THIS GUARDS. Until 2026-12-18 `runFastBuild` was defined inside
 * `src/server/routes/build.ts`, so `lampcode build` in a terminal and the
 * desktop window's engine both imported an HTTP ROUTE in order to build. That
 * is an inversion a type checker cannot see — the import resolves, the build
 * runs, and the only symptom is Hono, `requireAuth` and the route's request
 * schemas sitting on a terminal's startup path. So it needs a case.
 *
 * WHAT IT DOES NOT CLAIM. Not that the extraction made anything faster.
 * Measured 2026-12-18, median of five warm readings under `tsx`: the route
 * module 1,293 ms, the loop module 1,362 ms. `db` and `typescript` are on the
 * loop's own path through the dispatcher whatever file the loop sits in, so
 * there is no number here to protect and this suite asserts none.
 *
 * Every case below is about an IMPORT EDGE, because the edges are the whole
 * point of the move: which module may know about which.
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";

let failures = 0;
function ok(name: string, got: unknown, want: unknown = true, detail = ""): void {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  if (!pass) failures++;
  console.log(`${pass ? "✔" : "✘"} ${name}${pass ? "" : ` — got ${JSON.stringify(got)}${detail ? `; ${detail}` : ""}`}`);
}

const LOOP = "src/build/run-fast-build.ts";
const ROUTE = "src/server/routes/build.ts";
const REGISTRY = "src/build/cancel-registry.ts";

const loopSrc = readFileSync(LOOP, "utf8");
const routeSrc = readFileSync(ROUTE, "utf8");
const registrySrc = readFileSync(REGISTRY, "utf8");

/**
 * Line by line, never a block regex — `/\*[\s\S]*?\*\//` eats this file, whose
 * prompt text carries `/*` inside glob patterns in string literals (bite 27).
 */
function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

const loopCode = stripComments(loopSrc);
const routeCode = stripComments(routeSrc);

// The anti-eating floor. Without it every negative case below passes on a file
// that has been deleted out from under it.
ok(
  "comment stripping kept both files roughly intact",
  loopCode.length > loopSrc.length * 0.4 && routeCode.length > routeSrc.length * 0.4,
  true,
  `loop ${loopSrc.length}→${loopCode.length}, route ${routeSrc.length}→${routeCode.length}`,
);

// ── 1. the loop is defined in the loop module, and only there ───────────────
ok("runFastBuild is defined in the build module", /^export async function runFastBuild\(/m.test(loopCode));
ok("and is NOT defined in the HTTP route file", /function runFastBuild\(/.test(routeCode), false);

// ── 2. nothing outside the HTTP server imports the route file ───────────────
// The inversion itself. Static or dynamic — a dynamic import was how the CLI
// reached it, so matching only `^import` would miss exactly the case that
// happened.
function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...tsFilesUnder(p));
    else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const ROUTE_SPECIFIER = /(?:from|import\()\s*["'][^"']*routes\/build\.js["']/;
const importersOfRoute = tsFilesUnder("src")
  .filter((f) => f !== ROUTE)
  .filter((f) => ROUTE_SPECIFIER.test(stripComments(readFileSync(f, "utf8"))));

// Since 2026-12-25 the app's construction lives in src/server/app.ts, which
// the desktop engine (`lampcode serve`) also builds — that is the point: the
// window runs the web's ROUTES. What stays forbidden is a terminal or window
// file importing the route MODULE to reach a build in-process.
ok(
  "the HTTP route file is imported by the server's own two files and nothing else",
  importersOfRoute.sort(),
  ["src/server/app.ts", "src/server/index.ts"],
  "a terminal or a window reaching a build through a route module is the inversion this move undid",
);
ok(
  "no CLI or desktop file imports a route module",
  tsFilesUnder("src").filter((f) => /^src[\\/](cli|desktop)[\\/]/.test(f))
    .filter((f) => /(?:from|import\()\s*["'][^"']*server\/routes\//.test(stripComments(readFileSync(f, "utf8")))),
  [],
);

// Vacuity floor on the scan above: it has to be able to SEE an importer. If the
// pattern stops matching, the list goes empty and the case passes by accident.
ok(
  "and that scan can actually see an import of it",
  ROUTE_SPECIFIER.test(stripComments(readFileSync("src/server/index.ts", "utf8"))),
);

// ── 3. the three surfaces all reach the ONE loop ────────────────────────────
// One loop, three callers, no second copy — the only reason serving a browser,
// a terminal and a window does not become bite 4 at scale.
const LOOP_SPECIFIER = /(?:from|import\()\s*["'][^"']*build\/run-fast-build\.js["']/;
for (const [surface, file] of [
  ["the HTTP route", ROUTE],
  ["the CLI", "src/cli/main.ts"],
] as const) {
  ok(`${surface} reaches runFastBuild through the build module`, LOOP_SPECIFIER.test(stripComments(readFileSync(file, "utf8"))));
}

// ── 4. no cycle: the loop never imports back into the route ─────────────────
ok("the loop does not import the route file", ROUTE_SPECIFIER.test(loopCode), false);

// ── 5. the cancel registry is a LEAF, which is the reason it exists ─────────
// It is imported by the route (to answer a cancel) and by the loop (to honour
// one). If it ever imports anything itself, that dependency lands on both, and
// the shared state goes back to living in whichever file is heavier — which is
// how the loop ended up inside a route to begin with.
ok(
  "the cancel registry imports nothing at all",
  stripComments(registrySrc).match(/(?:^import\b|\bimport\()/gm) ?? [],
  [],
);
ok("and it declares both sets", /export const cancelledSessions = new Set<string>\(\)/.test(registrySrc) && /export const runningSessions = new Set<string>\(\)/.test(registrySrc));

// ── 6. exactly one declaration of each set, in that module ──────────────────
// Two copies of a shared Set is the failure where the cancel route marks one
// and the loop reads the other, and a cancel silently does nothing.
for (const name of ["cancelledSessions", "runningSessions"]) {
  const declarations = tsFilesUnder("src").filter((f) =>
    new RegExp(`(?:const|let|var)\\s+${name}\\s*(?::[^=]+)?=\\s*new Set`).test(stripComments(readFileSync(f, "utf8"))),
  );
  ok(`${name} is declared exactly once, in the cancel registry`, declarations, [REGISTRY]);
}

// Both consumers must take it from there rather than keeping their own.
const REGISTRY_SPECIFIER = /(?:from|import\()\s*["'][^"']*cancel-registry\.js["']/;
ok("the route takes the sets from the registry", REGISTRY_SPECIFIER.test(routeCode));
ok("and so does the loop", REGISTRY_SPECIFIER.test(loopCode));

// ── 7. the route keeps its own HTTP concerns and the loop takes none ────────
// `requireAuth` and the route's own request schemas are what a terminal was
// paying for. They belong on one side of the line only.
ok("the route still authenticates its own requests", /\brequireAuth\b/.test(routeCode));
ok("and the loop does not authenticate anything", /\brequireAuth\b/.test(loopCode), false);
ok("the loop builds no Hono router", /\bnew Hono\(/.test(loopCode.replace(/"[^"\n]*"/g, '""')), false);

console.log(
  failures === 0
    ? `\nAll build-loop module boundary checks passed.`
    : `\n${failures} case(s) failed.`,
);
process.exit(failures === 0 ? 0 : 1);
