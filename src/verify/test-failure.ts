/**
 * WHICH tests failed, in a form that survives the build.
 *
 * Exactly the gap `pageFailure` was built to close, found in the other gate on
 * 2026-12-14. Build `9275a67b` (the NIKI shoes site) finished with
 * `page=pass types=pass tests=FAIL`, and the receipt said, in full:
 *
 *     The tests pass — some tests fail
 *
 * No file, no test name, no message. `runTests` had the answer the whole time:
 * `parseVitestOutput` walks vitest's jest-compatible JSON report and builds
 * `failures: Array<{ test, message }>` with `summarizeFailure` already applied.
 * Then `build.ts` recorded the STATUS and dropped the list:
 *
 *     recorder.record({ type: "verification/result", gate: "tests",
 *                       status: tests.outcome === "passed" ? "pass" : "fail" })
 *
 * What that cost on the real build: the model ran `npx vitest run lib/cart.test.ts`
 * itself, read a pass, and reported "the bag tests, type check, and production
 * build pass", while the server's project-wide `npx vitest run` read a fail.
 * One build, two records, and nothing anywhere could say which was right —
 * because the only thing that could have told them apart was discarded here.
 * Bite 32 in a fourth place, and bite 25's rule: an absence has to say why it
 * is there, and a bare "fail" cannot say anything.
 *
 * Same shape as `PageFailureSummary` on purpose. The two are read in the same
 * places by the same people and should not need two mental models.
 */

/**
 * What this module needs from a test run, declared STRUCTURALLY rather than
 * imported as `TestRunResult` from `preview/e2b-service.js`.
 *
 * Bite 9: importing that module outside the server process pulls in config,
 * Redis and the E2B SDK and hangs. `checks-card.ts` imports this one, and the
 * card is built from a `build_outcome` read back out of jsonb in places that
 * have no sandbox — so a type-only import that a future `verbatimModuleSyntax`
 * change, a barrel re-export or a value import alongside it could turn into a
 * real edge is a hazard this module does not need to carry. `TestRunResult`
 * satisfies this shape; nothing has to keep them in step by hand, because
 * passing one where this is expected is checked at every call site.
 */
export interface TestRunShape {
  outcome: "passed" | "failed" | "none" | "unavailable";
  total: number;
  failed: number;
  failures: Array<{ test: string; message: string }>;
}

/**
 * Does this project carry a test file at all?
 *
 * The one guard on running the suite inside the tool loop. Exported and
 * matched against vitest's own default `include` globs rather than written
 * inline at the call site, because getting it wrong is expensive in both
 * directions: too narrow and a build with tests never learns they fail, too
 * broad and every build pays a cold `npx vitest run` for a suite that does not
 * exist. A path is a test file if a path SEGMENT ends in `.test.<ext>` or
 * `.spec.<ext>` — `components/Shoe.tsx` is not one, `lib/cart.test.ts` is, and
 * neither is a directory called `tests` with no test file in it.
 */
export function hasTestFiles(paths: readonly string[]): boolean {
  return paths.some((p) => /(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/.test(p));
}

/** One failing test, already trimmed to a storable size. */
export interface TestFailureEntry {
  /** Vitest's `fullName` where it has one, else the title, else the suite. */
  test: string;
  /** The assertion's own message, capped. */
  message: string;
}

export interface TestFailureSummary {
  /** Failing tests, report order, capped by MAX_FAILURES. */
  failures: TestFailureEntry[];
  /** How many failing tests did not fit above. 0 means all of them did. */
  failuresOmitted: number;
  /** Total failing tests, whatever fitted above — so a cap can never hide the
   *  scale of the failure. */
  failedTests: number;
  /** How many tests ran in all, so "3 of 4 failed" can be told from "3 of 300". */
  totalTests: number;
}

/** At most this many failing tests are stored. A suite where 40 tests fail
 *  fails for one or two reasons; the 40th message adds nothing a reader will
 *  use, and `failedTests` still carries the real count. */
const MAX_FAILURES = 10;

/** Per-message cap. vitest messages carry a diff and a stack; the first lines
 *  are the ones that name the expectation. `summarizeFailure` in e2b-service
 *  has already trimmed the worst of it — this is the storage bound, not the
 *  readability one. */
const MESSAGE_CHARS = 400;

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}… (${trimmed.length - max} more chars)`;
}

/**
 * Turn a test run into the stored summary, or `null` when there is nothing to
 * explain.
 *
 * `null` for every outcome except `"failed"`. A passing run, an empty suite and
 * a runner that could not start are each their own verdict and none of them is
 * a failing test — writing a summary for one would put an explanation beside a
 * verdict it does not explain, which is the reconciliation bug `pageFailure`
 * had to grow a guard for in build.ts.
 *
 * A failing run with an EMPTY failure list still returns a summary. vitest
 * reports `numFailedTests` from its own counters, so a suite can fail while the
 * per-assertion detail is missing — a hook that threw, a worker that died. The
 * summary then says exactly that, because "the gate failed and we recorded no
 * detail" is a finding about US and must not read the same as a clean run.
 * Same decision, same reason, as `page-failure.ts`'s `no-reason-recorded`.
 */
export function summariseTestFailures(result: TestRunShape): TestFailureSummary | null {
  if (result.outcome !== "failed") return null;

  const entries: TestFailureEntry[] = result.failures.map((f) => ({
    test: clip(f.test || "unnamed test", 200),
    message: clip(f.message || "failed with no message", MESSAGE_CHARS),
  }));

  if (entries.length === 0) {
    entries.push({
      test: "(not recorded)",
      message:
        `the run reported ${result.failed} failing test(s) of ${result.total} but no per-test detail — ` +
        "a failing hook, a worker that died, or a reporter that wrote no assertion results",
    });
  }

  return {
    failures: entries.slice(0, MAX_FAILURES),
    failuresOmitted: Math.max(0, entries.length - MAX_FAILURES),
    // `result.failed` rather than `entries.length`: the counter is the run's
    // own, and on the empty-detail case above the two deliberately disagree.
    failedTests: result.failed,
    totalTests: result.total,
  };
}

/** One line for a log — the counts and the first failing test, so a grep over
 *  logs answers "which test failed" without a database. Mirrors
 *  `pageFailureLine`. */
export function testFailureLine(summary: TestFailureSummary | null): string {
  if (summary === null) return "testFailure=none";
  const first = summary.failures[0];
  return (
    `testFailure=${summary.failedTests}/${summary.totalTests} ` +
    `first=${first ? `${first.test} — ${first.message.replace(/\s+/g, " ").slice(0, 160)}` : "(none)"}`
  );
}

/**
 * The failing tests for a reader — the receipt's row, and the model's nudge.
 *
 * Both audiences want the same thing and neither wants a count: "lib/cart.test.ts
 * > removes the last unit: expected 0 to be 1" is something to act on, where
 * "some tests fail" is not. The nudge gets this verbatim rather than a
 * paraphrase, for the reason `pageFailure` is quoted there rather than
 * described.
 */
export function testFailureDetail(summary: TestFailureSummary | null): string {
  if (summary === null || summary.failures.length === 0) {
    // The last-resort wording, for a row written before this field existed.
    // Every path that records a failing test run now also records a summary,
    // including the no-detail case above, so this is not reachable from a
    // current build.
    return "some tests fail, and this build recorded no detail about which";
  }
  const parts = summary.failures.map((f) => `${f.test}: ${f.message.replace(/\s+/g, " ")}`);
  const more = summary.failuresOmitted > 0 ? ` (and ${summary.failuresOmitted} more failing test(s))` : "";
  const scale = `${summary.failedTests} of ${summary.totalTests} test(s) failed`;
  return `${scale} — ${parts.join("; ")}${more}`;
}
