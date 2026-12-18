/**
 * THE WINDOW'S HALF OF THE PIPE, WITHOUT THE WINDOW.
 * Run by `npm test`. Needs no Electron, no Chromium and no display.
 *
 * `desktop/engine.mjs` holds everything the desktop app does that can be wrong
 * in a way a launch would not show: assembling frames across chunk boundaries,
 * resynchronising after a line it cannot read, refusing a protocol it does not
 * speak, and finding — or honestly failing to find — the engine binary.
 *
 * THE CHUNK BOUNDARY IS THE POINT. A reader that calls `JSON.parse` on each
 * `data` event works perfectly until the first build whose output fills a pipe
 * buffer, and then fails on nearly every frame. It cannot be caught by looking
 * at a running window, because small frames arrive whole. So the cases below
 * feed one frame as three chunks, and two frames as one.
 */

import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FrameReader,
  MAX_LINE_BYTES,
  WINDOW_PROTOCOL_VERSION,
  resolveEnginePath,
  startEngine,
} from "../desktop/engine.mjs";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const V = WINDOW_PROTOCOL_VERSION;
const frame = (seq: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ v: V, kind: "status", seq, at: 1, status: "ready", ...extra });

// ── 1. framing ─────────────────────────────────────────────────────────────
{
  const r = new FrameReader();
  const whole = r.push(`${frame(1)}\n`);
  ok("a frame in one chunk is read", whole.frames.length === 1 && whole.problems.length === 0,
    JSON.stringify(whole));

  // The load-bearing case: one frame delivered as three chunks.
  const split = new FrameReader();
  const text = `${frame(2, { detail: "a somewhat longer detail so the split is real" })}\n`;
  const a = split.push(text.slice(0, 20));
  const b = split.push(text.slice(20, 55));
  const c = split.push(text.slice(55));
  ok("a frame split across chunks yields nothing until it is whole",
    a.frames.length === 0 && b.frames.length === 0, `${a.frames.length} / ${b.frames.length}`);
  ok("a frame split across three chunks is read once it is whole",
    c.frames.length === 1 && (c.frames[0] as { seq: number }).seq === 2, JSON.stringify(c));

  const two = new FrameReader().push(`${frame(1)}\n${frame(2)}\n`);
  ok("two frames in one chunk are both read", two.frames.length === 2, JSON.stringify(two.frames.length));

  const crlf = new FrameReader().push(`${frame(1)}\r\n`);
  ok("a \\r\\n line ending is handled", crlf.frames.length === 1 && crlf.problems.length === 0,
    JSON.stringify(crlf));

  const blanks = new FrameReader().push(`\n   \n${frame(1)}\n\n`);
  ok("blank lines are ignored, not reported",
    blanks.frames.length === 1 && blanks.problems.length === 0, JSON.stringify(blanks));

  // A payload full of escaped newlines must stay ONE frame — the reporter is
  // allowed to put a multi-line error message in a frame, and does.
  const nested = new FrameReader().push(
    `${JSON.stringify({ v: V, kind: "problem", seq: 1, at: 1, scope: "host", message: "line one\nline two\r\nline three" })}\n`,
  );
  ok("a payload containing newlines is still one frame",
    nested.frames.length === 1 &&
    String((nested.frames[0] as { message: string }).message).includes("line three"),
    JSON.stringify(nested));
}

// ── 2. a line it cannot read is reported, and the stream resynchronises ────
{
  const r = new FrameReader();
  const out = r.push(`${frame(1)}\nnot json at all\n${frame(2)}\n`);
  ok("a bad line is reported", out.problems.length === 1, JSON.stringify(out.problems));
  ok("the report quotes the line", (out.problems[0] ?? "").includes("not json at all"), out.problems[0] ?? "");
  ok("the frames either side of it still arrive", out.frames.length === 2, JSON.stringify(out.frames.length));

  for (const [label, line] of [["an array", "[1,2,3]"], ["a bare number", "42"], ["null", "null"]] as const) {
    const bad = new FrameReader().push(`${line}\n${frame(1)}\n`);
    ok(`${label} where a frame was expected is reported`,
      bad.problems.length === 1 && bad.frames.length === 1, JSON.stringify(bad));
  }

  const wrongVersion = new FrameReader().push(
    `${JSON.stringify({ v: 999, kind: "status", seq: 1, at: 1, status: "ready" })}\n${frame(2)}\n`,
  );
  ok("a frame from another protocol version is refused, not shown",
    wrongVersion.frames.length === 1 && wrongVersion.problems.length === 1, JSON.stringify(wrongVersion));
  ok("the refusal says they were installed separately",
    (wrongVersion.problems[0] ?? "").includes("installed separately"), wrongVersion.problems[0] ?? "");
  ok("the refusal names both versions",
    (wrongVersion.problems[0] ?? "").includes("999") && (wrongVersion.problems[0] ?? "").includes(String(V)),
    wrongVersion.problems[0] ?? "");
}

// ── 3. the buffer is bounded, and the bound is actually reached ────────────
{
  const r = new FrameReader();
  const quiet = r.push("x".repeat(1024));
  ok("an unfinished line is not reported while it is plausible",
    quiet.problems.length === 0, JSON.stringify(quiet.problems));

  const flooded = r.push("x".repeat(MAX_LINE_BYTES + 10));
  ok("a line past the bound is reported", flooded.problems.length === 1, JSON.stringify(flooded.problems));
  ok("the report names the bound and says it stopped assembling",
    (flooded.problems[0] ?? "").includes(String(MAX_LINE_BYTES)) &&
    (flooded.problems[0] ?? "").includes("stopped assembling"), flooded.problems[0] ?? "");

  // Resynchronisation: the rest of the overlong line is dropped, and the NEXT
  // frame is read. Without this the window never recovers.
  const after = r.push(`the rest of the flood\n${frame(7)}\n`);
  ok("the window recovers after an overlong line",
    after.frames.length === 1 && (after.frames[0] as { seq: number }).seq === 7, JSON.stringify(after));
  ok("the dropped tail is not reported a second time",
    after.problems.length === 0, JSON.stringify(after.problems));
}

// ── 4. flush: a last frame with no newline is still a frame ────────────────
{
  const r = new FrameReader();
  r.push(frame(1));
  const flushed = r.flush();
  ok("a trailing frame with no newline is read on flush",
    flushed.frames.length === 1, JSON.stringify(flushed));
  ok("flushing twice yields nothing", r.flush().frames.length === 0);

  const empty = new FrameReader();
  const nothing = empty.flush();
  ok("flushing an empty reader reports nothing",
    nothing.frames.length === 0 && nothing.problems.length === 0, JSON.stringify(nothing));

  const partial = new FrameReader();
  partial.push('{"v":1,"kind":"stat');
  const broken = partial.flush();
  ok("a truncated trailing frame is reported, not silently dropped",
    broken.problems.length === 1 && broken.frames.length === 0, JSON.stringify(broken));
}

// ── 5. finding the engine, with the states kept apart ──────────────────────
{
  const present = new Set(["/named/bin.js", "/app/../dist/bin.js", "/res/engine/bin.js"]);
  const exists = (p: string): boolean => present.has(p);

  const named = resolveEnginePath({ env: { LAMPCODE_ENGINE: "/named/bin.js" }, exists, appDir: "/app" });
  ok("an engine named by LAMPCODE_ENGINE is used",
    named.kind === "found" && named.path === "/named/bin.js", JSON.stringify(named));
  ok("and it says where that came from",
    named.kind === "found" && named.how.includes("LAMPCODE_ENGINE"), JSON.stringify(named));

  // The anti-fallthrough property: a named path that is missing must NOT fall
  // through to another engine. Running a different one than the user named is
  // worse than refusing.
  const typo = resolveEnginePath({ env: { LAMPCODE_ENGINE: "/typo/bin.js" }, exists, appDir: "/app" });
  ok("a named engine that is missing is a problem, not a fallback",
    typo.kind === "problem", JSON.stringify(typo));
  ok("and nothing else was tried", typo.kind === "problem" && typo.tried.length === 1,
    JSON.stringify(typo.kind === "problem" ? typo.tried : []));
  ok("the problem names the path that is not there",
    typo.kind === "problem" && typo.message.includes("/typo/bin.js"), JSON.stringify(typo));

  for (const blank of ["", "   "]) {
    const unset = resolveEnginePath({ env: { LAMPCODE_ENGINE: blank }, exists, appDir: "/app" });
    ok(`an empty LAMPCODE_ENGINE (${JSON.stringify(blank)}) counts as absent`,
      unset.kind === "found" && unset.path.includes("dist/bin.js"), JSON.stringify(unset));
  }

  const bundled = resolveEnginePath({ env: {}, exists, appDir: "/app", resourcesDir: "/res" });
  ok("a bundled engine is preferred over a checkout's dist",
    bundled.kind === "found" && bundled.path === "/res/engine/bin.js", JSON.stringify(bundled));

  const checkout = resolveEnginePath({ env: {}, exists, appDir: "/app" });
  ok("a checkout's dist is found when there is no bundle",
    checkout.kind === "found" && checkout.path.includes("dist/bin.js"), JSON.stringify(checkout));

  const none = resolveEnginePath({ env: {}, exists: () => false, appDir: "/app" });
  ok("nothing found is a problem naming both remedies",
    none.kind === "problem" && none.message.includes("npm run build") &&
    none.message.includes("LAMPCODE_ENGINE"), JSON.stringify(none));
  ok("and it lists what it looked at", none.kind === "problem" && none.tried.length >= 1,
    JSON.stringify(none.kind === "problem" ? none.tried : []));
}

// ── 6. starting the engine, against a fake child ───────────────────────────
interface FakeChild extends EventEmitter {
  stdout: EventEmitter & { setEncoding: (e: string) => void };
  stderr: EventEmitter & { setEncoding: (e: string) => void };
  stdin: EventEmitter & { write: (s: string) => void; end: () => void };
  killed: string[];
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  const stdout = new EventEmitter() as FakeChild["stdout"];
  stdout.setEncoding = () => { /* recorded by the spawn assertion instead */ };
  const stderr = new EventEmitter() as FakeChild["stderr"];
  stderr.setEncoding = () => { /* as above */ };
  const written: string[] = [];
  const stdin = new EventEmitter() as FakeChild["stdin"];
  stdin.write = (s: string) => { written.push(s); };
  stdin.end = () => { written.push("<end>"); };
  Object.assign(child, { stdout, stderr, stdin, killed: [], written });
  (child as unknown as { kill: (s: string) => void }).kill = (s: string) => { child.killed.push(s); };
  return child;
}

function started(opts: { driver?: string } = {}): {
  handle: ReturnType<typeof startEngine>;
  child: FakeChild;
  written: string[];
  frames: Record<string, unknown>[];
  problems: string[];
  stderrText: string[];
  exits: Array<[number | null, string | null]>;
  spawnArgs: { cmd: string; args: string[]; options: { env: Record<string, string | undefined> } };
} {
  const child = fakeChild();
  const frames: Record<string, unknown>[] = [];
  const problems: string[] = [];
  const stderrText: string[] = [];
  const exits: Array<[number | null, string | null]> = [];
  let spawnArgs!: { cmd: string; args: string[]; options: { env: Record<string, string | undefined> } };
  const handle = startEngine({
    enginePath: "/engine/bin.js",
    projectDir: "/work/project",
    execPath: "/opt/electron",
    env: { PATH: "/usr/bin", HOME: "/home/me" },
    ...(opts.driver === undefined ? {} : { driver: opts.driver }),
    spawn: ((cmd: string, args: string[], options: { env: Record<string, string | undefined> }) => {
      spawnArgs = { cmd, args, options };
      return child;
    }) as never,
    onFrame: (f) => frames.push(f),
    onProblem: (m) => problems.push(m),
    onStderr: (t) => stderrText.push(t),
    onExit: (c, s) => exits.push([c, s]),
  });
  return {
    handle, child, frames, problems, stderrText, exits, spawnArgs,
    written: (child as unknown as { written: string[] }).written,
  };
}

{
  const s = started();
  ok("the engine runs on this app's own binary", s.spawnArgs.cmd === "/opt/electron", s.spawnArgs.cmd);
  ok("it is told to behave as node", s.spawnArgs.options.env["ELECTRON_RUN_AS_NODE"] === "1",
    JSON.stringify(s.spawnArgs.options.env));
  ok("the surrounding environment is kept", s.spawnArgs.options.env["HOME"] === "/home/me");
  ok("it runs the host command on the project directory",
    JSON.stringify(s.spawnArgs.args) === JSON.stringify(["/engine/bin.js", "host", "--dir", "/work/project"]),
    JSON.stringify(s.spawnArgs.args));
  ok("no driver flag is sent when none was chosen", !s.spawnArgs.args.includes("--driver"));

  const withDriver = started({ driver: "local" });
  ok("a chosen driver is passed through",
    withDriver.spawnArgs.args.includes("--driver") && withDriver.spawnArgs.args.includes("local"),
    JSON.stringify(withDriver.spawnArgs.args));
  ok("an empty driver is not passed as a flag",
    !started({ driver: "" }).spawnArgs.args.includes("--driver"));
}

{
  const s = started();
  s.child.stdout.emit("data", `${frame(1)}\n${frame(2).slice(0, 10)}`);
  ok("frames on stdout reach the window", s.frames.length === 1, JSON.stringify(s.frames.length));
  s.child.stdout.emit("data", `${frame(2).slice(10)}\n`);
  ok("and the one split across events arrives next", s.frames.length === 2, JSON.stringify(s.frames.length));

  s.child.stderr.emit("data", "lampcode host speaks JSON lines\n");
  ok("stderr goes to its own channel", s.stderrText.length === 1, JSON.stringify(s.stderrText));
  ok("stderr is never read as a frame", s.frames.length === 2);
}

{
  const s = started();
  ok("a command is sent", s.handle.send({ command: "build", prompt: "make a todo app" }) === true);
  ok("exactly one line was written", s.written.length === 1, JSON.stringify(s.written));
  ok("the line ends with a newline", (s.written[0] ?? "").endsWith("\n"), JSON.stringify(s.written[0]));
  ok("it is one line and no more", (s.written[0] ?? "").trimEnd().includes("\n") === false);
  const sent = JSON.parse((s.written[0] ?? "").trim()) as Record<string, unknown>;
  ok("the window stamps the protocol version and kind",
    sent["v"] === V && sent["kind"] === "command", JSON.stringify(sent));
  ok("the command and its payload survive",
    sent["command"] === "build" && sent["prompt"] === "make a todo app", JSON.stringify(sent));

  // A prompt with a newline in it must not become two commands.
  s.handle.send({ command: "build", prompt: "first line\nsecond line" });
  const multi = (s.written[1] ?? "").trimEnd();
  ok("a prompt containing a newline is still one line",
    !multi.includes("\n") && JSON.parse(multi)["prompt"] === "first line\nsecond line", multi);
}

{
  // An approval sent after the engine has gone must be refused and SAID, not
  // written into a dead pipe where it looks to the user as though it landed.
  const s = started();
  s.child.emit("exit", 0, null);
  ok("the exit is reported", s.exits.length === 1 && s.exits[0]?.[0] === 0, JSON.stringify(s.exits));
  ok("a command after the engine exits is refused",
    s.handle.send({ command: "approve", toolCallId: "x", sessionId: "y", approved: true }) === false);
  ok("and the refusal is reported to the window", s.problems.length === 1, JSON.stringify(s.problems));
  ok("nothing was written to the dead pipe", s.written.length === 0, JSON.stringify(s.written));
  ok("alive() says so", s.handle.alive() === false);
}

{
  // EPIPE arrives on the stream, not at the call site, so it has to be handled
  // here or it reaches the main process as an uncaught exception.
  const s = started();
  s.child.stdin.emit("error", new Error("EPIPE: broken pipe"));
  ok("a write error becomes a problem rather than a crash",
    s.problems.length === 1 && (s.problems[0] ?? "").includes("EPIPE"), JSON.stringify(s.problems));

  const failed = started();
  failed.child.emit("error", new Error("spawn ENOENT"));
  ok("a failed spawn becomes a problem", failed.problems.length === 1, JSON.stringify(failed.problems));
  ok("and it names the path it tried",
    (failed.problems[0] ?? "").includes("/engine/bin.js"), failed.problems[0] ?? "");
  ok("a command after a failed spawn is refused",
    failed.handle.send({ command: "cancel" }) === false);
}

{
  // A frame still in the buffer when the engine dies is the one that says why.
  const s = started();
  s.child.stdout.emit("data", frame(9, { detail: "the last thing it managed to say" }));
  ok("nothing is delivered while the line is unfinished", s.frames.length === 0);
  s.child.emit("exit", 1, null);
  ok("the final partial frame is flushed on exit",
    s.frames.length === 1 && (s.frames[0] as { seq: number }).seq === 9, JSON.stringify(s.frames));
  ok("the exit code is passed on", s.exits[0]?.[0] === 1, JSON.stringify(s.exits));
}

{
  const s = started();
  s.handle.close();
  ok("close() ends stdin, which is how the host is asked to stop",
    s.written.includes("<end>"), JSON.stringify(s.written));
  s.handle.kill();
  ok("kill() signals the child", s.child.killed.includes("SIGTERM"), JSON.stringify(s.child.killed));

  const circular: Record<string, unknown> = { command: "build" };
  circular["self"] = circular;
  const s2 = started();
  ok("a command that cannot be serialised is refused, not thrown",
    s2.handle.send(circular) === false && s2.problems.length === 1, JSON.stringify(s2.problems));
  ok("and nothing was written", s2.written.length === 0, JSON.stringify(s2.written));
}

// ── 7. the desktop package stays out of the backend's install ──────────────
// Electron is ~290 MB and the host runs `npm ci && npm run build`. A desktop
// dependency in the root manifest would be downloaded on every deploy.
{
  const rootManifest = JSON.parse(execFileSync("cat", ["package.json"], { encoding: "utf8" })) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    workspaces?: unknown;
    files?: string[];
  };
  const allDeps = { ...rootManifest.dependencies, ...rootManifest.devDependencies };
  ok("electron is not a dependency of the backend",
    !Object.keys(allDeps).some((d) => d === "electron" || d.startsWith("electron-")),
    JSON.stringify(Object.keys(allDeps).filter((d) => d.includes("electron"))));
  ok("desktop/ is not a workspace, so npm ci never installs it",
    rootManifest.workspaces === undefined, JSON.stringify(rootManifest.workspaces));
  ok("desktop/ is not in the published files",
    (rootManifest.files ?? []).every((f) => !f.startsWith("desktop")),
    JSON.stringify(rootManifest.files));

  ok("the desktop package has its own manifest", existsSync("desktop/package.json"));
  if (existsSync("desktop/package.json")) {
    const desktopManifest = JSON.parse(
      execFileSync("cat", ["desktop/package.json"], { encoding: "utf8" }),
    ) as { private?: boolean; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    ok("it is private, so it cannot be published by accident", desktopManifest.private === true,
      JSON.stringify(desktopManifest.private));
    ok("electron is a devDependency there, not a dependency",
      desktopManifest.devDependencies?.["electron"] !== undefined &&
      desktopManifest.dependencies?.["electron"] === undefined,
      JSON.stringify({ deps: desktopManifest.dependencies, dev: desktopManifest.devDependencies }));
    ok("it depends on nothing at runtime",
      Object.keys(desktopManifest.dependencies ?? {}).length === 0,
      JSON.stringify(desktopManifest.dependencies));
  }

  // The engine bridge must not reach into the backend's source: `desktop/` is a
  // separate package and `../src` would not exist once it is packaged.
  const engineSource = execFileSync("cat", ["desktop/engine.mjs"], { encoding: "utf8" });
  ok("the bridge imports nothing at all",
    !/^\s*import\s/m.test(engineSource), "an import here would have to resolve inside the packaged app");
  ok("the bridge does not reach into the backend's src",
    !engineSource.includes("../src/"), "desktop/ is its own package");
}

// ── 8. the bridge loads in a fresh process and exits on its own ────────────
{
  const probe = "import('./desktop/engine.mjs').then((m) => { console.log('v' + m.WINDOW_PROTOCOL_VERSION); });";
  let out = "";
  let threw = "";
  try {
    out = execFileSync(process.execPath, ["--input-type=module", "--eval", probe], {
      cwd: process.cwd(), encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    threw = (err as { signal?: string }).signal === "SIGTERM"
      ? "the import did not exit within 20s"
      : String((err as { message?: string }).message).slice(0, 300);
  }
  ok("the bridge loads under plain node, with no tsx and no Electron",
    threw === "" && out.trim() === `v${V}`, threw || out.trim());
}

// ── 9. a scratch directory is never left behind by this suite ──────────────
{
  const dir = mkdtempSync(join(tmpdir(), "lampcode-desktop-"));
  ok("the suite can write a scratch directory", existsSync(dir));
  execFileSync("rm", ["-rf", dir]);
  ok("and it cleans it up", !existsSync(dir));
}

console.log(failures === 0 ? "\nAll desktop-engine cases passed" : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
