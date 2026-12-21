/**
 * WHERE A BUILD'S PROGRESS GOES — the seam under the build pipeline's output.
 *
 * WHY THIS EXISTS. `src/server/routes/build.ts` reports everything a build does
 * through a `WebSocketServer`: 14 distinct methods across 92 call sites
 * (`thinking` ×32, `emitToRoom` ×32, `buildFailed` ×10, …), and six other files
 * call `emitToRoom`. That is not a detail of transport — it is the product's
 * most visible feature, the live commentary a user watches. But it was welded
 * to Socket.IO, which means the build loop could only ever run inside the HTTP
 * server, with a browser on the other end.
 *
 * Same shape as `src/preview/sandbox-driver.ts` (2026-12-16) and for the same
 * reason: the loop should name WHAT happened, and something else should decide
 * WHERE that lands. A terminal is then a second reporter, not a second loop.
 *
 * IMPORT SAFETY IS THE POINT OF A SEPARATE MODULE. `server.ts` imports
 * socket.io, the Redis adapter, config and every handler, so importing it
 * outside the server process is the bite-#9 hazard. This file imports nothing
 * at runtime — the five event types below are `import type`, erased by the
 * compiler — so a CLI, a test or any other surface can depend on the contract
 * without pulling the transport in behind it.
 *
 * NULLABLE ON PURPOSE. `buildReporter()` returns `BuildReporter | null`, which
 * looks like laziness and is not: `build.ts`'s existing helper already returns
 * null when no server is up, and all 92 of its calls are written `server?.x()`.
 * Making this non-null would turn one "no server, nothing emitted" log line into
 * 92 of them. The nullability is the existing, working contract; this module
 * preserves it rather than improving it into a worse place.
 */

import type {
  AgentStartEvent,
  BuildFailedEvent,
  FileUpdateEvent,
  PhaseCompleteEvent,
  ProgressEvent,
} from "./types.js";

/**
 * Everything the build pipeline says about itself.
 *
 * The member list is not a design — it was MEASURED, by counting what
 * `build.ts` actually calls. Adding a method here because it might be useful
 * would be the wrong direction: the interface exists to be implemented a second
 * time, so every member is a thing a terminal, a log file or a test double has
 * to answer for.
 *
 * `WebSocketServer` satisfies this structurally and is declared as doing so, so
 * the compiler fails the day a signature here drifts from the one the socket
 * implementation has.
 */
export interface BuildReporter {
  /**
   * The primitive the other thirteen are built on in the socket
   * implementation, and the one six other files call directly (`dispatcher.ts`,
   * `tools.ts`, `tools/ask-user.ts`, `tools/self-tools.ts`, `tools/shell.ts`).
   * `room` is the sessionId for every build event.
   */
  emitToRoom(room: string, event: string, data: Record<string, unknown>): void;

  /** The model's prose. `internal: true` marks a line the user must not see. */
  thinking(sessionId: string, data: { text: string; sessionId: string; internal?: boolean }): void;

  fileWrite(sessionId: string, data: { path: string; isBackend: boolean; sessionId: string }): void;
  fileUpdate(sessionId: string, event: FileUpdateEvent): void;
  agentStart(sessionId: string, event: AgentStartEvent): void;
  progress(sessionId: string, event: ProgressEvent): void;
  phaseComplete(sessionId: string, event: PhaseCompleteEvent): void;

  backendReady(
    sessionId: string,
    data: {
      sessionId: string;
      files: Record<string, string>;
      backendFileCount: number;
      note: string;
    },
  ): void;

  buildComplete(
    sessionId: string,
    data: {
      sessionId: string;
      files: Record<string, string>;
      backendFiles: Record<string, string>;
      backendFileCount: number;
      previewUrl: string | null;
      totalFiles: number;
      summary?: string;
      hint?: string;
      /** `"turn"`: a turn of the terminal's local agent in the user's own
       *  repository (phase 2, M5). There is no app, no backend and no preview
       *  there, so a closing line about them is about something that does not
       *  exist. Absent means an app build, as before. */
      kind?: "turn";
    },
  ): void;

  buildFailed(sessionId: string, event: BuildFailedEvent): void;
  buildCancelled(sessionId: string): void;

  /** `timeoutMs` is the budget the client must honour — see bite #29. */
  emitPreviewLoading(sessionId: string, data: { sessionId: string; timeoutMs?: number }): void;
  emitPreviewUrl(sessionId: string, data: { sessionId: string; url: string }): void;
  emitPreviewError(sessionId: string, data: { sessionId: string; message: string }): void;
}

/**
 * THE EVENT NAME EACH REPORTER METHOD PUTS ON THE WIRE — declared ONCE.
 *
 * WHY THIS EXISTS. The names were written out by hand in the socket
 * implementation and again in `TerminalReporter`, and this file's own header
 * records what two renderers for one event already cost: the socket side
 * emitting `build_failed` and `build:error` with different text in them. A
 * THIRD surface was about to make a third copy, so the strings moved here
 * before that happened rather than after.
 *
 * `Record<NamedReporterMethod, string>` is the point. It is not documentation:
 * add a method to `BuildReporter` and this object stops compiling until the
 * method has a name, so the mapping cannot fall behind the interface. A test
 * cannot give that guarantee — it only runs after someone remembers to write
 * it.
 *
 * `emitToRoom` is deliberately absent and is the one member with no entry: its
 * event name is an ARGUMENT, chosen by the six callers that use it directly
 * (`dispatcher.ts`, `tools.ts`, `tools/ask-user.ts`, `tools/self-tools.ts`,
 * `tools/shell.ts`), so there is no single name to record. `Exclude` says that
 * in the type rather than leaving a reader to notice the gap.
 *
 * These are the names the FRONTEND listens for, so they are a published
 * contract, not an internal label. Renaming one is a change to the other
 * repository too.
 */
export type NamedReporterMethod = Exclude<keyof BuildReporter, "emitToRoom">;

export const REPORTER_EVENT_NAMES = {
  thinking: "build:thinking",
  fileWrite: "build:file_write",
  fileUpdate: "file_update",
  agentStart: "agent_start",
  progress: "progress",
  phaseComplete: "phase_complete",
  backendReady: "build:backend_ready",
  buildComplete: "build:complete",
  buildFailed: "build_failed",
  buildCancelled: "build:cancelled",
  emitPreviewLoading: "build:preview_loading",
  emitPreviewUrl: "build:preview_url",
  emitPreviewError: "build:preview_error",
} as const satisfies Record<NamedReporterMethod, string>;

let activeReporter: BuildReporter | null = null;

/**
 * Installs the reporter every build event goes to, and returns a function that
 * puts back whatever was there before.
 *
 * `createWebSocketServer` calls this at the same statement that assigns the
 * singleton, so the HTTP server registers itself and nothing has to remember
 * to. `buildReporterRegistration` below is the case that fails if that pairing
 * is ever split — a registration that happens "somewhere else, probably" is the
 * half-implementation this codebase keeps paying for.
 */
export function setBuildReporter(reporter: BuildReporter | null): () => void {
  const previous = activeReporter;
  activeReporter = reporter;
  return () => {
    activeReporter = previous;
  };
}

/**
 * The reporter in force, or null when nothing has registered one.
 *
 * Null is a real answer and the callers are written for it (`server?.x()`). It
 * means "nobody is listening", not "something went wrong": a build run with no
 * surface attached still builds, it just says nothing — which is the behaviour
 * `build.ts` has had all along.
 */
export function buildReporter(): BuildReporter | null {
  return activeReporter;
}

/**
 * Thrown by `requireReporter` when nothing is listening. Named so the four
 * catch blocks that depend on it read as deliberate rather than defensive.
 */
export class NoReporterError extends Error {
  constructor(event: string) {
    super(
      `No build reporter is registered, so "${event}" reached nobody. ` +
        `This event asks the user a question, so it cannot be dropped silently: ` +
        `there is no one to answer and waiting for a reply would stall for the ` +
        `whole timeout before refusing anyway.`,
    );
    this.name = "NoReporterError";
  }
}

/**
 * The reporter, or a THROW — for the events that ASK rather than inform.
 *
 * ── Why this exists, which is the whole distinction (bite #37) ───────────────
 * A no-op is honest when the substrate never promised the thing, and a lie when
 * it promised and cannot deliver. Reporting is the first kind: a build with no
 * surface attached still builds, it just says nothing, and `buildReporter()?.x()`
 * is exactly right for all 92 of those calls.
 *
 * Four call sites are the second kind. `build:write_action_approval_required`
 * (shell, self-authored tools, MCP writes) and `build:question_asked` do not
 * report anything — they put a question to a person and then WAIT for the
 * answer. Each is written:
 *
 *     let asked = false;
 *     try { …emit…; asked = true; } catch { resolveApproval(…, false); }
 *     if (asked) { approved = await Promise.race([pending, timeout]); }
 *
 * and each catch carries a comment saying what it is for — "Nobody is listening,
 * so nobody can answer. Deny." That branch was reached because the old
 * `getWebSocketServer()` THREW when no server was up. Writing the emit as
 * `buildReporter()?.emitToRoom(…)` quietly removed the throw: with no reporter
 * the call no-ops, `asked` is set to true, and the tool then waits the full
 * APPROVAL_TIMEOUT_MS for an answer nobody was ever asked for, before denying.
 *
 * Fail-closed either way — nothing is approved that should not be — so this is
 * not an authorization hole. It is a stall, and a dishonest one: the code
 * believes a question is pending. Found in the 2026-12-17 self-review of the
 * seam that introduced it, which is the only reason it is not in production.
 *
 * So: INFORM with `buildReporter()?.emit…`, ASK with `requireReporter().emit…`.
 * `scripts/build-reporter.test.ts` fails if an asking event is emitted through
 * the optional form, because a fifth ask site is where this comes back.
 */
export function requireReporter(event: string): BuildReporter {
  const reporter = activeReporter;
  if (!reporter) throw new NoReporterError(event);
  return reporter;
}
