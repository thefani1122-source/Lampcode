/**
 * THE SECOND REPORTER — the same build, rendered to a terminal.
 *
 * WHY THIS EXISTS. `src/websocket/build-reporter.ts` claims the build
 * pipeline's output is 14 operations wide and can be implemented a second
 * time. An interface with exactly one implementation is a claim nobody has
 * tested; this file is the test, and the product feature at the same time.
 *
 * WHAT IT IS NOT. It is not a second build loop, a second event vocabulary or a
 * second set of decisions about what a build does. `build.ts` is untouched by
 * it. The loop says WHAT happened; this says where it lands when the surface is
 * a terminal rather than a browser.
 *
 * THE RULE THAT DECIDED EVERY LINE: nothing is swallowed silently.
 *
 * A reporter is the only thing standing between a build and a user watching it,
 * so a renderer that drops an event it does not recognise turns a working build
 * into a hung one, from the user's side — and the recorder in
 * `websocket/message-recorder.ts` already learned that lesson the expensive way.
 * So `renderEvent` is a table of KNOWN events plus a fallback that prints the
 * event name and its payload. The direction is deliberate and is the opposite
 * of bite #30/#34's deny-list tell: an unrecognised event is LOUD here, and the
 * only quiet events are the ones named in `DELIBERATELY_QUIET` with a reason.
 *
 * ONE TABLE, TWO DOORS. The typed methods (`thinking`, `progress`, …) do not
 * render anything themselves — they call `renderEvent` with the same event name
 * the socket implementation puts on the wire. `emitToRoom` calls it too. Two
 * renderers for one event is how the socket side ended up emitting
 * `build_failed` and `build:error` with different text in them; one table
 * cannot drift from itself.
 *
 * IMPORT SAFETY. Only `node:` imports and `import type`. It must be loadable
 * from a CLI that has no server, no Redis and no socket.io (bite #9).
 */

import { redactShellOutput } from "../verify/shell-policy.js";
import { REPORTER_EVENT_NAMES } from "../websocket/build-reporter.js";
import type { BuildReporter } from "../websocket/build-reporter.js";
import type {
  AgentStartEvent,
  BuildFailedEvent,
  FileUpdateEvent,
  PhaseCompleteEvent,
  ProgressEvent,
} from "../websocket/types.js";

/**
 * Events that are KNOWN and deliberately produce no line, each for a stated
 * reason. This set is the only licence to be quiet; everything else prints.
 *
 * It is empty today, and that is the honest state: every event this pipeline
 * emits says something a person watching a terminal wants to know. The set
 * exists so that the day one of them becomes noise, silencing it is a named
 * decision with a reason beside it rather than a missing table entry nobody
 * can tell from an oversight.
 */
export const DELIBERATELY_QUIET: ReadonlySet<string> = new Set<string>();

export interface TerminalReporterOptions {
  /**
   * Where lines go. Defaults to stdout. Injectable because a renderer that can
   * only be observed by running a real build is a renderer with no cases.
   */
  write?: (line: string) => void;
  /**
   * ANSI colour. Defaults to false — NOT to "detect a TTY", because this object
   * may be constructed long before anyone knows where its output is piped, and
   * a default that reads the environment is a default that behaves differently
   * in CI than on a laptop for reasons the caller never chose.
   */
  color?: boolean;
  /**
   * Called after an approval request is printed, with its payload. Without it
   * the request is printed and nobody answers it — the shell tool then times
   * it out as a denial. `src/cli/approvals.ts` is what the CLI passes here.
   */
  onApprovalRequired?: (data: Record<string, unknown>) => void;
  /** Answers `build:question_asked` (an `ask_user` call). */
  onQuestionAsked?: (data: Record<string, unknown>) => void;
  /**
   * A structured sink: each line with its tone instead of ANSI. Set by the
   * desktop host, so the window shows exactly the lines a terminal would —
   * one copy of what a person reads, not a second one written in the page.
   * When set, `write` and `color` are not used.
   */
  writeLine?: (text: string, tone: LineTone | null) => void;
}

/** Kept small and local on purpose: a colour library is not worth a dependency. */
const ANSI = {
  reset: "\u001b[0m",
  dim: "\u001b[2m",
  red: "\u001b[31m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  cyan: "\u001b[36m",
} as const;

type Colour = Exclude<keyof typeof ANSI, "reset">;

/** The tones a line can carry, for a sink that styles rather than paints. */
export type LineTone = Colour;

/** The `command` of a shell call's arguments, which arrive as a JSON string
 *  from the gateway or as an object from a test. "" when there is none. */
export function shellCommandOf(args: unknown): string {
  let parsed: unknown = args;
  if (typeof args === "string") {
    try {
      parsed = JSON.parse(args);
    } catch {
      return "";
    }
  }
  if (parsed === null || typeof parsed !== "object") return "";
  const c = (parsed as Record<string, unknown>)["command"];
  return typeof c === "string" ? c.trim() : "";
}

/** How much of a command one line shows. */
export const COMMAND_DISPLAY_CHARS = 120;

/**
 * A command as one safe line. Redacted FIRST — known secret shapes, a bearer
 * token, and the value of any NAME=value whose name says it is a secret — and
 * only then collapsed and cut, so a cut can never leave half a key showing.
 */
export function commandForDisplay(command: string): string {
  let text = redactShellOutput(command).text;
  text = text.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
  text = text.replace(
    /\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIALS?|AUTH)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi,
    "$1=[redacted]",
  );
  text = text.replace(/(^|\s)(--password|--token|--api-key|--secret)(=|\s+)\S+/gi, "$1$2$3[redacted]");
  text = text.replace(/\s+/g, " ").trim();
  return text.length > COMMAND_DISPLAY_CHARS ? `${text.slice(0, COMMAND_DISPLAY_CHARS - 1)}…` : text;
}

/**
 * JSON that cannot throw.
 *
 * A circular or getter-throwing payload would otherwise take down the build it
 * is reporting on — the reporter must never be the thing that fails. The
 * failure is NAMED rather than hidden, because an event rendered as nothing is
 * the one outcome this file exists to prevent.
 */
function safeJson(value: unknown): string {
  try {
    const out = JSON.stringify(value);
    return out === undefined ? "[unserialisable payload]" : out;
  } catch {
    return "[unserialisable payload]";
  }
}

/** Compact single-line form of an unknown event's data, bounded. */
function compact(data: Record<string, unknown>, limit = 300): string {
  const json = safeJson(data);
  return json.length <= limit ? json : `${json.slice(0, limit)}… (${json.length} chars)`;
}

/** `{"a.ts": "...", "b.ts": "..."}` → `2 files`, without printing their contents. */
function fileCount(value: unknown): number {
  return value !== null && typeof value === "object" ? Object.keys(value).length : 0;
}

function str(data: Record<string, unknown>, key: string): string {
  const v = data[key];
  return typeof v === "string" ? v : "";
}

function num(data: Record<string, unknown>, key: string): number | null {
  const v = data[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** One rendered line: its text, and the colour it is printed in. */
interface Line {
  text: string;
  colour: Colour | null;
}

function line(text: string, colour: Colour | null = null): Line {
  return { text, colour };
}

/**
 * THE ONE TABLE. Keyed by the event name the socket implementation puts on the
 * wire, so the two surfaces describe the same build in the same words.
 *
 * A renderer returns the lines to print. Returning an empty array is NOT a way
 * to be quiet — `DELIBERATELY_QUIET` is — and a case asserts no renderer here
 * returns nothing for a populated payload.
 */
/**
 * What a tool result says happened. The dispatcher's wire value is `result:
 * "success" | "error" | "cancelled"` (bite 24); `ok`/`success` flags are the
 * older shape and are still honoured. Until 2026-12-21 only the flags were
 * read, so a tool that returned an error was printed "ok".
 */
export function toolResultState(d: Record<string, unknown>): "ok" | "failed" | "cancelled" {
  if (d["result"] === "cancelled") return "cancelled";
  if (d["result"] === "error" || d["ok"] === false || d["success"] === false) return "failed";
  return "ok";
}

const RENDERERS: Record<string, (d: Record<string, unknown>) => Line[]> = {
  // ── the model's own voice ────────────────────────────────────────────────
  "build:thinking": (d) => {
    const text = str(d, "text") || str(d, "token");
    if (text.length === 0) return [line("(an empty thinking event)", "dim")];
    // `internal: true` is pipeline status, not reasoning. Both are shown — a
    // dropped status line is how a working build looks hung — but they are
    // marked apart, because the recorder learned that weaving status text into
    // stored reasoning replays as though the model had thought it.
    // Reasoning is dim and marked with `┊`, so it cannot be read as the
    // answer: the first real run printed a reasoning summary in the answer's
    // own plain text, indistinguishable from it (2026-12-21, M5). The mark is
    // what separates them where there is no colour.
    return d["internal"] === true ? [line(`· ${text}`, "dim")] : [line(`  ┊ ${text}`, "dim")];
  },
  "build:token": (d) => RENDERERS["build:thinking"]!(d),

  // ── files ───────────────────────────────────────────────────────────────
  // Progress while the model is still TYPING a file into its reply (the fence
  // path). `build:file_write` follows with the path once it is written, so
  // these two are one short dim line each rather than a second listing.
  "build:file_writing": (d) => [line(`  writing  ${str(d, "filename") || str(d, "path") || "a file"}…`, "dim")],
  "build:file_done": (d) => [line(`  typed    ${str(d, "filename") || str(d, "path") || "a file"}`, "dim")],
  "build:file_write": (d) => [
    line(`  ${d["isBackend"] === true ? "backend" : "frontend"}  ${str(d, "path")}`, "cyan"),
  ],
  file_update: (d) => {
    const changed = num(d, "linesChanged");
    return [line(`  edit     ${str(d, "path")}${changed === null ? "" : ` (${changed} lines)`}`, "cyan")];
  },
  "file:created": (d) => [line(`  create   ${str(d, "path") || compact(d)}`, "cyan")],

  // ── pipeline shape ──────────────────────────────────────────────────────
  agent_start: (d) => [
    line(
      `▸ ${str(d, "taskName") || str(d, "agentType") || "agent"}` +
        `${str(d, "model") ? ` — ${str(d, "model")}` : ""}`,
      "cyan",
    ),
  ],
  progress: (d) => {
    const pct = num(d, "percent");
    return [line(`${pct === null ? "  " : `${String(pct).padStart(3)}%`} ${str(d, "message")}`)];
  },
  // No "(N credits)": a terminal build checks and deducts nothing
  // (`localStoreLimitations`), so printing a credit figure claimed a charge that
  // never happened. The real model cost is in the build's own record.
  phase_complete: (d) => [
    line(`✓ ${str(d, "phase")} done${str(d, "nextPhase") ? ` → ${str(d, "nextPhase")}` : ""}`, "green"),
  ],

  // ── warnings and tool results ───────────────────────────────────────────
  "build:warning": (d) => [line(`! ${str(d, "message") || compact(d)}`, "yellow")],
  "build:tool_result": (d) => {
    const name = str(d, "tool") || str(d, "name") || "tool";
    if (toolResultState(d) === "cancelled") {
      return [line(`  · ${name} was not run${str(d, "reason") ? `: ${str(d, "reason")}` : ""}`, "yellow")];
    }
    if (toolResultState(d) === "failed") {
      const first = (str(d, "resultText") || str(d, "error") || "").split("\n").find((l) => l.trim() !== "") ?? "";
      const why = first.replace(/^Error:\s*/, "").slice(0, 200);
      return [line(`  ✗ ${name} failed${why ? `: ${why}` : ""}`, "yellow")];
    }
    return [line(`  ${name}: ok`, "dim")];
  },
  "build:preview_log": (d) => [line(`  ${str(d, "line")}`, "dim")],

  // ── the model's answer, and what it is doing ─────────────────────────────
  // `build:message` arrives in fragments ("Do", "ne.") and is assembled into
  // whole lines by `TerminalReporter` before it reaches this renderer — it was
  // printed through the fallback as `· build:message {"text":"Do",…}`, one raw
  // JSON line per fragment (measured 2026-12-20). The renderer sees one line.
  "build:message": (d) => (str(d, "text") ? [line(str(d, "text"))] : []),
  // The label, and for `shell` the command — "Ran a command" alone told the
  // user nothing they could check (2026-12-21, M5). Any other tool's `args`
  // is never printed: for write_files it is the whole file, and for a
  // connector call it can carry a credential. The command goes through
  // `commandForDisplay`, which redacts before it shortens.
  "build:tool_call": (d) => {
    const tool = str(d, "tool");
    const command = tool === "shell" || tool === "start_process" ? shellCommandOf(d["args"]) : "";
    if (command !== "") {
      return [line(`  → ${tool === "shell" ? "Ran" : "Started in the background:"} ${commandForDisplay(command)}`, "dim")];
    }
    return [line(`  → ${str(d, "label") || str(d, "active") || str(d, "tool") || "a tool"}`, "dim")];
  },
  // The model's checklist (update_plan). Printed whole on each change, because
  // a person who only sees the newest step cannot tell what is left.
  "build:plan": (d) => {
    const steps = Array.isArray(d["steps"]) ? (d["steps"] as Array<Record<string, unknown>>) : [];
    if (steps.length === 0) return [line(`  plan: ${compact(d)}`, "dim")];
    const done = steps.filter((s) => s["status"] === "done").length;
    return [
      line(`  plan (${done}/${steps.length} done)`, "cyan"),
      ...steps.map((s) => {
        const status = s["status"];
        const text = typeof s["step"] === "string" ? s["step"] : "";
        return status === "done"
          ? line(`    ✓ ${text}`, "green")
          : status === "in_progress"
            ? line(`    ▸ ${text}`, "cyan")
            : line(`    · ${text}`, "dim");
      }),
    ];
  },
  "build:mcp_tool_call": (d) => [
    line(
      `  → ${str(d, "tool") || "a connector tool"}${str(d, "server") ? ` (${str(d, "server")})` : ""}` +
        `${str(d, "result") ? `: ${str(d, "result")}` : ""}`,
      str(d, "result") === "error" ? "yellow" : "dim",
    ),
  ],

  // ── the approval conversation — never quiet, this one blocks a human ─────
  "build:question_asked": (d) => [line(`? ${str(d, "question") || compact(d)}`, "yellow")],
  // The command itself, when it is one: that IS the question. Any other
  // tool's input is not printed — for a connector it can carry a credential.
  "build:write_action_approval_required": (d) => {
    const input = d["toolInput"];
    const command =
      input && typeof input === "object" && typeof (input as Record<string, unknown>)["command"] === "string"
        ? String((input as Record<string, unknown>)["command"])
        : "";
    const what = command !== "" ? `$ ${command}` : str(d, "summary") || str(d, "toolName") || str(d, "tool") || "a tool";
    return [line(`? approval needed: ${what}`, "yellow")];
  },
  // The approver prints the decision and its reason; this line only confirms
  // the tool saw it, so it stays short and never dumps the payload.
  "build:write_action_denied": (d) => [line(`✗ not done: ${str(d, "reason") || str(d, "toolName") || "the request was denied"}`, "red")],
  "build:write_action_declined": (d) => [line(`✗ write action declined: ${str(d, "reason") || compact(d)}`, "red")],
  "build:write_action_cancelled": (d) => [line(`✗ write action cancelled: ${str(d, "reason") || compact(d)}`, "red")],

  // ── outcomes ────────────────────────────────────────────────────────────
  "build:backend_ready": (d) => [
    line(`✓ backend ready — ${num(d, "backendFileCount") ?? fileCount(d["files"])} files`, "green"),
    ...(str(d, "note") ? [line(`  ${str(d, "note")}`, "dim")] : []),
  ],
  "build:complete": (d) => {
    if (d["kind"] === "turn") {
      // The local agent's turn (M5). Measured on a real turn: "✓ build
      // complete — 1 files, 0 backend" and "preview: none", about an app that
      // was never being built. What changed, then the answer, then the
      // verification and undo line the turn's hint carries.
      const n = num(d, "totalFiles") ?? 0;
      const out: Line[] = [
        line(n === 0 ? "✓ done — no files changed" : `✓ done — ${n} file${n === 1 ? "" : "s"} changed`, "green"),
      ];
      if (str(d, "summary")) out.push(line(`  ${str(d, "summary")}`));
      if (str(d, "hint")) out.push(line(`  ${str(d, "hint")}`, "dim"));
      return out;
    }
    const out: Line[] = [
      line(
        `✓ build complete — ${num(d, "totalFiles") ?? fileCount(d["files"])} files` +
          `, ${num(d, "backendFileCount") ?? fileCount(d["backendFiles"])} backend`,
        "green",
      ),
    ];
    const url = str(d, "previewUrl");
    // A null previewUrl is reported as itself. "no preview" and "preview at
    // http://…" are different outcomes and printing neither reads as success.
    out.push(url ? line(`  preview: ${url}`, "green") : line("  preview: none", "dim"));
    if (str(d, "summary")) out.push(line(`  ${str(d, "summary")}`));
    if (str(d, "hint")) out.push(line(`  ${str(d, "hint")}`, "dim"));
    return out;
  },
  build_failed: (d) => {
    const out = [line(`✗ build failed in ${str(d, "phase") || "an unnamed phase"}: ${str(d, "reason") || "no reason given"}`, "red")];
    // The logs are the evidence (bite #32: a check that cannot say WHY cannot
    // be acted on). Tail-bounded rather than dropped.
    const logs = str(d, "logs");
    if (logs) {
      const tail = logs.split("\n").slice(-20);
      out.push(line("  --- last 20 log lines ---", "dim"));
      for (const l of tail) out.push(line(`  ${l}`, "dim"));
    }
    return out;
  },
  "build:error": (d) => [line(`✗ ${str(d, "message") || compact(d)}`, "red")],
  // ── the receipt ─────────────────────────────────────────────────────────
  // `ChecksCard` is the build's verdict on itself in the user's own words, and
  // CLAUDE.md records that it is currently invisible: the card was pulled from
  // the web UI because its language was written for a maintainer. A terminal is
  // where a maintainer IS the audience, so it is rendered in full here.
  //
  // The card's first rule is carried through verbatim: a gate that did not run
  // is `skip`, never `pass`. Rounding a skip up to a tick would be the exact
  // lie the completion audit exists to catch, so the four statuses get four
  // distinct marks and `skip` is never one of the ticks.
  "build:checks": (d) => {
    const out: Line[] = [line("── checks ──", "dim")];
    const rows = Array.isArray(d["rows"]) ? (d["rows"] as Array<Record<string, unknown>>) : [];
    for (const row of rows) {
      const status = str(row, "status");
      const mark =
        status === "pass" ? "✓" : status === "fail" ? "✗" : status === "warn" ? "!" : "–";
      const colour: Colour | null =
        status === "pass" ? "green" : status === "fail" ? "red" : status === "warn" ? "yellow" : "dim";
      const detail = str(row, "detail");
      out.push(line(`  ${mark} ${str(row, "label")}${detail ? ` — ${detail}` : ""}`, colour));
    }
    if (rows.length === 0) out.push(line("  (the card carried no rows)", "dim"));

    // An EMPTY missing list and an ABSENT one are different claims. "what you
    // asked for that is not there: nothing" is the strongest statement this
    // card makes, so it is only printed when the list is actually present.
    const missing = Array.isArray(d["missing"]) ? (d["missing"] as Array<Record<string, unknown>>) : null;
    if (missing !== null && missing.length > 0) {
      out.push(line("  not shown to be done:", "yellow"));
      for (const m of missing) {
        out.push(line(`    · ${str(m, "text")}${str(m, "note") ? ` — ${str(m, "note")}` : ""}`, "yellow"));
      }
    }
    const repairs = Array.isArray(d["repairs"]) ? (d["repairs"] as unknown[]) : null;
    if (repairs !== null && repairs.length > 0) {
      out.push(line(`  fixed before showing you: ${repairs.length}`, "dim"));
      for (const r of repairs) out.push(line(`    · ${typeof r === "string" ? r : safeJson(r)}`, "dim"));
    }
    return out;
  },
  "build:cancelled": () => [line("✗ build cancelled", "yellow")],

  // ── preview ─────────────────────────────────────────────────────────────
  "build:preview_loading": (d) => {
    const ms = num(d, "timeoutMs");
    return [line(`… starting preview${ms === null ? "" : ` (up to ${Math.round(ms / 1000)}s)`}`, "dim")];
  },
  "build:preview_url": (d) => [line(`✓ preview: ${str(d, "url")}`, "green")],
  "build:preview_error": (d) => [line(`✗ preview failed: ${str(d, "message") || compact(d)}`, "red")],
  "build:preview_failed": (d) => [line(`✗ preview failed: ${str(d, "message") || compact(d)}`, "red")],
};

/** The event names this reporter renders deliberately rather than generically. */
export const RENDERED_EVENTS: readonly string[] = Object.keys(RENDERERS);

/** How a build ended, as far as the events it reported say. */
export type ReportedOutcome = "completed" | "failed" | "cancelled";

export class TerminalReporter implements BuildReporter {
  private readonly out: (line: string) => void;
  private readonly colour: boolean;
  private readonly onApprovalRequired: ((data: Record<string, unknown>) => void) | null;
  private readonly onQuestionAsked: ((data: Record<string, unknown>) => void) | null;
  private readonly writeLine: ((text: string, tone: LineTone | null) => void) | null;

  /**
   * The terminal outcome each session reported. The CLI's exit code is read
   * from here: `lampcode build` used to return 0 unconditionally, so a build
   * that printed "✗ build failed" still exited 0 and a script or CI job could
   * not tell (measured 2026-12-20). A failure or cancellation is STICKY — a
   * later `build:complete` for the same session does not turn it into success.
   */
  private readonly outcomes = new Map<string, ReportedOutcome>();

  /** The outcome a session reported, or null if it reported none. */
  outcomeFor(sessionId: string): ReportedOutcome | null {
    return this.outcomes.get(sessionId) ?? null;
  }

  /** The model's answer so far, held until a whole line of it has arrived. */
  private messageBuf = "";

  /** Everything the model has said this turn, so a closing summary that only
   *  repeats it is not printed a second time. Cleared at each turn's end. */
  private spoken = "";

  /**
   * Prints whatever part of the answer has not been printed yet. Called before
   * every other event, so the answer and the pipeline stay in the order they
   * happened, and by the CLI when a build returns.
   */
  flush(): void {
    this.flushReasoning();
    const rest = this.messageBuf;
    this.messageBuf = "";
    if (rest.trim() !== "") this.printLines("build:message", rest.split("\n"));
  }

  /**
   * The model's reasoning, held until a whole line of it has arrived.
   *
   * `stream-handler.ts` emits one `build:thinking` per reasoning DELTA — right
   * for the browser, which appends each to the row it has open, and wrong
   * here, where each event is a line. The first real-model run printed 426
   * lines of `I| need| to| inspect…`, one token each (2026-12-21); the mock
   * streams no reasoning, so nothing before it could see this. Internal
   * pipeline status (`internal: true`) is a whole line already and is not
   * held.
   */
  private reasoningBuf = "";

  /** The last pipeline status printed, so a repeat of it is not. */
  private lastStatus = "";

  private flushReasoning(): void {
    const rest = this.reasoningBuf;
    this.reasoningBuf = "";
    if (rest.trim() !== "") this.printReasoning(rest.split("\n"));
  }

  /** A blank line in reasoning is a paragraph break, not an empty event. */
  private printReasoning(texts: string[]): void {
    for (const t of texts) {
      if (t.trim() === "") this.emitLine("", null);
      else this.printLines("build:thinking", [t]);
    }
  }

  private printLines(event: string, texts: string[]): void {
    const renderer = RENDERERS[event]!;
    for (const t of texts) {
      for (const l of renderer({ text: t })) this.emitLine(l.text, l.colour);
    }
  }

  private record(sessionId: string, outcome: ReportedOutcome): void {
    const held = this.outcomes.get(sessionId);
    if (held === "failed" || held === "cancelled") return;
    this.outcomes.set(sessionId, outcome);
  }

  /** Every event seen, in order, whether rendered by name or by fallback. */
  readonly seen: Array<{ event: string; known: boolean }> = [];

  constructor(options: TerminalReporterOptions = {}) {
    this.out = options.write ?? ((l: string) => process.stdout.write(`${l}\n`));
    this.colour = options.color ?? false;
    this.onApprovalRequired = options.onApprovalRequired ?? null;
    this.onQuestionAsked = options.onQuestionAsked ?? null;
    this.writeLine = options.writeLine ?? null;
  }

  /** Every line leaves through here, to the structured sink or the stream. */
  private emitLine(text: string, colour: Colour | null): void {
    if (this.writeLine !== null) this.writeLine(text, colour);
    else this.out(this.paint(text, colour));
  }

  private paint(text: string, colour: Colour | null): string {
    if (!this.colour || colour === null) return text;
    return `${ANSI[colour]}${text}${ANSI.reset}`;
  }

  /**
   * The single entry point. Everything the pipeline says passes through here,
   * and anything this table does not know is printed rather than dropped.
   */
  private renderEvent(event: string, data: Record<string, unknown>): void {
    const renderer = RENDERERS[event];
    this.seen.push({ event, known: renderer !== undefined });

    if ((event === "build:thinking" || event === "build:token") && data["internal"] !== true) {
      this.reasoningBuf += str(data, "text") || str(data, "token");
      const cut = this.reasoningBuf.lastIndexOf("\n");
      if (cut >= 0) {
        const whole = this.reasoningBuf.slice(0, cut);
        this.reasoningBuf = this.reasoningBuf.slice(cut + 1);
        this.printReasoning(whole.split("\n"));
      }
      return;
    }
    this.flushReasoning();

    // Pipeline status is a LIVE line in the browser — each one replaces the
    // last — and an appended line here. So a status identical to the last one
    // printed is not printed again: "Understanding your request" was emitted
    // by every round's stream and printed once per round (M5, measured on a
    // real turn). Only the status that CHANGED is news.
    if ((event === "build:thinking" || event === "build:token") && data["internal"] === true) {
      const text = str(data, "text") || str(data, "token");
      if (text !== "" && text === this.lastStatus) return;
      this.lastStatus = text;
    }

    if (event === "build:message") {
      this.spoken += str(data, "text");
      this.messageBuf += str(data, "text");
      const cut = this.messageBuf.lastIndexOf("\n");
      if (cut >= 0) {
        const whole = this.messageBuf.slice(0, cut);
        this.messageBuf = this.messageBuf.slice(cut + 1);
        this.printLines(event, whole.split("\n"));
      }
      if (data["done"] === true) this.flush();
      return;
    }
    // A tool line arriving in the MIDDLE of a sentence does not cut it: the
    // half-sentence stays held and prints whole after the tool line. Measured
    // on a real MCP turn (2026-12-22): "Note 5 says “buy milk." / → tool /
    // "” I'll request approval…". Every other event still flushes first, so an
    // approval question never appears before the text that led to it.
    if (event === "build:tool_call" || event === "build:tool_result") {
      this.flushReasoning();
    } else {
      this.flush();
    }

    // A summary that is the answer the user has just watched stream past is
    // printed once, not twice. Only an EXACT repeat is dropped: a summary that
    // says anything the stream did not is printed whole.
    if (event === "build:complete" || event === "build_failed" || event === "build:failed") {
      if (event === "build:complete" && summaryAlreadySaid(this.spoken, str(data, "summary"))) {
        data = { ...data };
        delete data["summary"];
      }
      this.spoken = "";
    }

    // With an approver attached, the decision has just been printed by it,
    // WITH its reason; this event carries only the tool's name, so printing
    // it too says the same thing twice and less clearly. Without one (a
    // reporter used on its own) it is the only record and is printed.
    if (event === "build:write_action_denied" && this.onApprovalRequired !== null) return;

    // A tool that worked has already been shown by its `→` line; "write_files:
    // ok" under it says the same thing again (M5). Only a failure or a call
    // that never ran is news, and those are always printed.
    if (event === "build:tool_result" && toolResultState(data) === "ok") return;

    if (renderer !== undefined) {
      for (const l of renderer(data)) this.emitLine(l.text, l.colour);
      // After the line, so the question follows what it is about.
      if (event === "build:write_action_approval_required") this.onApprovalRequired?.(data);
      if (event === "build:question_asked") this.onQuestionAsked?.(data);
      return;
    }
    if (DELIBERATELY_QUIET.has(event)) return;

    // The fallback. An unknown event is a gap in this table, and the gap is
    // shown to the user rather than kept from them: the event's name says what
    // to add, and the payload says what it carried.
    this.emitLine(`· ${event} ${compact(data)}`, "dim");
  }

  // ── BuildReporter: every member delegates to the one table ───────────────

  emitToRoom(_room: string, event: string, data: Record<string, unknown>): void {
    this.renderEvent(event, data);
  }

  thinking(_sessionId: string, data: { text: string; sessionId: string; internal?: boolean }): void {
    this.renderEvent(REPORTER_EVENT_NAMES.thinking, { ...data });
  }

  fileWrite(_sessionId: string, data: { path: string; isBackend: boolean; sessionId: string }): void {
    this.renderEvent(REPORTER_EVENT_NAMES.fileWrite, { ...data });
  }

  fileUpdate(_sessionId: string, event: FileUpdateEvent): void {
    this.renderEvent(REPORTER_EVENT_NAMES.fileUpdate, { ...event });
  }

  agentStart(_sessionId: string, event: AgentStartEvent): void {
    this.renderEvent(REPORTER_EVENT_NAMES.agentStart, { ...event });
  }

  progress(_sessionId: string, event: ProgressEvent): void {
    this.renderEvent(REPORTER_EVENT_NAMES.progress, { ...event });
  }

  phaseComplete(_sessionId: string, event: PhaseCompleteEvent): void {
    this.renderEvent(REPORTER_EVENT_NAMES.phaseComplete, { ...event });
  }

  backendReady(
    _sessionId: string,
    data: { sessionId: string; files: Record<string, string>; backendFileCount: number; note: string },
  ): void {
    this.renderEvent(REPORTER_EVENT_NAMES.backendReady, { ...data });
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
    this.record(_sessionId, "completed");
    this.renderEvent(REPORTER_EVENT_NAMES.buildComplete, { ...data });
  }

  buildFailed(_sessionId: string, event: BuildFailedEvent): void {
    this.record(_sessionId, "failed");
    this.renderEvent(REPORTER_EVENT_NAMES.buildFailed, { ...event });
  }

  buildCancelled(sessionId: string): void {
    this.record(sessionId, "cancelled");
    this.renderEvent(REPORTER_EVENT_NAMES.buildCancelled, { sessionId });
  }

  emitPreviewLoading(_sessionId: string, data: { sessionId: string; timeoutMs?: number }): void {
    this.renderEvent(REPORTER_EVENT_NAMES.emitPreviewLoading, { ...data });
  }

  emitPreviewUrl(_sessionId: string, data: { sessionId: string; url: string }): void {
    this.renderEvent(REPORTER_EVENT_NAMES.emitPreviewUrl, { ...data });
  }

  emitPreviewError(_sessionId: string, data: { sessionId: string; message: string }): void {
    this.renderEvent(REPORTER_EVENT_NAMES.emitPreviewError, { ...data });
  }
}

/** Whitespace-insensitive: the stream and the summary wrap differently. */
export function summaryAlreadySaid(spoken: string, summary: string): boolean {
  const norm = (t: string): string => t.replace(/\s+/g, " ").trim();
  const said = norm(summary);
  return said !== "" && norm(spoken).includes(said);
}
