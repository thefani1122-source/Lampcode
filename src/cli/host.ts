/**
 * THE ENGINE, SERVED OVER A PIPE — what the desktop window talks to.
 *
 * `lampcode host` is the same build the terminal and the browser run. It is the
 * third SURFACE, not a third loop: `runFastBuild` is untouched, the three seams
 * are installed exactly as `lampcode build` installs them, and the only thing
 * that differs is which reporter is registered — `DesktopReporter`, which frames
 * every event as one JSON object per line.
 *
 * WHY A COMMAND RATHER THAN A LIBRARY CALL. `src/desktop/event-protocol.ts` has
 * the three measured reasons the window runs the engine in a separate process.
 * The short version: Electron pins its own Node and V8 ABI, a crashed build must
 * not take down the window that explains the crash, and this contract can be
 * driven by `npm test` with no Electron and no display.
 *
 * STDOUT CARRIES FRAMES AND NOTHING ELSE. One stray human line and every frame
 * after it is unparseable, so everything a person might read goes to stderr —
 * including the one line printed when someone runs this in a terminal by hand,
 * which otherwise looks like a hung command waiting on nothing.
 *
 * ONE BUILD AT A TIME, AND A SECOND REQUEST IS REFUSED RATHER THAN QUEUED. Two
 * builds in one directory have no serialisation between them (that is the first
 * of `localStoreLimitations`' four sentences), so a queue would be a promise
 * this cannot keep. A refusal says what is already running.
 *
 * THE LINE LOOP MUST NOT AWAIT THE BUILD, and this is the one thing here that
 * is easy to write wrongly and impossible to notice. `for await (const line of
 * lines)` runs the body to completion before it pulls the next line, so an
 * `await deps.runBuild(...)` inside the body stops stdin from being read for the
 * whole build — which is precisely when `approve`, `answer` and `cancel` arrive.
 * The build would then succeed while every approval sat unread in the pipe
 * until APPROVAL_TIMEOUT_MS denied it, i.e. the return channel would exist and
 * do nothing. So the build is STARTED and kept in `current`, the loop goes on
 * reading, and the pipe closing awaits whatever is still running before the
 * seams come out from under it.
 *
 * THE RETURN CHANNEL IS WHY THIS EXISTS AT ALL. `TerminalReporter` renders
 * `build:write_action_approval_required` and `build:question_asked` and cannot
 * answer either: the CLI has no way back, so an approval in a terminal waits out
 * APPROVAL_TIMEOUT_MS and is then denied. Here `approve` and `answer` arrive on
 * stdin and go straight to `resolveApproval` / `resolveAnswer`, which check the
 * session themselves — so a stale window cannot decide for a build it is not
 * watching.
 *
 * IMPORT SAFETY (bite #9). Everything heavy is a dynamic import inside a
 * function, as in `main.ts`, and the dependencies this needs from `main.ts` are
 * PASSED IN rather than imported, so this module can be loaded and driven by a
 * test without the build route, Drizzle or Redis coming with it.
 */

import { createInterface } from "node:readline";
import type { LoadedConfig } from "./config.js";
import type { InterruptHandle } from "./interrupt.js";
import { DesktopReporter } from "../desktop/desktop-reporter.js";
import { parseShellCommand, type HistoryTurn, type McpServerRow } from "../desktop/event-protocol.js";
import type { BuildReporter } from "../websocket/build-reporter.js";

export interface HostIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export interface HostContext {
  readonly io: HostIo;
  readonly projectDir: string;
  readonly storeDir: string;
  readonly driverName: "e2b" | "local";
  readonly config: LoadedConfig;
}

/**
 * What the host needs from `main.ts`, passed in rather than imported.
 *
 * It is dependency inversion for one concrete reason, not for tidiness: every
 * one of these reaches the build route, the store and the sandbox driver, so a
 * static import would put all three into any test that drives this file — and
 * importing the build route costs 1,646 ms and importing `e2b-service` hangs.
 * With them as arguments the whole command is drivable from fakes.
 */
export interface HostDeps {
  /** Returns an exit code when the machine cannot build, or null when it can. */
  readonly readyToBuild: (ctx: HostContext) => Promise<number | null>;
  /** Registers the three seams and returns a restore. */
  readonly installPieces: (
    ctx: HostContext,
    reporter: BuildReporter,
  ) => Promise<{ readonly restore: () => void | Promise<void> }>;
  /** Registers what an interrupt has to release. */
  readonly registerCleanup: (
    ctx: HostContext,
    interrupt: InterruptHandle,
    projectId: string,
    currentSession: () => string,
  ) => void;
  readonly installInterruptHandler: (opts: {
    io: HostIo;
    exit: (code: number) => void;
  }) => InterruptHandle;
  /** `{ projectId, sessionId, userId }` for this directory. */
  readonly identity: (projectDir: string) => {
    readonly projectId: string;
    readonly sessionId: string;
    readonly userId: string;
  };
  /** The build loop. Injected so a test never imports the route. */
  readonly runBuild: (
    sessionId: string,
    projectId: string,
    prompt: string,
    userId: string,
  ) => Promise<unknown>;
  /** Answers an approval. Injected for the same reason. */
  readonly resolveApproval: (
    toolCallId: string,
    sessionId: string,
    approved: boolean,
  ) => Promise<boolean>;
  /** Answers a question. */
  readonly resolveAnswer: (toolCallId: string, sessionId: string, answer: string) => Promise<boolean>;
  /** `undo`: the lines to show, and whether it refused (changed nothing) or stopped partway. */
  readonly undo: (
    projectDir: string,
    force: boolean,
  ) => Promise<{ readonly lines: readonly string[]; readonly refused: boolean; readonly failed: boolean }>;
  /** `memory`: the lines to show. Reads only. */
  readonly memory: (projectDir: string) => Promise<readonly string[]>;
  /** `forget`: the lines to show. */
  readonly forget: (projectDir: string) => Promise<readonly string[]>;
  /** `history`: earlier turns in this folder, oldest first. Reads only. */
  readonly history: (projectId: string) => Promise<readonly HistoryTurn[]>;
  /** `mcp`: the configured servers. Reads only — starts none of them. */
  readonly mcpList: (projectDir: string) => Promise<{ lines: readonly string[]; servers: readonly McpServerRow[] }>;
  /** `mcp_approve`: one project server, exactly as the window showed it. */
  readonly mcpApprove: (
    projectDir: string,
    name: string,
    fingerprint: string,
  ) => Promise<{ ok: boolean; lines: readonly string[] }>;
  /** Where the lines come from. Overridable so a test can feed them directly. */
  readonly lines?: AsyncIterable<string>;
  /** True when a person is watching stdout, so the explanatory line is printed. */
  readonly isTty?: boolean;
}

export async function host(ctx: HostContext, deps: HostDeps): Promise<number> {
  const reporter = new DesktopReporter({ write: ctx.io.out, lines: true });

  // Printed to STDERR, never stdout. Somebody will type this command; a command
  // that prints nothing and waits is indistinguishable from one that has hung.
  if (deps.isTty ?? process.stdout.isTTY) {
    ctx.io.err(
      "lampcode host speaks JSON lines on stdin and stdout. It is what the desktop window " +
        "talks to. For a build you type, use `lampcode build \"<prompt>\"` or `lampcode session`.",
    );
  }

  const notReady = await deps.readyToBuild(ctx);
  if (notReady !== null) {
    // The reason has already gone to stderr by way of `readyToBuild`. The frame
    // exists so the WINDOW knows too — a host that exits silently looks to it
    // exactly like a crash.
    reporter.problem("host", "this machine cannot build yet; the reason was printed to stderr");
    return notReady;
  }

  const interrupt = deps.installInterruptHandler({ io: ctx.io, exit: (code) => process.exit(code) });
  const identity = deps.identity(ctx.projectDir);
  let pieces: Awaited<ReturnType<typeof deps.installPieces>>;
  try {
    pieces = await deps.installPieces(ctx, reporter);
  } catch (err) {
    interrupt.restore();
    if (err instanceof Error && err.name === "LocalDatabaseBusyError") {
      reporter.problem("host", err.message);
      return 1;
    }
    throw err;
  }
  // Registered only after `installPieces`, for the reason `registerCleanup`
  // states: the sandbox step must come after the module graph holds
  // `e2b-service`, because importing that module cold hangs.
  let currentSessionId = identity.sessionId;
  deps.registerCleanup(ctx, interrupt, identity.projectId, () => currentSessionId);

  // The build in flight, or null. A PROMISE rather than a boolean because the
  // pipe closing has to wait for it: `pieces.restore()` below pulls the
  // reporter, the store and the driver out of their registries, and doing that
  // under a running build is how a build loses its last events.
  let current: Promise<void> | null = null;
  let turn = 0;

  try {
    reporter.status("ready", `${ctx.projectDir} · driver ${ctx.driverName}`);

    const lines = deps.lines ?? createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of lines) {
      if (line.trim() === "") continue;

      const read = parseShellCommand(line);
      if ("problem" in read) {
        reporter.problem("command", read.problem);
        continue;
      }
      const command = read.command;

      if (command.command === "approve") {
        // `resolveApproval` returns false when no approval is pending under
        // that id, or when it belongs to another session. Reported, because a
        // decision that reached nobody looks from the window exactly like one
        // that was acted on.
        const taken = await deps.resolveApproval(command.toolCallId, command.sessionId, command.approved);
        if (!taken) {
          reporter.problem(
            "command",
            `no approval is waiting for ${command.toolCallId} in session ${command.sessionId}. ` +
              `It may have already timed out, or it belongs to another build.`,
          );
        }
        continue;
      }

      if (command.command === "answer") {
        const taken = await deps.resolveAnswer(command.toolCallId, command.sessionId, command.answer);
        if (!taken) {
          reporter.problem(
            "command",
            `no question is waiting for ${command.toolCallId} in session ${command.sessionId}.`,
          );
        }
        continue;
      }

      if (command.command === "cancel") {
        if (current === null) {
          reporter.problem("command", "nothing is building, so there is nothing to cancel");
          continue;
        }
        reporter.status("stopping", "cancelled from the window");
        await interrupt.stop("cancel");
        continue;
      }

      // command.command === "build"
      if (command.command === "history" || command.command === "mcp" || command.command === "mcp_approve") {
        // Reading the conversation or the server list is safe mid-turn, but
        // an approval is not: the running turn's servers were decided when it
        // started, and an approval it cannot see reads as one that took.
        if (command.command === "mcp_approve" && current !== null) {
          reporter.result("mcp_approve", {
            ok: false,
            lines: ["A turn is running. Approve the server when it finishes; the next turn will be able to use it."],
          });
          continue;
        }
        try {
          if (command.command === "history") {
            const turns = await deps.history(identity.projectId);
            reporter.result("history", {
              ok: true,
              lines: turns.length === 0 ? ["No earlier turns in this folder."] : [`${turns.length} earlier turn(s) in this folder.`],
              turns,
            });
          } else if (command.command === "mcp") {
            const r = await deps.mcpList(ctx.projectDir);
            reporter.result("mcp", { ok: true, lines: r.lines, servers: r.servers });
          } else {
            const r = await deps.mcpApprove(ctx.projectDir, command.name, command.fingerprint);
            reporter.result("mcp_approve", { ok: r.ok, refused: !r.ok, lines: r.lines });
          }
        } catch (err) {
          reporter.result(command.command, {
            ok: false,
            lines: [`${command.command} failed: ${err instanceof Error ? err.message : String(err)}`],
          });
        }
        continue;
      }

      if (command.command === "undo" || command.command === "memory" || command.command === "forget") {
        const which = command.command;
        // Not during a turn: undo would reverse files the running turn is
        // still writing, and its journal is still open; forget would race the
        // turn's own save. Memory only reads, but answering it mid-turn would
        // describe a state about to change — refused alike, and said why.
        if (current !== null) {
          reporter.result(which, {
            ok: false,
            lines: [`A turn is running. ${which} waits until it finishes, so nothing was done.`],
          });
          continue;
        }
        try {
          if (which === "undo") {
            const r = await deps.undo(ctx.projectDir, command.command === "undo" && command.force);
            reporter.result("undo", { ok: !r.refused && !r.failed, refused: r.refused, lines: r.lines });
          } else {
            const lines = which === "memory" ? await deps.memory(ctx.projectDir) : await deps.forget(ctx.projectDir);
            reporter.result(which, { ok: true, lines });
          }
        } catch (err) {
          reporter.result(which, {
            ok: false,
            lines: [`${which} failed: ${err instanceof Error ? err.message : String(err)}`],
          });
        }
        continue;
      }

      if (current !== null) {
        reporter.problem(
          "command",
          `a build is already running in ${ctx.projectDir}. Nothing serialises two builds in ` +
            `one directory, so this one is refused rather than queued. Cancel the first one first.`,
        );
        continue;
      }

      // A fresh sessionId per turn, the same as `lampcode session`: a session
      // row is one run, while the project is the directory — so a follow-up
      // prompt lands on the same project and the loop's own history carries.
      turn += 1;
      currentSessionId = turn === 1 ? identity.sessionId : deps.identity(ctx.projectDir).sessionId;

      reporter.status("building", `turn ${turn}`);
      const startedTurn = turn;
      const startedSession = currentSessionId;
      const run = async (): Promise<void> => {
        try {
          await deps.runBuild(startedSession, identity.projectId, command.prompt, identity.userId);
        } catch (err) {
          // A build that throws is reported and the host STAYS UP. The window
          // is where the user reads why it failed; exiting here would close the
          // only place that message could land.
          reporter.problem(
            "host",
            `the build stopped: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          // The model's last words may still be held for a newline.
          reporter.flushLines();
          reporter.status("idle", `turn ${startedTurn} finished`);
        }
      };
      // NOT awaited — see the header. `run()` cannot reject, so the chained
      // promise cannot either, and clearing `current` last is what lets the
      // next `build` through and makes `cancel` refuse again.
      current = run().finally(() => {
        current = null;
      });
    }

    // The window closed the pipe. A build still running is awaited rather than
    // abandoned: the `finally` below unregisters the three seams, and a build
    // whose reporter is pulled mid-flight reports its own ending to nobody.
    if (current !== null) {
      reporter.status("stopping", "the window closed the pipe; waiting for the build in flight");
      await current;
    }
    reporter.status("stopping", "the window closed the pipe");
    return 0;
  } finally {
    // Awaited: it also stops the MCP servers this window's turns started and
    // waits until their processes are gone (P2).
    await pieces.restore();
    interrupt.restore();
  }
}
