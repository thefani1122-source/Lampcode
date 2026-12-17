/**
 * WHAT HAPPENS WHEN SOMEBODY PRESSES CTRL-C.
 *
 * Before this module the CLI installed no signal handler at all, so Ctrl-C
 * killed the process at whatever line it had reached and left behind whatever
 * that line had created:
 *
 *   - on `--driver local`, a Vite dev server and a backend, both spawned as
 *     children of a process that no longer exists, holding :5173 and :3001
 *     until the person finds and kills them;
 *   - on `--driver e2b`, **a running VM that bills by the hour**, which E2B
 *     only reclaims after its own 30-minute idle timeout;
 *   - and in both cases a build record left saying the build is still running,
 *     for ever, because nothing ever writes the row that says otherwise.
 *
 * The first two are the owner's money and the third is bite #25 — an absence
 * that cannot say why it is there.
 *
 * THE DESIGN IS A LIST THE BUILD FILLS IN AS IT GOES. The handler has to be
 * installed BEFORE the sandbox exists, because a Ctrl-C during sandbox creation
 * is the most likely one of all — and at that moment there is nothing to stop.
 * So steps are REGISTERED as the build acquires things worth cleaning up, and
 * the handler runs whatever has been registered by the time it fires. An
 * interrupt one second in does less work than one a minute in, which is correct
 * rather than a limitation.
 *
 * EVERY STEP REPORTS WHAT IT ACTUALLY DID. A cleanup that prints "stopped the
 * sandbox" whether or not the call succeeded is the exact shape bite #37 is
 * about: a no-op is honest when nothing was promised and a lie when something
 * was. So a step ends as `done`, `failed` with its reason, or `timed-out`, and
 * the summary names the ones that did not finish **and what the person must do
 * by hand** — because on the e2b driver that sentence is the difference between
 * a VM they stop now and a VM that bills for half an hour.
 *
 * A SECOND CTRL-C QUITS AT ONCE. Cleanup can hang: a network call to E2B on a
 * dropped connection is exactly the case. Somebody who presses it twice is
 * saying they want out now, and refusing them is how a tool earns a `kill -9`
 * reflex. The cost is stated rather than hidden.
 *
 * AND CLEANUP IS BOUNDED ANYWAY. Waiting for a step for ever would make the
 * second press the only way out, so each one has a deadline and the whole
 * sequence has one. A bounded wait beats a forbidden one (bite #28).
 */

export type StepOutcome =
  | { readonly state: "done" }
  | { readonly state: "failed"; readonly reason: string }
  | { readonly state: "timed-out" };

export interface CleanupStep {
  /** What this step stops, in words a person reads while waiting. */
  readonly what: string;
  /**
   * What to tell the person if it does NOT finish — the by-hand remedy. On the
   * e2b driver this is the sentence that saves money, so it is required rather
   * than optional: a step with no answer to "it failed, now what?" has not
   * finished being designed.
   */
  readonly ifUnfinished: string;
  readonly run: () => Promise<void>;
  /** Milliseconds this step may take before it is abandoned. */
  readonly timeoutMs?: number;
}

export interface InterruptIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** 128 + SIGINT(2), the shell convention, so a wrapper can tell this from a failure. */
export const INTERRUPT_EXIT_CODE = 130;

const DEFAULT_STEP_TIMEOUT_MS = 10_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 20_000;

export interface InterruptHandle {
  /** Adds a step. Later steps run first — the last thing acquired is the first released. */
  readonly onStop: (step: CleanupStep) => void;
  /** True once a signal has been seen. A build loop can check it between rounds. */
  readonly interrupted: () => boolean;
  /** Removes the handlers. Safe to call more than once. */
  readonly restore: () => void;
  /** Runs the steps and returns the report. Exposed so a test can drive it without signals. */
  readonly stop: (signal: string) => Promise<readonly { step: CleanupStep; outcome: StepOutcome }[]>;
}

/** Resolves to `timed-out` rather than rejecting, so one slow step cannot abort the rest. */
async function withDeadline(run: () => Promise<void>, ms: number): Promise<StepOutcome> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race<StepOutcome>([
      run().then<StepOutcome, StepOutcome>(
        () => ({ state: "done" }),
        (err: unknown) => ({
          state: "failed",
          reason: err instanceof Error ? err.message : String(err),
        }),
      ),
      new Promise<StepOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ state: "timed-out" }), ms);
      }),
    ]);
    return outcome;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The lines shown after cleanup. Pure, so the wording is testable. */
export function describeStop(
  signal: string,
  results: readonly { step: CleanupStep; outcome: StepOutcome }[],
): string[] {
  const lines = [`Stopped on ${signal}.`];
  if (results.length === 0) {
    // Not "cleaned up nothing": nothing had been started yet, which is a
    // different and much better situation, and saying so stops a person
    // hunting for a sandbox that was never created.
    lines.push("  Nothing had been started yet, so there was nothing to stop.");
    return lines;
  }
  for (const { step, outcome } of results) {
    if (outcome.state === "done") lines.push(`  ✓ ${step.what}`);
    else if (outcome.state === "timed-out") lines.push(`  ✗ ${step.what} — gave up waiting. ${step.ifUnfinished}`);
    else lines.push(`  ✗ ${step.what} — ${outcome.reason}. ${step.ifUnfinished}`);
  }
  const unfinished = results.filter((r) => r.outcome.state !== "done");
  if (unfinished.length > 0) {
    lines.push("");
    lines.push(`${unfinished.length} thing(s) above were NOT stopped. The lines marked ✗ say what to do by hand.`);
  }
  return lines;
}

/**
 * Installs SIGINT and SIGTERM handlers for the length of one command.
 *
 * `exit` is injected so a test can observe the code without ending its own
 * process, and so that the production path stays a single explicit exit rather
 * than something that depends on the event loop draining — it will not, because
 * importing the build route pulls Redis (bite #9, and `main.ts` says the same).
 */
export function installInterruptHandler(opts: {
  readonly io: InterruptIo;
  readonly exit: (code: number) => void;
  readonly totalTimeoutMs?: number;
}): InterruptHandle {
  const steps: CleanupStep[] = [];
  let seen = 0;
  let restored = false;

  const stop = async (
    signal: string,
  ): Promise<readonly { step: CleanupStep; outcome: StepOutcome }[]> => {
    const results: { step: CleanupStep; outcome: StepOutcome }[] = [];
    const deadline = Date.now() + (opts.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS);
    // Reverse order: the last thing acquired is the first released, so a
    // record is written about a sandbox that has already been told to stop.
    for (const step of [...steps].reverse()) {
      const left = deadline - Date.now();
      if (left <= 0) {
        results.push({ step, outcome: { state: "timed-out" } });
        continue;
      }
      const outcome = await withDeadline(step.run, Math.min(step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS, left));
      results.push({ step, outcome });
    }
    return results;
  };

  const handle = (signal: NodeJS.Signals): void => {
    seen += 1;

    if (seen > 1) {
      // Pressed again while cleanup is in flight. Leave now, and say exactly
      // what is being left behind — a VM that bills is not something to
      // discover from an invoice.
      opts.io.err("");
      opts.io.err(`Leaving now on a second ${signal}, without waiting for cleanup to finish.`);
      for (const step of [...steps].reverse()) {
        opts.io.err(`  ! ${step.what} may not have been stopped. ${step.ifUnfinished}`);
      }
      opts.exit(INTERRUPT_EXIT_CODE);
      return;
    }

    opts.io.err("");
    opts.io.err(
      steps.length === 0
        ? `${signal} received. Nothing had been started yet.`
        : `${signal} received. Stopping ${steps.length} thing(s) — press Ctrl-C again to leave without waiting.`,
    );

    void stop(signal).then(
      (results) => {
        for (const line of describeStop(signal, results)) opts.io.err(line);
        opts.exit(INTERRUPT_EXIT_CODE);
      },
      (err: unknown) => {
        // `stop` is written not to reject, so this is a bug rather than a
        // cleanup failure. It still must not silently hang the process.
        opts.io.err(`Cleanup itself failed: ${err instanceof Error ? err.message : String(err)}`);
        opts.exit(INTERRUPT_EXIT_CODE);
      },
    );
  };

  process.on("SIGINT", handle);
  process.on("SIGTERM", handle);

  return {
    onStop: (step) => {
      steps.push(step);
    },
    interrupted: () => seen > 0,
    restore: () => {
      if (restored) return;
      restored = true;
      process.off("SIGINT", handle);
      process.off("SIGTERM", handle);
    },
    stop,
  };
}
