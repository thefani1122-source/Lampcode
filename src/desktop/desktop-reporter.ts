/**
 * THE THIRD REPORTER — the same build, as one JSON object per line.
 *
 * `src/websocket/build-reporter.ts` claims the build pipeline's output is 14
 * operations wide and can be implemented again. `TerminalReporter` was the
 * second implementation and the test of that claim; this is the third, and its
 * job is to carry a build to a window in another process.
 *
 * WHAT IT IS NOT. Not a second build loop, not a second event vocabulary, not a
 * second set of decisions about what a build does. `build.ts` is untouched by
 * it. The loop says WHAT happened; this says where it lands when the surface is
 * a pipe.
 *
 * ONE SERIALISER, TWO DOORS — the rule `TerminalReporter`'s header states and
 * the reason it exists. The typed methods do not frame anything themselves; they
 * call `emit` with the name from `REPORTER_EVENT_NAMES`, and `emitToRoom` calls
 * the same `emit`. Two framers for one event is how the socket side ended up
 * emitting `build_failed` and `build:error` with different text in them.
 *
 * NOTHING IS SWALLOWED. There is no table of known events here and so no
 * fallback to fall through to: an event this file has never heard of is framed
 * and sent exactly like one it has. That is strictly louder than the terminal's
 * table, and for the same reason — a surface that drops an event turns a working
 * build into a hung one from the user's side.
 *
 * A REPORTER MAY NOT FAIL A BUILD. Everything here is inside a `try`. A payload
 * that cannot be serialised (a circular reference, a BigInt) would otherwise
 * throw out of `build.ts`'s `reporter?.progress(…)` and end a build that was
 * working, which is the worst possible trade for a line of commentary. It
 * becomes a `problem` frame naming the event instead, so the window still knows
 * the event happened and that its payload did not arrive.
 *
 * TWO FIELDS ARE SUMMARISED, AND THE FRAME SAYS SO. `buildComplete` and
 * `backendReady` carry whole file maps — every path mapped to its full source.
 * On a real project that is megabytes of JSON per event through a pipe, and a
 * window needs the paths, not the bytes. So those fields are replaced by a
 * summary that states its own count, total size and that contents were left
 * out. Replaced, not dropped: `contentsOmitted: true` is in the payload, which
 * is the difference between a bounded payload and the discard disease (bite
 * #25). The event NAMES are untouched — only these two fields are summarised,
 * they are named in one place below, and a case fails if that list grows
 * without the summary saying so.
 *
 * REDACTION IS UPSTREAM. Secrets are removed at the tool boundary
 * (`redactShellOutput`), so what arrives here is already redacted, and this file
 * deliberately does not redact again — see `event-protocol.ts`.
 *
 * IMPORT SAFETY (bite #9). `node:` nothing, one value import from the seam
 * (which is runtime-free) and the protocol module. Loadable with no server, no
 * Redis, no socket.io, no Electron.
 */

import { REPORTER_EVENT_NAMES } from "../websocket/build-reporter.js";
import type { BuildReporter } from "../websocket/build-reporter.js";
import type {
  AgentStartEvent,
  BuildFailedEvent,
  FileUpdateEvent,
  PhaseCompleteEvent,
  ProgressEvent,
} from "../websocket/types.js";
import { DESKTOP_PROTOCOL_VERSION } from "./event-protocol.js";
import type { FrameTone, HistoryTurn, HostFrame, McpServerRow, ResultFrame, StatusFrame } from "./event-protocol.js";
import { TerminalReporter } from "../cli/terminal-reporter.js";

/**
 * The payload fields that hold a whole file map and are summarised on the wire.
 *
 * Declared here rather than inline because the header above promises exactly
 * these two and nothing else; a third one added quietly would make that promise
 * false, and `scripts/desktop-reporter.test.ts` reads this list.
 */
export const SUMMARISED_FILE_FIELDS = ["files", "backendFiles"] as const;

/** What a summarised file map becomes. Every field says what it is. */
export interface FileMapSummary {
  paths: string[];
  count: number;
  bytes: number;
  /** Always true. It exists so a reader of the frame does not have to know. */
  contentsOmitted: true;
}

/**
 * How many paths a summary lists before it stops listing them.
 *
 * A build can write hundreds of files and the point of summarising was to bound
 * the frame, so the list is bounded too — and when it is cut, `count` still
 * holds the real total, so the frame never misstates how many there were.
 */
export const SUMMARY_MAX_PATHS = 500;

export interface DesktopReporterOptions {
  /**
   * Where a finished line goes. Required, and takes the line WITHOUT a
   * trailing newline — the sink decides its own framing, which is what lets a
   * test collect lines in an array instead of owning a stream.
   */
  write: (line: string) => void;
  /** Overridable so a case can assert on fixed timestamps. */
  now?: () => number;
  /**
   * Also send `line` frames: what a person reads, rendered by the terminal's
   * own table. The host turns this on; a reporter used only for its events
   * (most cases) leaves it off.
   */
  lines?: boolean;
}

function isFileMap(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((v) => typeof v === "string");
}

function summariseFileMap(map: Record<string, string>): FileMapSummary {
  const paths = Object.keys(map);
  let bytes = 0;
  for (const source of Object.values(map)) bytes += source.length;
  return {
    paths: paths.slice(0, SUMMARY_MAX_PATHS),
    count: paths.length,
    bytes,
    contentsOmitted: true,
  };
}

/**
 * Replaces each summarised field, and leaves every other field exactly alone.
 *
 * A field that is present but is NOT a map of strings is left as it is rather
 * than coerced: the summary would be a claim about a shape that was not there,
 * and a wrong claim is worse than an unsummarised field.
 */
function summarisePayload(data: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  for (const field of SUMMARISED_FILE_FIELDS) {
    const value = data[field];
    if (!isFileMap(value)) continue;
    out ??= { ...data };
    out[field] = summariseFileMap(value);
  }
  return out ?? data;
}

export class DesktopReporter implements BuildReporter {
  private seq = 0;
  private readonly write: (line: string) => void;
  private readonly now: () => number;

  /** The terminal's renderer, writing into `line` frames. Null when off. */
  private readonly view: TerminalReporter | null;

  constructor(options: DesktopReporterOptions) {
    this.write = options.write;
    this.now = options.now ?? Date.now;
    this.view = options.lines === true ? new TerminalReporter({ writeLine: (text, tone) => this.line(text, tone) }) : null;
  }

  /** One line a person reads. See `LineFrame`. */
  line(text: string, tone: FrameTone | null = null): void {
    this.send({ v: DESKTOP_PROTOCOL_VERSION, kind: "line", seq: ++this.seq, at: this.now(), text, tone });
  }

  /** The answer to a window command. See `ResultFrame`. */
  result(
    command: ResultFrame["command"],
    outcome: {
      ok: boolean;
      refused?: boolean;
      lines: readonly string[];
      turns?: readonly HistoryTurn[];
      servers?: readonly McpServerRow[];
    },
  ): void {
    this.send({
      v: DESKTOP_PROTOCOL_VERSION,
      kind: "result",
      seq: ++this.seq,
      at: this.now(),
      command,
      ok: outcome.ok,
      refused: outcome.refused === true,
      lines: [...outcome.lines],
      ...(outcome.turns ? { turns: outcome.turns.map((t) => ({ ...t })) } : {}),
      ...(outcome.servers ? { servers: outcome.servers.map((r) => ({ ...r })) } : {}),
    });
  }

  /** Prints whatever part of the model's answer is still held for a newline. */
  flushLines(): void {
    this.view?.flush();
  }

  /** Host lifecycle, which no build event covers. See `StatusFrame`. */
  status(status: StatusFrame["status"], detail?: string): void {
    this.send({
      v: DESKTOP_PROTOCOL_VERSION,
      kind: "status",
      seq: ++this.seq,
      at: this.now(),
      status,
      ...(detail === undefined ? {} : { detail }),
    });
  }

  /** The host's own fault, reported rather than thrown. See `ProblemFrame`. */
  problem(scope: "serialise" | "command" | "host", message: string, event?: string): void {
    this.send({
      v: DESKTOP_PROTOCOL_VERSION,
      kind: "problem",
      seq: ++this.seq,
      at: this.now(),
      scope,
      message,
      ...(event === undefined ? {} : { event }),
    });
  }

  /**
   * The one serialiser. Every member below and `emitToRoom` come through here.
   *
   * The sequence number is taken BEFORE serialising, so a frame that could not
   * be written still consumes its number and the gap is visible to a reader
   * counting them — an event that silently never existed is the thing a window
   * cannot recover from.
   */
  private emit(event: string, data: Record<string, unknown>): void {
    const seq = ++this.seq;
    let line: string;
    try {
      line = JSON.stringify({
        v: DESKTOP_PROTOCOL_VERSION,
        kind: "event",
        seq,
        at: this.now(),
        event,
        data: summarisePayload(data),
      } satisfies HostFrame);
    } catch (err) {
      this.problem(
        "serialise",
        `the payload could not be turned into JSON: ${err instanceof Error ? err.message : String(err)}`,
        event,
      );
      return;
    }
    try {
      this.write(line);
    } catch {
      // The pipe is gone — the window closed. There is nowhere left to report
      // that, and throwing would end a build over a line of commentary.
    }
    // After the event, so the evidence precedes the sentence about it. The
    // original payload, not the summarised one: the terminal's table already
    // prints paths, never contents.
    this.view?.emitToRoom("", event, data);
  }

  private send(frame: HostFrame): void {
    try {
      this.write(JSON.stringify(frame));
    } catch {
      // As above: nowhere to report a dead pipe to.
    }
  }

  // ── BuildReporter: every member delegates to the one serialiser ───────────

  emitToRoom(_room: string, event: string, data: Record<string, unknown>): void {
    this.emit(event, data);
  }

  thinking(_sessionId: string, data: { text: string; sessionId: string; internal?: boolean }): void {
    // `internal: true` is pipeline status, not reasoning, and BOTH are sent —
    // the terminal's renderer makes the same choice and states the reason: a
    // dropped status line is how a working build looks hung. The flag travels
    // with it so the window can mark them apart rather than weave them together.
    this.emit(REPORTER_EVENT_NAMES.thinking, { ...data });
  }

  fileWrite(_sessionId: string, data: { path: string; isBackend: boolean; sessionId: string }): void {
    this.emit(REPORTER_EVENT_NAMES.fileWrite, { ...data });
  }

  fileUpdate(_sessionId: string, event: FileUpdateEvent): void {
    this.emit(REPORTER_EVENT_NAMES.fileUpdate, { ...event });
  }

  agentStart(_sessionId: string, event: AgentStartEvent): void {
    this.emit(REPORTER_EVENT_NAMES.agentStart, { ...event });
  }

  progress(_sessionId: string, event: ProgressEvent): void {
    this.emit(REPORTER_EVENT_NAMES.progress, { ...event });
  }

  phaseComplete(_sessionId: string, event: PhaseCompleteEvent): void {
    this.emit(REPORTER_EVENT_NAMES.phaseComplete, { ...event });
  }

  backendReady(
    _sessionId: string,
    data: { sessionId: string; files: Record<string, string>; backendFileCount: number; note: string },
  ): void {
    this.emit(REPORTER_EVENT_NAMES.backendReady, { ...data });
  }

  buildComplete(
    _sessionId: string,
    data: {
      sessionId: string;
      files: Record<string, string>;
      backendFiles: Record<string, string>;
      backendFileCount: number;
      previewUrl: string | null;
      totalFiles: number;
      summary?: string;
      hint?: string;
      kind?: "turn";
    },
  ): void {
    this.emit(REPORTER_EVENT_NAMES.buildComplete, { ...data });
  }

  buildFailed(_sessionId: string, event: BuildFailedEvent): void {
    // Only the canonical name. The socket side also emits `build:error`,
    // because the web frontend listens for that one and not for `build_failed`;
    // this surface's renderer is in this repository, so there is no second
    // spelling to keep in step and no second line of text to drift.
    this.emit(REPORTER_EVENT_NAMES.buildFailed, { ...event });
  }

  buildCancelled(sessionId: string): void {
    this.emit(REPORTER_EVENT_NAMES.buildCancelled, { sessionId });
  }

  emitPreviewLoading(_sessionId: string, data: { sessionId: string; timeoutMs?: number }): void {
    this.emit(REPORTER_EVENT_NAMES.emitPreviewLoading, { ...data });
  }

  emitPreviewUrl(_sessionId: string, data: { sessionId: string; url: string }): void {
    this.emit(REPORTER_EVENT_NAMES.emitPreviewUrl, { ...data });
  }

  emitPreviewError(_sessionId: string, data: { sessionId: string; message: string }): void {
    this.emit(REPORTER_EVENT_NAMES.emitPreviewError, { ...data });
  }
}
