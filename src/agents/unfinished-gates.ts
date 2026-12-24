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
 * WHERE THAT VERDICT COMES FROM — and this paragraph said the opposite until
 * 2026-12-09. It read: "that verdict is the model's OWN: `gateResults.checkPage`
 * is written by the `check_page` tool call, not by a later server-side sweep."
 * That was already only half true when it was written — `write-files.ts` has
 * called `runPageSweep` on every write since well before it, whenever
 * `autoCheckReason` says the verdict is missing or stale, and its own comment
 * records a build where "the model never asked for it". It is now simply false:
 * `check_page` is DELETED (see the note in `tools.ts`) and the automatic sweep
 * is the only writer.
 *
 * That does not weaken the case for this nudge; it sharpens it. The model is
 * SHOWN the sweep's findings in the result of its own write call — the page it
 * just changed, what rendered, the console errors, and since bite 35 the dev
 * server's own output beside them. So it is still not a model that lacked the
 * information. It read the failure in a tool result and ended the turn.
 *
 * What DID change is what a nudge can ask for. "Re-run the check" was an
 * instruction to call a tool that no longer exists. The gates now re-measure
 * themselves: fixing a file triggers a fresh sweep in the same call, and the
 * type and test verdicts come from `build.ts` after the loop. So the nudge asks
 * for the FIX, and names the commands that produce the evidence.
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
 * never from a label alone. **The types and tests gates get no `never`
 * case at all**, deliberately: there is no equivalent applicability check for
 * either. A Python/FastAPI build has no TypeScript to check and a build nobody
 * asked for tests on has no suite, so "you never checked the types" would be a
 * wrong instruction bought with real money on exactly the builds that are
 * already fine. A nudge is only as safe as the applicability check behind it —
 * the mirror of bite 25's rule that a relaxation is only as trustworthy as the
 * non-model check behind it. Both of those gates are nudged on an actual
 * `"fail"`, which needs no applicability check: a gate that ran and said no has
 * answered the question itself.
 *
 * One consequence of the deletion worth stating, because it looks like a loss
 * and is not: the page gate's `never` case is now almost unreachable, since any
 * write triggers the sweep. A build that reaches the end with `never` is one
 * that wrote no file at all — which is worth a nudge for a different reason,
 * and the message says so.
 */

import type { GateOutcome, PageGateOutcome, TestGateOutcome } from "./tools.js";
import { pageFailureLine, type PageFailureSummary } from "../verify/page-failure.js";
import { testFailureDetail, type TestFailureSummary } from "../verify/test-failure.js";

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
  /** WHICH tests failed, for the nudge to quote. Carried for the same reason
   *  `pageFailure` is: "the test run FAILED" is a scold, and a test name with
   *  its assertion message is something to act on. */
  testFailure?: TestFailureSummary | undefined;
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
  /** What the free deterministic checks object to, from
   *  `deterministicObjection` below. These stand on their own: a build whose
   *  three gates all pass can still have a button that calls nothing, and that
   *  is the case this was added for. */
  deterministic?: DeterministicObjection | null,
  /** WHICH tests failed. Quoted verbatim for the same reason `pageFailure` is
   *  — and needed more, because the model cannot look this up: the tools that
   *  ran the suite were deleted on 2026-12-09, so unless it re-runs vitest
   *  itself over the whole project it has no way to know which test the
   *  SERVER's run objects to. On build 9275a67b it ran one test file, read a
   *  pass, and was right about that file while the project-wide run failed. */
  testFailure?: TestFailureSummary | undefined,
  /** The type errors themselves, from the project-wide `tsc --noEmit` the loop
   *  ran at this break (typeErrorLines). Quoted for the reason the page and
   *  test details are: "the type check FAILED" is a scold. */
  typeErrors?: string | undefined,
): string | null {
  if (gates.length === 0 && !deterministic) return null;

  const lines: string[] = [
    "You ended your turn, but what this build has measured does not agree that it is finished:",
    "",
  ];

  // Gate names as the USER sees them on the receipt, not as tool names. The
  // tools that used to carry these names are gone, and telling the model to
  // call one would be an instruction it cannot follow — which is worse than no
  // nudge, because it spends a round and teaches nothing.
  const GATE_LABEL: Record<UnfinishedGate["gate"], string> = {
    page: "The page check",
    types: "The type check",
    tests: "The test run",
  };

  for (const g of gates) {
    const label = GATE_LABEL[g.gate];
    if (g.state === "never") {
      lines.push(
        g.gate === "page"
          ? `- ${label}: never ran, which means this build has written no file. ` +
            "Nothing has confirmed the app renders, and nothing has changed."
          : `- ${label}: never ran. Nothing has confirmed this.`,
      );
    } else {
      lines.push(`- ${label}: FAILED.`);
    }
  }

  const detail = pageFailure ? pageFailureLine(pageFailure) : "";
  if (detail && gates.some((g) => g.gate === "page" && g.state === "failing")) {
    lines.push("", `Page failure detail: ${detail.slice(0, NUDGE_FAILURE_CHARS)}`);
  }

  if (typeErrors && gates.some((g) => g.gate === "types" && g.state === "failing")) {
    lines.push(
      "",
      "Type errors, from a project-wide `tsc --noEmit` this build ran (the dev server does not " +
        "type-check, so the page can render while these stand):",
      typeErrors.slice(0, NUDGE_FAILURE_CHARS),
    );
  }

  // The failing tests themselves. Bounded by the same constant as the page
  // detail, for the same reason: a nudge that grows with the project's
  // breakage is a nudge that pushes the files out of context.
  if (testFailure && gates.some((g) => g.gate === "tests" && g.state === "failing")) {
    lines.push(
      "",
      `Failing tests, from a project-wide \`npx vitest run\` this build performed: ` +
        testFailureDetail(testFailure).slice(0, NUDGE_FAILURE_CHARS),
      "",
      "Run it the same way — `npx vitest run`, with no file argument — before concluding " +
        "it passes. A single test file passing on its own does not clear this, and a test " +
        "the template owns rather than one you wrote is still a real failure worth naming.",
    );
  }

  // The findings themselves, not a count of them. A count is a scold; a path,
  // a symbol and a sentence are something to act on — the same reason
  // `pageFailure` is quoted above rather than described.
  if (deterministic) {
    lines.push(
      "",
      `${deterministic.count} thing(s) render or are declared but do not work. These are from ` +
        "free deterministic checks over the project's own source — no model judged them:",
      "",
      deterministic.detail,
      "",
      "These are the findings that otherwise go to a repair pass AFTER your turn ends, " +
        "which runs without your tools and without the project. You can fix them here, " +
        "where you can read the files.",
    );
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
      "1. If you can still fix the cause, fix it. The check re-measures itself when",
      "   you write the fix.",
      "2. If you cannot, record it in TWO places, because they have two different",
      "   readers and only one of them is kept:",
      "",
      "   a. note_finding({ finding: \"...\", tag: \"root-cause\" }) — one or two",
      "      sentences naming the check, what you measured when you investigated it",
      "      (the HTTP status of the dev server, what the logs said, what the compiler",
      "      said), and why it cannot be cleared from here. Say so if the cause is",
      "      this platform rather than the app. This is the ONLY one of the two that",
      "      survives: your notes become this project\u2019s engineering record, which",
      "      the next build on it reads back with search_engineering_decisions. Your",
      "      report is shown to the user and then it is gone, so a diagnosis that",
      "      exists only there is paid for once and learned from never.",
      "   b. The same thing in your report, in plain words, for the person reading it.",
      "",
      "Either 1 or 2 is accepted. Claiming it is finished while the check says",
      "otherwise is not, because the recorded verdict is what the user is shown.",
    );
    return lines.join("\n");
  }

  lines.push(
    "",
    "Fix the cause. The checks re-measure themselves once you do: writing a file",
    "re-opens the page and reports what it rendered, so a real fix produces a fresh",
    "verdict in the same call. To see more than that result gives you:",
    "",
    "  curl -s -o /dev/null -w '%{http_code}' http://localhost:<dev port>/   is anything listening",
    "  curl -s http://localhost:<dev port>/ | head -50                       what it actually sends",
    "  read_logs()                                                           the server's own reason",
    "  npx tsc --noEmit                                                      every type error, with lines",
    "  npx vitest run                                                        the suite",
    "",
    "If you believe a check is wrong, say so plainly and say why — do not simply",
    "repeat that the work is complete, because the recorded verdict is what the",
    "user is shown.",
  );

  return lines.join("\n");
}

// ── The free deterministic checks, INSIDE the loop ─────────────────────────
//
// Added 2026-12-10, on the owner's instruction, and the instruction is the
// argument: "ye saare checks tools hone chahiye jo main loop ke andar chalein,
// taake model natija dekhe aur khud theek kare — alag andhi dispatches nahi jo
// baad mein chalein."
//
// `findWiringGaps` and `findDeadCode` cost NOTHING — no model call, no sandbox,
// no network — and until now their findings reached the model only through
// build.ts's repair dispatches AFTER the loop had ended. Those dispatches run
// blind: no tools, no project, one prompt each, and bite 29 is the record of
// what that produces (a repair asked to return complete files while being shown
// a list of export names). Handing the same findings to the model while it is
// still in the loop, with its tools and its context, is cheaper per finding AND
// more likely to fix it. The repair dispatches stay — they are the net under a
// model that stops anyway — but they should have less to do.
//
// WHAT IS AND IS NOT AN OBJECTION. The line is: does this make the app fail to
// do what the user asked? A button that calls nothing does. An unused import
// does not. So:
//
//   objections     dead-handler, button-no-handler, form-no-submit,
//                  hardcoded-dev-host, dead-link, missing-endpoint,
//                  never-rendered, orphan-stylesheet
//   NOT objections placeholder-text, orphan-endpoint  — bite 22: a check whose
//                  fix is a product decision gets a warn row, never a gate term
//   NOT objections unused-import, unreferenced-export — real, trivial, and on
//                  nearly every build. Spending a round of the owner's money on
//                  tidiness is the wrong trade; `find_dead_code` still reports
//                  them to a model that asks.
//
// NO NEW BUDGET. This shares `MAX_GATE_NUDGES` with the gate objections, so the
// worst case is unchanged at two extra rounds per build. Bite 28's reasoning
// applies here word for word: bounded beats forbidden when the downside is the
// owner's money.

import { findWiringGaps, type WiringKind } from "../verify/wiring.js";
import { findDeadCode, type DeadCodeKind } from "../verify/dead-code.js";
import { findBrokenImports } from "../verify/import-graph.js";

const OBJECTIONABLE_WIRING: ReadonlySet<WiringKind> = new Set<WiringKind>([
  "dead-handler",
  "button-no-handler",
  "form-no-submit",
  "hardcoded-dev-host",
  "dead-link",
  "missing-endpoint",
]);

const OBJECTIONABLE_DEAD_CODE: ReadonlySet<DeadCodeKind> = new Set<DeadCodeKind>([
  "never-rendered",
  "orphan-stylesheet",
]);

/** How many characters of deterministic detail one nudge may carry. */
export const DETERMINISTIC_DETAIL_CHARS = 1_400;

/** How many individual findings are quoted, before the rest are counted. */
export const DETERMINISTIC_MAX_LINES = 12;

export type DeterministicObjection = {
  /** How many objectionable findings there are in total. */
  count: number;
  /** The quoted ones, one per line, already bounded. */
  detail: string;
};

/**
 * The free checks' objections to the model's claim to be finished.
 *
 * `null` means they found nothing worth a round — which includes the case where
 * everything they found is advisory. Pure function of the files, so a case can
 * drive it without a build.
 */
export function deterministicObjection(
  files: Record<string, string>,
  /**
   * Every code path that exists in the project on disk, or null/absent when
   * that is not known. Imports are checked ONLY when it is known: the record
   * holds what this build wrote, not the template's own files, so without the
   * disk every `@/components/ui/dialog` reads as missing — the false finding
   * the real build of 2026-12-23 paid a tool-less repair for. "Not known"
   * means "say nothing about imports", never "everything is missing".
   */
  presentPaths?: Iterable<string> | null,
): DeterministicObjection | null {
  if (Object.keys(files).length === 0) return null;

  const lines: string[] = [];
  let count = 0;

  const add = (where: string, what: string): void => {
    count += 1;
    if (lines.length < DETERMINISTIC_MAX_LINES) lines.push(`- ${where}: ${what}`);
  };

  // An import of a file that does not exist first: the app cannot render
  // until it is fixed, which makes it the most important line in the nudge.
  // Here, at the done-gate, the model can READ the importing file and write
  // or remove what is missing with its own tools; after the loop the same
  // finding goes to a dispatch with no tools, which writes files from memory
  // (2026-12-24 — this is that repair moved to where it can be done well).
  if (presentPaths) {
    for (const b of findBrokenImports(files, presentPaths)) {
      add(
        b.path,
        `missing-import — imports "${b.specifier}", which does not exist in the project. ` +
          `Write it (exporting what this file expects), or remove the import if the feature does not belong.`,
      );
    }
  }

  // `path` and `symbol`, not a line number: neither analyser produces one, and
  // the symbol is what the model greps for anyway.
  for (const f of findWiringGaps(files)) {
    if (!OBJECTIONABLE_WIRING.has(f.kind)) continue;
    add(`${f.path} (${f.symbol})`, `${f.kind} — ${f.detail}`);
  }
  for (const f of findDeadCode(files)) {
    if (!OBJECTIONABLE_DEAD_CODE.has(f.kind)) continue;
    add(`${f.path} (${f.symbol})`, `${f.kind} — ${f.detail}`);
  }

  if (count === 0) return null;

  // The char budget is spent on the QUOTED lines, and the remainder line is
  // appended after it. The other order was written first and the suite caught
  // it: twelve long findings overran the budget, the truncation cut the tail,
  // and the one line saying how many were not shown was the line it cut — so a
  // long list silently became a short one. That is the discard disease this
  // codebase keeps finding (bite 25), reintroduced by a cap.
  let quoted = lines.join("\n");
  let shown = lines.length;
  while (quoted.length > DETERMINISTIC_DETAIL_CHARS && shown > 1) {
    shown -= 1;
    quoted = lines.slice(0, shown).join("\n");
  }
  const detail =
    count > shown ? `${quoted}\n- and ${count - shown} more of the same kinds.` : quoted;
  return { count, detail };
}

/** How many type errors a nudge quotes; the rest are counted, never dropped silently. */
export const TYPE_ERROR_LINES = 12;

/**
 * The type errors as the nudge quotes them: `file: TSxxxx: message (line n)`,
 * one per line, at most TYPE_ERROR_LINES, then a line saying how many more.
 */
export function typeErrorLines(issues: ReadonlyArray<{ source: string; message: string }>): string {
  const shown = issues.slice(0, TYPE_ERROR_LINES).map((i) => `- ${i.source}: ${i.message}`);
  if (issues.length > shown.length) shown.push(`- and ${issues.length - shown.length} more.`);
  return shown.join("\n");
}
