/**
 * WHAT CTRL-C DOES. Run by `npm test`.
 *
 * The property worth the most here is money. On `--driver e2b` an interrupt
 * that does not stop the sandbox leaves a VM billing by the hour until E2B's
 * own 30-minute idle timeout — so a cleanup step that FAILS must say so and
 * must name the by-hand remedy, and a step that succeeded must not print that
 * remedy as though it had failed. Both directions are driven.
 *
 * The second property is that cleanup cannot become the hang. A step that never
 * returns, or a sequence that runs long, must be abandoned with its own name
 * attached rather than leaving the person with no way out but a second Ctrl-C —
 * and the second Ctrl-C must still work, immediately, for the case where
 * something hangs anyway. Both are driven against real timers, with the clock
 * kept small so the suite stays fast.
 *
 * WHAT IS NOT DRIVEN HERE, and why. No real sandbox is created and no build is
 * run: that costs the owner money, and the registration ORDER these cases pin
 * is exactly what makes the real path safe — `killSandbox` lives in
 * `e2b-service.ts`, which hangs when imported outside the server process
 * (bite #9), so the step that calls it must be registered only after the build
 * route has already pulled that module into the graph. A cleanup whose own
 * import hangs is worse than no cleanup, so that order is pinned at the source.
 */
import { readFile } from "node:fs/promises";

import {
  describeStop,
  installInterruptHandler,
  INTERRUPT_EXIT_CODE,
  type CleanupStep,
  type InterruptIo,
  type StepOutcome,
} from "../src/cli/interrupt.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

function recorder(): { io: InterruptIo; lines: string[] } {
  const lines: string[] = [];
  return { io: { out: (l) => lines.push(l), err: (l) => lines.push(l) }, lines };
}

function step(what: string, run: () => Promise<void>, timeoutMs?: number): CleanupStep {
  return {
    what,
    ifUnfinished: `REMEDY-FOR-${what}`,
    run,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

async function main(): Promise<void> {
  // ── The report ────────────────────────────────────────────────────────────

  {
    const lines = describeStop("SIGINT", []);
    ok(
      "with nothing registered it says nothing had been started",
      lines.join("\n").includes("Nothing had been started yet"),
      lines.join("\n"),
    );
    ok("and does not claim to have cleaned anything up", !lines.join("\n").includes("✓"));
  }

  {
    const done = step("stopped the sandbox", async () => {});
    const lines = describeStop("SIGINT", [{ step: done, outcome: { state: "done" } }]).join("\n");
    ok("a step that finished is ticked", lines.includes("✓ stopped the sandbox"));
    ok(
      "and its by-hand remedy is NOT printed — a false alarm is its own cost",
      !lines.includes("REMEDY-FOR"),
      lines,
    );
  }

  for (const outcome of [
    { state: "failed", reason: "connection reset" },
    { state: "timed-out" },
  ] as StepOutcome[]) {
    const lines = describeStop("SIGINT", [
      { step: step("stopped the remote sandbox", async () => {}), outcome },
    ]).join("\n");
    ok(`an unfinished step (${outcome.state}) is marked ✗`, lines.includes("✗ stopped the remote sandbox"));
    ok(`an unfinished step (${outcome.state}) prints its remedy`, lines.includes("REMEDY-FOR"));
    ok(`an unfinished step (${outcome.state}) is counted in the summary`, lines.includes("were NOT stopped"));
  }
  {
    const lines = describeStop("SIGINT", [
      { step: step("a", async () => {}), outcome: { state: "done" } },
    ]).join("\n");
    ok("a wholly successful stop has no NOT-stopped summary", !lines.includes("were NOT stopped"));
  }

  // ── Running the steps ─────────────────────────────────────────────────────

  {
    const order: string[] = [];
    const { io } = recorder();
    const h = installInterruptHandler({ io, exit: () => {} });
    try {
      h.onStop(step("first-registered", async () => { order.push("first"); }));
      h.onStop(step("second-registered", async () => { order.push("second"); }));
      h.onStop(step("third-registered", async () => { order.push("third"); }));
      await h.stop("SIGINT");
      ok(
        "steps run in REVERSE order — last acquired, first released",
        order.join(",") === "third,second,first",
        order.join(","),
      );
    } finally { h.restore(); }
  }

  {
    const ran: string[] = [];
    const { io } = recorder();
    const h = installInterruptHandler({ io, exit: () => {} });
    try {
      h.onStop(step("runs-after", async () => { ran.push("after"); }));
      h.onStop(step("throws", async () => { throw new Error("connection reset"); }));
      const results = await h.stop("SIGINT");
      const thrown = results.find((r) => r.step.what === "throws")!;
      ok("a step that throws is reported failed", thrown.outcome.state === "failed");
      ok(
        "with the real reason, not a generic one",
        thrown.outcome.state === "failed" && thrown.outcome.reason === "connection reset",
        JSON.stringify(thrown.outcome),
      );
      ok("and the remaining steps still run", ran.join(",") === "after", ran.join(","));
    } finally { h.restore(); }
  }

  {
    const ran: string[] = [];
    const { io } = recorder();
    const h = installInterruptHandler({ io, exit: () => {} });
    try {
      h.onStop(step("runs-after-a-hang", async () => { ran.push("after"); }));
      // Never resolves. Without a deadline this is the hang the second Ctrl-C
      // exists for, and the whole command would wait on it.
      h.onStop(step("hangs", () => new Promise<void>(() => {}), 60));
      // The race is the case's own safety net, not decoration. Canaried by
      // deleting the per-step deadline: `stop()` then never returns, and
      // without this the SUITE hangs after a clean tick — green and never
      // finishing, which the project rules call worse than a red because the
      // suites are `&&`-joined. Same bound, same reason, as the ask-without-a-
      // reporter case in build-reporter.test.ts.
      const STALLED = Symbol("stalled");
      const started = Date.now();
      const raced = await Promise.race([
        h.stop("SIGINT"),
        new Promise<typeof STALLED>((r) => setTimeout(() => r(STALLED), 3_000)),
      ]);
      const elapsed = Date.now() - started;
      if (raced === STALLED) {
        ok("a step that never returns is abandoned, not awaited", false, "stop() did not return within 3s");
        ok("the step after a hang still runs", false, "never reached");
        ok("and the whole sequence returned quickly", false, "never reached");
      } else {
        const hung = raced.find((r) => r.step.what === "hangs")!;
        ok("a step that never returns is abandoned, not awaited", hung.outcome.state === "timed-out", hung.outcome.state);
        ok("the step after a hang still runs", ran.join(",") === "after");
        ok("and the whole sequence returned quickly", elapsed < 3_000, `${elapsed}ms`);
      }
    } finally { h.restore(); }
  }

  {
    // The TOTAL deadline, separate from the per-step one: three steps each
    // inside their own limit can still run past a reasonable wait together.
    const { io } = recorder();
    const h = installInterruptHandler({ io, exit: () => {}, totalTimeoutMs: 150 });
    try {
      for (const n of [1, 2, 3]) {
        h.onStop(step(`slow-${n}`, () => new Promise<void>((r) => setTimeout(r, 120)), 1_000));
      }
      const started = Date.now();
      const results = await h.stop("SIGINT");
      const elapsed = Date.now() - started;
      ok(
        "the total deadline bounds the sequence, not just each step",
        elapsed < 1_000,
        `${elapsed}ms for three 120ms steps under a 150ms total`,
      );
      ok("every step is still accounted for in the report", results.length === 3, String(results.length));
      ok(
        "at least one is marked timed-out rather than silently skipped",
        results.some((r) => r.outcome.state === "timed-out"),
        JSON.stringify(results.map((r) => r.outcome.state)),
      );
    } finally { h.restore(); }
  }

  // ── Real signals ──────────────────────────────────────────────────────────

  {
    const { io, lines } = recorder();
    let code: number | null = null;
    let resolveExit: () => void = () => {};
    const exited = new Promise<void>((r) => { resolveExit = r; });
    const h = installInterruptHandler({ io, exit: (c) => { code = c; resolveExit(); } });
    let ran = false;
    try {
      h.onStop(step("stopped the remote sandbox", async () => { ran = true; }));
      ok("interrupted() is false before any signal", !h.interrupted());
      process.emit("SIGINT");
      ok("interrupted() flips the moment the signal arrives", h.interrupted());
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3_000))]);
      ok("a real SIGINT runs the registered steps", ran);
      ok(`a real SIGINT exits ${INTERRUPT_EXIT_CODE}`, code === INTERRUPT_EXIT_CODE, String(code));
      ok("and it said what it was stopping while it waited", lines.join("\n").includes("press Ctrl-C again"));
    } finally { h.restore(); }
  }

  {
    // The second press: leaves at once, and names what is being left behind.
    const { io, lines } = recorder();
    const codes: number[] = [];
    const h = installInterruptHandler({ io, exit: (c) => codes.push(c) });
    try {
      h.onStop(step("stopped the remote sandbox", () => new Promise<void>(() => {}), 60_000));
      process.emit("SIGINT");
      process.emit("SIGINT");
      const text = lines.join("\n");
      ok("a second signal exits without waiting for cleanup", codes.includes(INTERRUPT_EXIT_CODE));
      ok("it says it is leaving without waiting", text.includes("without waiting for cleanup"));
      ok(
        "and names what may be left behind, with its remedy",
        text.includes("may not have been stopped") && text.includes("REMEDY-FOR"),
        text,
      );
    } finally { h.restore(); }
  }

  {
    // SIGTERM too: a `kill` from another terminal, or a parent shutting down.
    const { io } = recorder();
    let code: number | null = null;
    let resolveExit: () => void = () => {};
    const exited = new Promise<void>((r) => { resolveExit = r; });
    const h = installInterruptHandler({ io, exit: (c) => { code = c; resolveExit(); } });
    let ran = false;
    try {
      h.onStop(step("stopped the local dev servers", async () => { ran = true; }));
      process.emit("SIGTERM");
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3_000))]);
      ok("SIGTERM is handled the same way as SIGINT", ran && code === INTERRUPT_EXIT_CODE, `ran=${ran} code=${code}`);
    } finally { h.restore(); }
  }

  {
    // restore() must really remove the listeners, or every command that has
    // ever run in this process answers the next signal.
    const { io } = recorder();
    let called = 0;
    const h = installInterruptHandler({ io, exit: () => { called += 1; } });
    h.onStop(step("x", async () => {}));
    h.restore();
    h.restore(); // idempotent
    ok(
      "no handler of ours is left on the process",
      process.listenerCount("SIGINT") === 0 && process.listenerCount("SIGTERM") === 0,
      `SIGINT=${process.listenerCount("SIGINT")} SIGTERM=${process.listenerCount("SIGTERM")}`,
    );

    // The emit needs a listener of its own, for TWO reasons, and the second is
    // the one that matters.
    //
    // 1. Measured here: under `tsx` a synthetic SIGINT with no VISIBLE listener
    //    reaches tsx's own hidden handler (`preflight.cjs`), which calls
    //    process.exit(130) — so the bare emit killed this suite mid-run, after
    //    a clean tick, which is the "green and never finishing" failure the
    //    project rules warn about. `listenerCount` cannot see that handler.
    //
    // 2. Without the sentinel, `called === 0` is VACUOUS: it passes just as
    //    well when the emit did nothing at all, which is exactly the shape
    //    bite #27 keeps finding. The sentinel is the proof the signal was
    //    really delivered, so the zero means our handler declined it.
    let sentinel = 0;
    const onSentinel = (): void => { sentinel += 1; };
    process.on("SIGINT", onSentinel);
    try {
      process.emit("SIGINT");
      await new Promise<void>((r) => setTimeout(r, 50));
      ok("the signal really was delivered to the process", sentinel === 1, String(sentinel));
      ok("and after restore() ours did not answer it", called === 0, String(called));
    } finally {
      process.off("SIGINT", onSentinel);
    }
  }

  // ── Source guards ─────────────────────────────────────────────────────────

  {
    const raw = await readFile("src/cli/main.ts", "utf8");
    const src = raw
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
      })
      .join("\n");
    ok("the stripper left main.ts itself intact", src.length > raw.length * 0.4, `${src.length} of ${raw.length}`);

    // Scoped to the two functions, not searched across the whole file: the
    // first `probeToolchain(ctx.projectDir)` in main.ts belongs to `doctor`,
    // which runs before `build` in source order, so a file-wide
    // `indexOf(a) < indexOf(b)` compares the wrong pair and goes red on correct
    // code. Found by this case failing on exactly that. Bite #27's ordering
    // shape, third time.
    const buildAt = src.indexOf("async function build(");
    const innerAt = src.indexOf("async function buildInner(");
    ok("main.ts still has both halves of the build command", buildAt >= 0 && innerAt > buildAt);

    const outer = src.slice(buildAt, innerAt);
    const installAt = outer.indexOf("installInterruptHandler({");
    const delegateAt = outer.indexOf("buildInner(ctx");
    ok("the outer half installs the handler", installAt >= 0);
    ok(
      "and installs it BEFORE it hands over, so every later step is covered",
      installAt >= 0 && delegateAt > installAt,
      `install ${installAt}, delegate ${delegateAt}`,
    );
    ok(
      "the outer half starts nothing of its own before the handler exists",
      installAt >= 0 && !outer.slice(0, installAt).includes("probeToolchain"),
    );

    const inner = src.slice(innerAt);
    ok(
      "and the work it covers starts with the readiness checks",
      /readyToBuild\(ctx\)/.test(inner),
    );
    ok(
      "which are what run the toolchain probe",
      /async function readyToBuild\([\s\S]*?probeToolchain\(ctx\.projectDir\)/.test(src),
    );
    ok(
      "the handler's restore runs whatever the inner half does",
      /finally\s*\{\s*interrupt\.restore\(\);/.test(outer),
      outer.slice(-300),
    );

    ok("cleanup reaches killSandbox", src.includes('import("../preview/e2b-service.js")'));

    // This used to compare the two imports' positions IN THE FILE, which was
    // true only while they sat in the same function. Once `killSandbox`'s
    // import moved into `registerCleanup`, source position stopped proving
    // anything about execution order and the case went red on correct code —
    // bite #35's "a case that pins HOW instead of WHAT", again.
    //
    // What actually has to hold: in EVERY function that registers cleanup, the
    // registration happens after the build LOOP has been imported, because
    // that import is what pulls e2b-service into the graph. (Until 2026-12-18
    // the loop was inside `src/server/routes/build.js` and this matched that
    // path; the module moved, so the pattern names the module and not the
    // relative depth — pinning the prefix is the same bite 35 this comment is
    // already about.) Importing it cold
    // hangs (bite #9), so a cleanup that imports it first is a cleanup that
    // hangs — worse than none. Checked per call site, so a third one cannot be
    // added in the wrong order.
    // The declaration matches the same text, so it is filtered out — without
    // this the case reports the definition as a call site in the wrong order,
    // which is a red on nothing.
    const allMatches = [...src.matchAll(/registerCleanup\(/g)].map((m) => m.index!);
    const callSites = allMatches.filter((at) => !src.slice(0, at).endsWith("function "));
    ok("the declaration was filtered out", allMatches.length === callSites.length + 1, `${allMatches.length} matches, ${callSites.length} calls`);
    ok("cleanup is registered somewhere", callSites.length >= 1);
    for (const at of callSites) {
      const fnStart = Math.max(
        src.lastIndexOf("async function ", at),
        src.lastIndexOf("function ", at),
      );
      const before = src.slice(fnStart, at);
      ok(
        `the registration at ${at} happens after the build loop is imported in the same function`,
        /import\("[^"]*build\/run-fast-build\.js"\)/.test(before) || /await turnRunner\(/.test(before),
        `no loop import between the function start (${fnStart}) and the call`,
      );
    }
    // Since phase 2, M2 the import goes through `turnRunner`, which picks the
    // loop by driver. That only keeps the property if BOTH of its branches
    // import a loop that itself pulls e2b-service in.
    const runnerAt = src.indexOf("export async function turnRunner(");
    const runner = runnerAt < 0 ? "" : src.slice(runnerAt, src.indexOf("\n}\n", runnerAt));
    ok("turnRunner exists", runnerAt >= 0);
    ok("turnRunner's local branch imports the local agent",
      /import\("[^"]*build\/run-local-agent\.js"\)/.test(runner));
    ok("turnRunner's e2b branch imports the build loop",
      /import\("[^"]*build\/run-fast-build\.js"\)/.test(runner));
    ok("and the local agent pulls e2b-service in, as the build loop does",
      /from "\.\.\/preview\/e2b-service\.js"/.test(await readFile("src/build/run-local-agent.ts", "utf8")));

    // The money sentence. If this text goes, an interrupted e2b build leaves a
    // billing VM and says nothing about it.
    ok(
      "the e2b remedy names the billing, not just the sandbox",
      /BILLING/.test(src) && /idle timeout/.test(src),
      "expected the e2b ifUnfinished text to mention billing and the idle timeout",
    );
    // Per platform since 2026-12-22 (local-shell.ts portHint): lsof on POSIX,
    // netstat and taskkill on Windows. The property is the PORT, not the tool.
    const { portHint } = await import("../src/preview/local-shell.js");
    ok(
      "the local remedy names the port to look at",
      /portHint\(process\.platform, \[5173, 3001\]\)/.test(src) &&
        /lsof -i :5173/.test(portHint("linux", [5173, 3001])) &&
        /:5173/.test(portHint("win32", [5173, 3001])),
    );
    ok("an interrupt records the build rather than leaving the row open", /markBuildFailed\(/.test(src));
  }

  {
    const src = await readFile("src/cli/interrupt.ts", "utf8");
    ok(
      "every cleanup step is REQUIRED to carry a by-hand remedy",
      /readonly ifUnfinished: string;/.test(src) && !/ifUnfinished\?:/.test(src),
      "ifUnfinished must not be optional: a step with no answer to \"it failed, now what?\" is unfinished",
    );
  }
}

main().then(() => {
  console.log(failures === 0 ? "\nAll CLI interrupt cases passed." : `\n${failures} CLI interrupt case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("CLI interrupt test crashed:", err);
  process.exit(1);
});
