/**
 * Cases for the audit → repair loop. Run by `npm test`.
 *
 * WHAT THIS CLOSES. The completion audit is the strongest thing in this
 * product and it was only ever a report: on the 2026-10-19 build it said 0
 * proven, 2 unverified, and the build completed anyway. Seeing a gap and
 * shipping it is barely better than not seeing it.
 *
 * So the risk is no longer "it misses things" — it is a repair that fires on a
 * build already beyond saving, spends the user's money and leaves the app
 * worse than the one the gates had already approved. Every rule below exists
 * to make that impossible, and the cases are mostly about REFUSING to repair.
 */

import { readFileSync } from "node:fs";
import {
  MAX_REPAIRABLE,
  MAX_REPAIR_BATCHES,
  MAX_REPAIR_TOTAL,
  repairStatusLine,
  auditRepairInstruction,
  describeRepair,
  formatFilesForRepair,
  judgeRepair,
  shouldCorrectTypes,
  typesDecideOutcome,
  planAuditRepair,
  whyNoRepair,
} from "../src/verify/audit-repair.js";
import type { AcceptanceCriterion, CompletionAudit, CriterionVerdict } from "../src/db/schema.js";

let checks = 0;
let failures = 0;
function ok(name: string, condition: boolean, detail?: string): void {
  checks++;
  if (condition) console.log(`✔ ${name}`);
  // `detail` is PRINTED, not just accepted. Seven calls in this file already
  // passed one and tsc rejected every one of them, so the arity was wrong, not
  // the calls — and a detail the runner swallows is the "reason only a log can
  // see" mistake from bite 25, one level down.
  else { failures++; console.error(`✘ ${name}${detail ? `\n    ${detail}` : ""}`); }
}

const criterion = (id: string, text = `requirement ${id}`): AcceptanceCriterion =>
  ({ id, text, kind: "behaviour" });
const verdict = (
  id: string,
  status: CriterionVerdict["status"],
  note = "",
): CriterionVerdict => ({ id, status, evidence: "", note });

function audit(
  criteria: AcceptanceCriterion[],
  verdicts: CriterionVerdict[],
): CompletionAudit {
  return {
    criteria,
    verdicts,
    proven: verdicts.filter((v) => v.status === "proven").length,
    contradicted: verdicts.filter((v) => v.status === "contradicted").length,
    unverified: verdicts.filter((v) => v.status === "unverified").length,
    costUsd: 0,
  };
}

// ── What is worth one attempt ───────────────────────────────────────────────

console.log("\n— the plan —");
{
  const a = audit(
    [criterion("c1"), criterion("c2"), criterion("c3")],
    [verdict("c1", "proven"), verdict("c2", "unverified"), verdict("c3", "contradicted")],
  );
  const plan = planAuditRepair(a);
  ok("unverified and contradicted are both repaired", plan?.items.length === 2);
  ok("proven is left alone", !plan?.items.some((i) => i.criterion.id === "c1"));
  ok("the criterion's own text travels with the verdict", plan?.items[0]?.criterion.text === "requirement c2");
}

console.log("\n— refused, with a reason —");
{
  const allGood = audit([criterion("c1")], [verdict("c1", "proven")]);
  ok("nothing to do when everything is proven", planAuditRepair(allGood) === null);
  ok("and it says so", whyNoRepair(allGood).includes("every requirement was proven"));
}
{
  const many = audit(
    Array.from({ length: 10 }, (_, i) => criterion(`c${i}`)),
    Array.from({ length: 10 }, (_, i) => verdict(`c${i}`, "unverified")),
  );
  const leadScoreCriteria = Array.from({ length: 7 }, (_, i) => criterion(`LS${i + 1}`));
  const leadScoreAudit = audit(
    leadScoreCriteria,
    [
      verdict("LS1", "proven"),
      verdict("LS2", "contradicted"),
      verdict("LS3", "contradicted"),
      verdict("LS4", "contradicted"),
      verdict("LS5", "contradicted"),
      verdict("LS6", "contradicted"),
      verdict("LS7", "unverified"),
    ],
  );
  const leadScoreFirstBatch = planAuditRepair(leadScoreAudit);
  ok("the real LeadScore shape (1 proven, 6 unmet) starts a five-item repair batch",
    leadScoreFirstBatch?.items.length === 5 && leadScoreFirstBatch.remaining === 1);
  ok("the first LeadScore batch contains only the six unmet items, not the proven one",
    leadScoreFirstBatch?.items[0]?.criterion.id === "LS2" &&
    leadScoreFirstBatch?.items[4]?.criterion.id === "LS6");
  const leadScoreAfterFirstRepair = audit(
    leadScoreCriteria,
    [
      verdict("LS1", "proven"),
      verdict("LS2", "proven"),
      verdict("LS3", "proven"),
      verdict("LS4", "proven"),
      verdict("LS5", "proven"),
      verdict("LS6", "proven"),
      verdict("LS7", "unverified"),
    ],
  );
  const leadScoreSecondBatch = planAuditRepair(leadScoreAfterFirstRepair);
  ok("a re-audit after the first LeadScore batch schedules the final unmet item",
    leadScoreSecondBatch?.items.length === 1 &&
    leadScoreSecondBatch.items[0]?.criterion.id === "LS7" &&
    leadScoreSecondBatch.remaining === 0);

  const firstBatch = planAuditRepair(many);
  ok("ten unmet requirements start in a bounded batch", firstBatch?.items.length === MAX_REPAIRABLE);
  ok("the rest are retained for later batches", firstBatch?.remaining === 5);
  ok("batch selection preserves audit order", firstBatch?.items[0]?.criterion.id === "c0");
  ok("repair is bounded to three batches", MAX_REPAIR_BATCHES === 3);
  ok("total automatic-repair cap is 15 requirements", MAX_REPAIR_TOTAL === 15);
  ok("sets above five are described as batchable", whyNoRepair(many).includes("focused batches"));
  const atLimit = audit(
    Array.from({ length: MAX_REPAIR_TOTAL }, (_, i) => criterion(`c${i}`)),
    Array.from({ length: MAX_REPAIR_TOTAL }, (_, i) => verdict(`c${i}`, "unverified")),
  );
  ok("the total safety boundary is accepted", planAuditRepair(atLimit)?.remaining === 10);
  const beyond = audit(
    Array.from({ length: MAX_REPAIR_TOTAL + 1 }, (_, i) => criterion(`c${i}`)),
    Array.from({ length: MAX_REPAIR_TOTAL + 1 }, (_, i) => verdict(`c${i}`, "unverified")),
  );
  ok("beyond the cap is reported instead of broadly rewritten", planAuditRepair(beyond) === null);
  ok("the refusal explains the total limit", whyNoRepair(beyond).includes(String(MAX_REPAIR_TOTAL)));
  ok("a batch at its five-item boundary contains five requirements", planAuditRepair(audit(
    Array.from({ length: MAX_REPAIRABLE }, (_, i) => criterion(`c${i}`)),
    Array.from({ length: MAX_REPAIRABLE }, (_, i) => verdict(`c${i}`, "unverified")),
  ))?.items.length === MAX_REPAIRABLE);
}
ok("no audit is no repair", planAuditRepair(null) === null);
ok("and it says why", whyNoRepair(null).includes("no requirements"));
ok("an empty criteria list is no repair", planAuditRepair(audit([], [])) === null);
{
  // A verdict about a requirement that is not in the list is a parser bug. It
  // must not become an instruction to fix something nobody asked for.
  const orphan = audit([criterion("c1")], [verdict("c1", "proven"), verdict("ghost", "unverified")]);
  ok("a verdict with no criterion is not repairable", planAuditRepair(orphan) === null);
}

// ── The instruction ────────────────────────────────────────────────────────

console.log("\n— the instruction —");
{
  const plan = planAuditRepair(audit(
    [criterion("c1", "the list survives a page reload")],
    [verdict("c1", "unverified", "nothing writes to a server")],
  ))!;
  const text = auditRepairInstruction(plan);
  ok("the user's own words are in it", text.includes("the list survives a page reload"));
  ok("so is what the check found", text.includes("nothing writes to a server"));
  ok("it says to change nothing else", text.includes("only these"));

  // THE RULE THAT MATTERS. The fake-persistence detector exists because a
  // model asked to make a failing feature work reaches for localStorage and a
  // demo mode — which makes a broken feature LOOK fixed, and is strictly worse
  // than an honestly missing one.
  ok("faking is forbidden by name", text.includes("NEVER FAKE IT")
    && text.includes("localStorage") && text.includes("demo data"));
  ok("and it may say it could not do one", text.includes("cannot do one of them"));
  ok("complete files, in fences", text.includes("COMPLETE contents") && text.includes("```filename:"));
  ok("new files are allowed", text.includes("New files are allowed"));
}
{
  // A verdict with no note still has to produce a usable line: "contradicted"
  // and "unverified" mean different things and the fallback keeps them apart.
  const contra = auditRepairInstruction(planAuditRepair(audit(
    [criterion("c1")], [verdict("c1", "contradicted")],
  ))!);
  ok("a contradicted requirement with no note still reads", contra.includes("opposite"));
  const unver = auditRepairInstruction(planAuditRepair(audit(
    [criterion("c1")], [verdict("c1", "unverified")],
  ))!);
  ok("an unverified one says nothing covers it", unver.includes("nothing in the build covers this"));
}

// ── The files handed over ──────────────────────────────────────────────────

console.log("\n— the files —");
{
  const files = { "src/App.tsx": "const a = 1;\n", "src/lib/api.ts": "export const x = 2;\n" };
  const text = formatFilesForRepair(files);
  ok("every file is fenced with its path", text.includes("```filename:src/App.tsx") && text.includes("```filename:src/lib/api.ts"));
  ok("contents are whole", text.includes("const a = 1;") && text.includes("export const x = 2;"));
  ok("nothing is omitted when it all fits", !text.includes("not shown"));
}
{
  // THE REASON THIS IS NOT formatFilesForAudit. That one truncates a long file
  // to fit its budget, which is correct for reading and catastrophic for
  // something asked to return the file COMPLETE: shown two thirds, it returns
  // two thirds, and the rest is deleted without anyone noticing.
  const huge = { "src/Big.tsx": "x".repeat(300_000), "src/Small.tsx": "const s = 1;\n" };
  const text = formatFilesForRepair(huge);
  ok("a file too large to fit is left out whole", !text.includes("```filename:src/Big.tsx"));
  ok("no included file is truncated", !text.includes("(truncated)") && !text.includes("…"));
  ok("a small file still gets through", text.includes("```filename:src/Small.tsx"));
  ok("the omitted file is NAMED", text.includes("src/Big.tsx"));
  ok("and rewriting it from memory is forbidden", text.includes("from memory"));
}

// ── Whether to keep it ─────────────────────────────────────────────────────

console.log("\n— the judgement —");
// ── One correction pass before a revert ──────────────────────────────────────
// Measured 2026-12-05: two live builds, both `outcome=reverted-types ... fixed=0`.
// The repair wrote code, its types came back red, the loop reverted and stopped
// — without ever showing the repair what was wrong with it.
{
  const green = { typesWereGreen: true };
  ok("a repair that broke the compile gets its errors and one chance",
     shouldCorrectTypes({ ...green, typesAfter: { ok: false, issueCount: 3 } }),
     "reverting without showing the model the error is what made fixed=0 the normal outcome");
  ok("a repair that compiles is not 'corrected'",
     !shouldCorrectTypes({ ...green, typesAfter: { ok: true, issueCount: 0 } }));
  ok("red types with NO readable message are not retried blind",
     !shouldCorrectTypes({ ...green, typesAfter: { ok: false, issueCount: 0 } }),
     "a retry with nothing to show is the wasted round GateResult.reason was added for");
  ok("a gate that could not run is not treated as red",
     !shouldCorrectTypes({ ...green, typesAfter: { ok: false, unavailable: true, issueCount: 4 } }),
     "unavailable means unknown; spending a dispatch on unknown is how a build pays for nothing");
  ok("nothing is corrected when the gate returned nothing at all",
     !shouldCorrectTypes({ ...green, typesAfter: null }));
  ok("types that were ALREADY red are not this repair's to fix",
     !shouldCorrectTypes({ typesWereGreen: false, typesAfter: { ok: false, issueCount: 9 } }),
     "handing over pre-existing errors invites a repair to rewrite files it was never sent to touch");

  // The second decision: don't pay for an audit whose answer cannot matter.
  ok("a verdict settled by types skips the re-audit",
     typesDecideOutcome({ ...green, typesAfter: { ok: false, issueCount: 2 } }),
     "judgeRepair returns reverted-types whatever that audit says, and both live builds bought one");
  ok("and it is settled even when there is nothing to correct",
     typesDecideOutcome({ ...green, typesAfter: { ok: false, issueCount: 0 } }) &&
     !shouldCorrectTypes({ ...green, typesAfter: { ok: false, issueCount: 0 } }),
     "the two rules are deliberately not the same predicate");
  ok("a green repair still gets its re-audit",
     !typesDecideOutcome({ ...green, typesAfter: { ok: true, issueCount: 0 } }),
     "that audit is the only thing that can say the repair actually fixed anything");
  ok("an unavailable gate does not settle anything",
     !typesDecideOutcome({ ...green, typesAfter: { ok: false, unavailable: true, issueCount: 1 } }));
}

ok("a clean repair is kept", judgeRepair({
  typesWereGreen: true, typesAreGreen: true, provenBefore: 1, provenAfter: 3,
}) === "kept");
ok("breaking the compile reverts it", judgeRepair({
  typesWereGreen: true, typesAreGreen: false, provenBefore: 1, provenAfter: 3,
}) === "reverted-types");
ok("un-proving something that worked reverts it", judgeRepair({
  typesWereGreen: true, typesAreGreen: true, provenBefore: 3, provenAfter: 2,
}) === "reverted-worse");

// A repair that did not work is disappointing, not harmful — and the re-audit
// is a model's reading, so "no improvement" is far too noisy a signal to
// revert on. Only a REGRESSION is grounds.
ok("a repair that changed nothing is still kept", judgeRepair({
  typesWereGreen: true, typesAreGreen: true, provenBefore: 2, provenAfter: 2,
}) === "kept");

// A project that did not compile BEFORE the repair cannot have been broken by
// it. Reverting there would throw away the only attempt at a fix.
ok("types already red is not the repair's fault", judgeRepair({
  typesWereGreen: false, typesAreGreen: false, provenBefore: 0, provenAfter: 1,
}) === "kept");
ok("a type check that could not run does not revert", judgeRepair({
  typesWereGreen: true, typesAreGreen: null, provenBefore: 1, provenAfter: 2,
}) === "kept");
ok("a regression outranks a passing compile", judgeRepair({
  typesWereGreen: true, typesAreGreen: false, provenBefore: 5, provenAfter: 1,
}) === "reverted-types");

// ── What the user is told ──────────────────────────────────────────────────

console.log("\n— the sentence the user reads —");
{
  ok("everything fixed says so plainly", describeRepair("kept", 2, 0).includes("everything you asked for is in"));
  ok("a partial fix counts both halves", describeRepair("kept", 1, 2).includes("1 of the missing")
    && describeRepair("kept", 1, 2).includes("2 still"));
  ok("singular reads correctly", describeRepair("kept", 1, 1).includes("1 still is not there"));
  ok("a fix that did not take is admitted", describeRepair("kept", 0, 2).includes("did not take"));
  ok("a reverted-for-types repair says the project stopped compiling", describeRepair("reverted-types", 0, 1).includes("compiling"));
  ok("a reverted-for-regression repair says it broke something working", describeRepair("reverted-worse", 0, 1).includes("broke something"));
  ok("nothing usable is said out loud", describeRepair("no-files", 0, 1).includes("nothing usable"));
  ok("not-attempted says nothing at all", describeRepair("not-attempted", 0, 0) === "");

  // Every branch is in the user's words, not the audit's vocabulary.
  for (const outcome of ["kept", "reverted-types", "reverted-worse", "no-files"] as const) {
    const line = describeRepair(outcome, 0, 1);
    ok(`${outcome} avoids the word "unverified"`, !line.includes("unverified") && !line.includes("criterion"));
  }
}

console.log("\n— the durable status line —");
{
  const line = (outcome: Parameters<typeof repairStatusLine>[0]["outcome"], fixed: number, remaining: number): string =>
    repairStatusLine({ outcome, attempted: 3, fixed, remaining });
  ok("it says how many were missing", line("kept", 3, 0).includes("3 part(s)"));
  ok("all fixed reads as finished", line("kept", 3, 0).includes("went back and finished them"));
  ok("a partial fix gives both numbers", line("kept", 1, 2).includes("finished 1") && line("kept", 1, 2).includes("2 are still missing"));
  ok("singular reads correctly", line("kept", 2, 1).includes("1 is still missing"));
  // The case that silence would misreport: money spent, nothing achieved.
  ok("a fix that did nothing still says it was attempted", line("kept", 0, 3).includes("did not work"));
  ok("a revert says the app is as described above", line("reverted-types", 0, 3).includes("as described above"));
  ok("a regression revert says so too", line("reverted-worse", 0, 3).includes("broke something that was working"));
  ok("nothing usable is said", line("no-files", 0, 3).includes("nothing usable"));
  ok("not-attempted is still reported, not hidden", line("not-attempted", 0, 3).includes("did not attempt"));
  ok("every line is a bullet for the status block", ["kept", "reverted-types", "reverted-worse", "no-files", "not-attempted"]
    .every((o) => line(o as Parameters<typeof repairStatusLine>[0]["outcome"], 0, 3).startsWith("• ")));
}

// ── How it is wired into the build ─────────────────────────────────────────

console.log("\n— the wiring —");
{
  const build = readFileSync(new URL("../src/build/run-fast-build.ts", import.meta.url), "utf8");

  ok("the repair runs AFTER the audit it acts on",
    build.indexOf("formatAuditForUser(completionAudit)") < build.indexOf("planAuditRepair(completionAudit)"));
  ok("it needs a live, known sandbox state", build.includes("const canRepair = hasSandbox(projectId) && !sandboxWriteFailed;"));
  ok("and it respects the cost ceiling", build.includes("cumulativeCostUsd < MAX_BUILD_COST_USD"));
  ok("a skipped repair is logged with its reason", build.includes("skipped=${whyNoRepair(completionAudit)}"));

  // The repair is the one loop that lands after the gates, so the gates have
  // to be re-validated against what it wrote. A single freshness pass ahead of
  // it would have left a page verdict obtained before the repair existed.
  ok("the freshness pass is a function, so it can run twice", build.includes("const revalidateStaleGates = async ()"));
  // Where it always did: straight after its own definition. The repair guard
  // (2026-12-23) may run first, and only that — it must see the files before
  // the verdicts are re-measured, never after.
  ok("it runs once where it always did", /\};\n    (?:await guardVerifiedGates\(\);\n    )?await revalidateStaleGates\(\);/.test(build));
  ok("and again after the repair", build.lastIndexOf("await revalidateStaleGates();") > build.indexOf("planAuditRepair(completionAudit)"));

  // A revert restores the old bytes but the stream already says a write
  // landed, so both branches must report one.
  ok("a kept repair reports its writes", build.includes('recorder.record({ type: "repair/applied", kind: "completion-audit" })'));
  ok("a revert is recorded as its own event", build.includes('kind: "completion-audit-reverted"'));
  ok("the repaired audit replaces the stored one", build.includes("completionAudit = after;"));
  ok("the re-audit reuses the SAME criteria", build.includes("criteria: before.criteria"));
  ok("stale gate verdicts are labelled to the re-audit", build.includes("(STALE — a repair landed after it)"));
  ok("template-owned files are still refused", build.includes("!isTemplateOwnedFile(file.path)"));
  ok("a failed dispatch does not fail the build", build.includes("Completion-audit repair batch failed"));
  ok("tools are off — this is one shot at a file set", build.includes("enableTools: false"));
  ok("the outcome is logged with its numbers", build.includes("[build] audit repair complete session="));

  ok("reverting new files deletes them from the E2B project before restoring the snapshot",
    build.includes("await deleteProjectFileFromSandbox(projectId, path)"));
  ok("the rollback helper restores memory and sandbox files together",
    build.includes("const restoreRepairSnapshot = async"));
  ok("a failed sandbox write restores the in-memory snapshot even if sandbox state is uncertain",
    build.includes("await restoreRepairSnapshot(snapshot, written, true)"));
  ok("the batch loop has a hard three-pass ceiling",
    build.includes("repairBatches < MAX_REPAIR_BATCHES"));
  ok("repair stops when an independent re-audit sees no progress",
    build.includes("stopping=no-measurable-progress"));
  ok("repair writes use the fail-closed sandbox apply helper", build.includes("const applyRepairWriteToSandbox = async"));
  ok("a failed apply is logged with its affected paths", build.includes("Repair files could not be fully applied to the live sandbox"));
  ok("a failed apply marks page, type and test evidence unavailable", build.includes('gate, status: "unavailable"'));
  ok("the preview stops verification instead of checking a partial tree", build.includes("Skipping post-preview verification because repair files were not fully applied"));
  ok("stale checks are blocked while the sandbox state is uncertain", build.includes("hasSandbox(projectId) && !sandboxWriteFailed"));
  ok("a successful full refresh re-opens freshness checks", build.includes("noteSuccessfulSandboxRefresh();"));

  // In the record as well as the log. A loop that spent money and achieved
  // nothing has to be visible later — an unchanged audit alone would read as
  // if no repair had ever run.
  ok("the repair is stored in build_outcome", build.includes("...(auditRepair ? { auditRepair } : {})"));
  ok("with how many it attempted", build.includes("attempted: repairAttempted"));
  const schema = readFileSync(new URL("../src/db/schema.ts", import.meta.url), "utf8");
  ok("the field is declared optional, so absent means never attempted", schema.includes("auditRepair?: {"));
  ok("and it records the cost", /auditRepair\?: \{[^}]*costUsd: number/s.test(schema));
  ok("the closing status block carries it too", build.includes("closingLines.push(repairStatusLine(auditRepair))"));
}

console.log(`\n${checks} audit-repair checks, ${failures} failed`);
if (failures > 0) process.exit(1);
