/**
 * THE SECOND REPORTER ACTUALLY RENDERS. Run by `npm test`.
 *
 * WHY THIS EXISTS. `BuildReporter` was extracted on the claim that the build
 * pipeline's output could be implemented a second time. `TerminalReporter` is
 * that second implementation, so this file is where the claim either holds or
 * does not: every one of the 14 members is DRIVEN here and its output read.
 *
 * The case that matters most is the fallback. A reporter is the only thing
 * between a build and the person watching it, so an event it does not
 * recognise must be printed, not dropped — a dropped event turns a working
 * build into one that looks hung, which is the quietest failure this product
 * can have. The cheap way to pass "it renders everything" is to render nothing
 * and assert nothing, so the second direction is asserted too: a quiet event is
 * only quiet if it is NAMED in DELIBERATELY_QUIET.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { REPORTER_EVENT_NAMES } from "../src/websocket/build-reporter.js";
import {
  TerminalReporter,
  DELIBERATELY_QUIET,
  RENDERED_EVENTS,
  COMMAND_DISPLAY_CHARS,
  commandForDisplay,
  shellCommandOf,
} from "../src/cli/terminal-reporter.js";
import type { BuildReporter } from "../src/websocket/build-reporter.js";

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

/** A reporter whose output is captured instead of printed. */
function capture(color = false): { r: TerminalReporter; lines: string[] } {
  const lines: string[] = [];
  return { r: new TerminalReporter({ write: (l) => lines.push(l), color }), lines };
}

const reporterSrc = readFileSync("src/cli/terminal-reporter.ts", "utf8");
const reporterCode = stripComments(reporterSrc);
const serverCode = stripComments(readFileSync("src/websocket/server.ts", "utf8"));

ok(
  "comment stripping keeps the code (bite #27)",
  reporterCode.length > reporterSrc.length * 0.35 && !reporterCode.includes("nothing is swallowed silently"),
  `${reporterSrc.length}→${reporterCode.length}`,
);

// ── 1. it satisfies the contract, structurally and by declaration ──────────
const asContract: BuildReporter = new TerminalReporter({ write: () => undefined });
ok("a TerminalReporter is usable wherever a BuildReporter is", typeof asContract.emitToRoom === "function");
ok(
  "TerminalReporter declares `implements BuildReporter`",
  /export class TerminalReporter implements BuildReporter \{/.test(reporterCode),
);

// ── 2. ALL FOURTEEN members produce output ────────────────────────────────
// Driven one at a time so a member that renders nothing is named, rather than
// hidden inside a total.
const S = "sess-1";
const drives: Array<[string, (r: TerminalReporter) => void]> = [
  ["emitToRoom", (r) => r.emitToRoom(S, "build:warning", { message: "a warning" })],
  ["thinking", (r) => r.thinking(S, { text: "I am thinking", sessionId: S })],
  ["fileWrite", (r) => r.fileWrite(S, { path: "src/App.tsx", isBackend: false, sessionId: S })],
  ["fileUpdate", (r) => r.fileUpdate(S, { sessionId: S, path: "src/App.tsx", content: "x", linesChanged: 3, timestamp: "t" })],
  ["agentStart", (r) => r.agentStart(S, { taskId: "t1", sessionId: S, agentType: "frontend", taskName: "Frontend", model: "gpt-6-astra", tier: 1, timestamp: "t" })],
  ["progress", (r) => r.progress(S, { sessionId: S, percent: 40, message: "halfway" , timestamp: "t" })],
  ["phaseComplete", (r) => r.phaseComplete(S, { sessionId: S, phase: "BUILD", nextPhase: "VERIFY", creditsUsed: 2, timestamp: "t" })],
  ["backendReady", (r) => r.backendReady(S, { sessionId: S, files: { "a.ts": "x" }, backendFileCount: 1, note: "hono on :3001" })],
  ["buildComplete", (r) => r.buildComplete(S, { sessionId: S, files: { "a.tsx": "x" }, backendFiles: {}, backendFileCount: 0, previewUrl: "http://localhost:5173", totalFiles: 1 })],
  ["buildFailed", (r) => r.buildFailed(S, { sessionId: S, phase: "BUILD", reason: "it exploded", logs: "l1\nl2", timestamp: "t" })],
  ["buildCancelled", (r) => r.buildCancelled(S)],
  ["emitPreviewLoading", (r) => r.emitPreviewLoading(S, { sessionId: S, timeoutMs: 180_000 })],
  ["emitPreviewUrl", (r) => r.emitPreviewUrl(S, { sessionId: S, url: "http://localhost:5173" })],
  ["emitPreviewError", (r) => r.emitPreviewError(S, { sessionId: S, message: "port dead" })],
];
ok("all 14 members are driven below", drives.length === 14, `${drives.length} drives`);
for (const [name, drive] of drives) {
  const { r, lines } = capture();
  drive(r);
  // Streamed text (the answer, and since 2026-12-21 the reasoning) is printed a
  // whole line at a time; the CLI flushes when a build returns.
  r.flush();
  ok(`${name}() prints something`, lines.length > 0 && lines.join("").trim().length > 0, JSON.stringify(lines));
  ok(`${name}() is recognised by name, not by the fallback`, r.seen.every((s) => s.known), JSON.stringify(r.seen));
}

// ── 3. the fallback: an unknown event is LOUD ─────────────────────────────
{
  const { r, lines } = capture();
  r.emitToRoom(S, "build:something_invented_tomorrow", { detail: 42 });
  ok(
    "an unknown event is printed, not dropped",
    lines.length === 1 && (lines[0] ?? "").includes("build:something_invented_tomorrow"),
    JSON.stringify(lines),
  );
  ok("and its payload comes with it", (lines[0] ?? "").includes("42"), JSON.stringify(lines));
  ok("and it is recorded as not-known", r.seen.length === 1 && r.seen[0]!.known === false);
}

// ── 4. the ONLY licence to be quiet is being named ───────────────────────
// Driven behaviourally: the set is mutable at runtime, so a name added to it
// really does silence that event and nothing else.
ok("DELIBERATELY_QUIET is empty today (every event says something)", DELIBERATELY_QUIET.size === 0);
{
  const mutable = DELIBERATELY_QUIET as Set<string>;
  mutable.add("build:deliberately_quiet_probe");
  const { r, lines } = capture();
  r.emitToRoom(S, "build:deliberately_quiet_probe", { x: 1 });
  r.emitToRoom(S, "build:not_in_the_quiet_set", { x: 1 });
  mutable.delete("build:deliberately_quiet_probe");
  ok("a NAMED event is silent", !lines.join("|").includes("deliberately_quiet_probe"), JSON.stringify(lines));
  ok("an UNNAMED event beside it still prints", lines.join("|").includes("not_in_the_quiet_set"), JSON.stringify(lines));
  ok("DELIBERATELY_QUIET is left as it was found", DELIBERATELY_QUIET.size === 0);
}

// ── 5. every renderer in the table renders something ──────────────────────
// A table entry that returns nothing for a populated payload is a silent drop
// wearing a renderer's clothes.
{
  const generic = {
    sessionId: S, text: "t", token: "t", path: "p", isBackend: true, linesChanged: 1,
    taskName: "Task", agentType: "frontend", model: "m", percent: 10, message: "m",
    phase: "BUILD", nextPhase: "VERIFY", creditsUsed: 1, tool: "shell", ok: true,
    line: "log line", question: "q?", summary: "s", reason: "r", note: "n",
    backendFileCount: 1, files: { "a.ts": "x" }, backendFiles: {}, totalFiles: 1,
    previewUrl: "http://x", url: "http://x", timeoutMs: 1000, logs: "a\nb", hint: "h",
  };
  const silent: string[] = [];
  for (const event of RENDERED_EVENTS) {
    const { r, lines } = capture();
    // A SUCCESSFUL tool result is deliberately not printed (its `→` line
    // already said it, M5) — so this table entry is driven with the payload
    // it exists to show: a failure. The success case is pinned in 6c below.
    r.emitToRoom(S, event, event === "build:tool_result" ? { ...generic, ok: false, result: "error" } : generic);
    // The answer arrives in fragments and is printed a whole line at a time,
    // so "renders something" means by the time the reporter is flushed — which
    // the CLI does when a build returns.
    r.flush();
    if (lines.length === 0 || lines.join("").trim().length === 0) silent.push(event);
  }
  ok(`all ${RENDERED_EVENTS.length} table entries render a line`, silent.length === 0, silent.join(", "));
}

// ── 6. the two doors say the same thing ──────────────────────────────────
// `thinking()` and `emitToRoom(_, "build:thinking", …)` must be the same words.
// Two renderers for one event is how the socket side ended up emitting
// `build_failed` and `build:error` with different text in them.
{
  const a = capture(); a.r.thinking(S, { text: "same words", sessionId: S }); a.r.flush();
  const b = capture(); b.r.emitToRoom(S, "build:thinking", { text: "same words", sessionId: S }); b.r.flush();
  ok("(and the comparison is not of two empty outputs)", a.lines.length > 0, JSON.stringify(a.lines));
  ok("the typed method and the raw event render identically", a.lines.join("\n") === b.lines.join("\n"),
    `${JSON.stringify(a.lines)} vs ${JSON.stringify(b.lines)}`);
}
// ── 6c. tool results: a failure is news, a success is not (M5) ────────────
{
  const run = (payload: Record<string, unknown>): string[] => {
    const { r, lines } = capture();
    r.emitToRoom(S, "build:tool_result", { sessionId: S, tool: "edit_file", ...payload });
    r.flush();
    return lines;
  };
  ok("a successful tool result prints nothing — its → line already said it",
    run({ result: "success", resultText: "Edited src/a.ts" }).length === 0, JSON.stringify(run({ result: "success" })));
  const failed = run({ result: "error", resultText: "Error: old_text was not found in src/a.ts\nmore" });
  ok("a tool that returned an ERROR is printed as failed — it used to print 'ok'",
    failed.length === 1 && /✗ edit_file failed: old_text was not found in src\/a\.ts$/.test(failed[0]!), JSON.stringify(failed));
  ok("the older ok:false flag still reads as a failure", /failed/.test(run({ ok: false }).join("")));
  const cancelled = run({ result: "cancelled", ok: false, reason: "the cost ceiling was reached" });
  ok("a call that never ran says so, with the reason, and not as a failure",
    /edit_file was not run: the cost ceiling was reached/.test(cancelled.join("")) && !/failed/.test(cancelled.join("")),
    JSON.stringify(cancelled));
  ok("a failure's reason is bounded to one line", run({ result: "error", resultText: `Error: ${"x".repeat(900)}` })[0]!.length < 260);
}

// ── 6d. a repeated status is printed once (M5) ─────────────────────────────
{
  const { r, lines } = capture();
  for (const t of ["Understanding your request", "Understanding your request"]) {
    r.emitToRoom(S, "build:thinking", { text: t, internal: true, sessionId: S });
  }
  r.emitToRoom(S, "build:tool_call", { tool: "read_file", label: "Read a.ts", sessionId: S });
  r.emitToRoom(S, "build:thinking", { text: "Understanding your request", internal: true, sessionId: S });
  r.emitToRoom(S, "build:thinking", { text: "Checking your project", internal: true, sessionId: S });
  r.emitToRoom(S, "build:thinking", { text: "Understanding your request", internal: true, sessionId: S });
  const statuses = lines.filter((l) => l.startsWith("· "));
  ok("a status identical to the last one printed is not printed again, even with other lines between",
    JSON.stringify(statuses) === JSON.stringify(["· Understanding your request", "· Checking your project", "· Understanding your request"]),
    JSON.stringify(lines));
}

// ── 6e. a turn of the local agent closes in its own words (M5) ─────────────
{
  const turn = (n: number): string[] => {
    const { r, lines } = capture();
    r.buildComplete(S, { sessionId: S, files: {}, backendFiles: {}, backendFileCount: 0, previewUrl: null, totalFiles: n, kind: "turn", hint: "Changed: a.ts." });
    return lines;
  };
  ok("a turn that changed files says how many, in the singular when one",
    turn(1)[0] === "✓ done — 1 file changed" && turn(3)[0] === "✓ done — 3 files changed", JSON.stringify(turn(1)));
  ok("a turn that changed nothing says so", turn(0)[0] === "✓ done — no files changed");
  ok("and talks about no backend and no preview, which a repository turn does not have",
    !turn(2).some((l) => /backend|preview/.test(l)), JSON.stringify(turn(2)));
  ok("its hint (verification and undo) is still printed", turn(2).some((l) => l.includes("Changed: a.ts.")));
  const { r, lines } = capture();
  r.buildComplete(S, { sessionId: S, files: {}, backendFiles: {}, backendFileCount: 0, previewUrl: null, totalFiles: 1 });
  ok("an app build still reports its preview, even when there is none", lines.some((l) => /preview: none/.test(l)), JSON.stringify(lines));
}

// ── 6f. reasoning is marked apart from the answer; a command is named (M5) ──
{
  const { r, lines } = capture();
  r.emitToRoom(S, "build:thinking", { text: "**Finding dead code**\nI should check.\n", internal: false, sessionId: S });
  r.emitToRoom(S, "build:message", { text: "Fixed it.\n", sessionId: S });
  ok("every reasoning line carries the ┊ mark — the first real run printed it as if it were the answer",
    lines[0] === "  ┊ **Finding dead code**" && lines[1] === "  ┊ I should check.", JSON.stringify(lines));
  ok("and the answer does not", lines[2] === "Fixed it.", JSON.stringify(lines));
  const coloured: string[] = [];
  const rc = new TerminalReporter({ write: (l) => coloured.push(l), color: true });
  rc.emitToRoom(S, "build:thinking", { text: "a thought\n", internal: false, sessionId: S });
  ok("with colour on, reasoning is dim", coloured[0]?.startsWith("\u001b[2m") === true, JSON.stringify(coloured));
}
{
  const call = (args: unknown, tool = "shell"): string[] => {
    const { r, lines } = capture();
    r.emitToRoom(S, "build:tool_call", { tool, args, label: "Ran a command", sessionId: S });
    return lines;
  };
  ok("a shell call names its command — 'Ran a command' told the user nothing",
    call(JSON.stringify({ command: "npm test 2>&1" }))[0] === "  → Ran npm test 2>&1", JSON.stringify(call(JSON.stringify({ command: "npm test" }))));
  ok("arguments that arrive as an object work too", call({ command: "ls src" })[0] === "  → Ran ls src");
  ok("unparsable arguments fall back to the label, not to raw JSON", call("{not json")[0] === "  → Ran a command");
  ok("a command spread over lines is one line", call({ command: "cd a &&\n  npm test" })[0] === "  → Ran cd a && npm test");
  const long = call({ command: `echo ${"x".repeat(400)}` })[0]!;
  ok("a long command is cut, and says so", long.length <= "  → Ran ".length + COMMAND_DISPLAY_CHARS && long.endsWith("…"), long);
  ok("another tool's arguments are never printed — for write_files they are the whole file",
    !call({ files: [{ path: "a.ts", content: "SECRET_FILE_BODY" }] }, "write_files").join("").includes("SECRET_FILE_BODY"));
  const leaks: Array<[string, string]> = [
    ["curl -H 'Authorization: Bearer abcdefghijklmnop1234' https://x", "abcdefghijklmnop1234"],
    ["API_KEY=supersecretvalue123 node app.js", "supersecretvalue123"],
    ['export OPENAI_API_KEY="sk-proj-abcdefghijklmnopqrstuv"', "abcdefghijklmnopqrstuv"],
    ["mysql -u root --password=hunter2hunter2", "hunter2hunter2"],
    ["psql postgres://user:pa55word@db.example.com/x", "pa55word"],
    ["git clone https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/a/b", "ghp_abcdefghijklmnopqrstuvwxyz0123"],
  ];
  for (const [command, secret] of leaks) {
    const shown = call({ command })[0]!;
    ok(`a secret in a command is redacted before it is shown: ${secret.slice(0, 8)}…`, !shown.includes(secret) && shown.includes("[redacted]"), shown);
  }
  ok("redaction happens BEFORE the cut, so a cut cannot leave half a key showing",
    !commandForDisplay(`${"a ".repeat(55)}TOKEN=abcdefghijklmnopqrstuvwxyz`).includes("abcdefgh"));
  ok("an ordinary command is shown as it is — redaction is for secrets, not for everything with an =",
    commandForDisplay("PORT=3000 npm run dev -- --host 0.0.0.0") === "PORT=3000 npm run dev -- --host 0.0.0.0");
  ok("shellCommandOf reads only `command`", shellCommandOf({ cmd: "x" }) === "" && shellCommandOf(null) === "" && shellCommandOf('{"command":" ls "}') === "ls");
}

// ── 6b. reasoning arrives a token at a time and is printed a line at a time ──
// Measured 2026-12-21 on a real model: 426 lines of `I| need| to| inspect…`.
{
  const { r, lines } = capture();
  for (const tok of ["I", " need", " to", " inspect", " the", " files", ".\n\nThen", " run", " it."]) {
    r.emitToRoom(S, "build:thinking", { text: tok, internal: false, sessionId: S });
  }
  ok("reasoning deltas are joined into whole lines", lines[0] === "  ┊ I need to inspect the files.", JSON.stringify(lines));
  ok("a paragraph break is a blank line, not '(an empty thinking event)'",
    lines[1] === "" && !lines.some((l) => /empty thinking/.test(l)), JSON.stringify(lines));
  ok("the unfinished line is held, not printed early", lines.length === 2, JSON.stringify(lines));
  r.emitToRoom(S, "build:tool_call", { toolName: "read_file", sessionId: S });
  ok("and is printed BEFORE the next event, so order is kept",
    lines.indexOf("  ┊ Then run it.") >= 0 && lines.indexOf("  ┊ Then run it.") === 2, JSON.stringify(lines));
}
{
  const { r, lines } = capture();
  r.emitToRoom(S, "build:thinking", { text: "half a thou", internal: false, sessionId: S });
  r.emitToRoom(S, "build:message", { text: "Answer.\n", sessionId: S });
  ok("reasoning is printed before the answer that follows it",
    lines[0] === "  ┊ half a thou" && lines[1] === "Answer.", JSON.stringify(lines));
}
{
  const { r, lines } = capture();
  r.emitToRoom(S, "build:thinking", { text: "the last thought", internal: false, sessionId: S });
  r.flush();
  ok("flush() at the end of a build prints held reasoning", lines.includes("  ┊ the last thought"), JSON.stringify(lines));
}
{
  const { r, lines } = capture();
  r.emitToRoom(S, "build:thinking", { text: "Reading your project", internal: true, sessionId: S });
  ok("internal status is a whole line already and is printed at once",
    lines.length === 1 && lines[0]!.includes("Reading your project"), JSON.stringify(lines));
}

ok(
  "every member delegates to the one table rather than writing its own line",
  (reporterCode.match(/this\.renderEvent\(/g) ?? []).length === 14,
  `found ${(reporterCode.match(/this\.renderEvent\(/g) ?? []).length}`,
);

// ── 7. the event NAMES match the socket implementation's wire names ──────
// The anti-drift case. If the socket side renames an event and this side does
// not, the two surfaces describe the same build in different words and a
// replay of one cannot be read beside the other.
// The names themselves are no longer written out here. They come from
// REPORTER_EVENT_NAMES, which `BuildReporter` makes the compiler check for
// completeness, so this loop cannot quietly fall behind the interface the way a
// fourth hand-written copy did. What is left to guard is the SOCKET side, which
// still spells the names out, and the fact that the terminal side does not.
ok(
  "REPORTER_EVENT_NAMES covers every named member (so the loop below is not vacuous)",
  Object.keys(REPORTER_EVENT_NAMES).length === 13,
  `${Object.keys(REPORTER_EVENT_NAMES).length} names`,
);
for (const method of [
  "thinking",
  "fileWrite",
  "backendReady",
  "buildComplete",
  "buildCancelled",
  "emitPreviewLoading",
  "emitPreviewUrl",
  "emitPreviewError",
] as const) {
  const wire = REPORTER_EVENT_NAMES[method];
  ok(
    `socket's ${method}() still emits "${wire}"`,
    new RegExp(`emitToRoom\\(sessionId, "${wire}"`).test(serverCode),
  );
}
// And the copy cannot come back: a delegating call that spells a name out is a
// second source of truth, so there must be none. Every `renderEvent(` call in
// the delegating methods passes `REPORTER_EVENT_NAMES.x`; the render TABLE still
// uses the names as object KEYS, which is a different position and is what the
// socket's `emitToRoom` names are matched against.
ok(
  "no delegating call passes a hand-written event name",
  !/renderEvent\("/.test(reporterCode),
  reporterCode.match(/renderEvent\("[a-z_:]+"/g)?.join(" ; ") ?? "",
);
ok(
  "the delegating calls do use the constant (so the check above is not vacuous)",
  (reporterCode.match(/renderEvent\(REPORTER_EVENT_NAMES\./g) ?? []).length === 13,
  `${(reporterCode.match(/renderEvent\(REPORTER_EVENT_NAMES\./g) ?? []).length} of 13`,
);

// ── 8. every event the pipeline emits by literal name has a real renderer ──
// Read out of the source, so a new `emitToRoom(sid, "build:x", …)` added
// anywhere fails this until the table knows about it. The fallback would carry
// it, but a product event rendered as `· build:x {"…"}` is a gap, not a design.
{
  const files = [
    "src/build/run-fast-build.ts", "src/agents/dispatcher.ts", "src/agents/tools.ts",
    "src/agents/tools/ask-user.ts", "src/agents/tools/self-tools.ts", "src/agents/tools/shell.ts",
    "src/websocket/server.ts",
  ];
  const emitted = new Set<string>();
  for (const f of files) {
    const src = stripComments(readFileSync(f, "utf8"));
    for (const m of src.matchAll(/emitToRoom\([^,]+,\s*"([a-z_:]+)"/g)) emitted.add(m[1]!);
  }
  // The stream handler emits through its own `emit(...)` / `narrate(...)`
  // wrappers, not `emitToRoom`, which is how `build:message` and
  // `build:tool_call` reached the terminal as raw JSON for as long as this
  // scan did not read that file (found 2026-12-20).
  const streamSrc = stripComments(readFileSync("src/agents/stream-handler.ts", "utf8"));
  const streamed = new Set<string>();
  for (const m of streamSrc.matchAll(/\b(?:emit|narrate)\(\s*"(build:[a-z_]+)"/g)) streamed.add(m[1]!);
  ok("the stream handler's events were found (not a vacuous empty set)", streamed.has("build:message") && streamed.has("build:tool_call"), [...streamed].join(", "));
  for (const e of streamed) emitted.add(e);
  ok("the scan found the pipeline's events (not a vacuous empty set)", emitted.size >= 15, `${emitted.size} found`);
  const missing = [...emitted].filter((e) => !RENDERED_EVENTS.includes(e));
  ok("every emitted event name has a named renderer", missing.length === 0, missing.join(", "));
}

// ── 9. honest absences ───────────────────────────────────────────────────
// A null preview URL is an OUTCOME, and printing neither "none" nor a URL
// reads as success with a preview (bite #25: an absence has to say why it is
// there).
{
  const { r, lines } = capture();
  r.buildComplete(S, { sessionId: S, files: {}, backendFiles: {}, backendFileCount: 0, previewUrl: null, totalFiles: 0 });
  ok("a null previewUrl is reported as 'none', not omitted", lines.join("\n").includes("preview: none"), JSON.stringify(lines));
}
{
  const { r, lines } = capture();
  r.thinking(S, { text: "status", sessionId: S, internal: true });
  ok("an internal status line is still printed", lines.length === 1 && (lines[0] ?? "").includes("status"));
  ok("but marked apart from the model's own prose", (lines[0] ?? "").startsWith("·"), JSON.stringify(lines));
}
{
  const { r, lines } = capture();
  r.buildFailed(S, { sessionId: S, phase: "BUILD", reason: "boom", logs: "line-a\nline-b", timestamp: "t" });
  const joined = lines.join("\n");
  ok("a failure prints its reason", joined.includes("boom"));
  ok("and the logs beside it (bite #32: a verdict without evidence)", joined.includes("line-a") && joined.includes("line-b"));
}
{
  const { r, lines } = capture();
  r.buildFailed(S, { sessionId: S, phase: "BUILD", reason: "", logs: "", timestamp: "t" });
  ok("an empty reason says so rather than printing a bare ✗", lines.join("\n").includes("no reason given"), JSON.stringify(lines));
}

// ── 10. the reporter must never be the thing that fails ──────────────────
{
  const circular: Record<string, unknown> = { name: "loop" };
  circular["self"] = circular;
  const { r, lines } = capture();
  let threw = false;
  try { r.emitToRoom(S, "build:unknown_circular", circular); } catch { threw = true; }
  ok("a circular payload does not throw", !threw);
  ok("and the failure to serialise is NAMED", lines.join("").includes("[unserialisable payload]"), JSON.stringify(lines));
}

// ── 11. colour is opt-in ─────────────────────────────────────────────────
{
  const plain = capture(false);
  plain.r.emitToRoom(S, "build:warning", { message: "w" });
  ok("no ANSI by default", !plain.lines.join("").includes("\u001b["), JSON.stringify(plain.lines));
  const coloured = capture(true);
  coloured.r.emitToRoom(S, "build:warning", { message: "w" });
  ok("ANSI when asked for", coloured.lines.join("").includes("\u001b["));
}

// ── 12. import safety (bite #9) ──────────────────────────────────────────
// This file importing the module at all is half the proof; the other half is
// that it cannot grow a transport dependency later without failing here.
{
  // This used to read "every import is `import type`", which was a PROXY for
  // import safety rather than the property itself. The file now takes one value
  // import — REPORTER_EVENT_NAMES, which exists so three reporters cannot each
  // spell the event names out — and that proxy would have forced the fourth
  // copy back. So the rule is now: value imports are allowed only from modules
  // that are themselves runtime-free, and the proof is behavioural.
  const VALUE_IMPORT_ALLOWED = ["../websocket/build-reporter.js", "../verify/shell-policy.js"];
  const imports = [...reporterCode.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]+)"/gm)];
  ok("terminal-reporter.ts has imports (so the next check is not vacuous)", imports.length > 0);
  const valueImports = imports.filter((m) => m[1] === undefined).map((m) => m[2]!);
  ok(
    "every value import is on the allow-list",
    valueImports.every((spec) => VALUE_IMPORT_ALLOWED.includes(spec) || spec.startsWith("node:")),
    valueImports.join(" ; "),
  );
  // The allowance is only sound while the allowed module is runtime-free, so
  // that is checked rather than assumed — otherwise the allow-list is the hole.
  const seamCode = stripComments(readFileSync("src/websocket/build-reporter.ts", "utf8"));
  const seamImports = [...seamCode.matchAll(/^import\s+(type\s+)?/gm)];
  ok("the seam module has imports (so the next check is not vacuous)", seamImports.length > 0);
  ok(
    "every import in build-reporter.ts is `import type`, so importing it loads no transport",
    seamImports.every((m) => m[1] !== undefined),
    seamCode.split("\n").filter((l) => l.startsWith("import")).join(" ; "),
  );
  // shell-policy.ts lends the redaction used on a displayed command (M5). It
  // is allowed for the same reason: it imports nothing at all.
  const policyCode = stripComments(readFileSync("src/verify/shell-policy.ts", "utf8"));
  ok("shell-policy.ts, the other allowed module, has no imports of any kind",
    policyCode.length > 5_000 && !/^import\s/m.test(policyCode));
  ok("it does not import the socket server", !reporterCode.includes("websocket/server.js"));
  ok("it does not import socket.io", !reporterCode.includes("socket.io"));

  // The behavioural half, and the only one that can see a dependency arriving
  // through a module this file does not name. Bite #9: importing a module that
  // reaches config or Redis does not fail — it HANGS, because a connection
  // retries for ever and holds the event loop open. So a child process imports
  // the reporter and must exit on its own, under a deadline. A hang here reads
  // as a failure rather than as a suite that never finishes.
  {
    const probe =
      "import('./src/cli/terminal-reporter.ts').then(() => { console.log('imported'); });";
    let out = "";
    let threw = "";
    try {
      out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", probe], {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 20_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      threw = (err as { signal?: string; message?: string }).signal === "SIGTERM"
        ? "the import did not exit within 20s — something it loads is holding the event loop open"
        : String((err as { message?: string }).message).slice(0, 200);
    }
    ok(
      "importing terminal-reporter.ts in a fresh process exits on its own",
      threw === "" && out.includes("imported"),
      threw || out.trim(),
    );
  }
}

// ── 13. the receipt: a skip is never rendered as a tick ─────────────────
// The checks card's own first rule, carried into the second surface. Rounding
// an unrun gate up to a ✓ is the exact lie the completion audit exists to
// catch, and a renderer is a very easy place to do it by accident.
{
  const { r, lines } = capture();
  r.emitToRoom(S, "build:checks", {
    sessionId: S,
    rows: [
      { id: "page", label: "The app opens", status: "pass", detail: "200 at /" },
      { id: "types", label: "No type errors", status: "fail", detail: "3 errors" },
      { id: "layout", label: "Layout", status: "warn", detail: "overflows at 390px" },
      { id: "tests", label: "Tests", status: "skip", detail: "never run" },
    ],
    missing: [{ text: "an export button", note: "no handler found" }],
    repairs: ["wired two dead buttons"],
  });
  const joined = lines.join("\n");
  ok("a passing row gets a tick", /✓ The app opens/.test(joined), joined);
  ok("a failing row gets a cross", /✗ No type errors/.test(joined), joined);
  ok("a warn row is neither", /! Layout/.test(joined), joined);
  ok("a SKIPPED row is not a tick", /– Tests/.test(joined) && !/✓ Tests/.test(joined), joined);
  ok("the four marks are four distinct characters", new Set(["✓", "✗", "!", "–"]).size === 4);
  ok("detail travels with the row", joined.includes("overflows at 390px"));
  ok("what the build could not show it did is printed", joined.includes("an export button"));
  ok("and why", joined.includes("no handler found"));
  ok("repairs are printed", joined.includes("wired two dead buttons"));
}
{
  // An empty card is reported as empty rather than as a clean bill of health —
  // an empty "what is missing" list reads as "nothing is missing", which is the
  // strongest claim the card makes (bite #25).
  const { r, lines } = capture();
  r.emitToRoom(S, "build:checks", { sessionId: S, rows: [] });
  ok("a card with no rows says so", lines.join("\n").includes("carried no rows"), JSON.stringify(lines));
  ok("and does not invent a 'nothing missing' line", !lines.join("\n").includes("not shown to be done"));
}

// ── 10. the model's answer reads as text, not as JSON fragments ──────────
// Measured 2026-12-20: a build's answer reached the terminal as
// `· build:message {"text":"Do",…}` then `· build:message {"text":"ne.",…}`,
// and each tool call as its whole argument object — a written file's content
// included.
{
  const { r, lines } = capture();
  r.emitToRoom(S, "build:message", { text: "I wrote the page. ", sessionId: S });
  r.emitToRoom(S, "build:message", { text: "Do", sessionId: S });
  r.emitToRoom(S, "build:message", { text: "ne.", sessionId: S });
  r.emitToRoom(S, "build:message", { text: "", done: true, sessionId: S });
  ok("fragments are assembled into one line", lines.length === 1 && lines[0] === "I wrote the page. Done.", JSON.stringify(lines));
  ok("no JSON reaches the terminal for the answer", !lines.join("").includes("{"), JSON.stringify(lines));
}
{
  const { r, lines } = capture();
  r.emitToRoom(S, "build:message", { text: "first\nsec", sessionId: S });
  ok("a whole line prints as soon as it is complete", lines.length === 1 && lines[0] === "first", JSON.stringify(lines));
  r.emitToRoom(S, "build:tool_call", { tool: "write_files", label: "Wrote 1 file", args: '{"files":[{"content":"SECRET_FILE_BODY"}]}', sessionId: S });
  // Since 2026-12-22 an unfinished line is HELD across a tool line rather than
  // cut by it (a real MCP turn split a sentence in two); it is not lost, and
  // any other event still flushes it first — see the approval case below.
  r.emitToRoom(S, "build:message", { text: "ond line\n", sessionId: S });
  ok(
    "an unfinished line is not lost across a tool line, and prints whole",
    (lines[1] ?? "").includes("Wrote 1 file") && lines[2] === "second line",
    JSON.stringify(lines),
  );
  ok("a tool call's arguments are never printed", !lines.join("\n").includes("SECRET_FILE_BODY"), JSON.stringify(lines));
}
{
  const { r, lines } = capture();
  r.flush();
  ok("flushing with nothing held prints nothing", lines.length === 0, JSON.stringify(lines));
  r.emitToRoom(S, "build:message", { text: "tail without done", sessionId: S });
  r.flush();
  ok("an answer that never said done is still printed on flush", lines.length === 1 && lines[0] === "tail without done", JSON.stringify(lines));
}
{
  const { r, lines } = capture();
  r.phaseComplete(S, { sessionId: S, phase: "BUILD", nextPhase: "", creditsUsed: 12, timestamp: "t" } as never);
  ok("no credit figure is printed where nothing is billed", !lines.join("\n").includes("credit"), JSON.stringify(lines));
}

{
  // A real MCP turn, 2026-12-22: the tool call arrived mid-sentence and cut it.
  const { r, lines } = capture();
  r.emitToRoom(S, "build:message", { text: "Note 5 says “buy milk.", sessionId: S });
  r.emitToRoom(S, "build:tool_call", { tool: "notes__delete_note", label: "Ran delete note on notes", sessionId: S });
  r.emitToRoom(S, "build:message", { text: "” I will ask first.\n", sessionId: S });
  r.flush();
  const text = lines.join("\n");
  ok("a tool line in the middle of a sentence does not cut the sentence",
    lines.includes("Note 5 says “buy milk.” I will ask first.") && lines.some((l) => /delete note on notes/.test(l)), text);
}
{
  // The other direction: anything that is not a tool line still flushes first,
  // so an approval question follows the text that led to it.
  const { r, lines } = capture();
  r.emitToRoom(S, "build:message", { text: "I need to delete note 9", sessionId: S });
  r.emitToRoom(S, "build:write_action_approval_required", { toolName: "delete_note", toolCallId: "t", sessionId: S });
  const i = lines.findIndex((l) => l.includes("I need to delete note 9"));
  const j = lines.findIndex((l) => l.includes("approval needed"));
  ok("an approval question still comes AFTER the text before it", i >= 0 && j > i, JSON.stringify(lines));
}

console.log(failures === 0 ? "\nAll terminal-reporter cases passed" : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
