/**
 * When the model says it is finished and a gate it ran itself says otherwise.
 *
 * The measurement behind this module: across the eight builds from 2026-11-29
 * to 2026-12-06 not one hit `AGENTIC_MAX_TURNS` or `MAX_BUILD_COST_USD`, while
 * spending 42-94% of the $3.00 ceiling, and `checkPage` reads `"fail"` on
 * twelve of the fourteen rows since 2026-11-10. The only thing ending those
 * builds is `break; // model is done`.
 *
 * So the nudge exists. What this file is really for is the OTHER half: every
 * reason NOT to nudge. A nudge costs a paid round of the owner's money, and
 * worse, a wrong one is a wrong instruction — "go fix your page" to a dead-code
 * report, "go type-check" to a Python build. Each of those exemptions is one
 * line of code and would be silently lost in a refactor, so each has a case,
 * and each case is written so that REMOVING the exemption turns it red.
 *
 * The bound matters as much as the trigger. `nudgedForUnfinishedGates` is what
 * stops a build arguing with itself to the cost ceiling; without it this change
 * would convert "model done at $1.26" into "budget exhausted at $3.00" and buy
 * nothing, because `budgetExhausted` is already one of `buildIncomplete`'s
 * terms. The flag is therefore asserted from the dispatcher's source, not
 * assumed.
 */
import { readFileSync } from "node:fs";
import {
  unfinishedGates,
  gateNudgeMessage,
  MAX_GATE_NUDGES,
  NUDGE_FAILURE_CHARS,
  type GateSnapshot,
  type UnfinishedGate,
} from "../src/agents/unfinished-gates.js";
import type { PageFailureSummary } from "../src/verify/page-failure.js";

let failures = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

/** Bite 27: a comment can satisfy OR break a source assertion, and both
 *  happened on 2026-12-07. Every source guard below matches stripped text. */
const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

const dispatcherRaw = readFileSync(
  new URL("../src/agents/dispatcher.ts", import.meta.url),
  "utf8",
);
const dispatcher = stripComments(dispatcherRaw);
const sharedRaw = readFileSync(
  new URL("../src/agents/tools/shared.ts", import.meta.url),
  "utf8",
);
const moduleRaw = readFileSync(
  new URL("../src/agents/unfinished-gates.ts", import.meta.url),
  "utf8",
);

// The meta-assertion the stripping itself owes. Without it the guards below go
// quiet the day the regex breaks, which is the failure mode bite 27 records.
ok(
  "comment stripping actually removes comments",
  !stripComments("/* nudgedForUnfinishedGates */").includes("nudgedForUnfinishedGates") &&
    !stripComments("  // nudgedForUnfinishedGates").includes("nudgedForUnfinishedGates") &&
    stripComments("let nudgedForUnfinishedGates = false;").includes("nudgedForUnfinishedGates"),
);

// ── what counts as an objection ──────────────────────────────────────────────

const APPLIES = { pageApplies: true, wrote: true };
const gates = (s: GateSnapshot, o = APPLIES): UnfinishedGate[] => unfinishedGates(s, o);
const names = (s: GateSnapshot, o = APPLIES): string =>
  gates(s, o)
    .map((g) => `${g.gate}:${g.state}`)
    .sort()
    .join(",");

ok("a failing page gate is an objection", names({ checkPage: "fail" }) === "page:failing");

// `checkPage: "pass"` on the next two is not padding: leaving it out makes the
// page gate never-run, which is an objection in its own right — as the first
// version of these two cases discovered.
ok(
  "a failing type gate is an objection",
  names({ checkPage: "pass", checkTypes: "fail" }) === "types:failing",
);
ok(
  "a failing test gate is an objection",
  names({ checkPage: "pass", checkTests: "fail" }) === "tests:failing",
);

ok(
  "all three failing are all three reported",
  names({ checkPage: "fail", checkTypes: "fail", checkTests: "fail" }) ===
    "page:failing,tests:failing,types:failing",
);

ok(
  "a passing gate is not an objection",
  names({ checkPage: "pass", checkTypes: "pass", checkTests: "pass" }) === "",
);

// ── the exemptions, one case each ────────────────────────────────────────────

// Bite 23's third state. An analysis task has no page; telling it to go fix one
// is money spent on a wrong instruction.
ok(
  "a page gate that does not apply is never an objection",
  names({ checkPage: "not-applicable" }) === "",
);

// Unknown is not none — but unknown here is also not the model's fault. The
// gate could not run at all, and build.ts still records it as unverified.
ok(
  "a gate that could not run is not an objection on any of the three",
  names({ checkPage: "unavailable", checkTypes: "unavailable", checkTests: "unavailable" }) === "",
);

// `"none"` is its own verdict: a build nobody asked for tests on has not
// skipped anything.
ok(
  "a test gate reading none is not an objection",
  names({ checkPage: "pass", checkTests: "none" }) === "",
);

// build.ts's `revalidateStaleGates` re-runs a stale verdict server-side at no
// model cost. Paying a round to re-check what the server is about to re-check
// for free is the one thing this module must not do.
ok(
  "a stale PASS is left to the free server-side revalidation",
  names({
    checkPage: "pass",
    writesAfterCheckPage: 3,
    checkTypes: "pass",
    writesAfterCheckTypes: 2,
    checkTests: "pass",
    writesAfterCheckTests: 1,
  }) === "",
);

// A stale FAIL is different: revalidation only MEASURES. Nobody but the model
// can fix it, so it stays an objection whatever the write counter says.
ok(
  "a stale FAIL is still an objection, because revalidation cannot fix it",
  names({ checkPage: "fail", writesAfterCheckPage: 5 }) === "page:failing",
);

// ── never-run: the hole nothing else fills, and its guard ────────────────────

// `revalidateStaleGates` only re-runs a gate whose staleness counter is above
// zero, and staleness requires a prior verdict. A gate never called is covered
// nowhere else.
ok(
  "a page gate that was never run is an objection while it applies",
  names({}) === "page:never",
);

// The loophole closer. `pageGateApplies` is the only thing standing between
// this nudge and a dead-code report being told to go fix its page.
ok(
  "a page gate that was never run is NOT an objection when it does not apply",
  names({}, { pageApplies: false, wrote: true }) === "",
);

// Deliberately no `never` case for types or tests: there is no applicability
// check for either, and the Python path is real (bite 5). If someone adds one
// without an applicability guard, this goes red.
ok(
  "types and tests get no never-run objection, for want of an applicability check",
  names({ checkPage: "not-applicable" }) === "" &&
    names({ checkPage: "pass" }) === "",
);

// A query or research turn runs no gates and writes nothing. It must never be
// told to go fix one.
ok(
  "a turn that wrote nothing is never nudged, whatever the gates say",
  names({ checkPage: "fail", checkTypes: "fail", checkTests: "fail" }, {
    pageApplies: true,
    wrote: false,
  }) === "",
);

// ── the message ──────────────────────────────────────────────────────────────

const failure: PageFailureSummary = {
  routes: [{ route: "/", kinds: ["blank"], reasons: ["the root route rendered an empty body"] }],
  routesOmitted: 0,
  kindCounts: { blank: 1 },
  failingRoutes: 1,
  routesChecked: 1,
};

ok("no objections means no message", gateNudgeMessage([]) === null);

const pageMsg = gateNudgeMessage([{ gate: "page", state: "failing" }], failure);
ok("a message is produced for a failing page gate", typeof pageMsg === "string" && pageMsg.length > 0);
// Names the gate in the words the USER sees on the receipt, not as a tool
// name. It used to assert `includes("check_page")`; the gate tools were deleted
// on 2026-12-09 (the note in `tools.ts`) and naming one would be an instruction
// the model cannot follow, which is worse than no nudge — it spends a round and
// teaches nothing.
ok("the message names the gate that failed", /page check/i.test(pageMsg ?? ""));
ok(
  "and does not tell the model to call a tool that no longer exists",
  !/check_page|check_types|run_tests/.test(pageMsg ?? ""),
  pageMsg ?? "(no message)",
);
ok("the message says the gate FAILED", (pageMsg ?? "").includes("FAILED"));

// The specifics are the whole point: "your page gate failed" is a scold, the
// route and the reason are something to act on.
ok(
  "a failing page gate carries the real failure detail, not just the verdict",
  (pageMsg ?? "").includes("blank"),
  pageMsg ?? "(no message)",
);

const neverMsg = gateNudgeMessage([{ gate: "page", state: "never" }], failure);
ok(
  "a never-run page gate says so rather than claiming a failure",
  /never ran/.test(neverMsg ?? "") && !(neverMsg ?? "").includes("FAILED"),
);

// A `pageFailure` left over from an earlier sweep must not be presented beside
// a gate that never ran — that would be a stale reading shown as current, the
// same mistake `carriedFindings` avoids in the message recorder.
ok(
  "detail is withheld when the page gate never ran",
  !(neverMsg ?? "").includes("blank"),
  neverMsg ?? "(no message)",
);

const huge: PageFailureSummary = {
  ...failure,
  routes: [{ route: "/", kinds: ["blank"], reasons: ["x".repeat(50_000)] }],
};
const hugeMsg = gateNudgeMessage([{ gate: "page", state: "failing" }], huge) ?? "";
// Self-calibrating against the message's own fixed text, so it measures the CAP
// and not the wording. The old version was `< NUDGE_FAILURE_CHARS + 600`, and
// 600 was the boilerplate as it stood that day — it went red on 2026-12-09 for
// a wording change that left the cap exactly where it was. The property is that
// a 50,000-character reason adds no more than the cap to the message, however
// long the surrounding instructions happen to be.
const baselineMsg = gateNudgeMessage([{ gate: "page", state: "failing" }]) ?? "";
ok(
  "the detail is capped, so one broken route cannot flood the next prompt",
  hugeMsg.length - baselineMsg.length <= NUDGE_FAILURE_CHARS + 200,
  `message ${hugeMsg.length} vs baseline ${baselineMsg.length}, cap ${NUDGE_FAILURE_CHARS}`,
);

// A gate that failed with no summary recorded still produces a usable message.
ok(
  "a failing gate with no detail recorded still yields a message",
  /type check/i.test(gateNudgeMessage([{ gate: "types", state: "failing" }]) ?? ""),
);
// Every gate has to be nameable. A `Record` keyed on the gate union means a new
// gate cannot be added without a label, but an EMPTY label would still compile
// and would read to the model as "- : FAILED".
for (const gate of ["page", "types", "tests"] as const) {
  const msg = gateNudgeMessage([{ gate, state: "failing" }]) ?? "";
  ok(`the ${gate} gate has a label in the message`, /^- \S.*: FAILED\.$/m.test(msg), msg);
}

// The model must be able to push back. A nudge that only accepts obedience
// turns a wrong gate into an unfixable loop, and a model is sometimes right.
ok(
  "the message leaves the model a way to disagree",
  (pageMsg ?? "").includes("do not simply") || (pageMsg ?? "").includes("say why"),
);

// ── the last nudge must ask for a DURABLE record, not only for prose ───────
// Investigated 2026-12-11, from the owner's question about why the model never
// uses the notes mechanism. `note_finding` is well described and is named twice
// in the system prompt, and on build fc514b16 it was called ZERO times — while
// the model diagnosed the cause of its own failing gate and said so out loud.
// Nothing ever asked for a note at a moment that mattered, and the one place
// that asked for exactly a note's CONTENT sent it to the chat report instead:
// "write it into your report in plain words". A report is shown once and then
// gone, so the engineering record kept writing `no-findings` / root_cause
// unknown on builds where the cause was known.
{
  const last = gateNudgeMessage([{ gate: "page", state: "failing" }], failure, MAX_GATE_NUDGES) ?? "";
  ok("the final nudge asks for a note_finding by name", last.includes("note_finding"));
  ok(
    "and tells the model which tag a later build searches for",
    last.includes("root-cause"),
  );
  ok(
    "and says why the note outlives the report",
    /engineering record/.test(last) && /search_engineering_decisions/.test(last),
  );
  // Both, not either: the note is for the next build, the report is for the
  // person reading this one. Dropping the report would take the honesty the
  // owner values about this model away from the only reader who acts on it now.
  ok("the report is still asked for as well", /in your report/.test(last));
  ok(
    "fixing the cause is still the first thing offered",
    last.indexOf("you can still fix the cause") < last.indexOf("note_finding"),
  );

  // The opposite direction, and the one that would be cheap to break: an
  // earlier nudge must NOT ask for a note. A build that can still fix its gate
  // should spend its round fixing it, not writing about it.
  const first = gateNudgeMessage([{ gate: "page", state: "failing" }], failure, 1) ?? "";
  ok("the first nudge does not ask for a note", !first.includes("note_finding"));
  ok("it asks for the fix instead", /Fix the cause/.test(first));
}

// ── the bound, read from the dispatcher ──────────────────────────────────────

// These three used to name `nudgedForUnfinishedGates`, the boolean the bound
// was once carried by. It became a COUNT on 2026-12-08, when a second nudge was
// added that asks for a written reason rather than another attempt — so the
// cases went red on a change that kept every property they existed to protect.
// Fourth time this month a case pinned HOW rather than WHAT. Rewritten to the
// property: the bound is a small finite number, it advances before the loop
// goes round again, and the round cap still applies.
ok(
  "the nudge count is bounded by a small finite constant",
  (() => {
    const declared = /MAX_GATE_NUDGES = (\d+);/.exec(moduleRaw)?.[1];
    if (declared === undefined) return false;
    const n = Number(declared);
    // Upper bound: an unbounded nudge spends the cost ceiling on a build nobody
    // can fix and ends just as unverified (CLAUDE.md bite 28). Lower bound: one
    // nudge can be answered by repeating that the work is complete.
    return n >= 2 && n <= 3;
  })(),
);

ok(
  "the dispatcher counts them from zero rather than tracking a single flag",
  /let gateNudges = 0;/.test(dispatcher),
);

ok(
  "the count advances before the loop continues, so the nudge cannot repeat for ever",
  /gateNudges \+= 1;[\s\S]{0,900}?continue;/.test(dispatcher),
);

ok(
  "the nudge is also bounded by the round cap",
  /round < maxRounds && gateNudges < MAX_GATE_NUDGES/.test(dispatcher),
);

// The last nudge must differ from the first, or the bound just means the model
// is asked the same thing twice and then allowed to finish regardless.
//
// Written as the PROPERTY, not as the call's shape. The first version matched
// `gateNudgeMessage(objections, gateResults.pageFailure, gateNudges + 1)`
// exactly and went red on 2026-12-10 when a fourth argument was added — the
// attempt number still being passed, every property this case protects still
// held. CLAUDE.md names that mistake four times; this is the fifth, and the
// rule is the same: assert that the counter reaches the message, not the
// punctuation around it.
ok(
  "the message is told which attempt it is",
  /gateNudgeMessage\([\s\S]{0,200}?gateNudges \+ 1/.test(dispatcher),
);
ok(
  "and the objections and the page detail reach it too",
  /gateNudgeMessage\(\s*objections,\s*gateResults\.pageFailure,/.test(dispatcher),
);

// Without the model's own turn replayed, the nudge is a second consecutive
// user message arguing with a claim no longer in the conversation.
ok(
  "the model's own turn is replayed before the nudge",
  /role: "assistant",[\s\S]{0,400}?historyText[\s\S]{0,400}?messages\.push\(\{ role: "user", content: nudge \}\)/.test(
    dispatcher,
  ),
);

// One rule, one copy. A duplicated gate is the kind where one copy gets the fix
// — the same reasoning that put the deploy sequence behind run-deploy.ts.
ok(
  "the dispatcher asks pageGateApplies rather than re-deriving it",
  /pageGateApplies\(\{/.test(dispatcher) && !/RENDERABLE_SURFACE/.test(dispatcher),
);

ok(
  "the renderable-surface rule is defined exactly once",
  (sharedRaw.match(/RENDERABLE_SURFACE_RE\s*=/g) ?? []).length === 1,
);

// The nudge must sit on the "model is done" path. On the turns-exhausted or
// cost-guard paths there are no rounds left to use, so nudging there would be
// a request the loop cannot honour.
//
// This was a character window — `{0,2600}` between the two anchors — until
// 2026-12-14, when forty lines of in-loop test run went in between and the case
// went red on a change that kept every property it protects. The fifth time
// this month a case pinned HOW instead of WHAT. The property is an ORDERING:
// the nudge sits after the "the model asked for no tools" branch opens and
// before the loop breaks, so no amount of code added in between moves it onto
// the turns-exhausted or cost-guard paths.
const notWantsToolsAt = dispatcher.indexOf("if (!wantsTools) {");
const nudgeCallAt = dispatcher.indexOf("gateNudgeMessage(");
const doneBreakAt = dispatcher.indexOf("break; // model is done");
ok(
  "the nudge is reachable only where the model claims to be finished",
  notWantsToolsAt > -1
    && nudgeCallAt > notWantsToolsAt
    && doneBreakAt > nudgeCallAt,
);

// ── the module's own shape ───────────────────────────────────────────────────

// `import type` is erased at compile time, which is why this file can import
// the module at all: a value import from tools.js would drag in the server
// graph and hang the suite (bite 9).
ok(
  "the module imports gate types only as types",
  /import type \{[^}]*\} from "\.\/tools\.js"/.test(moduleRaw),
);

ok(
  "the module reaches no sandbox, database or logger",
  !/e2b-service|server\/logger|\bdb\b|redis/i.test(stripComments(moduleRaw)),
);

console.log(
  failures === 0 ? "\nAll unfinished-gate cases passed." : `\n${failures} case(s) failed.`,
);
process.exit(failures === 0 ? 0 : 1);
