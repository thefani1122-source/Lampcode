/**
 * THE WIRE BETWEEN THE BUILD AND A WINDOW — one JSON object per line.
 *
 * WHY A PROTOCOL AT ALL, rather than importing the engine into the window's
 * process. Electron's main process is Node, so `runFastBuild` could be called
 * there directly and this file would not exist. It is a separate process
 * instead, for three measured reasons:
 *
 *   1. The engine's floor is Node >=22.19.0 (bite #13) and its dependency tree
 *      is the server's. Electron pins its own Node and its own V8 ABI; a
 *      native dependency arriving in that tree later would need rebuilding
 *      against Electron rather than Node, and that is discovered late, in a
 *      packaged installer, not in CI.
 *   2. A build that crashes must not take the window down with it. The window
 *      is where the user reads WHY it crashed.
 *   3. `npm test` can drive this contract with no Electron and no display. The
 *      shell is small and the engine side is fully covered for free.
 *
 * WHY NDJSON, rather than a framed binary or a socket. stdout is already there,
 * it is ordered, and one object per line is readable by a person debugging it.
 * `JSON.stringify` escapes every newline inside a string, so a frame can never
 * span two lines however odd the payload — there is a case pinning exactly that,
 * because the whole framing rests on it.
 *
 * TWO DIRECTIONS, AND THE SECOND ONE IS THE POINT.
 *
 * `src/cli/terminal-reporter.ts` renders `build:question_asked` and
 * `build:write_action_approval_required` and then cannot answer them: the CLI
 * has no return channel, so every approval in a terminal waits out
 * APPROVAL_TIMEOUT_MS and is denied. A window has buttons, so the desktop
 * surface is the one place that gap can actually be closed, and closing it is
 * why commands come back IN on stdin rather than events only going OUT.
 *
 * WHAT THIS FILE IS NOT. It is not a second event vocabulary. The `event` field
 * carries the SAME names the socket puts on the wire, from
 * `REPORTER_EVENT_NAMES`, and an unrecognised one is forwarded verbatim rather
 * than dropped — same direction as the terminal's loud fallback, for the same
 * reason: a surface that silently discards an event turns a working build into
 * a hung one from the user's side.
 *
 * REDACTION IS UPSTREAM AND MUST STAY THERE. Secrets are removed at the tool
 * boundary — `redactShellOutput` in `shell.ts`, `self-tools.ts` and
 * `dispatcher.ts` — so what reaches a reporter is already redacted. This file
 * deliberately does not redact again: a second place that decides what counts
 * as a secret is a second place that can decide it differently, and the one
 * that gets the fix is never both.
 *
 * IMPORT SAFETY (bite #9). Types and one value import from the seam, which is
 * itself runtime-free. It must be loadable with no server, no Redis, no
 * socket.io and no Electron.
 */

/**
 * The protocol version, sent on every frame.
 *
 * It is on the FRAME rather than in a handshake because a shell and an engine
 * are installed and updated separately once this ships: a user can run a new
 * window against an old engine, and the frame itself has to say which contract
 * it was written to. A handshake only describes the connection that was opened.
 */
export const DESKTOP_PROTOCOL_VERSION = 1;

/** Frames the host sends OUT, on stdout, one per line. */
export type HostFrame = EventFrame | StatusFrame | ProblemFrame | LineFrame | ResultFrame;

/** The tones a line can carry. Mirrors `LineTone` in terminal-reporter.ts. */
export type FrameTone = "dim" | "red" | "green" | "yellow" | "cyan";

/**
 * One line a PERSON reads — the same line `lampcode build` prints, produced
 * by the same `TerminalReporter` table, with a tone instead of ANSI. The
 * window shows these as its main view; the `event` frames stay as evidence
 * underneath. Added 2026-12-22: before it the window rendered raw event names
 * and JSON, a second presentation that had to be kept in step by hand.
 */
export interface LineFrame {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "line";
  seq: number;
  at: number;
  text: string;
  tone: FrameTone | null;
}

/**
 * The answer to `undo`, `memory` or `forget`. `refused` is true only for an
 * undo that changed NOTHING because a file was edited since the turn — the one
 * case the window offers to force.
 */
export interface ResultFrame {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "result";
  seq: number;
  at: number;
  command: "undo" | "memory" | "forget" | "history" | "mcp" | "mcp_approve";
  ok: boolean;
  refused: boolean;
  lines: string[];
  /** `history` only: earlier turns in this folder, oldest first. */
  turns?: HistoryTurn[];
  /** `mcp` only: the configured servers and whether each may run. */
  servers?: McpServerRow[];
}

/** One earlier turn, as the window shows it when a folder is reopened. */
export interface HistoryTurn {
  prompt: string;
  reply: string;
}

/**
 * A configured MCP server as the window lists it. `runs` is the command line
 * or URL with every secret value replaced — never an env or header value.
 * `fingerprint` is of the definition AS WRITTEN; the window sends it back with
 * an approval so that what is approved is exactly what was shown.
 */
export interface McpServerRow {
  name: string;
  scope: "project" | "user";
  approved: boolean;
  runs: string;
  fingerprint: string;
}

/**
 * A build event, named exactly as the socket and the terminal name it.
 *
 * `seq` is a monotonic counter, not a timestamp: two events in the same
 * millisecond are ordered by it, and a gap in it is how a reader detects a
 * dropped line. `at` is for a person reading a log, not for ordering.
 */
export interface EventFrame {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "event";
  seq: number;
  at: number;
  event: string;
  data: Record<string, unknown>;
}

/**
 * What the HOST is doing, which no build event covers.
 *
 * A window needs to tell "the build is thinking" from "the host is up and
 * waiting for you to type", and from "the host is gone". Without this the only
 * signal for the last one is a pipe closing, which looks identical to a crash.
 */
export interface StatusFrame {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "status";
  seq: number;
  at: number;
  status: "ready" | "building" | "idle" | "stopping";
  /** Why, when the status alone cannot say it. Never a value, only a reason. */
  detail?: string;
}

/**
 * Something went wrong IN THE HOST — not in the build.
 *
 * A build failure is `build_failed`, a real event with a real reason. This is
 * for the host's own faults: a command it could not parse, an event it could
 * not serialise. They are reported rather than thrown, because a reporter that
 * can fail a build is a reporter that will one day fail a build that was
 * working.
 */
export interface ProblemFrame {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "problem";
  seq: number;
  at: number;
  scope: "serialise" | "command" | "host";
  message: string;
  /** The event name, when the problem was raised while reporting one. */
  event?: string;
}

/** Commands the shell sends IN, on stdin, one JSON object per line. */
export type ShellCommand =
  | BuildCommand
  | ApproveCommand
  | AnswerCommand
  | CancelCommand
  | UndoCommand
  | MemoryCommand
  | ForgetCommand
  | HistoryCommand
  | McpCommand
  | McpApproveCommand;

export interface HistoryCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "history";
}

export interface McpCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "mcp";
}

export interface McpApproveCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "mcp_approve";
  name: string;
  /** Of the definition the window showed. Refused if it has changed since. */
  fingerprint: string;
}

/** Reverse the last turn's file changes. `force` must be said either way. */
export interface UndoCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "undo";
  force: boolean;
}

/** What every turn is told about this folder. Reads only. */
export interface MemoryCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "memory";
}

/** Delete the kept findings. */
export interface ForgetCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "forget";
}

/** Start a build. This SPENDS REAL MONEY, which the shell must have said so. */
export interface BuildCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "build";
  prompt: string;
}

/**
 * Answer `build:write_action_approval_required`.
 *
 * `toolCallId` and `sessionId` are both required and both checked by
 * `resolveApproval`, which refuses a decision that arrives for another session
 * — so a stale window cannot approve a build it is not watching.
 */
export interface ApproveCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "approve";
  toolCallId: string;
  sessionId: string;
  approved: boolean;
}

/** Answer `build:question_asked`. */
export interface AnswerCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "answer";
  toolCallId: string;
  sessionId: string;
  answer: string;
}

/** Stop the running build, the same thing Ctrl-C does in a terminal. */
export interface CancelCommand {
  v: typeof DESKTOP_PROTOCOL_VERSION;
  kind: "command";
  command: "cancel";
}

/**
 * The reason a line could not be read as a command, or null when it can.
 *
 * It RETURNS the reason instead of throwing or logging it, because the caller
 * has to put it on the wire as a `problem` frame: a reason written only to a
 * log is a reason the product does not have (bite #25). A sentence here is the
 * sentence a user sees, so each one names the field and what was expected.
 *
 * Unknown fields are IGNORED rather than refused, so an older host can be
 * driven by a newer shell. An unknown `command` is refused, because acting on
 * a command you do not recognise is worse than saying you do not know it.
 */
export function parseShellCommand(line: string): { command: ShellCommand } | { problem: string } {
  const trimmed = line.trim();
  if (trimmed === "") return { problem: "empty line" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { problem: `not JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { problem: "a command must be a JSON object" };
  }
  const obj = parsed as Record<string, unknown>;

  if (obj["v"] !== DESKTOP_PROTOCOL_VERSION) {
    return {
      problem:
        `protocol version ${JSON.stringify(obj["v"])} is not ${DESKTOP_PROTOCOL_VERSION}. ` +
        `The window and the engine were installed separately and are not the same version.`,
    };
  }
  if (obj["kind"] !== "command") return { problem: `kind must be "command", got ${JSON.stringify(obj["kind"])}` };

  const str = (field: string): string | null =>
    typeof obj[field] === "string" && obj[field].trim() !== "" ? (obj[field] as string) : null;

  switch (obj["command"]) {
    case "build": {
      const prompt = str("prompt");
      if (prompt === null) return { problem: "build needs a non-empty prompt" };
      return { command: { v: DESKTOP_PROTOCOL_VERSION, kind: "command", command: "build", prompt } };
    }
    case "approve": {
      const toolCallId = str("toolCallId");
      const sessionId = str("sessionId");
      if (toolCallId === null) return { problem: "approve needs a toolCallId" };
      if (sessionId === null) return { problem: "approve needs a sessionId" };
      // Not `!== false`: an absent or misspelled field must never read as a
      // grant. A decision this file cannot see is a decision nobody made.
      if (typeof obj["approved"] !== "boolean") {
        return { problem: "approve needs approved: true or false — an absent decision is not a grant" };
      }
      return {
        command: {
          v: DESKTOP_PROTOCOL_VERSION,
          kind: "command",
          command: "approve",
          toolCallId,
          sessionId,
          approved: obj["approved"],
        },
      };
    }
    case "answer": {
      const toolCallId = str("toolCallId");
      const sessionId = str("sessionId");
      if (toolCallId === null) return { problem: "answer needs a toolCallId" };
      if (sessionId === null) return { problem: "answer needs a sessionId" };
      // An EMPTY answer is legitimate — `ask-user.ts` reads "" as "no answer"
      // and tells the model not to ask again — so only the type is checked.
      if (typeof obj["answer"] !== "string") return { problem: "answer needs an answer string" };
      return {
        command: {
          v: DESKTOP_PROTOCOL_VERSION,
          kind: "command",
          command: "answer",
          toolCallId,
          sessionId,
          answer: obj["answer"],
        },
      };
    }
    case "cancel":
      return { command: { v: DESKTOP_PROTOCOL_VERSION, kind: "command", command: "cancel" } };
    case "undo":
      // Same rule as `approved`: overriding the user's own later edits is a
      // decision, and an absent field is not one.
      if (typeof obj["force"] !== "boolean") {
        return { problem: "undo needs force: true or false — an absent decision does not overwrite anyone's edits" };
      }
      return { command: { v: DESKTOP_PROTOCOL_VERSION, kind: "command", command: "undo", force: obj["force"] } };
    case "memory":
      return { command: { v: DESKTOP_PROTOCOL_VERSION, kind: "command", command: "memory" } };
    case "forget":
      return { command: { v: DESKTOP_PROTOCOL_VERSION, kind: "command", command: "forget" } };
    case "history":
      return { command: { v: DESKTOP_PROTOCOL_VERSION, kind: "command", command: "history" } };
    case "mcp":
      return { command: { v: DESKTOP_PROTOCOL_VERSION, kind: "command", command: "mcp" } };
    case "mcp_approve": {
      // Both required: a name alone would approve whatever the file says NOW,
      // which may not be what the person was shown a moment ago.
      const name = str("name");
      const fingerprint = str("fingerprint");
      if (name === null) return { problem: "mcp_approve needs the server's name" };
      if (fingerprint === null) {
        return { problem: "mcp_approve needs the fingerprint the window showed — approving without it approves whatever the file says now" };
      }
      return { command: { v: DESKTOP_PROTOCOL_VERSION, kind: "command", command: "mcp_approve", name, fingerprint } };
    }
    default:
      return { problem: `unknown command ${JSON.stringify(obj["command"])}` };
  }
}
