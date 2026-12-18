/**
 * The tool registry imports a handler on FIRST USE, not at startup.
 *
 * WHY THIS SUITE EXISTS. Until 2026-12-18 `src/agents/tools/registry.ts` opened
 * with 48 `import { xHandler } from "./x.js"` lines, and importing it cost
 * **~1,150 ms** of the ~1,540 ms it takes to import the build route — measured
 * module by module under `tsx`, warm, each in its own process. Every server
 * boot paid it, every `lampcode build` paid it, and the desktop window's engine
 * paid it before it could print a `ready` frame. After the change the same
 * import measures **~70 ms** and `agents/tools.ts` fell from ~1,230 ms to
 * ~370 ms.
 *
 * The win is one `import` line away from being lost again, in a way nothing
 * else fails on: add a static import of a handler module for "convenience" and
 * the file goes back to loading the TypeScript compiler at startup while every
 * other case in the repository stays green. Case 1 is that guard, and it is
 * the reason this file exists.
 *
 * WHAT THIS SUITE DELIBERATELY DOES NOT DO: load all 53 handlers. Most of them
 * reach `preview/e2b-service.ts`, and the project rules treat a suite that
 * hangs after printing a clean pass as worse than a red. `note_finding` is the
 * one handler whose whole import graph is `../build-notes.js`, so it is the one
 * that gets loaded for real; the rest are covered by the type checker, which
 * proves every loader's export name and return type, and by case 4, which
 * proves every loader names a module that exists.
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import ts from "typescript";
import { REGISTRY, loadToolHandler, DEFERRED_STATIC_HANDLERS, type ToolHandler } from "../src/agents/tools/registry.js";

let checks = 0;
let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  checks++;
  if (cond) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const here = dirname(fileURLToPath(import.meta.url));
const registryPath = join(here, "../src/agents/tools/registry.ts");
const registrySrc = readFileSync(registryPath, "utf8");
const toolsSrc = readFileSync(join(here, "../src/agents/tools.ts"), "utf8");

/**
 * Comments stripped LINE BY LINE, never with a block regex.
 * `/\/\*[\s\S]*?\*\//g` pairs a `/*` inside a string literal with a `*\/`
 * thousands of lines later and eats everything between — measured on build.ts,
 * where it destroyed two thirds of the file and turned six source assertions
 * green on code that had vanished.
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
const registryCode = stripComments(registrySrc);
ok(
  "comment stripping keeps the file, rather than eating it",
  registryCode.length > registrySrc.length * 0.5 && !registryCode.includes("WHY THIS IS A LOADER"),
  `${registrySrc.length} → ${registryCode.length}`,
);

// ── 1. nothing is imported eagerly ────────────────────────────────────────
// THE property. Every static import in this file must be type-only, because a
// type import is erased and costs nothing at runtime. One value import of a
// handler module puts that module — and whatever it pulls, up to and including
// the TypeScript compiler at 637 ms — back on the startup path.
{
  const staticImports = [...registryCode.matchAll(/^\s*import\s+([^;]*?)\s+from\s+"([^"]+)";/gm)];
  ok("the registry still has static imports to check", staticImports.length > 0,
    "none found — the regex, not the file, is the likely fault");
  const valueImports = staticImports.filter((m) => !/^type\b/.test(m[1]!.trim()));
  ok("every static import in registry.ts is type-only", valueImports.length === 0,
    valueImports.map((m) => `${m[1]} from "${m[2]}"`).join("; "));
}

// ── 2. the literal shape other suites parse is intact ─────────────────────
// `scripts/mcp-tools.test.ts` walks this initializer with the TypeScript AST
// and reads `elements[0]` of every entry to cross-check each tool NAME against
// TOOL_DEFINITIONS, AGENTIC_BUILD_TOOLS and SELF_AUTHORED_TOOLS. Rebuilding
// this map with a loop, a spread or an object literal would silence that
// cross-check without failing anything — so the shape is pinned here, where
// the reason can be written down.
{
  const parsed = ts.createSourceFile("registry.ts", registrySrc, ts.ScriptTarget.Latest, true);
  const decl = parsed.statements
    .flatMap((s) => (ts.isVariableStatement(s) ? [...s.declarationList.declarations] : []))
    .find((d) => ts.isIdentifier(d.name) && d.name.text === "REGISTRY");
  ok("REGISTRY is a top-level variable declaration", decl !== undefined);
  const init = decl?.initializer;
  ok("and it is still `new Map(...)`", init !== undefined && ts.isNewExpression(init));
  const arg = init && ts.isNewExpression(init) ? init.arguments?.[0] : undefined;
  ok("whose single argument is an array literal", arg !== undefined && ts.isArrayLiteralExpression(arg));

  const entries = arg && ts.isArrayLiteralExpression(arg) ? arg.elements : [];
  ok("holding 50+ entries", entries.length >= 50, `${entries.length} entries`);

  const named = entries.filter(
    (e) => ts.isArrayLiteralExpression(e) && e.elements[0] !== undefined && ts.isStringLiteral(e.elements[0]!),
  );
  ok("every entry starts with a string-literal tool name", named.length === entries.length,
    `${named.length} of ${entries.length}`);

  // ── 3. every value is a loader, not a handler ───────────────────────────
  // Case 1 catches a static import at the top. This catches the other half:
  // an entry re-pointed at an identifier that some OTHER file imported for it.
  const nonLoader = entries.filter((e) => {
    if (!ts.isArrayLiteralExpression(e)) return true;
    const value = e.elements[1];
    return value === undefined || !(ts.isArrowFunction(value) || ts.isFunctionExpression(value));
  });
  ok("every entry's value is a function, i.e. a loader", nonLoader.length === 0,
    nonLoader.map((e) => e.getText().slice(0, 60)).join(" | "));
}

// ── 4. every loader names a module that is really there ───────────────────
// The type checker proves the EXPORT exists. This proves the PATH does, which
// is the half a `--noEmit` run on a stale build would not re-prove, and it is
// cheap: a path string and an `existsSync`, no import.
{
  const specs = [...registryCode.matchAll(/await import\("(\.\/[^"]+)"\)/g)].map((m) => m[1]!);
  ok("loaders were found to check", specs.length >= 50, `${specs.length} dynamic imports`);
  const toolsDir = join(here, "../src/agents/tools");
  const missing = [...new Set(specs)].filter(
    (spec) => !existsSync(join(toolsDir, spec.replace(/\.js$/, ".ts"))),
  );
  ok("every loader points at a module that exists on disk", missing.length === 0, missing.join(", "));
}

// ── 5. the dispatch site asks before it imports ───────────────────────────
// `executeTool` must decide registration, deferral and the sandbox refusal
// BEFORE paying for an import. The order is the point: a sandbox-less call to
// a sandbox tool is refused, and `ask_user` is dispatched further down, so
// neither should load a module it will not use.
{
  const code = stripComments(toolsSrc);
  const body = code.slice(code.indexOf("export async function executeTool("));
  ok("executeTool exists in tools.ts", body.length > 200);
  const hasAt = body.indexOf("REGISTRY.has(name)");
  const loadAt = body.indexOf("loadToolHandler(name)");
  const sandboxAt = body.indexOf("SANDBOX_REQUIRED.has(name)");
  // Each index is checked for presence on its own: `indexOf` returns −1 for
  // something absent, and −1 is less than everything, so an ordering test
  // alone passes when the thing it orders has been deleted.
  ok("it tests registration", hasAt > -1);
  ok("it loads the handler", loadAt > -1);
  ok("it still refuses a sandbox tool with no project", sandboxAt > -1);
  ok("registration is tested before the import", hasAt > -1 && loadAt > -1 && hasAt < loadAt,
    `has ${hasAt}, load ${loadAt}`);
  ok("the sandbox refusal comes before the import too", sandboxAt > -1 && loadAt > -1 && sandboxAt < loadAt,
    `sandbox ${sandboxAt}, load ${loadAt}`);
}

// ── 6. behaviour: the one import-safe handler really loads ────────────────
// `note_finding`'s whole import graph is `../build-notes.js`. Everything else
// in this map reaches e2b-service, and a suite that hangs having printed a
// clean pass is worse than a red.
{
  const handler = await loadToolHandler("note_finding");
  ok("note_finding loads to a function", typeof handler === "function", typeof handler);

  // Memoised. Asserted by COUNTING loader invocations, not by comparing the two
  // results: `await import()` is served from Node's own module cache, so the
  // same function object comes back whether or not anything here memoises.
  // Deleting the cache was canaried and produced ZERO reds against the identity
  // form — the fifth or sixth time in this repository that a case pinned a
  // property the runtime guarantees anyway (bite 27).
  const probe = "__lazy_registry_memo_probe__";
  let loads = 0;
  const loaded: ToolHandler = () => "probe";
  REGISTRY.set(probe, async () => { loads++; return loaded; });
  try {
    const first = await loadToolHandler(probe);
    const second = await loadToolHandler(probe);
    ok("the loader runs once across two calls", loads === 1, `ran ${loads} times`);
    ok("and both calls return the handler it loaded", first === loaded && second === loaded);
  } finally {
    REGISTRY.delete(probe);
    // The resolved cache is private, so the probe's entry outlives this block.
    // Harmless: the name is not a tool, nothing dispatches it, and a later
    // `REGISTRY.has(probe)` is false.
  }
  ok("the memo probe is removed from the map", !REGISTRY.has(probe));
}

// ── 7. a name this map does not hold returns undefined, not a throw ───────
// executeTool falls through to the MCP paths on `undefined`. Throwing here
// would turn every runtime MCP tool call into an error.
{
  let threw = false;
  let result: ToolHandler | undefined = () => "";
  try { result = await loadToolHandler("definitely_not_a_tool"); } catch { threw = true; }
  ok("an unregistered name does not throw", !threw);
  ok("and resolves to undefined", result === undefined);
}

// ── 8. a registered name whose module exports no function THROWS ──────────
// Named, so the fault reads as a wiring mistake in registry.ts rather than as
// a bad tool call the model should correct. The probe is added to the real map
// and removed again: the alternative is a permanently broken entry shipped to
// make a test pass.
{
  const probe = "__lazy_registry_probe__";
  REGISTRY.set(probe, async () => undefined as unknown as ToolHandler);
  let message = "";
  try {
    await loadToolHandler(probe);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  } finally {
    REGISTRY.delete(probe);
  }
  ok("a loader returning a non-function throws", message.length > 0);
  ok("and the message names the tool", message.includes(probe), message.slice(0, 140));
  ok("and says where the fault is", message.includes("registry.ts"), message.slice(0, 140));
  ok("the probe is removed again", !REGISTRY.has(probe));
}

// ── 9. the deferred set is still a set of names this map holds ────────────
// `ask_user` is dispatched after the write proxies, so it must be registered
// here AND listed there. A name in one and not the other is a tool that either
// never runs or pre-empts a proxy it should not.
{
  const unregistered = [...DEFERRED_STATIC_HANDLERS].filter((name) => !REGISTRY.has(name));
  ok("every deferred name is registered", unregistered.length === 0, unregistered.join(", "));
  ok("the deferred set is not empty", DEFERRED_STATIC_HANDLERS.size > 0);
}

console.log(`\n${checks} lazy-registry checks, ${failures} failed`);
if (failures > 0) process.exit(1);
