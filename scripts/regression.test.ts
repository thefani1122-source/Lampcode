/**
 * "These three things worked before and do not now." Run by `npm test`.
 *
 * The pain named most often by the founders and CTOs interviewed about
 * agentic coding was not that a check is missing — it is that nobody tells
 * you the agent BROKE something that used to work. Every gate here already
 * re-runs on every build; what was missing was the subtraction.
 *
 * These cases defend the one distinction the feature exists for:
 *
 *   pass → fail/warn   the app stopped doing something it did
 *   pass → skip        nobody checked, so nothing is known either way
 *
 * Collapsing those is the same lie as a tick for a check that never ran. A
 * build that skipped its journey has not broken the journey; it has lost the
 * ability to say. And a project with no previous build must produce SILENCE,
 * not "no regressions found" — the second is a claim the data cannot support.
 */
import { readFileSync } from "node:fs";
import type { CheckRow } from "../src/verify/checks-card.js";
import {
  MAX_REPORTED,
  findRegressions,
  formatRegressionLines,
  snapshotRows,
  type RowSnapshot,
} from "../src/verify/regression.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const r = (id: string, status: CheckRow["status"], label = `the ${id} claim`): CheckRow =>
  ({ id, label, status });
const was = (id: string, status: RowSnapshot["status"]): RowSnapshot => ({ id, status });

// ── 1. The distinction the module exists for ────────────────────────────────
{
  const report = findRegressions(
    [was("journey", "pass"), was("types", "pass"), was("api", "pass")],
    [r("journey", "fail"), r("types", "skip"), r("api", "pass")],
  );
  const byId = new Map(report.regressions.map((x) => [x.id, x]));

  ok("a passing check that now fails is reported as broken",
     byId.get("journey")?.kind === "broke");
  ok("a passing check that is now unrun is reported as UNCHECKED, not broken",
     byId.get("types")?.kind === "unchecked",
     `got ${byId.get("types")?.kind}`);
  ok("a check that still passes is not reported at all", !byId.has("api"));
  ok("all three rows counted as compared", report.compared === 3);

  const lines = formatRegressionLines(report).join("\n");
  ok("the broken line says this build changed something that used to work",
     /does not now/.test(lines) && /used to work/.test(lines));
  ok("the unchecked line REFUSES to claim it broke",
     /not a report that it broke/.test(lines) && /unverified/.test(lines),
     lines);
  ok("the unchecked row's label never appears in the broken sentence",
     lines.split("\n").find((l) => /used to work/.test(l))?.includes("types") !== true);
}

// ── 2. A warn is a regression too, but it is not an unchecked one ───────────
{
  const report = findRegressions([was("rules", "pass")], [r("rules", "warn")]);
  ok("pass → warn is reported as broken, not as unchecked",
     report.regressions[0]?.kind === "broke" && report.regressions[0]?.now === "warn");
}

// ── 3. No baseline must produce SILENCE, never reassurance ──────────────────
{
  const first = findRegressions(undefined, [r("journey", "fail"), r("types", "pass")]);
  ok("a first build reports no baseline", first.hadBaseline === false);
  ok("and finds no regressions, because there is nothing to compare",
     first.regressions.length === 0 && first.compared === 0);
  ok("and says NOTHING — an empty list is not a clean bill of health",
     formatRegressionLines(first).length === 0);

  const empty = findRegressions([], [r("types", "skip")]);
  ok("an empty stored baseline is treated the same as none",
     empty.hadBaseline === false && formatRegressionLines(empty).length === 0);
}

// ── 4. Rows that make no claim about the past ───────────────────────────────
{
  const added = findRegressions([was("types", "pass")], [r("types", "pass"), r("tenancy", "fail")]);
  ok("a row the baseline never had is never a regression",
     added.regressions.length === 0,
     JSON.stringify(added.regressions));
  ok("and it is not counted as compared either", added.compared === 1);

  // The user removed the backend, so the API question stopped applying. That
  // is their own change, not a fault, and it must not be reported as one.
  const dropped = findRegressions([was("api", "pass"), was("types", "pass")], [r("types", "pass")]);
  ok("a row that no longer applies is omitted, not reported as broken",
     dropped.regressions.length === 0);
}

// ── 5. Nothing regressed FROM something already broken ─────────────────────
{
  const report = findRegressions([was("journey", "fail")], [r("journey", "fail")]);
  ok("a check that was already failing is not a new regression",
     report.regressions.length === 0);

  const fixed = findRegressions(
    [was("journey", "fail"), was("rules", "warn")],
    [r("journey", "pass"), r("rules", "pass")],
  );
  ok("fail → pass is recorded as a recovery", fixed.recoveries.some((x) => x.id === "journey"));
  ok("warn → pass is recorded as a recovery too", fixed.recoveries.some((x) => x.id === "rules"));
  ok("and the fixed line is shown when nothing regressed",
     /Fixed since/.test(formatRegressionLines(fixed).join("\n")));

  const mixed = findRegressions(
    [was("journey", "fail"), was("types", "pass")],
    [r("journey", "pass"), r("types", "fail")],
  );
  ok("a build that fixed one thing and broke another leads with the break",
     !/Fixed since/.test(formatRegressionLines(mixed).join("\n")) &&
     /does not now/.test(formatRegressionLines(mixed).join("\n")));
}

// ── 6. Order and cap ───────────────────────────────────────────────────────
{
  const report = findRegressions(
    [was("a", "pass"), was("b", "pass"), was("c", "pass")],
    [r("a", "skip"), r("b", "fail"), r("c", "skip")],
  );
  ok("the broken row is listed before the unchecked ones",
     report.regressions[0]?.kind === "broke");

  const many = Array.from({ length: MAX_REPORTED + 4 }, (_, i) => `k${i}`);
  const capped = findRegressions(
    many.map((id) => was(id, "pass")),
    many.map((id) => r(id, "fail")),
  );
  ok("the report is capped so one catastrophic build cannot flood the summary",
     capped.regressions.length === MAX_REPORTED);
  ok("but `compared` still reports every row that had a verdict",
     capped.compared === many.length);
}

// ── 7. What gets stored ────────────────────────────────────────────────────
{
  const stored = snapshotRows([
    { id: "journey", label: "The main flow works end to end", status: "pass", detail: "6 of 6 steps" },
  ]);
  ok("only id and status are stored", JSON.stringify(stored) === '[{"id":"journey","status":"pass"}]',
     JSON.stringify(stored));

  // Labels are wording and get reworded. The id is the contract between two
  // builds, so a relabelled row must still compare, and the label the user
  // sees must be the CURRENT one.
  const relabelled = findRegressions(
    snapshotRows([{ id: "journey", label: "old wording", status: "pass" }]),
    [r("journey", "fail", "The main flow works end to end")],
  );
  ok("a relabelled row still compares, and reports its new label",
     relabelled.regressions[0]?.label === "The main flow works end to end");
}

// ── 8. The wiring, end to end ──────────────────────────────────────────────
{
  const schema = readFileSync("src/db/schema.ts", "utf8");
  ok("the outcome can carry this build's rows for the next build to compare",
     /checkRows\?: Array<\{ id: string; status: "pass" \| "fail" \| "warn" \| "skip" \}>;/.test(schema));

  const build = readFileSync("src/build/run-fast-build.ts", "utf8");
  ok("the card is built once, before the outcome is written",
     /const checksCard = buildChecksCard\(\{/.test(build));
  ok("and the same object is what the user is sent — not a second computation",
     /\.\.\.checksCard,/.test(build) && build.match(/buildChecksCard\(\{/g)?.length === 1);
  ok("its rows are stored in the same write that records the build",
     /buildOutcome: \{ \.\.\.outcome, checkRows: snapshotRows\(checksCard\.rows\) \},/.test(build));
  // This used to read the Drizzle `where`/`orderBy` straight out of build.ts.
  // It went red on 2026-12-17 when the loop's persistence moved behind
  // `BuildStore`, with the lookup unchanged in every respect that matters —
  // the EIGHTH case this month to pin HOW instead of WHAT (bite #35). The
  // property lives on both sides of the seam now, so both are checked: the
  // loop asks for THIS project's recent builds, and the implementation is the
  // thing that filters and orders them.
  ok("the loop asks for THIS project's recent builds",
     /buildStore\(\)\.recentOutcomes\(projectId, 6\)/.test(build));
  const pgStore = readFileSync("src/server/build-store-postgres.ts", "utf8");
  ok("and the store filters by project and returns them newest first",
     /eq\(buildSessions\.projectId, projectId\)\)\s*\n\s*\.orderBy\(desc\(buildSessions\.createdAt\)\)/.test(pgStore));
  ok("the current session can never be its own baseline",
     /row\.id !== sessionId/.test(build));
  ok("a build with no rows is skipped rather than taken as an empty baseline",
     /row\.buildOutcome\?\.checkRows\?\.length \?\? 0\) > 0/.test(build));
  ok("a failed lookup is logged and never fails the build",
     /Could not read a previous build's checks to compare against/.test(build));
  ok("the regression lines lead the closing summary",
     /closingLines\.unshift\(\.\.\.formatRegressionLines\(regressionReport\)\)/.test(build));
}

console.log(failures === 0 ? "\nAll regression cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
