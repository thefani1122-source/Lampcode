/**
 * THE HOST COMMAND, DRIVEN END TO END WITH NO BUILD ROUTE AND NO WINDOW.
 * Run by `npm test`. Costs nothing, needs no Electron, no display and no E2B.
 *
 * `HostDeps` exists so this suite can exist: every heavy thing the command
 * touches — the build loop, the store, the driver, the two approval registries
 * — arrives as an argument, so the whole command runs against fakes and the
 * cases below are about BEHAVIOUR rather than about the shape of the source.
 *
 * The load-bearing case is "an approval is routed WHILE the build is running".
 * It is the entire reason this command exists, and it is the one property a
 * plausible implementation gets wrong: `for await` runs the body to completion
 * before pulling the next line, so an awaited build stops stdin from being read
 * for exactly as long as the build lasts. That version passes every other case
 * here. So the build is held open on purpose and the approval has to land
 * before it is released, with an anti-vacuity case proving the approval had not
 * already been routed before the line was sent.
 *
 * The second shape worth naming: "a second build is refused" is cheap to pass
 * by refusing everything, so there is a case that a second build AFTER the
 * first finishes is accepted, and that it gets a fresh session.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { host } from "../src/cli/host.js";
import type { HostContext, HostDeps } from "../src/cli/host.js";
import type { LoadedConfig } from "../src/cli/config.js";
import type { InterruptHandle } from "../src/cli/interrupt.js";
import { DESKTOP_PROTOCOL_VERSION } from "../src/desktop/event-protocol.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

const CONFIG: LoadedConfig = {
  apply: new Map(), sources: new Map(), files: [], problems: [], warnings: [],
};

type Frame = {
  v: number; kind: string; seq: number; at: number;
  event?: string; data?: Record<string, unknown>;
  scope?: string; message?: string; status?: string; detail?: string;
  text?: string; tone?: string | null;
  command?: string; ok?: boolean; refused?: boolean; lines?: string[];
  turns?: Array<{ prompt: string; reply: string }>;
  servers?: Array<{ name: string; scope: string; approved: boolean; runs: string; fingerprint: string }>;
};

/** A line source a case can push to and close, so commands can interleave with a build. */
function feeder(): {
  lines: AsyncIterable<string>;
  send: (line: string) => void;
  end: () => void;
} {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  const lines = (async function* (): AsyncGenerator<string> {
    for (;;) {
      while (queue.length > 0) yield queue.shift() as string;
      if (closed) return;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  })();
  return {
    lines,
    send(line) { queue.push(line); const w = wake; wake = null; w?.(); },
    end() { closed = true; const w = wake; wake = null; w?.(); },
  };
}

/** A build that reports when it has started and finishes only when told to. */
function heldBuild(): {
  run: () => Promise<void>;
  started: Promise<void>;
  release: () => void;
  throwWith: (message: string) => void;
} {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let finish!: () => void;
  let fail!: (err: Error) => void;
  const held = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  return {
    started,
    release: () => finish(),
    throwWith: (message) => fail(new Error(message)),
    run: async () => { markStarted(); await held; },
  };
}

interface Harness {
  ctx: HostContext;
  deps: HostDeps;
  out: string[];
  err: string[];
  frames: () => Frame[];
  order: string[];
  calls: {
    build: Array<{ sessionId: string; projectId: string; prompt: string; userId: string }>;
    approve: Array<{ toolCallId: string; sessionId: string; approved: boolean }>;
    answer: Array<{ toolCallId: string; sessionId: string; answer: string }>;
    stop: string[];
    undo: boolean[];
    memory: number;
    forget: number;
    history: string[];
    mcpList: number;
    mcpApprove: Array<{ name: string; fingerprint: string }>;
  };
  sessionsSeenByCleanup: () => string;
  /** The reporter the host handed to installPieces — the one a real build reports through. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  reporter: () => any;
}

function harness(opts: {
  lines: AsyncIterable<string>;
  runBuild?: HostDeps["runBuild"];
  readyToBuild?: HostDeps["readyToBuild"];
  approvalTaken?: boolean;
  answerTaken?: boolean;
  isTty?: boolean;
  undoResult?: { lines: string[]; refused: boolean; failed: boolean };
  undoThrows?: string;
}): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const order: string[] = [];
  const calls: Harness["calls"] = { build: [], approve: [], answer: [], stop: [], undo: [], memory: 0, forget: 0, history: [], mcpList: 0, mcpApprove: [] };
  let sessionReader: () => string = () => "<never registered>";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let installedReporter: any = null;
  let minted = 0;

  const ctx: HostContext = {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    projectDir: "/tmp/project",
    storeDir: "/tmp/store",
    driverName: "local",
    config: CONFIG,
  };

  const interrupt: InterruptHandle = {
    onStop: () => { /* the host registers nothing itself */ },
    interrupted: () => false,
    restore: () => { order.push("interrupt.restore"); },
    stop: async (signal) => { calls.stop.push(signal); return []; },
  };

  const deps: HostDeps = {
    readyToBuild: opts.readyToBuild ?? (async () => { order.push("readyToBuild"); return null; }),
    installPieces: async (_ctx, reporter) => {
      installedReporter = reporter;
      order.push("installPieces");
      return { restore: () => { order.push("pieces.restore"); } };
    },
    registerCleanup: (_c, _i, _p, currentSession) => {
      order.push("registerCleanup");
      sessionReader = currentSession;
    },
    installInterruptHandler: () => { order.push("installInterruptHandler"); return interrupt; },
    identity: () => {
      minted += 1;
      return { projectId: "proj-1", sessionId: `session-${minted}`, userId: "user-1" };
    },
    runBuild: opts.runBuild ?? (async (sessionId, projectId, prompt, userId) => {
      calls.build.push({ sessionId, projectId, prompt, userId });
    }),
    resolveApproval: async (toolCallId, sessionId, approved) => {
      calls.approve.push({ toolCallId, sessionId, approved });
      return opts.approvalTaken ?? true;
    },
    resolveAnswer: async (toolCallId, sessionId, answer) => {
      calls.answer.push({ toolCallId, sessionId, answer });
      return opts.answerTaken ?? true;
    },
    undo: async (_dir, force) => {
      calls.undo.push(force);
      if (opts.undoThrows !== undefined) throw new Error(opts.undoThrows);
      return opts.undoResult ?? { lines: ["UNDO-LINE"], refused: false, failed: false };
    },
    memory: async () => { calls.memory += 1; return ["MEMORY-LINE"]; },
    forget: async () => { calls.forget += 1; return ["FORGET-LINE"]; },
    history: async (projectId) => {
      calls.history.push(projectId);
      return [{ prompt: "earlier ask", reply: "earlier answer" }];
    },
    mcpList: async () => {
      calls.mcpList += 1;
      return { lines: ["MCP-LINE"], servers: [{ name: "notes", scope: "project", approved: false, runs: "node s.js", fingerprint: "fp1" }] };
    },
    mcpApprove: async (_dir, name, fingerprint) => {
      calls.mcpApprove.push({ name, fingerprint });
      return { ok: fingerprint === "fp1", lines: [fingerprint === "fp1" ? "APPROVED" : "CHANGED"] };
    },
    lines: opts.lines,
    isTty: opts.isTty ?? false,
  };

  return {
    ctx, deps, out, err, order, calls,
    frames: () => out.map((l) => JSON.parse(l) as Frame),
    sessionsSeenByCleanup: () => sessionReader(),
    reporter: () => installedReporter,
  };
}

const V = DESKTOP_PROTOCOL_VERSION;
const buildLine = (prompt: string) => JSON.stringify({ v: V, kind: "command", command: "build", prompt });
const approveLine = (toolCallId: string, sessionId: string, approved: boolean) =>
  JSON.stringify({ v: V, kind: "command", command: "approve", toolCallId, sessionId, approved });
const answerLine = (toolCallId: string, sessionId: string, answer: string) =>
  JSON.stringify({ v: V, kind: "command", command: "answer", toolCallId, sessionId, answer });
const cancelLine = JSON.stringify({ v: V, kind: "command", command: "cancel" });
const undoLine = (force: unknown) => JSON.stringify({ v: V, kind: "command", command: "undo", force });
const memoryLine = JSON.stringify({ v: V, kind: "command", command: "memory" });
const forgetLine = JSON.stringify({ v: V, kind: "command", command: "forget" });
const historyLine = JSON.stringify({ v: V, kind: "command", command: "history" });
const mcpLine = JSON.stringify({ v: V, kind: "command", command: "mcp" });
const mcpApproveLine = (name: unknown, fingerprint: unknown) =>
  JSON.stringify({ v: V, kind: "command", command: "mcp_approve", name, fingerprint });

const hostCode = stripComments(readFileSync("src/cli/host.ts", "utf8"));
const rawHostCode = readFileSync("src/cli/host.ts", "utf8");

async function main(): Promise<void> {
  // The stripper's own guard (bite #27). This file is half header comment, so a
  // size ratio alone is a weak signal; what the greedy `/*…*/` bug destroys is
  // code at the END of the file, so that is what is checked.
  ok("the comment stripper leaves the code behind",
    hostCode.includes("interrupt.restore()") && hostCode.includes("parseShellCommand(line)") &&
    hostCode.length > rawHostCode.length * 0.3,
    `${hostCode.length} of ${rawHostCode.length}`);

  // ── 1. a plain turn: ready, building, idle, stopping ──────────────────────
  {
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("make me a todo app"));
    f.end();
    const code = await done;

    ok("a plain turn exits 0", code === 0, String(code));
    ok("the build was run once with the prompt", h.calls.build.length === 1 &&
      h.calls.build[0]?.prompt === "make me a todo app", JSON.stringify(h.calls.build));
    ok("it carries the project and user from identity()",
      h.calls.build[0]?.projectId === "proj-1" && h.calls.build[0]?.userId === "user-1");
    const statuses = h.frames().filter((fr) => fr.kind === "status").map((fr) => fr.status);
    ok("it opens with ready and closes with stopping",
      statuses[0] === "ready" && statuses[statuses.length - 1] === "stopping", JSON.stringify(statuses));
    ok("building precedes idle, and both happened",
      statuses.indexOf("building") >= 0 && statuses.indexOf("idle") >= 0 &&
      statuses.indexOf("building") < statuses.indexOf("idle"), JSON.stringify(statuses));
    ok("no problem frame on a clean turn", h.frames().every((fr) => fr.kind !== "problem"),
      JSON.stringify(h.frames().filter((fr) => fr.kind === "problem")));
  }

  // ── 2. THE one that matters: an approval lands DURING the build ───────────
  // An implementation that awaits the build inside the line loop passes every
  // other case in this file and fails exactly here.
  {
    const build = heldBuild();
    const f = feeder();
    const h = harness({ lines: f.lines, runBuild: build.run });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("build something that writes a file"));
    await build.started;

    ok("no approval has been routed yet", h.calls.approve.length === 0);
    f.send(approveLine("call-1", "session-1", true));
    // Yield until the loop has had a chance to read the line. Bounded, so a
    // regression is a red rather than a hang.
    for (let i = 0; i < 200 && h.calls.approve.length === 0; i++) await new Promise((r) => setImmediate(r));

    ok("an approval is routed while the build is still running",
      h.calls.approve.length === 1 && h.calls.approve[0]?.approved === true,
      JSON.stringify(h.calls.approve));
    ok("the build really was still running when it was routed",
      h.frames().filter((fr) => fr.status === "idle").length === 0,
      JSON.stringify(h.frames().map((fr) => fr.status ?? fr.kind)));
    ok("the approval carries the session the window named",
      h.calls.approve[0]?.sessionId === "session-1" && h.calls.approve[0]?.toolCallId === "call-1");

    f.send(answerLine("call-2", "session-1", "the blue one"));
    for (let i = 0; i < 200 && h.calls.answer.length === 0; i++) await new Promise((r) => setImmediate(r));
    ok("an answer is routed while the build is still running",
      h.calls.answer.length === 1 && h.calls.answer[0]?.answer === "the blue one",
      JSON.stringify(h.calls.answer));

    build.release();
    f.end();
    ok("the turn still exits 0 afterwards", (await done) === 0);
  }

  // ── 3. a DENIAL is routed as a denial, not dropped ─────────────────────────
  {
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.send(approveLine("call-9", "session-1", false));
    f.end();
    await done;
    ok("a denial reaches resolveApproval as approved: false",
      h.calls.approve.length === 1 && h.calls.approve[0]?.approved === false,
      JSON.stringify(h.calls.approve));
  }

  // ── 4. a second build is REFUSED, not queued ───────────────────────────────
  {
    const build = heldBuild();
    const f = feeder();
    const h = harness({ lines: f.lines, runBuild: build.run });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("first"));
    await build.started;
    f.send(buildLine("second"));
    for (let i = 0; i < 200 && h.frames().every((fr) => fr.kind !== "problem"); i++) {
      await new Promise((r) => setImmediate(r));
    }

    const problem = h.frames().find((fr) => fr.kind === "problem");
    ok("a second build while one runs is refused", problem !== undefined, JSON.stringify(h.frames()));
    ok("the refusal says a build is already running",
      (problem?.message ?? "").includes("already running"), problem?.message ?? "");
    ok("the refusal says it was refused rather than queued",
      (problem?.message ?? "").includes("queued"), problem?.message ?? "");
    ok("the second build was NOT started", h.calls.build.length === 0 && problem !== undefined,
      JSON.stringify(h.calls.build));

    build.release();
    f.end();
    await done;
  }

  // ── 5. anti-vacuity: a second build AFTER the first is accepted, with a new
  //       session. The cheap way to pass case 4 is to refuse every build.
  {
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("first"));
    for (let i = 0; i < 200 && !h.frames().some((fr) => fr.status === "idle"); i++) {
      await new Promise((r) => setImmediate(r));
    }
    f.send(buildLine("second"));
    for (let i = 0; i < 200 && h.calls.build.length < 2; i++) await new Promise((r) => setImmediate(r));
    f.end();
    await done;

    ok("two sequential builds both run", h.calls.build.length === 2, JSON.stringify(h.calls.build));
    ok("the second build gets a FRESH session id",
      h.calls.build[0]?.sessionId !== h.calls.build[1]?.sessionId,
      JSON.stringify(h.calls.build.map((b) => b.sessionId)));
    ok("both land on the same project",
      h.calls.build[0]?.projectId === h.calls.build[1]?.projectId);
    ok("no refusal was emitted for the second one",
      h.frames().every((fr) => fr.kind !== "problem"),
      JSON.stringify(h.frames().filter((fr) => fr.kind === "problem")));
    ok("the cleanup's session reader follows the latest turn",
      h.sessionsSeenByCleanup() === h.calls.build[1]?.sessionId,
      `${h.sessionsSeenByCleanup()} vs ${h.calls.build[1]?.sessionId}`);
  }

  // ── 6. cancel ─────────────────────────────────────────────────────────────
  {
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.send(cancelLine);
    f.end();
    await done;
    const problem = h.frames().find((fr) => fr.kind === "problem");
    ok("cancel with nothing building is refused", problem !== undefined);
    ok("the refusal says there is nothing to cancel",
      (problem?.message ?? "").includes("nothing"), problem?.message ?? "");
    ok("nothing was stopped", h.calls.stop.length === 0, JSON.stringify(h.calls.stop));
  }
  {
    const build = heldBuild();
    const f = feeder();
    const h = harness({ lines: f.lines, runBuild: build.run });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("something long"));
    await build.started;
    f.send(cancelLine);
    for (let i = 0; i < 200 && h.calls.stop.length === 0; i++) await new Promise((r) => setImmediate(r));
    ok("cancel during a build stops the interrupt handler",
      h.calls.stop.length === 1, JSON.stringify(h.calls.stop));
    ok("cancel during a build says it is stopping",
      h.frames().some((fr) => fr.kind === "status" && fr.status === "stopping"),
      JSON.stringify(h.frames().map((fr) => fr.status ?? fr.kind)));
    ok("cancel during a build emits no refusal",
      h.frames().every((fr) => fr.kind !== "problem"),
      JSON.stringify(h.frames().filter((fr) => fr.kind === "problem")));
    build.release();
    f.end();
    await done;
  }

  // ── 7. a throwing build is reported and the host STAYS UP ─────────────────
  {
    // A host that does NOT catch the build's rejection kills this process with
    // an unhandled rejection rather than failing a case — and a crash with no
    // case name attached is worse than a red (bite #27). So the escape is
    // caught for the length of this case and REPORTED as the failure it is.
    const escaped: string[] = [];
    const onEscape = (err: unknown): void => {
      escaped.push(err instanceof Error ? err.message : String(err));
    };
    process.on("unhandledRejection", onEscape);

    const build = heldBuild();
    const f = feeder();
    const h = harness({ lines: f.lines, runBuild: build.run });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("one that breaks"));
    await build.started;
    build.throwWith("the sandbox went away");
    for (let i = 0; i < 200 && h.frames().every((fr) => fr.kind !== "problem"); i++) {
      await new Promise((r) => setImmediate(r));
    }

    const problem = h.frames().find((fr) => fr.kind === "problem");
    ok("a throwing build becomes a problem frame", problem !== undefined, JSON.stringify(h.frames()));
    ok("the problem names the reason",
      (problem?.message ?? "").includes("the sandbox went away"), problem?.message ?? "");
    ok("the build is still reported as finished, so the window stops spinning",
      h.frames().some((fr) => fr.status === "idle"),
      JSON.stringify(h.frames().map((fr) => fr.status ?? fr.kind)));

    // Still listening: a command after the failure is still served.
    f.send(approveLine("call-after", "session-1", true));
    for (let i = 0; i < 200 && h.calls.approve.length === 0; i++) await new Promise((r) => setImmediate(r));
    ok("the host is still listening after a build throws", h.calls.approve.length === 1);
    f.end();
    let code: number | string = "it threw instead of returning";
    try { code = await done; } catch (err) { code = `threw: ${err instanceof Error ? err.message : String(err)}`; }
    ok("and it exits 0, not with the build's failure", code === 0, String(code));

    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    process.off("unhandledRejection", onEscape);
    ok("the build's failure does not escape the host as an unhandled rejection",
      escaped.length === 0, escaped.join(" | "));
  }

  // ── 8. a resolve that takes nothing is REPORTED ───────────────────────────
  {
    const f = feeder();
    const h = harness({ lines: f.lines, approvalTaken: false, answerTaken: false });
    const done = host(h.ctx, h.deps);
    f.send(approveLine("call-stale", "session-7", true));
    f.send(answerLine("q-stale", "session-7", "hello"));
    f.end();
    await done;
    const problems = h.frames().filter((fr) => fr.kind === "problem");
    ok("an approval nobody is waiting for is reported", problems.length === 2, String(problems.length));
    ok("the report names the tool call and the session",
      (problems[0]?.message ?? "").includes("call-stale") && (problems[0]?.message ?? "").includes("session-7"),
      problems[0]?.message ?? "");
    ok("the answer's report names its own id",
      (problems[1]?.message ?? "").includes("q-stale"), problems[1]?.message ?? "");
  }

  // ── 9. an unreadable line is refused and the host keeps going ─────────────
  {
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.send("this is not json");
    f.send(JSON.stringify({ v: V, kind: "command", command: "teleport" }));
    f.send("   ");
    f.send(buildLine("still works"));
    f.end();
    await done;
    const problems = h.frames().filter((fr) => fr.kind === "problem");
    ok("two unreadable lines are refused, a blank one ignored", problems.length === 2,
      JSON.stringify(problems.map((p) => p.message)));
    ok("every refusal carries a sentence",
      problems.every((p) => (p.message ?? "").length > 15), JSON.stringify(problems));
    ok("a good command after bad ones still builds", h.calls.build.length === 1);
  }

  // ── 10. stdout carries frames and NOTHING else ────────────────────────────
  {
    const f = feeder();
    const h = harness({ lines: f.lines, isTty: true });
    const done = host(h.ctx, h.deps);
    f.send("not json");
    f.send(buildLine("x"));
    f.end();
    await done;

    let allParse = true;
    for (const line of h.out) {
      try {
        const parsed = JSON.parse(line) as Frame;
        if (typeof parsed.v !== "number" || typeof parsed.seq !== "number" || !parsed.kind) allParse = false;
      } catch { allParse = false; }
    }
    ok("every stdout line is a versioned, sequenced frame", allParse && h.out.length > 0,
      h.out.filter((l) => { try { JSON.parse(l); return false; } catch { return true; } }).join(" | "));
    ok("the human line goes to stderr when stdout is a tty", h.err.length === 1, JSON.stringify(h.err));
    ok("that line points at the commands a person should use instead",
      (h.err[0] ?? "").includes("lampcode build"), h.err[0] ?? "");
    ok("seq is strictly increasing across the session",
      h.frames().every((fr, i) => fr.seq === i + 1),
      JSON.stringify(h.frames().map((fr) => fr.seq)));
  }
  {
    const f = feeder();
    const h = harness({ lines: f.lines, isTty: false });
    const done = host(h.ctx, h.deps);
    f.end();
    await done;
    ok("nothing is printed to stderr when stdout is not a tty", h.err.length === 0, JSON.stringify(h.err));
  }

  // ── 11. a machine that cannot build says so to the WINDOW and installs
  //        nothing. The reason itself has already gone to stderr upstream.
  {
    const f = feeder();
    const h = harness({ lines: f.lines, readyToBuild: async () => 1 });
    f.send(buildLine("never read"));
    f.end();
    const code = await host(h.ctx, h.deps);
    ok("it returns the code readyToBuild gave", code === 1, String(code));
    ok("the window is told, rather than seeing a silent exit",
      h.frames().some((fr) => fr.kind === "problem"), JSON.stringify(h.frames()));
    ok("no seam was installed", !h.order.includes("installPieces"), JSON.stringify(h.order));
    ok("no line was read", h.calls.build.length === 0);
  }

  // ── 12. order: the seams go in before the cleanup, and both come out ──────
  {
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.end();
    await done;
    const i = (s: string) => h.order.indexOf(s);
    ok("installPieces precedes registerCleanup",
      i("installPieces") >= 0 && i("registerCleanup") >= 0 && i("installPieces") < i("registerCleanup"),
      JSON.stringify(h.order));
    ok("readyToBuild precedes installPieces",
      i("readyToBuild") >= 0 && i("readyToBuild") < i("installPieces"), JSON.stringify(h.order));
    ok("the pieces are restored", i("pieces.restore") >= 0, JSON.stringify(h.order));
    ok("the interrupt handler is restored", i("interrupt.restore") >= 0, JSON.stringify(h.order));
  }

  // ── 13. the pipe closing WAITS for a build in flight ──────────────────────
  // `pieces.restore()` unregisters the reporter; doing it under a live build is
  // how a build's last events reach nobody.
  {
    const build = heldBuild();
    const f = feeder();
    const h = harness({ lines: f.lines, runBuild: build.run });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("long one"));
    await build.started;
    f.end();
    for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));

    ok("the host has not returned while the build runs",
      !h.order.includes("pieces.restore"), JSON.stringify(h.order));
    ok("it says it is waiting for the build",
      h.frames().some((fr) => fr.kind === "status" && (fr.detail ?? "").includes("waiting")),
      JSON.stringify(h.frames().map((fr) => `${fr.status ?? fr.kind}:${fr.detail ?? ""}`)));

    build.release();
    ok("it exits 0 once the build finishes", (await done) === 0);
    const order = h.order;
    ok("the seams come out only after the build finished", order.includes("pieces.restore"));
    ok("the build's own idle status was framed before the seams came out",
      h.frames().some((fr) => fr.status === "idle"),
      JSON.stringify(h.frames().map((fr) => fr.status ?? fr.kind)));
  }

  // ── 14. the loop does not await the build, pinned at the source ───────────
  // Behaviour is proved above; this names the shape so a future edit that
  // reintroduces the await is refused with the reason attached rather than
  // failing one case whose connection to the cause is not obvious.
  {
    // The property: the only `await deps.runBuild(...)` lives inside a function
    // the loop STARTS rather than awaits. Reverting to an awaited call in the
    // loop body deletes `const run = async`, so the ordering check goes red.
    ok("the build is dispatched exactly once in the code",
      hostCode.split("deps.runBuild").length - 1 === 1,
      String(hostCode.split("deps.runBuild").length - 1));
    ok("the build is awaited inside a helper, not in the loop body",
      hostCode.includes("const run = async") &&
      hostCode.indexOf("const run = async") < hostCode.indexOf("deps.runBuild"),
      "an `await deps.runBuild(...)` in the loop body stops stdin being read for the whole build");
    ok("that helper is started, not awaited",
      hostCode.includes("current = run()") && !hostCode.includes("await run()"));
    ok("the header explains why", rawHostCode.includes("THE LINE LOOP MUST NOT AWAIT THE BUILD"));
  }

  // ── 15. import safety (bite #9) ───────────────────────────────────────────
  {
    for (const banned of ["server/routes/build.js", "preview/e2b-service.js", "db/index.js", "socket.io"]) {
      ok(`it does not statically import ${banned}`, !hostCode.includes(`from "../${banned}"`) &&
        !hostCode.includes(`"${banned}"`), banned);
    }
    const probe = "import('./src/cli/host.ts').then(() => { console.log('imported'); });";
    let out = "";
    let threw = "";
    try {
      out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", probe], {
        cwd: process.cwd(), encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      threw = (err as { signal?: string }).signal === "SIGTERM"
        ? "the import did not exit within 20s — something it loads is holding the event loop open"
        : String((err as { message?: string }).message).slice(0, 200);
    }
    ok("importing host.ts in a fresh process exits on its own",
      threw === "" && out.includes("imported"), threw || out.trim());
  }

  // ── 16b. history and MCP approval from the window (2026-12-25) ───────────
  {
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.send(historyLine);
    f.send(mcpLine);
    f.send(mcpApproveLine("notes", "fp1"));
    f.send(mcpApproveLine("notes", "fp-stale"));
    f.end();
    ok("the host exits 0", (await done) === 0);
    const rs = h.frames().filter((fr) => fr.kind === "result");
    ok("history, mcp and two approvals are each answered, in order",
      rs.map((r) => r.command).join(",") === "history,mcp,mcp_approve,mcp_approve", rs.map((r) => r.command).join(","));
    ok("history is read for THIS folder's project", JSON.stringify(h.calls.history) === '["proj-1"]', JSON.stringify(h.calls.history));
    ok("and carries the turns themselves, not only a sentence",
      rs[0]?.turns?.[0]?.prompt === "earlier ask" && rs[0]?.turns?.[0]?.reply === "earlier answer", JSON.stringify(rs[0]));
    ok("mcp carries the server rows, with the fingerprint the window must send back",
      rs[1]?.servers?.[0]?.name === "notes" && rs[1]?.servers?.[0]?.fingerprint === "fp1");
    ok("an approval reaches the dependency with the fingerprint as sent",
      JSON.stringify(h.calls.mcpApprove) === '[{"name":"notes","fingerprint":"fp1"},{"name":"notes","fingerprint":"fp-stale"}]');
    ok("a refused approval is not ok and says refused", rs[3]?.ok === false && rs[3]?.refused === true);
  }
  {
    // An approval must name the definition it approves.
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.send(mcpApproveLine("notes", undefined));
    f.send(mcpApproveLine(undefined, "fp1"));
    f.send(mcpApproveLine("notes", ""));
    f.end();
    await done;
    ok("an approval without a name or a fingerprint never runs", h.calls.mcpApprove.length === 0);
    ok("and each is a problem saying what was missing",
      h.frames().filter((fr) => fr.kind === "problem" && /mcp_approve needs/.test(fr.message ?? "")).length === 3);
  }
  {
    // Mid-turn: reading is fine, approving is not.
    const f = feeder();
    const build = heldBuild();
    const h = harness({ lines: f.lines, runBuild: async () => build.run() });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("make a thing"));
    await build.started;
    f.send(historyLine);
    f.send(mcpApproveLine("notes", "fp1"));
    await new Promise((r) => setTimeout(r, 50));
    const during = h.frames().filter((fr) => fr.kind === "result");
    ok("during a turn, history is still answered", during[0]?.command === "history" && during[0]?.ok === true);
    ok("but an approval is refused, and never reaches the trust record",
      during[1]?.command === "mcp_approve" && during[1]?.ok === false && h.calls.mcpApprove.length === 0, JSON.stringify(during));
    build.release();
    f.end();
    await done;
  }

  // ── 16. undo, memory and forget from the window (2026-12-22) ──────────────
  {
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.send(undoLine(false));
    f.send(undoLine(true));
    f.send(memoryLine);
    f.send(forgetLine);
    f.end();
    ok("the host exits 0", (await done) === 0);
    ok("undo reaches the dependency with force as sent", JSON.stringify(h.calls.undo) === "[false,true]", JSON.stringify(h.calls.undo));
    const results = h.frames().filter((fr) => fr.kind === "result");
    ok("each command is answered with a result frame, in order",
      results.map((r) => r.command).join(",") === "undo,undo,memory,forget", results.map((r) => r.command).join(","));
    ok("a result carries the lines to show", results[2]?.lines?.[0] === "MEMORY-LINE" && results[3]?.lines?.[0] === "FORGET-LINE");
    ok("memory and forget ran once each", h.calls.memory === 1 && h.calls.forget === 1);
  }
  {
    // An undo without `force` is a problem, not an undo — absent is not a decision.
    const f = feeder();
    const h = harness({ lines: f.lines });
    const done = host(h.ctx, h.deps);
    f.send(JSON.stringify({ v: V, kind: "command", command: "undo" }));
    f.send(undoLine("yes"));
    f.end();
    await done;
    ok("an undo with no force, or a non-boolean one, never runs", h.calls.undo.length === 0);
    ok("and each is reported as a problem",
      h.frames().filter((fr) => fr.kind === "problem" && /undo needs force/.test(fr.message ?? "")).length === 2);
  }
  {
    // A refused undo is SAID to be refused, so the window can offer force.
    const f = feeder();
    const h = harness({ lines: f.lines, undoResult: { lines: ["changed since"], refused: true, failed: false } });
    const done = host(h.ctx, h.deps);
    f.send(undoLine(false));
    f.end();
    await done;
    const r = h.frames().find((fr) => fr.kind === "result");
    ok("a refused undo is not ok, and says refused", r?.ok === false && r?.refused === true);
  }
  {
    // An undo that throws is reported, and the host stays up.
    const f = feeder();
    const h = harness({ lines: f.lines, undoThrows: "disk on fire" });
    const done = host(h.ctx, h.deps);
    f.send(undoLine(false));
    f.send(memoryLine);
    f.end();
    ok("the host survives a throwing undo", (await done) === 0);
    const rs = h.frames().filter((fr) => fr.kind === "result");
    ok("the failure is in the result, with its reason", rs[0]?.ok === false && /disk on fire/.test(rs[0]?.lines?.join(" ") ?? ""));
    ok("and the next command still runs", rs[1]?.command === "memory" && rs[1]?.ok === true);
  }
  {
    // Not during a turn.
    const f = feeder();
    const build = heldBuild();
    const h = harness({ lines: f.lines, runBuild: async () => build.run() });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("make a thing"));
    await build.started;
    f.send(undoLine(true));
    f.send(forgetLine);
    f.send(memoryLine);
    await new Promise((r) => setTimeout(r, 50));
    const during = h.frames().filter((fr) => fr.kind === "result");
    ok("during a turn, undo, forget and memory are each refused",
      during.length === 3 && during.every((r) => r.ok === false && /A turn is running/.test(r.lines?.join(" ") ?? "")),
      JSON.stringify(during));
    ok("and none of them reached its dependency", h.calls.undo.length === 0 && h.calls.forget === 0 && h.calls.memory === 0);
    build.release();
    await new Promise((r) => setTimeout(r, 20));
    f.send(undoLine(false));
    f.end();
    await done;
    ok("after the turn, undo runs", h.calls.undo.length === 1);
  }
  {
    // The window's main view: line frames, rendered by the terminal's table.
    const f = feeder();
    // eslint-disable-next-line prefer-const
    let h: Harness;
    h = harness({
      lines: f.lines,
      runBuild: async (sessionId) => {
        const r = h.reporter();
        r.thinking(sessionId, { text: "Reading your project…", sessionId, internal: true });
        r.emitToRoom(sessionId, "build:message", { text: "Fixed it. No newline at the end", sessionId });
      },
    });
    const done = host(h.ctx, h.deps);
    f.send(buildLine("fix it"));
    f.end();
    await done;
    const lines = h.frames().filter((fr) => fr.kind === "line").map((fr) => fr.text);
    ok("a pipeline status becomes a line a person reads", lines.includes("· Reading your project…"), JSON.stringify(lines));
    ok("the model's last words are flushed when the turn ends, not lost for want of a newline",
      lines.includes("Fixed it. No newline at the end"), JSON.stringify(lines));
    const statusAt = h.frames().findIndex((fr) => fr.kind === "status" && fr.status === "idle");
    const lastLineAt = h.frames().map((fr) => fr.kind).lastIndexOf("line");
    ok("…and before the turn is reported idle", lastLineAt >= 0 && lastLineAt < statusAt);
  }

  console.log(failures === 0 ? "\nAll cli-host cases passed" : `\n${failures} failure(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
