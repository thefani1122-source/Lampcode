import { readFileSync } from "node:fs";
import { formatImpact, impactAnalysis } from "../src/verify/impact.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const shared = {
  "src/lib/label.ts": "export function formatLabel(value: string) { return value.trim(); }",
  "src/components/First.tsx": 'import { formatLabel } from "../lib/label"; export const First = () => <span>{formatLabel("a")}</span>;',
  "src/components/Second.tsx": 'import { formatLabel } from "../lib/label"; export const Second = () => <span>{formatLabel("b")}</span>;',
  "src/pages/Route.tsx": 'import { formatLabel } from "../lib/label"; const path = "/reports"; export const Route = () => <main path="/reports">{formatLabel(path)}</main>;',
};
const sharedReport = impactAnalysis(shared, "formatLabel");
check("symbol callers and a declared route are included", [sharedReport.callers.length, sharedReport.routes], [3, ["/reports"]]);

const isolated = impactAnalysis({ "src/lib/orphan.ts": "export function lone() { return 1; }" }, "lone");
check("isolated definition is a valid small impact report", [isolated.callers, isolated.routes, isolated.untested], [[], [], ["src/lib/orphan.ts"]]);

const covered = impactAnalysis({
  "src/lib/calc.ts": "export function calc(value: number) { return value + 1; }",
  "src/pages/Calc.tsx": 'import { calc } from "../lib/calc"; export const Calc = () => <p>{calc(1)}</p>;',
  "src/lib/calc.test.ts": 'import { calc } from "./calc"; if (calc(1) !== 2) throw new Error("bad");',
}, "calc");
check("a test is covering only through a real direct import", [covered.tests, covered.untested], [["src/lib/calc.test.ts"], ["src/pages/Calc.tsx"]]);

const crosses = impactAnalysis({
  "src/server/auth.ts": "export function checkAuth() { return true; }",
  "src/components/Private.tsx": 'import { checkAuth } from "../server/auth"; export const Private = () => <b>{String(checkAuth())}</b>;',
}, "checkAuth");
check("frontend and server together cross the auth boundary", crosses.crossesAuthBoundary, true);

const serverDb = impactAnalysis({
  "src/db/query.ts": "export function readRows() { return []; }",
  "src/server/handler.ts": 'import { readRows } from "../db/query"; export function handler() { return readRows(); }',
}, "readRows");
check("server and database alone are not an auth boundary", serverDb.crossesAuthBoundary, false);

const absent = impactAnalysis(shared, "notThere");
check("missing symbol has no fabricated impact", [absent.callers, absent.routes, absent.tests, absent.untested, absent.crossesAuthBoundary], [[], [], [], [], false]);

const malformed = impactAnalysis({
  "src/core/value.ts": "export function value() { return 1; }",
  "src/broken.ts": "export function broken( {",
}, "value");
ok("malformed source is disclosed as degraded", malformed.degraded && malformed.untested.includes("src/core/value.ts"));

const many: Record<string, string> = { "src/lib/run.ts": "export function run() {}" };
for (let index = 0; index < 30; index++) {
  many[`src/pages/P${index}.tsx`] = 'import { run } from "../lib/run"; export const Page = () => <span>{run()}</span>;';
}
const capped = impactAnalysis(many, "run");
check("lists cap at 25 and retain omitted counts", [capped.callers.length, capped.omitted.callers, capped.untested.length, capped.omitted.untested], [25, 5, 25, 6]);
ok("formatted impact makes truncation visible", formatImpact(capped).includes("5 omitted"));

const oneHop = impactAnalysis({
  "src/lib/base.ts": "export function base() { return 1; }",
  "src/components/Direct.tsx": 'import { base } from "../lib/base"; export function Direct() { return base(); }',
  "src/pages/Second.tsx": 'import { Direct } from "../components/Direct"; export const Second = () => <Direct />;',
  "src/app/Third.tsx": 'import { Second } from "../pages/Second"; export const Third = () => <Second />;',
}, "base");
check("one-hop radius stops at importers of direct reference files", oneHop.untested.includes("src/pages/Second.tsx") && !oneHop.untested.includes("src/app/Third.tsx"), true);

const sameName = impactAnalysis({
  "src/lib/target.ts": "export function renderCard() { return 1; }",
  "src/pages/Target.tsx": 'import { renderCard } from "../lib/target"; export const Target = () => <p>{renderCard()}</p>;',
  "src/lib/unrelated.ts": "export function other() { const renderCard = 2; return renderCard; }",
}, "renderCard");
check("same-named unrelated declaration does not create fake caller impact", [sameName.callers, sameName.untested], [[], []]);

if (failures > 0) {
  console.error(`\n${failures} impact case(s) failed.`);
  process.exit(1);
}

// ── D1/D2 wiring: available on both provider paths, bounded, current files ──
// Verified rather than rebuilt: both tools already existed. What was never
// pinned is that the model can actually reach them, that they read the files as
// they are NOW, and that neither can flood a round with output.
{
  const registry = readFileSync(new URL("../src/agents/tools/registry.ts", import.meta.url), "utf8");
  const defs = readFileSync(new URL("../src/agents/tools.ts", import.meta.url), "utf8");
  const dispatcher = readFileSync(new URL("../src/agents/dispatcher.ts", import.meta.url), "utf8");

  for (const name of ["code_intel", "impact_analysis"]) {
    ok(`${name} is executable`, registry.includes(`["${name}", `));
    ok(`${name} is offered to agentic builds`, defs.indexOf(`name: "${name}"`) > defs.indexOf("export const AGENTIC_BUILD_TOOLS"));
  }

  // One tool list serves BOTH providers — the modal branch and the gateway
  // branch read the same `gatewayRequest.tools`. That is why these tools are
  // reachable on the OpenAI-compatible path that every build currently uses,
  // and a second list would be a second place for one to go missing.
  ok(
    "one tool list is built for both provider branches",
    dispatcher.includes("...(agenticBuild ? AGENTIC_BUILD_TOOLS : [])") &&
      dispatcher.includes('effectiveProvider === "modal"\n        ? modalStream(gatewayRequest'),
  );
  ok("and what was offered is logged, so availability is checkable afterwards", dispatcher.includes("Gateway request: tools offered"));

  // Current files, not the build-start snapshot: an edit build that reasoned
  // about the version it started from would answer confidently and wrongly.
  //
  // Asserted through `analysisFiles` since the tools were pointed at it, which
  // is a STRONGER claim than the original: it composes the same current file
  // set AND prefers an ingested repository when there is one, so a question
  // about the user's own project reads the user's own project. The composition
  // itself is checked below so this cannot pass on the name alone.
  for (const file of ["code-intel.ts", "impact-analysis.ts"]) {
    const handler = readFileSync(new URL(`../src/agents/tools/${file}`, import.meta.url), "utf8");
    ok(`${file} reads the current in-memory files`, handler.includes("analysisFiles(ctx)"));
    ok(`${file} says so when there is nothing to read yet`, /no project files/i.test(handler));
  }

  // The name above means nothing unless analysisFiles composes the live set.
  {
    // analysisFiles lives in src/agents/analysis-files.ts, not in tools/shared.ts:
    // it was moved there so it can be imported without dragging in
    // e2b-service, whose Redis client keeps the event loop alive and makes any
    // importer hang at EXIT unless it calls process.exit (measured 2026-12-03 —
    // a more exact statement of CLAUDE.md trap #9, which says only "hangs").
    const shared = readFileSync(new URL("../src/agents/analysis-files.ts", import.meta.url), "utf8");
    const fn = /export function analysisFiles\([\s\S]*?\n\}/.exec(shared)?.[0] ?? "";
    ok("analysisFiles is still the one place that decides", fn !== "");
    ok("and it composes projectFiles, generatedFiles and deletedFiles",
       fn.includes("currentProjectFiles(ctx.projectFiles, ctx.generatedFiles, ctx.deletedFiles)"),
       "otherwise an edit build reasons about the version it started from");
    ok("while preferring an ingested repository when there is one",
       fn.includes("ctx.repoFiles"));
  }

  // Bounded output, with the omission counted rather than hidden.
  const intel = readFileSync(new URL("../src/verify/code-intel.ts", import.meta.url), "utf8");
  const impact = readFileSync(new URL("../src/verify/impact.ts", import.meta.url), "utf8");
  ok("code_intel caps its references", intel.includes("MAX_REFERENCES = 40") && intel.includes("referencesOmitted"));
  ok("and clips each line", intel.includes("slice(0, 240)"));
  ok("impact_analysis caps each list", impact.includes("MAX_ITEMS = 25") && impact.includes("omitted:"));
}

// ── THE GATE, at the END of the file ─────────────────────────────────────
// It used to sit mid-file (or be missing), with assertions appended after it,
// so the last 12 case(s) here were counted and never checked: they printed a
// failure mark and the process exited 0, which means CI was green on a real
// regression. Found 2026-12-02 when two of them genuinely broke and the suite
// still passed. A check that cannot fail is not a check — so this goes last,
// and the success line below is conditional on it.
if (failures > 0) {
  console.error(`\n${failures} impact case(s) failed.`);
  process.exit(1);
}
console.log("\nAll impact cases passed.");
