/**
 * THE THIRD REPORTER ACTUALLY FRAMES, AND THE WIRE ACTUALLY PARSES.
 * Run by `npm test`. Costs nothing, needs no Electron and no display.
 *
 * Two halves, and the second one is the security-shaped half. The reporter must
 * frame every event, bound the two file maps, and never be able to fail a
 * build. The parser must refuse a command it cannot read — and must never read
 * an ABSENT approval as a granted one, which is the single most expensive thing
 * it could get wrong.
 *
 * The cheap way to pass "it frames everything" is to frame nothing, so every
 * member is driven one at a time and named, and every bound has a case proving
 * the bound was actually reached rather than a case proving a small input fits.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { REPORTER_EVENT_NAMES } from "../src/websocket/build-reporter.js";
import type { BuildReporter } from "../src/websocket/build-reporter.js";
import { DesktopReporter, SUMMARISED_FILE_FIELDS, SUMMARY_MAX_PATHS } from "../src/desktop/desktop-reporter.js";
import { DESKTOP_PROTOCOL_VERSION, parseShellCommand } from "../src/desktop/event-protocol.js";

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

const S = "session-1";
function capture(): { r: DesktopReporter; lines: string[] } {
  const lines: string[] = [];
  return { r: new DesktopReporter({ write: (l) => lines.push(l), now: () => 1_700_000_000_000 }), lines };
}
type Frame = { v: number; kind: string; seq: number; at: number; event?: string; data?: Record<string, unknown>; scope?: string; message?: string; status?: string };
const parseFrames = (lines: string[]): Frame[] => lines.map((l) => JSON.parse(l) as Frame);

const reporterCode = stripComments(readFileSync("src/desktop/desktop-reporter.ts", "utf8"));

// ── 1. every member of the interface frames exactly one event ──────────────
// Driven one at a time so a member that frames nothing is named, rather than a
// total that hides it. The calls are typed through `BuildReporter`, so the
// compiler keeps this list honest about the signatures.
{
  const files = { "src/App.tsx": "export default function App() { return null }\n" };
  const calls: Array<[string, (r: BuildReporter) => void, string]> = [
    ["thinking", (r) => r.thinking(S, { text: "hello", sessionId: S }), REPORTER_EVENT_NAMES.thinking],
    ["fileWrite", (r) => r.fileWrite(S, { path: "a.ts", isBackend: false, sessionId: S }), REPORTER_EVENT_NAMES.fileWrite],
    ["fileUpdate", (r) => r.fileUpdate(S, { sessionId: S, path: "a.ts", content: "x" } as never), REPORTER_EVENT_NAMES.fileUpdate],
    ["agentStart", (r) => r.agentStart(S, { sessionId: S, agentType: "frontend" } as never), REPORTER_EVENT_NAMES.agentStart],
    ["progress", (r) => r.progress(S, { sessionId: S, message: "working" } as never), REPORTER_EVENT_NAMES.progress],
    ["phaseComplete", (r) => r.phaseComplete(S, { sessionId: S, phase: "build" } as never), REPORTER_EVENT_NAMES.phaseComplete],
    ["backendReady", (r) => r.backendReady(S, { sessionId: S, files, backendFileCount: 1, note: "n" }), REPORTER_EVENT_NAMES.backendReady],
    ["buildComplete", (r) => r.buildComplete(S, { sessionId: S, files, backendFiles: {}, backendFileCount: 0, previewUrl: null, totalFiles: 1 }), REPORTER_EVENT_NAMES.buildComplete],
    ["buildFailed", (r) => r.buildFailed(S, { sessionId: S, reason: "boom" } as never), REPORTER_EVENT_NAMES.buildFailed],
    ["buildCancelled", (r) => r.buildCancelled(S), REPORTER_EVENT_NAMES.buildCancelled],
    ["emitPreviewLoading", (r) => r.emitPreviewLoading(S, { sessionId: S, timeoutMs: 1 }), REPORTER_EVENT_NAMES.emitPreviewLoading],
    ["emitPreviewUrl", (r) => r.emitPreviewUrl(S, { sessionId: S, url: "http://x" }), REPORTER_EVENT_NAMES.emitPreviewUrl],
    ["emitPreviewError", (r) => r.emitPreviewError(S, { sessionId: S, message: "m" }), REPORTER_EVENT_NAMES.emitPreviewError],
    ["emitToRoom", (r) => r.emitToRoom(S, "build:anything", { sessionId: S }), "build:anything"],
  ];
  ok("every named member is covered (so the loop is not a sample)", calls.length === Object.keys(REPORTER_EVENT_NAMES).length + 1,
    `${calls.length} calls vs ${Object.keys(REPORTER_EVENT_NAMES).length} names + emitToRoom`);
  for (const [member, call, expected] of calls) {
    const { r, lines } = capture();
    call(r);
    const frames = lines.length === 1 ? parseFrames(lines) : [];
    ok(`${member}() frames exactly one event named "${expected}"`,
      lines.length === 1 && frames[0]!.kind === "event" && frames[0]!.event === expected,
      `${lines.length} line(s): ${lines.join(" | ").slice(0, 200)}`);
  }
}

// ── 2. the framing invariant the whole protocol rests on ───────────────────
// One object per line, whatever the payload contains. `JSON.stringify` escapes
// every newline inside a string; if that ever stopped being true, a reader
// splitting on newlines would read one event as two broken ones.
{
  const { r, lines } = capture();
  r.thinking(S, { text: "line one\nline two\r\nthree\u2028four\ttab", sessionId: S });
  ok("a payload full of newlines is still ONE line", lines.length === 1 && !lines[0]!.includes("\n"),
    JSON.stringify(lines));
  const frame = parseFrames(lines)[0]!;
  ok("and the text survives the round trip unchanged",
    (frame.data as { text: string }).text === "line one\nline two\r\nthree\u2028four\ttab");
  ok("every frame carries the protocol version", frame.v === DESKTOP_PROTOCOL_VERSION);
}

// ── 3. seq is monotonic, gapless, and advances past a frame that failed ────
{
  const { r, lines } = capture();
  r.thinking(S, { text: "a", sessionId: S });
  r.thinking(S, { text: "b", sessionId: S });
  r.status("building");
  r.thinking(S, { text: "c", sessionId: S });
  const seqs = parseFrames(lines).map((f) => f.seq);
  ok("seq starts at 1 and increments by 1 across every frame kind",
    JSON.stringify(seqs) === JSON.stringify([1, 2, 3, 4]), JSON.stringify(seqs));
}

// ── 4. a reporter may not fail a build ─────────────────────────────────────
// A circular payload throws inside JSON.stringify. `build.ts` calls these as
// `reporter?.progress(…)` with no try of its own, so a throw here ends a build
// that was working — over a line of commentary.
{
  const { r, lines } = capture();
  const circular: Record<string, unknown> = { sessionId: S };
  circular["self"] = circular;
  let threw = "";
  try { r.emitToRoom(S, "build:weird", circular); } catch (err) { threw = String(err); }
  ok("an unserialisable payload does not throw out of the reporter", threw === "", threw);
  const frames = parseFrames(lines);
  ok("it becomes a problem frame that names the event",
    frames.length === 1 && frames[0]!.kind === "problem" && frames[0]!.scope === "serialise" && frames[0]!.event === "build:weird",
    JSON.stringify(lines));
  ok("and the problem frame carries a reason, not an empty string",
    (frames[0]!.message ?? "").length > 10, frames[0]!.message ?? "(none)");
}
{
  // The gap in seq is the evidence a frame was lost. Without it a reader
  // counting frames cannot tell a dropped line from an event that never was.
  const { r, lines } = capture();
  const circular: Record<string, unknown> = {};
  circular["self"] = circular;
  r.thinking(S, { text: "first", sessionId: S });
  r.emitToRoom(S, "build:weird", circular);
  r.thinking(S, { text: "third", sessionId: S });
  const frames = parseFrames(lines);
  ok("a failed event still consumes its sequence number, so the loss is visible",
    frames.length === 3 && frames[0]!.seq === 1 && frames[1]!.seq === 3 && frames[2]!.seq === 4,
    JSON.stringify(frames.map((f) => [f.kind, f.seq])));
}
{
  // A dead pipe is the window closing. Nothing can be reported to it, and
  // throwing would end the build the same way.
  const r = new DesktopReporter({ write: () => { throw new Error("EPIPE"); } });
  let threw = "";
  try { r.thinking(S, { text: "x", sessionId: S }); r.status("idle"); } catch (err) { threw = String(err); }
  ok("a write that throws (the window closed) does not throw out of the reporter", threw === "", threw);
}

// ── 5. the two file maps are SUMMARISED, and the frame says so ─────────────
{
  ok("SUMMARISED_FILE_FIELDS is exactly the two fields the header promises",
    JSON.stringify([...SUMMARISED_FILE_FIELDS]) === JSON.stringify(["files", "backendFiles"]),
    JSON.stringify([...SUMMARISED_FILE_FIELDS]));

  const files = { "src/App.tsx": "a".repeat(1000), "src/main.tsx": "b".repeat(24) };
  const { r, lines } = capture();
  r.buildComplete(S, { sessionId: S, files, backendFiles: { "server.ts": "c".repeat(7) }, backendFileCount: 1, previewUrl: null, totalFiles: 2 });
  const data = parseFrames(lines)[0]!.data as Record<string, { paths: string[]; count: number; bytes: number; contentsOmitted: boolean }>;
  ok("files is replaced by a summary with the real count and byte total",
    data["files"]!.count === 2 && data["files"]!.bytes === 1024, JSON.stringify(data["files"]));
  ok("the summary lists the paths", JSON.stringify(data["files"]!.paths) === JSON.stringify(["src/App.tsx", "src/main.tsx"]));
  ok("and says outright that the contents were left out", data["files"]!.contentsOmitted === true);
  ok("backendFiles is summarised too", data["backendFiles"]!.count === 1 && data["backendFiles"]!.bytes === 7);
  ok("no file CONTENT reaches the wire", !lines[0]!.includes("a".repeat(50)) && !lines[0]!.includes("ccccc"),
    `${lines[0]!.length} chars`);
  ok("a whole-project frame stays small", lines[0]!.length < 500, `${lines[0]!.length} chars`);

  // Every other field is left alone — the summary replaces two fields, not the
  // payload.
  const rest = parseFrames(lines)[0]!.data as Record<string, unknown>;
  ok("the other fields pass through untouched",
    rest["sessionId"] === S && rest["totalFiles"] === 2 && rest["backendFileCount"] === 1 && rest["previewUrl"] === null,
    JSON.stringify(rest).slice(0, 200));
}
{
  // The path list is bounded, and `count` must still be the TRUE total — a
  // bound that also understates the number is a bound that lies.
  const many: Record<string, string> = {};
  for (let i = 0; i < SUMMARY_MAX_PATHS + 37; i++) many[`src/f${i}.ts`] = "x";
  const { r, lines } = capture();
  r.backendReady(S, { sessionId: S, files: many, backendFileCount: 0, note: "" });
  const summary = (parseFrames(lines)[0]!.data as { files: { paths: string[]; count: number } }).files;
  ok("the path list is capped at SUMMARY_MAX_PATHS", summary.paths.length === SUMMARY_MAX_PATHS, `${summary.paths.length}`);
  ok("while count still reports the true total", summary.count === SUMMARY_MAX_PATHS + 37, `${summary.count}`);
}
{
  // A field that is present but is not a map of strings is NOT summarised: the
  // summary would be a claim about a shape that was not there.
  const { r, lines } = capture();
  r.emitToRoom(S, "build:odd", { files: ["a.ts", "b.ts"], sessionId: S });
  const data = parseFrames(lines)[0]!.data as Record<string, unknown>;
  ok("a `files` field that is not a file map is left exactly as it was",
    JSON.stringify(data["files"]) === JSON.stringify(["a.ts", "b.ts"]), JSON.stringify(data["files"]));
}

// ── 6. one serialiser, and the names come from the constant ───────────────
{
  ok("no delegating call passes a hand-written event name",
    !/this\.emit\("/.test(reporterCode),
    reporterCode.match(/this\.emit\("[a-z_:]+"/g)?.join(" ; ") ?? "");
  ok("the delegating calls do use the constant (so the check above is not vacuous)",
    (reporterCode.match(/this\.emit\(REPORTER_EVENT_NAMES\./g) ?? []).length === 13,
    `${(reporterCode.match(/this\.emit\(REPORTER_EVENT_NAMES\./g) ?? []).length} of 13`);
  // An unknown event is forwarded, never swallowed — there is no table here to
  // fall through, and a case pins that there never is one.
  const { r, lines } = capture();
  r.emitToRoom(S, "build:a_name_this_file_has_never_heard_of", { sessionId: S, x: 1 });
  const frame = parseFrames(lines)[0]!;
  ok("an unknown event is framed verbatim rather than dropped",
    frame.event === "build:a_name_this_file_has_never_heard_of" && (frame.data as { x: number }).x === 1);
}

// ── 7. the parser refuses what it cannot read, and SAYS WHY ───────────────
{
  const good = {
    build: { v: 1, kind: "command", command: "build", prompt: "make a todo app" },
    approve: { v: 1, kind: "command", command: "approve", toolCallId: "t1", sessionId: S, approved: true },
    deny: { v: 1, kind: "command", command: "approve", toolCallId: "t1", sessionId: S, approved: false },
    answer: { v: 1, kind: "command", command: "answer", toolCallId: "t1", sessionId: S, answer: "blue" },
    cancel: { v: 1, kind: "command", command: "cancel" },
  };
  for (const [name, body] of Object.entries(good)) {
    const out = parseShellCommand(JSON.stringify(body));
    ok(`a well-formed ${name} command parses`, "command" in out, JSON.stringify(out));
  }
  // The decision itself must survive, both ways round.
  const denied = parseShellCommand(JSON.stringify(good.deny));
  ok("a DENIAL parses as approved: false, not as an absent field",
    "command" in denied && denied.command.command === "approve" && denied.command.approved === false,
    JSON.stringify(denied));

  // An empty answer is legitimate: ask-user.ts reads "" as "no answer" and
  // tells the model not to ask again.
  const empty = parseShellCommand(JSON.stringify({ ...good.answer, answer: "" }));
  ok("an EMPTY answer is accepted, because the engine treats it as a real reply", "command" in empty, JSON.stringify(empty));

  // Forward compatibility: a newer window may send fields this host predates.
  const extra = parseShellCommand(JSON.stringify({ ...good.cancel, somethingNew: { a: 1 } }));
  ok("an unknown extra field is ignored rather than refused", "command" in extra, JSON.stringify(extra));

  const bad: Array<[string, unknown]> = [
    ["an absent approval decision", { v: 1, kind: "command", command: "approve", toolCallId: "t", sessionId: S }],
    ["a decision sent as the STRING \"true\"", { v: 1, kind: "command", command: "approve", toolCallId: "t", sessionId: S, approved: "true" }],
    ["an approval with no sessionId", { v: 1, kind: "command", command: "approve", toolCallId: "t", approved: true }],
    ["an approval with no toolCallId", { v: 1, kind: "command", command: "approve", sessionId: S, approved: true }],
    ["a build with an empty prompt", { v: 1, kind: "command", command: "build", prompt: "   " }],
    ["a build with no prompt", { v: 1, kind: "command", command: "build" }],
    ["an unknown command", { v: 1, kind: "command", command: "rm-rf" }],
    ["the wrong protocol version", { v: 2, kind: "command", command: "cancel" }],
    ["no protocol version at all", { kind: "command", command: "cancel" }],
    ["the wrong kind", { v: 1, kind: "event", command: "cancel" }],
    ["an array", [1, 2, 3]],
    ["a bare string", "cancel"],
    ["null", null],
  ];
  for (const [name, body] of bad) {
    const out = parseShellCommand(JSON.stringify(body));
    ok(`${name} is refused`, "problem" in out, JSON.stringify(out));
    ok(`  …and the refusal carries a sentence`, "problem" in out && out.problem.length > 5, JSON.stringify(out));
  }
  for (const [name, raw] of [["not JSON at all", "{nope"], ["an empty line", "   "]] as const) {
    const out = parseShellCommand(raw);
    ok(`${name} is refused with a reason`, "problem" in out && out.problem.length > 4, JSON.stringify(out));
  }
  // The version refusal has to explain itself: two separately installed pieces
  // disagreeing is the one failure a user can actually act on.
  const vOut = parseShellCommand(JSON.stringify({ v: 99, kind: "command", command: "cancel" }));
  ok("the version refusal explains that the window and the engine differ",
    "problem" in vOut && /installed separately/.test(vOut.problem), JSON.stringify(vOut));
}

// ── 8. import safety (bite #9), proved behaviourally ──────────────────────
// A module that reaches config or Redis does not fail on import — it HANGS. So
// a child process imports both desktop modules and must exit on its own.
{
  const probe =
    "Promise.all([import('./src/desktop/desktop-reporter.ts'), import('./src/desktop/event-protocol.ts')])" +
    ".then(() => { console.log('imported'); });";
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
  ok("importing the desktop modules in a fresh process exits on its own", threw === "" && out.includes("imported"), threw || out.trim());
  ok("it does not import socket.io", !reporterCode.includes("socket.io"));
  ok("it does not import the socket server", !reporterCode.includes("websocket/server.js"));
  ok("it does not import electron", !reporterCode.includes("electron"));
}

// ── line frames: what a person reads, from the terminal's own table ───────
// Added 2026-12-22. The property is PARITY: the window's lines are the
// terminal's lines, not a second presentation of the same events.
{
  const { TerminalReporter } = await import("../src/cli/terminal-reporter.js");
  const drive = (r: BuildReporter): void => {
    r.thinking(S, { text: "Reading your project…", sessionId: S, internal: true });
    r.thinking(S, { text: "Reading your project…", sessionId: S, internal: true });
    r.thinking(S, { text: "**Looking at the cart**\nThe total ignores quantity.\n", sessionId: S });
    r.emitToRoom(S, "build:tool_call", { name: "shell", label: "Ran a command", arguments: JSON.stringify({ command: "npm test" }) });
    r.emitToRoom(S, "build:tool_result", { name: "edit_file", result: "error", error: "no such passage" });
    r.emitToRoom(S, "build:message", { text: "Fixed the total.\nRan the tests", sessionId: S });
    r.emitToRoom(S, "build:message", { text: " — they pass.", sessionId: S, done: true });
    r.buildComplete(S, {
      sessionId: S, files: {}, backendFiles: {}, backendFileCount: 0, previewUrl: null, totalFiles: 1,
      kind: "turn", summary: "Fixed the total.", hint: "Changed: src/cart.js.",
    });
    r.emitToRoom(S, "build:something_new", { a: 1 });
  };

  const terminal: string[] = [];
  drive(new TerminalReporter({ write: (l) => terminal.push(l), color: false }));

  const out: string[] = [];
  const withLines = new DesktopReporter({ write: (l) => out.push(l), now: () => 1, lines: true });
  drive(withLines);
  withLines.flushLines();
  const frames = out.map((l) => JSON.parse(l) as Frame & { text?: string; tone?: string | null });
  const lineFrames = frames.filter((f) => f.kind === "line");
  ok("the window's lines are exactly the terminal's lines, in order",
    JSON.stringify(lineFrames.map((f) => f.text)) === JSON.stringify(terminal),
    `window ${JSON.stringify(lineFrames.map((f) => f.text))}\n    terminal ${JSON.stringify(terminal)}`);
  ok("and there are some — parity of two empty lists proves nothing", terminal.length >= 6, String(terminal.length));
  ok("every event still has its own event frame", frames.filter((f) => f.kind === "event").length === 9);
  ok("an event's frame comes before the lines it produced",
    frames.findIndex((f) => f.kind === "event" && f.event === "build:tool_result") <
      frames.findIndex((f) => f.kind === "line" && /edit_file failed/.test(f.text ?? "")));
  const tones = new Set(lineFrames.map((f) => f.tone));
  ok("tones are names, never ANSI",
    [...tones].every((t) => t === null || ["dim", "red", "green", "yellow", "cyan"].includes(t as string)) &&
      !lineFrames.some((f) => (f.text ?? "").includes("\u001b[")), JSON.stringify([...tones]));
  // A tool failure is yellow in the terminal (the turn carries on), so it is here.
  ok("a tool failure keeps its tone and the turn's close is green",
    lineFrames.some((f) => f.tone === "yellow" && /edit_file failed/.test(f.text ?? "")) &&
      lineFrames.some((f) => f.tone === "green" && /✓ done/.test(f.text ?? "")));
  ok("an event the table does not know is still a line, named", lineFrames.some((f) => /build:something_new/.test(f.text ?? "")));

  const plain: string[] = [];
  const noLines = new DesktopReporter({ write: (l) => plain.push(l), now: () => 1 });
  drive(noLines);
  noLines.flushLines();
  ok("without `lines` there are no line frames — the reporter's other users are unchanged",
    plain.map((l) => JSON.parse(l) as Frame).every((f) => f.kind === "event"));

  const res: string[] = [];
  const rr = new DesktopReporter({ write: (l) => res.push(l), now: () => 5 });
  rr.result("undo", { ok: false, refused: true, lines: ["a", "b"] });
  rr.result("memory", { ok: true, lines: ["m"] });
  const [r1, r2] = res.map((l) => JSON.parse(l) as Record<string, unknown>);
  ok("a result frame carries its command, verdict and lines",
    r1?.["kind"] === "result" && r1["command"] === "undo" && r1["ok"] === false && r1["refused"] === true &&
      JSON.stringify(r1["lines"]) === '["a","b"]');
  ok("refused defaults to false", r2?.["refused"] === false);
  ok("and sequence numbers keep counting across kinds", Number(r2?.["seq"]) === Number(r1?.["seq"]) + 1);
}

// ── the window's new commands are parsed with the same rules ──────────────
{
  const V = DESKTOP_PROTOCOL_VERSION;
  for (const force of [undefined, "true", 1, null]) {
    const r = parseShellCommand(JSON.stringify({ v: V, kind: "command", command: "undo", ...(force === undefined ? {} : { force }) }));
    ok(`undo with force ${JSON.stringify(force)} is a problem, never an undo`, "problem" in r);
  }
  const forced = parseShellCommand(JSON.stringify({ v: V, kind: "command", command: "undo", force: true, extra: 1 }));
  ok("undo with force: true is read as exactly that",
    "command" in forced && JSON.stringify(forced.command) === JSON.stringify({ v: V, kind: "command", command: "undo", force: true }));
  for (const c of ["memory", "forget"]) {
    const r = parseShellCommand(JSON.stringify({ v: V, kind: "command", command: c, junk: "x" }));
    ok(`${c} is read with nothing else on it`,
      "command" in r && JSON.stringify(r.command) === JSON.stringify({ v: V, kind: "command", command: c }));
  }
}

console.log(failures === 0 ? "\nAll desktop-reporter cases passed" : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
