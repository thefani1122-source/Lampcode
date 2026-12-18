/**
 * The card a user reads to see that the build checked itself.
 *
 * Most of these tests are about what it must NOT say. A card is only worth
 * showing if a tick means something was proven, so the first test here is the
 * one that matters: a gate that never ran must never round up to a pass.
 */

import { buildChecksCard, type ChecksInput } from "../src/verify/checks-card.js";
import type { NoCriteriaReason } from "../src/verify/completion-audit.js";
import { readFileSync } from "node:fs";

let failures = 0;
let checks = 0;
function ok(name: string, pass: boolean, detail?: string): void {
  checks++;
  if (pass) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}
function eq(name: string, got: unknown, want: unknown): void {
  ok(name, JSON.stringify(got) === JSON.stringify(want),
    `got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}

const base: ChecksInput = { checkPage: "pass", checkTypes: "pass", checkTests: "none" };
const row = (input: ChecksInput, id: string) =>
  buildChecksCard(input).rows.find((r) => r.id === id);

// ── the honesty rule ────────────────────────────────────────────────────────

eq("a gate that never ran is skipped, not passed",
  row({ ...base, checkPage: "never" }, "opens")?.status, "skip");

eq("a gate that could not run is also skipped",
  row({ ...base, checkPage: "unavailable" }, "opens")?.status, "skip");

eq("a failing gate says so", row({ ...base, checkTypes: "fail" }, "compiles")?.status, "fail");

ok("no row ever claims a pass it was not given",
  buildChecksCard({ checkPage: "never", checkTypes: "never", checkTests: "never" })
    .rows.every((r) => r.status !== "pass"));

// ── rows that should not exist ──────────────────────────────────────────────

eq("a build with no tests gets no test row", row(base, "tests"), undefined);
eq("a build that was never type-checked still gets the row, as a skip",
  row({ ...base, checkTypes: "never" }, "compiles")?.status, "skip");
eq("a frontend-only build gets no database row", row(base, "data"), undefined);

eq("tests that ran get a row",
  row({ ...base, checkTests: "pass" }, "tests")?.status, "pass");

eq("an exhausted agent gets an explicit incomplete-work warning",
  row({ ...base, turnsExhausted: true }, "completion")?.status, "warn");
eq("the warning explains why the build is partial",
  row({ ...base, turnsExhausted: true }, "completion")?.detail,
  "the agent reached its work-turn limit before it could finish");
eq("a build that did not exhaust its turns gets no extra warning",
  row(base, "completion"), undefined);
eq("a build stopped by its spend ceiling gets an incomplete-work warning",
  row({ ...base, budgetExhausted: true }, "completion")?.status, "warn");
eq("the budget warning explains that work remains",
  row({ ...base, budgetExhausted: true }, "completion")?.detail,
  "the build budget was reached while the agent still had work to do");
eq("a completed response is not flagged just because it used the remaining budget",
  row({ ...base, budgetExhausted: false }, "completion"), undefined);

// ── the database row ────────────────────────────────────────────────────────

eq("a created schema reads as saved data",
  row({ ...base, schemaApply: { ran: true, ok: true } }, "data")?.status, "pass");

eq("no connected Supabase is a skip, not a failure",
  row({ ...base, schemaApply: { ran: false, ok: false, error: "no Supabase connected" } }, "data")?.status,
  "skip");

eq("a schema that would not apply is a failure",
  row({ ...base, schemaApply: { ran: true, ok: false, error: "syntax error" } }, "data")?.status,
  "fail");

ok("the failure does not leak the database's own error text",
  !(row({ ...base, schemaApply: { ran: true, ok: false, error: "relation already exists" } }, "data")
    ?.detail ?? "").includes("relation"));

// ── controls ────────────────────────────────────────────────────────────────

const noGaps = { deadHandlers: 0, bareButtons: 0, formsNoSubmit: 0, deadLinks: 0, missingEndpoints: 0 };

eq("every control wired is a pass",
  row({ ...base, wiring: noGaps }, "controls")?.status, "pass");

{
  const r = row({ ...base, wiring: { ...noGaps, bareButtons: 2 } }, "controls");
  eq("hollow controls warn rather than fail", r?.status, "warn");
  ok("and the count is named", (r?.detail ?? "").startsWith("2 controls"), r?.detail);
}

eq("one hollow control is not pluralised",
  row({ ...base, wiring: { ...noGaps, deadLinks: 1 } }, "controls")?.detail,
  "1 control does nothing yet");

{
  // orphan endpoints and placeholder text are reported elsewhere on purpose:
  // their fix is a product decision, so they must not mark a sound build.
  const tally = { ...noGaps, orphanEndpoints: 3, placeholders: 5, hardcodedDevHosts: 0, total: 8 };
  eq("report-only findings do not mark a build as hollow",
    row({ ...base, wiring: tally }, "controls")?.status, "pass");
}

// ── what the build could not prove ──────────────────────────────────────────

{
  const audit = {
    criteria: [
      { id: "R1", text: "I can add a task", kind: "behaviour" as const },
      { id: "R2", text: "I can export to CSV", kind: "behaviour" as const },
      { id: "R3", text: "Tasks survive a refresh", kind: "data" as const },
    ],
    verdicts: [
      { id: "R1", status: "proven" as const, evidence: "src/App.tsx", note: "" },
      { id: "R2", status: "unverified" as const, evidence: "", note: "nothing exports anything" },
      { id: "R3", status: "contradicted" as const, evidence: "", note: "state is in memory only" },
    ],
  };
  const card = buildChecksCard({ ...base, audit });
  eq("anything not proven is listed in the user's own words",
    card.missing.map((m) => m.text),
    ["I can export to CSV", "Tasks survive a refresh"]);
  ok("with the reason attached", card.missing[0]?.note === "nothing exports anything");
  eq("a proven requirement is not listed", card.missing.find((m) => m.text.includes("add a task")), undefined);
}

eq("no audit means nothing is claimed missing", buildChecksCard(base).missing, []);

// ── repairs: the part that shows the product watching its own work ──────────

{
  const card = buildChecksCard({ ...base, wiringRepaired: 2, auditRepaired: 1 });
  eq("both kinds of repair are reported", card.repairs.length, 2);
  ok("the wiring repair reads as a fix, not a metric",
    card.repairs[0]?.includes("fixed them") === true, card.repairs[0]);
  ok("a single missing feature is phrased singular",
    card.repairs[1]?.includes("1 thing you asked for that was missing") === true, card.repairs[1]);
}

eq("a build that needed no repair reports none", buildChecksCard(base).repairs, []);

const journeyBase = {
  required: true,
  ran: true,
  passed: true,
  stepsRun: 7,
  stepsExpected: 7,
};
eq("a completed core journey earns a pass row",
  row({ ...base, journey: journeyBase }, "journey")?.status, "pass");
eq("the journey row reports real browser evidence",
  row({ ...base, journey: journeyBase }, "journey")?.detail, "7 steps completed in the browser");
eq("a failed browser journey cannot show a pass",
  row({ ...base, journey: { ...journeyBase, passed: false, stepsRun: 3, reason: "step 4 failed: submit did nothing" } }, "journey")?.status,
  "fail");
eq("a journey that could not run remains visibly unverified",
  row({ ...base, journey: { ...journeyBase, ran: false, passed: false, stepsRun: 0, reason: "sandbox unavailable" } }, "journey")?.status,
  "warn");
eq("products that do not require a journey get no journey row",
  row(base, "journey"), undefined);

{
  const build = readFileSync(new URL("../src/build/run-fast-build.ts", import.meta.url), "utf8");
  ok("an executed failing test suite prevents a success build status",
    build.includes('const testsFailed = outcome.checkTests === "fail";') &&
    /gatesFailed \|\| testsFailed \|\| pageUnverified/.test(build));

  // ── the no-audit status rule ──────────────────────────────────────────────
  //
  // Seven of the eight reasons mean the build was not audited and nobody knows
  // what was asked, which is a gap and must keep the status off `success`.
  // `none-stated` is the extractor's positive statement that there was nothing
  // to check, so it stops counting as a gap. Asserted against the source
  // because the rule lives in one expression that nothing else can reach, and
  // the behaviour it guards is the difference between an honest status and an
  // optimistic one.
  ok("only none-stated is exempted from the audit-gap rule",
    /auditNoneStated\s*=\s*\n?\s*completionAudit === null && auditUnavailableRecord\?\.reason === "none-stated"/.test(build));

  // The third clause used to be `/planningUnverified \|\| auditIncomplete/`, which
  // pinned `auditIncomplete`'s NEIGHBOUR in the expression rather than the
  // property. It went red on 2026-12-09 when the planning pass was deleted — a
  // change that left this rule exactly as it was. What has to hold is that
  // `auditIncomplete` is a term of `buildIncomplete`, wherever it sits in it,
  // and that both sites which decide the user-visible status read it.
  const incompleteExprs = [...build.matchAll(/buildIncomplete\s*=\s*([\s\S]*?);/g)]
    .map((m) => m[1] ?? "");
  ok("the audit gap still forces a non-success status for every other reason",
    /const auditUnavailable = shouldAudit\(\) && completionAudit === null && !auditNoneStated;/.test(build) &&
    /auditIncomplete = auditUnavailable \|\| auditUnresolvedCount > 0/.test(build) &&
    incompleteExprs.length > 0 &&
    incompleteExprs.every((e) => e.includes("auditIncomplete")));

  // And the SECOND site — the "this build is NOT finished" preamble the user
  // reads — carries the same term. Two sites decided this independently once
  // before (bite 24's cancelled-tool emits) and stayed wrong together.
  const notFinished = build.indexOf('closingLines.push("Before anything else — this build is NOT finished:")');
  ok("the user-facing not-finished preamble is gated on the same audit term",
    notFinished > 0 && build.slice(Math.max(0, notFinished - 600), notFinished).includes("auditIncomplete"));

  // The reason has to be WRITTEN, not just computed — the whole finding behind
  // this change was three rows that had no audit and no account of why.
  ok("the reason is persisted onto the outcome whenever there is no audit",
    /\{ auditUnavailable: auditUnavailableRecord \}/.test(build) &&
    /auditUnavailableRecord\?\.reason === "none-stated"/.test(build));

  ok("the reason is handed to the checks card",
    /auditUnavailable: outcome\.auditUnavailable \?\? null,/.test(build));

  // The extractor's own structured verdict must be what is recorded. A
  // re-derivation from shouldAudit() alone would lose the seven-way split.
  ok("the recorded reason comes from the extraction result, not re-guessed",
    /reason: extracted\.noCriteria \?\? \(shouldAudit\(\) \? "wrong-shape" : "audit-disabled"\)/.test(build));

  // Both no-criteria paths outside extractCriteria carry a reason too, or they
  // would be the one route that reaches the record with nothing to say.
  ok("the belt-and-braces catch and the kill switch both carry a reason",
    /noCriteria: "dispatch-failed" as const/.test(build) &&
    /noCriteria: "audit-disabled" as const/.test(build));
}

// ── the requirements row: why there is no audit ──────────────────────────────
//
// `audit: null` leaves `missing` empty, and an empty "what you asked for that
// is not there" list reads as "everything you asked for is there" — the
// strongest claim the card makes, made by an audit that never ran. These cases
// pin that a card with no audit says so, and says which of the eight reasons it
// was.

const noAudit = (reason: NoCriteriaReason, detail?: string): ChecksInput => ({
  ...base,
  audit: null,
  auditUnavailable: {
    reason,
    ...(detail === undefined ? {} : { detail }),
    costUsd: 0,
  },
});

/** The eight members, written out. A `satisfies` on a plain array rather than a
 *  loop over the type, because TypeScript cannot enumerate a union at runtime —
 *  so if a ninth reason is added, the assertion below is what fails and sends
 *  someone here to add its case. */
const ALL_REASONS = [
  "none-stated", "empty-response", "not-json", "malformed-json", "wrong-shape",
  "all-entries-invalid", "dispatch-failed", "audit-disabled",
] as const satisfies readonly NoCriteriaReason[];

ok("a build with no audit and no reason recorded stays silent, as old rows do",
  row({ ...base, audit: null }, "requirements") === undefined);

eq("a prompt that stated nothing checkable is a skip, not a warning",
  row(noAudit("none-stated"), "requirements")?.status, "skip");

// Every other reason is a warning. A check that did not happen must make the
// reader uneasy; that is the whole purpose of the row.
for (const reason of ALL_REASONS.filter((r) => r !== "none-stated")) {
  eq(`${reason} warns rather than passing quietly`,
    row(noAudit(reason), "requirements")?.status, "warn");
}

ok("no reason ever produces a pass on the requirements row",
  ALL_REASONS.every((r) => row(noAudit(r), "requirements")?.status !== "pass"));

ok("a cut-off extraction says it was cut off, not that it answered badly",
  (row(noAudit("malformed-json"), "requirements")?.detail ?? "").includes("cut off"));

ok("a failed dispatch includes the provider's own message",
  (row(noAudit("dispatch-failed", "429 rate limited"), "requirements")?.detail ?? "")
    .includes("429 rate limited"));

ok("a failed dispatch with no message still reads as a sentence",
  !(row(noAudit("dispatch-failed"), "requirements")?.detail ?? "").includes("undefined"));

ok("the switched-off case says it is switched off, not that something broke",
  (row(noAudit("audit-disabled"), "requirements")?.detail ?? "").includes("switched off"));

// The row is for the no-audit case only. When there IS an audit the unproven
// requirements are already reported through `missing`, and a second row would
// double up on them.
{
  const withAudit: ChecksInput = {
    ...base,
    audit: {
      criteria: [{ id: "R1", text: "Notes persist", kind: "data" }],
      verdicts: [{ id: "R1", status: "unverified", evidence: "", note: "nothing covers it" }],
    },
    auditUnavailable: { reason: "none-stated", costUsd: 0 },
  };
  ok("an audit that ran suppresses the row even if a reason is also present",
    row(withAudit, "requirements") === undefined);
  ok("and its unproven requirements still reach the user through missing",
    buildChecksCard(withAudit).missing.length === 1);
}

// Every reason must produce a detail a person can read. An unhandled member
// would fall out of the switch as undefined and ship an empty row.
ok("every reason produces a non-empty, human detail",
  ALL_REASONS.every((r) => {
    const d = row(noAudit(r), "requirements")?.detail ?? "";
    return d.length > 20 && !d.includes("undefined");
  }));

console.log(`\n${checks} checks-card checks, ${failures} failed`);
if (failures > 0) process.exit(1);
