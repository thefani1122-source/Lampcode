/**
 * `lampcode serve`, end to end, for free (2026-12-25).
 *
 * The desktop window now runs the web product's own UI against the web
 * product's own routes and socket, served on this machine. This drives that
 * contract exactly as the frontend does — the same HTTP calls, the same
 * Socket.IO client package, joining by `query.sessionId` the way
 * `createBuildSocket` does — against the REAL built engine (`dist/bin.js`), an
 * embedded Postgres, and the mock model. No browser, no Electron, no money.
 *
 *   npm run build && npm run e2e:serve
 *
 * Opt-in, like the other e2e scripts: it needs `dist/`.
 */
import { spawn } from "node:child_process";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { io } from "socket.io-client";
import { ASK_PROMPT, ASK_QUESTION, INSTALL_COMMAND, askReply, startMockModel } from "./mock-model.mjs";

const BIN = resolve(process.env.LAMPCODE_E2E_BIN ?? "dist/bin.js");
if (!existsSync(BIN)) {
  console.error(`${BIN} does not exist. Run \`npm run build\` first.`);
  process.exit(2);
}

let failures = 0;
const ok = (name, cond, detail) => {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
};

const mock = await startMockModel();
const project = mkdtempSync(join(tmpdir(), "lampcode-serve-project-"));
const home = mkdtempSync(join(tmpdir(), "lampcode-serve-home-"));
writeFileSync(join(project, "README.md"), "# my app\n");
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  USERPROFILE: home,
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  LLM_PROVIDER_MODE: "openai",
  LLM_TRANSPORT: "chat",
  LLM_ENDPOINT_URL: mock.url,
  LLM_API_KEY: "mock-key-not-a-secret",
  LLM_MODEL_NAME: "gpt-6-sol",
  MODAL_REASONING_EFFORT: "off",
};

function startEngine() {
  const child = spawn(process.execPath, [BIN, "serve", "--dir", project], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const ready = new Promise((res, rej) => {
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i >= 0) {
        try {
          res(JSON.parse(buf.slice(0, i)));
        } catch (err) {
          rej(new Error(`the first line was not JSON: ${buf.slice(0, i)}`));
        }
      }
    });
    child.once("exit", (code) => rej(new Error(`exited ${code} before ready: ${stderr}`)));
    setTimeout(() => rej(new Error(`no ready line in 90 s: ${stderr}`)), 90_000);
  });
  const exited = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
  return { child, ready, exited, stderr: () => stderr };
}

/** Raw request, so the Host header is ours to set (fetch forbids that). */
function rawGet(url, headers) {
  return new Promise((res, rej) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: "GET", headers }, (r) => {
      r.resume();
      r.on("end", () => res(r.statusCode));
    });
    req.on("error", rej);
    req.end();
  });
}

// ── 0. the terminal and the window share ONE store (2026-12-25) ──────────────
// A turn taken with `lampcode build` BEFORE the engine starts must be in the
// engine's history afterwards: the same database, outside the folder.
const TERMINAL_PROMPT = "write a hello page from the terminal";
const terminalTurn = await new Promise((res) => {
  const c = spawn(process.execPath, [BIN, "build", TERMINAL_PROMPT, "--dir", project, "--yes"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  c.stdout.on("data", (d) => (out += d));
  c.stderr.on("data", (d) => (out += d));
  c.once("exit", (code) => res({ code, out }));
});
ok("a terminal turn runs in the folder first", terminalTurn.code === 0, terminalTurn.out.slice(-1200));
ok("…and leaves nothing of Lampcode's inside the folder", !existsSync(join(project, ".lampcode")));

const first = startEngine();
let ready;
try {
  ready = await first.ready;
} catch (err) {
  console.log(`✘ the engine became ready\n    ${err.message}`);
  await mock.close();
  process.exit(1);
}
const auth = { authorization: `Bearer ${ready.token}`, "content-type": "application/json" };
const call = async (path, init = {}) => {
  const r = await fetch(ready.url + path, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
  const text = await r.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: r.status, body };
};

// ── 1. what it promises about itself ─────────────────────────────────────────
ok("the ready line names a loopback url, a token and this folder",
  /^http:\/\/127\.0\.0\.1:\d+$/.test(ready.url) && typeof ready.token === "string" && ready.token.length >= 40 && ready.projectDir === project,
  JSON.stringify({ ...ready, token: `${String(ready.token).length} chars` }));
ok("/health answers", (await call("/health")).status === 200);
ok("an /api route without the token is refused", (await fetch(`${ready.url}/api/projects`)).status === 401);
ok("a wrong token is refused", (await fetch(`${ready.url}/api/projects`, { headers: { authorization: "Bearer nope" } })).status === 401);
const port = new URL(ready.url).port;
ok("a request addressed to another host name is refused (DNS rebinding)",
  (await rawGet(`${ready.url}/health`, { host: `evil.example:${port}` })) === 421);
ok("the same request addressed to the loopback name is answered",
  (await rawGet(`${ready.url}/health`, { host: `127.0.0.1:${port}` })) === 200);
ok("the payment webhooks are not mounted", (await call("/api/webhooks/paddle", { method: "POST", body: "{}" })).status === 404);
ok("the admin console is not mounted", (await call("/api/admin/users")).status === 404);

// ── 2. the web's own project routes, over the local database ────────────────
const projects = await call("/api/projects");
const row = projects.body?.projects?.find((p) => p.id === ready.projectId);
ok("GET /api/projects lists this folder as one project", projects.status === 200 && row?.mode === "fast", JSON.stringify(projects.body).slice(0, 300));
ok("GET /api/projects/:id answers for it", (await call(`/api/projects/${ready.projectId}`)).status === 200);
ok("/api/local/info names this folder", (await call("/api/local/info")).body?.projectDir === project);
{
  const before = await call(`/api/build/${ready.projectId}/sessions`);
  ok("the window lists the turn the TERMINAL took — one store for both",
    before.status === 200 && before.body?.sessions?.some((s) => s.prompt === TERMINAL_PROMPT || JSON.stringify(s).includes(TERMINAL_PROMPT)),
    JSON.stringify(before.body).slice(0, 500));
  // And while the window holds the folder, the terminal is refused for it —
  // by name, before it spends anything.
  const refused = await new Promise((res) => {
    const c = spawn(process.execPath, [BIN, "build", "anything", "--dir", project, "--yes"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.once("exit", (code) => res({ code, out }));
  });
  ok("a terminal build on a folder the window has open is refused, naming the engine",
    refused.code === 1 && /Another Lampcode engine \(process \d+\) has this folder's database open/.test(refused.out), refused.out.slice(-600));
}

// ── 3. a turn, through POST /api/build/fast and the socket ──────────────────
const started = await call("/api/build/fast", { method: "POST", body: JSON.stringify({ projectId: ready.projectId, prompt: "add a counter page" }) });
ok("POST /api/build/fast starts a turn (no waitlist, no credits here)", started.status === 200 && typeof started.body?.sessionId === "string",
  `${started.status} ${JSON.stringify(started.body).slice(0, 300)}`);
const sessionId = started.body?.sessionId;

const events = [];
const complete = await new Promise((res) => {
  const socket = io(ready.url, {
    path: "/socket.io",
    query: { sessionId },
    transports: ["websocket"],
    auth: { token: ready.token, sessionId },
    reconnection: false,
  });
  const timer = setTimeout(() => {
    socket.disconnect();
    res(null);
  }, 60_000);
  socket.onAny((event, data) => events.push({ event, data }));
  socket.on("connect_error", (err) => events.push({ event: "connect_error", data: err.message }));
  socket.on("build:complete", (data) => {
    clearTimeout(timer);
    socket.disconnect();
    res(data);
  });
});
ok("the socket accepted the token and the turn completed", complete !== null,
  `events: ${events.map((e) => e.event).slice(0, 30).join(", ")}`);
ok("the agent's reply streamed over the socket",
  events.some((e) => JSON.stringify(e.data ?? "").includes("counter")), events.map((e) => e.event).join(", "));
ok("the file was written into THIS folder", existsSync(join(project, "app/page.tsx")) && readFileSync(join(project, "app/page.tsx"), "utf8").includes("Counter"));
ok("it was the local agent, not the app generator: no template, no workspace copy",
  !existsSync(join(project, "components")) && !existsSync(join(project, "package.json")) && !existsSync(join(project, "workspace")));
ok("the model was reached", mock.requests.length > 0);

// A socket without the token is refused at the handshake.
const refused = await new Promise((res) => {
  const s = io(ready.url, { path: "/socket.io", transports: ["websocket"], auth: { token: "nope" }, reconnection: false });
  s.on("connect", () => {
    s.disconnect();
    res(false);
  });
  s.on("connect_error", () => res(true));
  setTimeout(() => res(false), 10_000);
});
ok("a socket with a wrong token is refused", refused);

// ── 4. the conversation is the web's own rows, read back by the web's routes ─
await new Promise((r) => setTimeout(r, 500));
const sessions = await call(`/api/build/${ready.projectId}/sessions`);
const s0 = sessions.body?.sessions?.find((s) => s.id === sessionId);
ok("GET /api/build/:projectId/sessions lists the turn", sessions.status === 200 && s0 !== undefined, JSON.stringify(sessions.body).slice(0, 400));
ok("and records it as finished, not running", s0 !== undefined && s0.status !== "running", JSON.stringify(s0 ?? null));

// A late window (a reload) gets the turn again: the in-memory replay buffer.
const replayed = await new Promise((res) => {
  const got = [];
  const s = io(ready.url, { path: "/socket.io", transports: ["websocket"], auth: { token: ready.token }, reconnection: false });
  s.on("connect", () => s.emit("join_session", sessionId, () => undefined));
  s.onAny((event) => got.push(event));
  setTimeout(() => {
    s.disconnect();
    res(got);
  }, 3_000);
});
ok("a window that joins after the turn still receives it", replayed.includes("build:complete") || replayed.includes("build:history"), replayed.join(", "));

// ── 5. undo and memory, through the same functions the terminal calls ───────
ok("undo without force:boolean is refused", (await call("/api/local/undo", { method: "POST", body: "{}" })).status === 400);
const undone = await call("/api/local/undo", { method: "POST", body: JSON.stringify({ force: false }) });
ok("POST /api/local/undo reverses the turn", undone.status === 200 && undone.body?.ok === true && !existsSync(join(project, "app/page.tsx")),
  JSON.stringify(undone.body));
ok("and says so in the terminal's own words", Array.isArray(undone.body?.lines) && undone.body.lines.some((l) => /restor|remov|undid|revers/i.test(l)),
  JSON.stringify(undone.body?.lines));
ok("GET /api/local/memory answers with lines", Array.isArray((await call("/api/local/memory")).body?.lines));
ok("GET /api/local/mcp lists without starting anything", (await call("/api/local/mcp")).body?.ok === true);

// ── 6. a question and an approval, answered the way the web UI answers ──────
// The turn waits on ask_user, so a SECOND window that connects now joins a
// turn that is still running: what it receives can only come from the replay
// buffer — the database has no finished turn to settle from yet.
const asked = await call("/api/build/fast", { method: "POST", body: JSON.stringify({ projectId: ready.projectId, prompt: ASK_PROMPT }) });
const askSession = asked.body?.sessionId;
ok("a turn that asks a question starts", asked.status === 200 && typeof askSession === "string", JSON.stringify(asked.body));
const connect = (sid) => io(ready.url, { path: "/socket.io", query: { sessionId: sid }, transports: ["websocket"], auth: { token: ready.token, sessionId: sid }, reconnection: false });
const waitFor = (socket, event, ms) => new Promise((res) => {
  const t = setTimeout(() => res(null), ms);
  socket.once(event, (data) => { clearTimeout(t); res(data); });
});
const w1 = connect(askSession);
const question = await waitFor(w1, "build:question_asked", 30_000);
ok("the question reaches the window", question !== null && String(question?.question ?? "").includes(ASK_QUESTION), JSON.stringify(question));
w1.disconnect();

const w2 = connect(askSession);
const replayedQuestion = await waitFor(w2, "build:question_asked", 10_000);
ok("a window that reloads MID-TURN gets the open question back (replay buffer)", replayedQuestion?.toolCallId === question?.toolCallId,
  JSON.stringify(replayedQuestion));
const approval = waitFor(w2, "build:write_action_approval_required", 30_000);
w2.emit("build:answer", { toolCallId: question?.toolCallId, sessionId: askSession, answer: "Blue" });
const asking = await approval;
ok("the answer was taken and the turn went on to ask for an approval", asking !== null && JSON.stringify(asking).includes(INSTALL_COMMAND),
  JSON.stringify(asking));
const done = waitFor(w2, "build:complete", 30_000);
w2.emit("build:write_action_decision", { toolCallId: asking?.toolCallId, sessionId: askSession, approved: false });
const finished = await done;
ok("the decision was taken: the model heard Blue and a declined install",
  finished !== null && mock.requests.some((r) => r.body.includes("Blue")) && JSON.stringify(finished).includes(askReply("Blue", "declined").slice(0, 12)),
  JSON.stringify(finished).slice(0, 300));
w2.disconnect();

// The other direction: a window that goes and does NOT come back still
// releases the turn, after the grace, instead of holding it ten minutes.
const gone = await call("/api/build/fast", { method: "POST", body: JSON.stringify({ projectId: ready.projectId, prompt: ASK_PROMPT }) });
const w3 = connect(gone.body?.sessionId);
await waitFor(w3, "build:question_asked", 30_000);
w3.disconnect();
const releasedAt = Date.now();
const before = mock.requests.length;
const released = () => mock.requests.slice(before).some((r) => r.body.includes("did not reply in time"));
while (Date.now() - releasedAt < 40_000 && !released()) await new Promise((r) => setTimeout(r, 500));
const waited = Date.now() - releasedAt;
// What follows the release (here, the install's approval) waits out its own
// timeout with nobody there — that is the approval's rule, not the question's.
ok("a window that never comes back releases the question after the grace, not at once and not ten minutes later",
  released() && waited >= 12_000 && waited < 40_000, `released=${released()} after ${waited} ms`);

// ── 7. one engine per folder, and the records outlive the process ───────────
const second = startEngine();
const secondOutcome = await Promise.race([second.ready.then(() => "ready", () => "refused"), second.exited.then(() => "refused")]);
await second.exited.catch(() => undefined);
ok("a second engine on the same folder is refused, naming the first", secondOutcome === "refused" && /another lampcode engine/i.test(second.stderr()),
  second.stderr().slice(0, 300));
if (secondOutcome === "ready") second.child.kill("SIGTERM");

first.child.stdin.end();
const firstExit = await first.exited;
ok("closing stdin stops the engine cleanly", firstExit.code === 0, JSON.stringify(firstExit));
ok("and it released the folder's lock", !existsSync(join(project, ".lampcode/db.lock")));

// A crash mid-turn: the engine is killed while a question is open. The next
// launch must not refuse every build in this folder as "already building".
const fourthStart = startEngine();
const fourth = await fourthStart.ready;
const crashTurn = await fetch(`${fourth.url}/api/build/fast`, {
  method: "POST",
  headers: { authorization: `Bearer ${fourth.token}`, "content-type": "application/json" },
  body: JSON.stringify({ projectId: fourth.projectId, prompt: ASK_PROMPT }),
}).then((r) => r.json());
await new Promise((r) => setTimeout(r, 2_000));
fourthStart.child.kill("SIGKILL");
await fourthStart.exited;

const third = startEngine();
const again = await third.ready.catch((err) => ({ error: err.message }));
if (again.token) {
  ok("a new launch mints a new token", again.token !== ready.token);
  ok("the old token is refused by the new launch", (await fetch(`${again.url}/api/projects`, { headers: { authorization: `Bearer ${ready.token}` } })).status === 401);
  const h = await fetch(`${again.url}/api/build/${again.projectId}/sessions`, { headers: { authorization: `Bearer ${again.token}` } }).then((r) => r.json());
  ok("the earlier turn is still on record after a restart", h.sessions?.some((s) => s.id === sessionId), JSON.stringify(h).slice(0, 300));
  const crashed = h.sessions?.find((s) => s.id === crashTurn.sessionId);
  ok("the turn the crash cut off is recorded as failed, not running", crashed !== undefined && crashed.status === "failed", JSON.stringify(crashed ?? null));
  const after = await fetch(`${again.url}/api/build/fast`, {
    method: "POST",
    headers: { authorization: `Bearer ${again.token}`, "content-type": "application/json" },
    body: JSON.stringify({ projectId: again.projectId, prompt: "add a counter page" }),
  });
  ok("and a new turn can start in that folder (not 409 already building)", after.status === 200, String(after.status));
  await new Promise((r) => setTimeout(r, 3_000));
} else {
  ok("the engine started again on the same folder", false, again.error);
}
third.child.stdin.end();
await third.exited;

await mock.close();
rmSync(project, { recursive: true, force: true });
rmSync(home, { recursive: true, force: true });
console.log(failures === 0 ? "\nAll serve e2e checks passed" : `\n${failures} serve e2e check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
