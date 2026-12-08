/**
 * The model says it is done while a gate it ran itself says otherwise.
 *
 * WHAT WAS MEASURED, 2026-12-08. Across the eight builds from 2026-11-29 to
 * 2026-12-06 not one hit `AGENTIC_MAX_TURNS` or `MAX_BUILD_COST_USD` — rounds
 * 6-21, `turnsExhausted: false`, `budgetExhausted: false` — while spending
 * $1.26-$2.81 of the $3.00 ceiling. The only thing ending those builds is
 * `break; // model is done` in the tool loop. On twelve of fourteen rows
 * `checkPage` reads `"fail"`.
 *
 * And that verdict is the model's OWN: `gateResults.checkPage` is written by
 * the `check_page` tool call, not by a later server-side sweep. So this is not
 * a model that lacked the information. It ran the gate, read the failure, and
 * ended the turn.
 *
 * WHY THE OBVIOUS FIX IS THE WRONG ONE. "The model may not finish while a gate
 * is failing" is unbounded. On a build the model cannot fix it spins to the
 * cost ceiling every time — $3.00 instead of $1.26 — and the build still ends
 * unverified, because `budgetExhausted` is already one of `buildIncomplete`'s
 * terms. That trade buys nothing and costs the difference. So this is ONE
 * nudge, bounded by a flag at the call site, exactly like the empty-answer
 * nudge that already lives at the same `break`.
 *
 * WHAT IS DELIBERATELY NOT NUDGED, because something else already covers it
 * for free:
 *
 *  - A gate whose verdict went STALE while it still says `pass`. build.ts's
 *    `revalidateStaleGates` re-runs exactly those, server-side, at no model
 *    cost. Asking the model to re-check what the server is about to re-check
 *    is paying for a free measurement.
 *  - A test gate reading `"none"`. No suite is its own verdict and not a
 *    failure; a build that was never asked for tests has not failed them.
 *  - A page gate reading `"not-applicable"`. Bite 23's third state: an
 *    analysis task has no page, and telling such a build to go fix its page is
 *    both wasted money and a wrong instruction.
 *  - Any gate reading `"unavailable"`. The gate could not run — no sandbox, a
 *    dead preview — which is an infrastructure failure, not something the model
 *    can fix by being asked again. It is still unverified, and build.ts records
 *    it as such; it is simply not worth a paid round. Unknown is not none, but
 *    unknown is also not the model's fault.
 *
 * WHAT IS nudged, and the one that is easy to miss: a page gate that was NEVER
 * called. `revalidateStaleGates` only re-runs a gate whose staleness counter is
 * above zero, and staleness requires a prior verdict — so a gate the model
 * never ran is not covered there at all. It is the one hole nothing else fills.
 *
 * It is nudged only while the page gate APPLIES, read from `pageGateApplies`,
 * never from a label alone. **`check_types` and `run_tests` get no `never`
 * case at all**, deliberately: there is no equivalent applicability check for
 * either. A Python/FastAPI build has no TypeScript to check and a build nobody
 * asked for tests on has no suite, so "you never ran check_types" would be a
 * wrong instruction bought with real money on exactly the builds that are
 * already fine. A nudge is only as safe as the applicability check behind it —
 * the mirror of bite 25's rule that a relaxation is only as trustworthy as the
 * non-model check behind it. Both of those gates are nudged on an actual
 * `"fail"`, which needs no applicability check: a gate that ran and said no has
 * answered the question itself.
 */

import type { GateOutcome, PageGateOutcome, TestGateOutcome } from "./tools.js";
import { pageFailureLine, type PageFailureSummary } from "../verify/page-failure.js";

/** Which gate, and what is wrong with it. */
export interface UnfinishedGate {
  gate: "page" | "types" | "tests";
  /** `failing`: the gate ran and said no. `never`: the gate never ran. */
  state: "failing" | "never";
}

/** The three verdicts and their staleness counters, as the tool loop holds them. */
export interface GateSnapshot {
  checkPage?: PageGateOutcome | undefined;
  checkTypes?: GateOutcome | undefined;
  checkTests?: TestGateOutcome | undefined;
  writesAfterCheckPage?: number | undefined;
  writesAfterCheckTypes?: number | undefined;
  writesAfterCheckTests?: number | undefined;
  pageFailure?: PageFailureSummary | undefined;
}

export interface UnfinishedGateOptions {
  /** `pageGateApplies(ctx)` — whether this task promises a renderable page at
   *  all. Only consulted for the `never` case: a gate that actively said
   *  `"fail"` is a failure whatever the task was supposed to produce. */
  pageApplies: boolean;
  /** Did this build write any code? A query or research turn runs no gates and
   *  must never be told to go fix one. */
  wrote: boolean;
}

/**
 * Which gates contradict the model's claim to be finished.
 *
 * Empty means nothing does — either every gate that applies passed, or the
 * only objections are ones something cheaper already handles.
 */
export function unfinishedGates(
  snapshot: GateSnapshot,
  options: UnfinishedGateOptions,
): UnfinishedGate[] {
  if (!options.wrote) return [];

  const out: UnfinishedGate[] = [];

  // PAGE. `"not-applicable"` is a third state and never an objection (bite 23);
  // `"unavailable"` falls through because the gate could not run at all.
  if (snapshot.checkPage === "fail") {
    out.push({ gate: "page", state: "failing" });
  } else if (snapshot.checkPage === undefined && options.pageApplies) {
    out.push({ gate: "page", state: "never" });
  }

  // TYPES. `"fail"` only — a build with no TypeScript in it (the Python path is
  // real, bite 5) would be told to go type-check nothing. `"unavailable"` falls
  // through here too: tsc could not run, which the model cannot fix.
  if (snapshot.checkTypes === "fail") {
    out.push({ gate: "types", state: "failing" });
  }

  // TESTS. `"none"` is a verdict, not a failure, and not an objection either:
  // a build nobody asked for tests on has not skipped anything. `undefined`
  // and `"unavailable"` fall through for the same reasons as types.
  if (snapshot.checkTests === "fail") {
    out.push({ gate: "tests", state: "failing" });
  }

  return out;
}

/** How many characters of page-failure detail the nudge may carry. */
export const NUDGE_FAILURE_CHARS = 700;

/**
 * The nudge itself, or `null` when there is nothing to say.
 *
 * The specifics matter more than the instruction: "your page gate failed" is a
 * scold, while the route and the reason are something to act on. `pageFailure`
 * already holds exactly that, bounded, so it is quoted rather than described.
 */
/**
 * How many times one build may be handed its own failing gate back.
 *
 * Two, and the number is load-bearing in both directions. One was not enough:
 * a single nudge can be answered by repeating that the work is complete, and
 * the recorded verdict — which is what the user is shown — stays red. Unbounded
 * is worse: "the model may not finish while a gate is failing" spins a build
 * nobody can fix to the $3.00 ceiling and ends just as unverified, because
 * `budgetExhausted` is already one of `buildIncomplete`'s terms (CLAUDE.md
 * bite 28). Two rounds is a few cents, and the second asks for something the
 * model can always supply even when it cannot fix the cause: the reason.
 */
export const MAX_GATE_NUDGES = 2;

export function gateNudgeMessage(
  gates: readonly UnfinishedGate[],
  pageFailure?: PageFailureSummary | undefined,
  /** Which nudge this is, 1-based. The last one asks for a written reason
   *  instead of another attempt, because by then another attempt is not what
   *  is missing. */
  attempt: number = 1,
): string | null {
  if (gates.length === 0) return null;

  const lines: string[] = [
    "You ended your turn, but the checks you ran do not agree that this is finished:",
    "",
  ];

  for (const g of gates) {
    if (g.state === "never") {
      lines.push(
        g.gate === "page"
          ? "- check_page: never run. Nothing has confirmed the app renders."
          : `- check_${g.gate}: never run. Nothing has confirmed this.`,
      );
    } else {
      lines.push(`- check_${g.gate}: FAILED.`);
    }
  }

  const detail = pageFailure ? pageFailureLine(pageFailure) : "";
  if (detail && gates.some((g) => g.gate === "page" && g.state === "failing")) {
    lines.push("", `Page failure detail: ${detail.slice(0, NUDGE_FAILURE_CHARS)}`);
  }

  if (attempt >= MAX_GATE_NUDGES) {
    // The final one. It does not ask again, because asking again is what just
    // failed; it asks for the one thing the model can always produce — what it
    // measured and why it stopped. That answer is worth paying a round for even
    // when the cause is ours and not the app's: a build whose report says "the
    // preview server never answered, so nothing about the page is verified" is
    // actionable, and one that says "complete" is a lie the user pays for.
    lines.push(
      "",
      "You were already asked about this once and the verdict is still what it was.",
      "This is the last time you will be asked, so do not simply repeat that the work",
      "is complete. Do ONE of two things:",
      "",
      "1. If you can still fix the cause, fix it and re-run the check that failed.",
      "2. If you cannot, write it into your report in plain words: which check is",
      "   failing, what you measured when you investigated it, and why you believe",
      "   it cannot be cleared from here. If the cause is this platform rather than",
      "   the app, say that too.",
      "",
      "Either is accepted. Claiming it is finished while the check says otherwise is",
      "not, because the recorded verdict is what the user is shown.",
    );
    return lines.join("\n");
  }

  lines.push(
    "",
    "Fix the cause, then re-run the check that failed so there is a fresh verdict.",
    "If you believe a check is wrong, say so plainly and say why — do not simply",
    "repeat that the work is complete, because the recorded verdict is what the",
    "user is shown.",
  );

  return lines.join("\n");
}
