/**
 * THE WINDOW'S HALF, WITHOUT THE WINDOW. Run by `npm test`; needs no Electron,
 * no Chromium and no display.
 *
 * Since S3 (2026-12-25) the window shows the web product's own app, served by
 * `lampcode serve --ui` for one folder. `desktop/engine.mjs` holds what can be
 * wrong in a way a launch would not show: finding the engine and the UI (or
 * saying why not), reading the ready line — which must be LOOPBACK before the
 * window puts it in its address bar — keeping navigation on the engine's
 * origin, choosing the folder, and stopping the engine without SIGKILL.
 * `desktop/smoke.mjs` is the same chain in a real Electron window.
 */

import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  MAX_READY_BYTES,
  READY_VERSION,
  TOKEN_PARAM,
  chooseStartFolder,
  navigationDecision,
  parseReadyLine,
  resolveEnginePath,
  resolveUiDir,
  startServe,
  statusPage,
  windowUrl,
} from "../desktop/engine.mjs";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TOKEN = "A".repeat(43);
const READY = { lampcode: "serve", version: 1, url: "http://127.0.0.1:43123", token: TOKEN, projectId: "p1", projectDir: "/work/p" };
const line = (o: Record<string, unknown>) => JSON.stringify(o);

// ── 1. finding the engine, with the states kept apart ──────────────────────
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

// ── 2. finding the UI, the same way ─────────────────────────────────────────
{
  const dirs = new Set(["/named-ui", "/named-ui/_shell.html", "/res/ui", "/res/ui/_shell.html", "/app/ui", "/app/ui/_shell.html", "/empty-ui"]);
  const exists = (p: string): boolean => dirs.has(p);
  const named = resolveUiDir({ env: { LAMPCODE_UI: "/named-ui" }, exists, appDir: "/app", resourcesDir: "/res" });
  ok("a UI named by LAMPCODE_UI is used", named.kind === "found" && named.path === "/named-ui", JSON.stringify(named));
  const notUi = resolveUiDir({ env: { LAMPCODE_UI: "/empty-ui" }, exists, appDir: "/app", resourcesDir: "/res" });
  ok("a named folder with no _shell.html is refused, not passed over for another",
    notUi.kind === "problem" && notUi.tried.length === 1 && notUi.message.includes("/empty-ui"), JSON.stringify(notUi));
  const bundled = resolveUiDir({ env: {}, exists, appDir: "/app", resourcesDir: "/res" });
  ok("the UI bundled with the app is preferred", bundled.kind === "found" && bundled.path === "/res/ui", JSON.stringify(bundled));
  const staged = resolveUiDir({ env: {}, exists, appDir: "/app" });
  ok("a checkout uses desktop/ui, staged", staged.kind === "found" && staged.path === "/app/ui", JSON.stringify(staged));
  const none = resolveUiDir({ env: {}, exists: () => false, appDir: "/app" });
  ok("no UI at all says how to build and stage one",
    none.kind === "problem" && none.message.includes("VITE_LAMPCODE_SURFACE=desktop") && none.message.includes("--ui"), JSON.stringify(none));
}

// ── 3. the ready line, and the address the window will load ─────────────────
{
  const good = parseReadyLine(line(READY));
  ok("serve's ready line is read", good.ok && good.ready.url === READY.url && good.ready.token === TOKEN, JSON.stringify(good));
  const refusals: Array<[string, string]> = [
    ["not JSON", "listening on 3000"],
    ["another program's JSON", line({ ...READY, lampcode: "host" })],
    ["another ready-line version", line({ ...READY, version: 2 })],
    ["an address on every interface", line({ ...READY, url: "http://0.0.0.0:43123" })],
    ["an address on another machine", line({ ...READY, url: "http://evil.example:80" })],
    ["https on loopback (serve never speaks it)", line({ ...READY, url: "https://127.0.0.1:43123" })],
    ["a loopback address with a path", line({ ...READY, url: "http://127.0.0.1:43123/x" })],
    ["a short token", line({ ...READY, token: "abc" })],
    ["a token with other characters", line({ ...READY, token: `${"A".repeat(42)}#` })],
    ["no project", line({ ...READY, projectId: "" })],
  ];
  for (const [label, l] of refusals) {
    const r = parseReadyLine(l);
    ok(`${label} is refused, with a sentence`, !r.ok && r.problem.length > 20, JSON.stringify(r));
  }
  ok("the version this window speaks is serve's", READY_VERSION === 1);

  const url = windowUrl({ url: READY.url, token: TOKEN, projectId: "p1", projectDir: "/w" });
  const parsed = new URL(url);
  ok("the window loads the engine's own origin", parsed.origin === READY.url, url);
  ok("the token travels in the FRAGMENT, which no request carries",
    parsed.hash === `#${TOKEN_PARAM}=${TOKEN}` && parsed.search === "" && !parsed.pathname.includes(TOKEN), url);
  ok("…under the name the web app reads", TOKEN_PARAM === "lampcode-token");
}

// ── 4. where the page may go ─────────────────────────────────────────────────
{
  const e = READY.url;
  const cases: Array<[string, string, "stay" | "external" | "deny"]> = [
    ["the app routing inside itself", `${e}/workspace/p1`, "stay"],
    ["the same origin with a fragment", `${e}/#x`, "stay"],
    ["another port on loopback (a preview)", "http://127.0.0.1:5173/", "external"],
    ["localhost by name", "http://localhost:43123/", "external"],
    ["a web page", "https://example.com/docs", "external"],
    ["a file", "file:///etc/passwd", "deny"],
    ["javascript:", "javascript:alert(1)", "deny"],
    ["a custom scheme", "vscode://open", "deny"],
    ["nonsense", "not a url", "deny"],
  ];
  for (const [label, target, want] of cases) {
    const got = navigationDecision(target, e);
    ok(`${label} → ${want}`, got === want, got);
  }
  ok("with no engine page showing, nothing stays — not even loopback", navigationDecision(`${e}/x`, "") === "deny");
}

// ── 5. which folder the window opens on ──────────────────────────────────────
{
  const isDir = (p: string) => ["/work/a", "/work/b", "."].includes(p);
  const viaFlag = chooseStartFolder({ argv: ["/electron", ".", "--folder", "/work/a"], remembered: "/work/b", isDir });
  ok("--folder wins over the remembered one", viaFlag.folder === "/work/a", JSON.stringify(viaFlag));
  ok("--folder=… is read too", chooseStartFolder({ argv: ["x", "--folder=/work/a"], remembered: null, isDir }).folder === "/work/a");
  const bad = chooseStartFolder({ argv: ["x", "--folder", "/nope"], remembered: "/work/b", isDir });
  ok("a --folder that is not a folder is said, not swapped for the remembered one",
    bad.folder === null && "problem" in bad && String(bad.problem).includes("/nope"), JSON.stringify(bad));
  const empty = chooseStartFolder({ argv: ["x", "--folder"], remembered: "/work/b", isDir });
  ok("--folder with nothing after it is said", empty.folder === null && "problem" in empty && empty.problem !== undefined, JSON.stringify(empty));
  ok("a positional '.' (what `electron .` passes) is never taken for a project",
    chooseStartFolder({ argv: ["/electron", "."], remembered: null, isDir }).folder === null);
  ok("the last folder is reopened when it still exists",
    chooseStartFolder({ argv: [], remembered: "/work/b", isDir }).folder === "/work/b");
  ok("…and not when it has gone", chooseStartFolder({ argv: [], remembered: "/gone", isDir }).folder === null);
}

// ── 6. starting serve, against a fake child ──────────────────────────────────
interface FakeChild extends EventEmitter {
  stdout: EventEmitter & { setEncoding: (e: string) => void };
  stderr: EventEmitter & { setEncoding: (e: string) => void };
  stdin: EventEmitter & { end: () => void; ended: boolean };
  kills: string[];
  kill: (s: string) => void;
}
function fakeChild(): FakeChild {
  const mk = () => Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  const c = Object.assign(new EventEmitter(), {
    stdout: mk(),
    stderr: mk(),
    stdin: Object.assign(new EventEmitter(), { ended: false, end() { this.ended = true; } }),
    kills: [] as string[],
    kill(s: string) { this.kills.push(s); },
  });
  return c as unknown as FakeChild;
}
function harness(timeoutMs?: number) {
  const child = fakeChild();
  const seen = { ready: [] as unknown[], problems: [] as string[], exits: [] as unknown[], spawned: null as null | { cmd: string; args: string[]; env: Record<string, string> } };
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const handle = startServe({
    enginePath: "/engine/bin.js",
    uiDir: "/ui",
    projectDir: "/work/project",
    execPath: "/opt/electron",
    env: { PATH: "/bin" },
    spawn: (cmd: string, args: string[], o: { env: Record<string, string> }) => {
      seen.spawned = { cmd, args, env: o.env };
      return child;
    },
    onReady: (r) => seen.ready.push(r),
    onProblem: (m) => seen.problems.push(m),
    onExit: (code, signal, tail) => seen.exits.push({ code, signal, tail }),
    ...(timeoutMs === undefined ? {} : { readyTimeoutMs: timeoutMs }),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
  });
  return { child, seen, timers, handle };
}
{
  const h = harness();
  ok("serve runs on this app's own binary, told to behave as node",
    h.seen.spawned?.cmd === "/opt/electron" && h.seen.spawned.env["ELECTRON_RUN_AS_NODE"] === "1", JSON.stringify(h.seen.spawned));
  ok("…with exactly serve, the folder and the UI",
    JSON.stringify(h.seen.spawned?.args) === JSON.stringify(["/engine/bin.js", "serve", "--dir", "/work/project", "--ui", "/ui"]), JSON.stringify(h.seen.spawned?.args));
  const l = `${line(READY)}\n`;
  h.child.stdout.emit("data", l.slice(0, 10));
  ok("half a line is not a ready line", h.seen.ready.length === 0 && h.seen.problems.length === 0);
  h.child.stdout.emit("data", l.slice(10, 40));
  h.child.stdout.emit("data", `${l.slice(40)}something after\n`);
  ok("a ready line split across three chunks is read once", h.seen.ready.length === 1 && h.seen.problems.length === 0, JSON.stringify(h.seen));
  ok("and the deadline is cleared", h.timers[0]?.cleared === true);
  h.child.stdout.emit("data", `${line({ ...READY, url: "http://evil.example:1" })}\n`);
  ok("nothing on stdout after it is read as a second ready line", h.seen.ready.length === 1 && h.seen.problems.length === 0);

  h.handle.stop(8_000);
  ok("stop() closes stdin and signals SIGTERM — the cleanup that stops a sandbox",
    h.child.stdin.ended && JSON.stringify(h.child.kills) === JSON.stringify(["SIGTERM"]), JSON.stringify(h.child.kills));
  const grace = h.timers[h.timers.length - 1];
  ok("SIGKILL waits for the grace period", grace?.ms === 8_000 && !h.child.kills.includes("SIGKILL"));
  grace?.fn();
  ok("…and comes only if the engine is still alive then", h.child.kills.includes("SIGKILL"));
  const h2 = harness();
  h2.child.stdout.emit("data", `${line(READY)}\n`);
  h2.handle.stop(8_000);
  h2.child.emit("exit", 0, null);
  h2.timers[h2.timers.length - 1]?.fn();
  ok("an engine that stopped in time is never SIGKILLed", !h2.child.kills.includes("SIGKILL"), JSON.stringify(h2.child.kills));
}
{
  const h = harness();
  h.child.stdout.emit("data", `${line({ ...READY, url: "http://0.0.0.0:1" })}\n`);
  ok("a ready line that is not loopback is a problem, and the engine is stopped",
    h.seen.ready.length === 0 && /not this machine's loopback/.test(h.seen.problems[0] ?? "") && h.child.kills.includes("SIGTERM"), JSON.stringify(h.seen));
}
{
  const h = harness();
  h.child.stderr.emit("data", "Another Lampcode engine (process 4242) has this folder's database open\n");
  h.child.emit("exit", 1, null);
  ok("an engine that exits before it is ready is a problem that says what it said",
    h.seen.ready.length === 0 && /stopped before it was ready \(exit 1\)/.test(h.seen.problems[0] ?? "") && /process 4242/.test(h.seen.problems[0] ?? ""), JSON.stringify(h.seen.problems));
  ok("…and the exit is still reported", h.seen.exits.length === 1);
}
{
  const h = harness(5_000);
  h.timers[0]?.fn();
  ok("an engine that never says it is ready is stopped at the deadline, and said",
    /did not say it was ready within 5 s/.test(h.seen.problems[0] ?? "") && h.child.kills.includes("SIGTERM"), JSON.stringify(h.seen.problems));
  h.child.stdout.emit("data", `${line(READY)}\n`);
  ok("a ready line after the deadline opens nothing", h.seen.ready.length === 0);
}
{
  const h = harness();
  h.child.stdout.emit("data", "x".repeat(MAX_READY_BYTES + 1));
  ok("a first line too long to be a ready line is refused rather than buffered for ever",
    /too long/.test(h.seen.problems[0] ?? "") && h.child.kills.includes("SIGTERM"));
}
{
  const h = harness();
  h.child.emit("error", new Error("spawn ENOENT"));
  ok("an engine that cannot be started says so and where it was looked for",
    /could not be started: spawn ENOENT/.test(h.seen.problems[0] ?? "") && (h.seen.problems[0] ?? "").includes("/engine/bin.js"));
}

// ── 7. the window's one page of its own ──────────────────────────────────────
{
  const page = statusPage({ title: "<img src=x onerror=alert(1)>", lines: ["a & b", `"quoted" 'single'`] });
  ok("every value is escaped", !page.includes("<img") && page.includes("&lt;img") && page.includes("a &amp; b") && page.includes("&quot;quoted&quot;"));
  ok("it carries no script, and a policy that loads nothing", !/<script/i.test(page) && page.includes("default-src 'none'"));
}

// ── 8. the REAL engine, through startServe (no Electron) ─────────────────────
if (existsSync("dist/bin.js")) {
  const home = mkdtempSync(join(tmpdir(), "lampcode-desk-home-"));
  const project = mkdtempSync(join(tmpdir(), "lampcode-desk-proj-"));
  const ui = mkdtempSync(join(tmpdir(), "lampcode-desk-ui-"));
  writeFileSync(join(ui, "_shell.html"), "<!doctype html><html><body>SHELL-MARKER</body></html>");
  mkdirSync(join(ui, "assets"));
  const got = await new Promise<{ ready?: { url: string; token: string; projectDir: string }; problem?: string; handle?: ReturnType<typeof startServe> }>((res) => {
    const handle = startServe({
      enginePath: resolve("dist/bin.js"),
      uiDir: ui,
      projectDir: project,
      execPath: process.execPath,
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: home,
        USERPROFILE: home,
        LLM_PROVIDER_MODE: "openai",
        LLM_ENDPOINT_URL: "http://127.0.0.1:9/never-called",
        LLM_API_KEY: "not-a-key",
        LLM_MODEL_NAME: "not-a-model",
      },
      spawn,
      onReady: (r) => res({ ready: r, handle }),
      onProblem: (m) => res({ problem: m, handle }),
      onExit: () => undefined,
      readyTimeoutMs: 60_000,
    });
  });
  ok("the real `lampcode serve` started by startServe reports a loopback page", got.ready !== undefined, String(got.problem));
  if (got.ready) {
    ok("…for this folder", got.ready.projectDir === project, got.ready.projectDir);
    const page = await fetch(`${got.ready.url}/`).then((r) => r.text()).catch((e) => String(e));
    ok("…which serves the UI it was given", page.includes("SHELL-MARKER"), page.slice(0, 200));
    const api = await fetch(`${got.ready.url}/api/projects`).then((r) => r.status).catch(() => 0);
    ok("…and refuses its API without the token", api === 401, String(api));
  }
  const pid = (got.handle?.child as { pid?: number } | undefined)?.pid;
  got.handle?.stop(5_000);
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) {
    await sleep(250);
    try {
      process.kill(pid ?? -1, 0);
    } catch {
      gone = true;
    }
  }
  ok("stop() ends the real process without needing SIGKILL's grace", gone, `pid ${pid}`);
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
  rmSync(ui, { recursive: true, force: true });
} else {
  console.log("· the real engine through startServe — NOT CHECKED: there is no dist/bin.js (npm run build first)");
}

// ── 9. the desktop package stays out of the backend's install ──────────────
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


// ── 10. the bridge loads in a fresh process and exits on its own ─────────────
{
  const probe = "import('./desktop/engine.mjs').then((m) => { console.log('v' + m.READY_VERSION); });";
  let out = "";
  let threw = "";
  try {
    out = execFileSync(process.execPath, ["--input-type=module", "--eval", probe], {
      cwd: process.cwd(), encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    threw = String((err as { message?: string }).message).slice(0, 300);
  }
  ok("the bridge loads under plain node, with no tsx and no Electron", threw === "" && out.trim() === "v1", threw || out.trim());
}

// ── 11. the window's own rules (source assertions, named as such) ────────────
// Electron's security model cannot be exercised without Electron; the smoke
// pins isolation behaviourally (the page sees no require and no bridge). The
// rest have no observable effect inside the page, so this is their guard.
{
  const strip = (src: string): string =>
    src.split("\n").filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    }).join("\n");
  const raw = execFileSync("cat", ["desktop/main.mjs"], { encoding: "utf8" });
  const main = strip(raw);
  ok("stripping leaves the main process behind", main.includes("BrowserWindow") && main.length > raw.length * 0.3, `${main.length} of ${raw.length}`);
  ok("the page is isolated from node", main.includes("contextIsolation: true") && main.includes("nodeIntegration: false") && main.includes("sandbox: true"));
  ok("there is no preload: the page reaches nothing of Electron's", !/\bpreload\s*:/.test(main) && !existsSync("desktop/preload.cjs"));
  ok("and no IPC handler for a page to call", !main.includes("ipcMain"));
  ok("every navigation goes through navigationDecision", main.includes('"will-navigate"') && main.includes("navigationDecision(url, engineUrl)") && main.includes('"will-redirect"'));
  ok("a new window is always denied", main.includes("setWindowOpenHandler") && main.includes('return { action: "deny" }'));
  ok("only an \"external\" decision reaches the person's browser",
    (main.match(/openExternal\(/g) ?? []).length === 1 && /decision === "external"\) void shell\.openExternal\(url\)/.test(main));
  ok("every permission a page asks for is refused", /setPermissionRequestHandler\([^)]*\) => callback\(false\)\)/.test(main));
  ok("the engine is stopped with its grace period, never killed outright",
    main.includes("dying.stop(SHUTDOWN_GRACE_MS)") && !main.includes("SIGKILL"));
  ok("the window's old UI is gone", ["renderer.js", "renderer.html", "renderer.css", "preload.cjs"].every((f) => !existsSync(join("desktop", f))));
  const pkg = JSON.parse(execFileSync("cat", ["desktop/package.json"], { encoding: "utf8" })) as { build: { files: string[]; extraResources: Array<{ from: string; to: string }> } };
  ok("the app carries main, engine and its manifest, nothing else",
    JSON.stringify([...pkg.build.files].sort()) === JSON.stringify(["engine.mjs", "main.mjs", "package.json"]), JSON.stringify(pkg.build.files));
  ok("and the web UI beside the engine, as a resource", pkg.build.extraResources.some((r) => r.from === "ui" && r.to === "ui"));
}

console.log(failures === 0 ? "\nAll desktop-engine cases passed" : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
