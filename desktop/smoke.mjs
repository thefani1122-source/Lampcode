/**
 * THE WHOLE WINDOW, ONCE, FOR FREE.
 *
 * Run under Electron — `npm run smoke` in this directory, with LAMPCODE_UI
 * naming the web app's desktop build — this file imports the REAL `main.mjs`,
 * so the window, its navigation rules and the engine it starts are the ones
 * that ship. Nothing test-only was added to the app: the folder comes in as
 * `--folder`, which is how the operating system's "open with" hands one over.
 *
 * What it proves is the chain the window now IS (S3, 2026-12-25):
 *
 *     Electron → ELECTRON_RUN_AS_NODE → bin.js → lampcode serve --ui
 *       → its ready line → the window loads the web product's own app
 *       → the app talks to the engine over HTTP and Socket.IO
 *
 * and one real turn through it, typed into the website's own composer. The
 * model is the repository's mock (scripts/e2e/mock-model.mjs), so it costs
 * nothing.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BrowserWindow, app, shell } from "electron";

const HERE = dirname(fileURLToPath(import.meta.url));
let failures = 0;
function ok(name, condition, detail = "") {
  if (condition !== true) failures++;
  console.log(`${condition === true ? "✔" : "✘"} ${name}${condition === true || !detail ? "" : `\n    ${detail}`}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) return null;
    await sleep(250);
  }
}

// A smoke that cannot finish must FAIL, not hold a runner. Measured on GitHub's
// windows-latest 2026-12-26: a throw during load left Electron showing "App
// threw an error during load" and the job sat for 50 minutes until its own
// timeout cancelled it — which reads as "cancelled", not as the bug it was.
function die(message) {
  console.log(`✘ ${message}\n\n1 failure(s)`);
  app.exit(1);
  setTimeout(() => process.exit(1), 2_000).unref();
}
setTimeout(() => die("the smoke did not finish within 5 minutes"), 5 * 60_000).unref();

// An import() of an absolute PATH is refused on Windows ("Received protocol
// 'd:'"); it must be a file:// URL there.
let startMockModel;
let BUILD_REPLY;
try {
  ({ startMockModel, BUILD_REPLY } = await import(pathToFileURL(join(HERE, "..", "scripts", "e2e", "mock-model.mjs")).href));
} catch (err) {
  die(`the smoke could not load the mock model: ${err && err.stack ? err.stack : String(err)}`);
}
const mock = await startMockModel();
const home = mkdtempSync(join(tmpdir(), "lampcode-smoke-home-"));
const project = mkdtempSync(join(tmpdir(), "lampcode-smoke-project-"));

// Set BEFORE main.mjs is imported: it reads argv, and hands process.env to the
// engine at spawn time. Never the caller's own key.
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  LLM_PROVIDER_MODE: "openai",
  LLM_TRANSPORT: "chat",
  LLM_ENDPOINT_URL: mock.url,
  LLM_API_KEY: "mock-key-not-a-secret",
  LLM_MODEL_NAME: "gpt-6-sol",
  MODAL_REASONING_EFFORT: "off",
});
process.argv.push("--folder", project);
app.setPath("userData", join(home, "electron-user-data"));
// What the window would have opened in the person's browser.
const opened = [];
shell.openExternal = async (url) => {
  opened.push(url);
};

// main.mjs quits when its last window closes, which would end this run before
// it reports; the smoke decides when to exit.
app.on("will-quit", (e) => e.preventDefault());
let describeWindow;
try {
  ({ describeWindow } = await import("./main.mjs"));
} catch (err) {
  die(`main.mjs threw while loading: ${err && err.stack ? err.stack : String(err)}`);
}

async function run() {
  const win = await new Promise((resolve) => {
    const existing = BrowserWindow.getAllWindows();
    if (existing.length > 0) return resolve(existing[0]);
    app.once("browser-window-created", (_e, created) => resolve(created));
  });
  const js = (code) => win.webContents.executeJavaScript(code);

  // ── 1. the engine starts and the window loads ITS page ────────────────────
  const loaded = await until(async () => (win.webContents.getURL().startsWith("http://127.0.0.1:") ? win.webContents.getURL() : null), 90_000);
  ok("the window loaded the engine's own page, on loopback", loaded !== null,
    `${win.webContents.getURL().slice(0, 300)} — ${decodeURIComponent(win.webContents.getURL()).replace(/<[^>]+>/g, " ").slice(0, 600)}`);
  if (loaded === null) return;
  const state = describeWindow();
  ok("for the folder it was given", state.folder === project && state.running === true, JSON.stringify(state));

  const onWorkspace = await until(async () => (/\/workspace\//.test(win.webContents.getURL()) ? win.webContents.getURL() : null));
  ok("the web app opened straight onto the folder's project", onWorkspace !== null, win.webContents.getURL());
  ok("and took the token out of the address bar", !/lampcode-token/.test(win.webContents.getURL()), win.webContents.getURL());
  ok("it is the website's own app, not a page of the window's",
    (await until(() => js("document.body.innerText.includes('Ask Lampcode anything') || null"))) === true);

  // ── 2. the page reaches nothing of Electron's ─────────────────────────────
  const reach = await js("JSON.stringify({ require: typeof window.require, process: typeof window.process, module: typeof window.module, bridge: typeof window.lampcode })");
  ok("the page cannot reach node, and there is no bridge at all",
    reach === JSON.stringify({ require: "undefined", process: "undefined", module: "undefined", bridge: "undefined" }), reach);

  // ── 3. navigation stays on the engine; the web opens in the real browser ──
  const before = win.webContents.getURL();
  await js("location.href = 'https://example.com/docs'; true");
  await sleep(800);
  ok("an outside page is not loaded in the window", win.webContents.getURL() === before, win.webContents.getURL());
  ok("…it is handed to the person's browser instead", opened.includes("https://example.com/docs"), JSON.stringify(opened));
  await js("location.href = 'file:///etc/passwd'; true");
  await sleep(500);
  ok("a file: address is refused outright", win.webContents.getURL() === before && !opened.some((u) => u.startsWith("file:")), win.webContents.getURL());
  await js("window.open('https://example.org/x'); true");
  await sleep(500);
  ok("window.open opens no second window", BrowserWindow.getAllWindows().length === 1 && opened.includes("https://example.org/x"));

  // ── 4. one turn, typed into the website's own composer ────────────────────
  // Typed, and then CHECKED to have landed: under Xvfb the window does not
  // always hold the OS focus, and insertText into an unfocused page goes
  // nowhere — measured on ubuntu-latest 2026-12-26, where the composer still
  // showed its placeholder and the turn never started. Focus and retype until
  // the text is in the composer; if Enter does not send it, press the
  // composer's own Build button, as a person would.
  const PROMPT = "Make a counter page";
  const typed = await until(async () => {
    win.show();
    win.focus();
    win.webContents.focus();
    await js("(() => { const t = document.querySelector('textarea'); if (!t) return false; t.focus(); return true; })()");
    if (!(await js(`document.querySelector('textarea')?.value.includes(${JSON.stringify(PROMPT)}) || null`))) {
      await win.webContents.insertText(PROMPT);
    }
    return js(`document.querySelector('textarea')?.value.includes(${JSON.stringify(PROMPT)}) || null`);
  }, 15_000);
  ok("the prompt landed in the website's composer", typed === true);
  for (const type of ["keyDown", "char", "keyUp"]) win.webContents.sendInputEvent({ type, keyCode: "Return" });
  const sent = await until(() => js(`!(document.querySelector('textarea')?.value.includes(${JSON.stringify(PROMPT)})) || null`), 3_000);
  if (sent !== true) {
    await js(`(() => { const b = [...document.querySelectorAll('button')].find((x) => /^\\s*Build\\s*$/.test(x.innerText)); b?.click(); return !!b; })()`);
  }
  const replied = await until(() => js(`document.body.innerText.includes(${JSON.stringify(BUILD_REPLY)}) || null`), 60_000);
  ok("a turn typed in the window runs, and the model's reply appears", replied === true,
    (await js("document.body.innerText").catch(() => "")).slice(-600));
  ok("the turn wrote into the folder itself", existsSync(join(project, "app", "page.tsx")));
  ok("and Lampcode wrote nothing of its own into it", !existsSync(join(project, ".lampcode")));

  // ── 5. the folder's own buttons answer from the engine ────────────────────
  await js(`document.querySelector('button[aria-label="Memory"]')?.click(); true`);
  const memory = await until(() => js("document.querySelector('[data-testid=local-folder-lines]')?.innerText || null"), 15_000);
  ok("Memory answers with the engine's own lines", typeof memory === "string" && /Instructions: none/.test(memory), String(memory).slice(0, 300));

  // ── 6. closing the window stops the engine PROCESS ────────────────────────
  const pid = describeWindow().pid;
  ok("the engine is a process of its own", typeof pid === "number" && pid > 0, String(pid));
  win.close();
  const gone = (p) => {
    try {
      process.kill(p, 0);
      return false;
    } catch {
      return true;
    }
  };
  const stopped = await until(async () => (typeof pid === "number" && gone(pid) ? true : null), 15_000);
  ok("closing the window stops that process", stopped === true, `pid ${pid}`);
}

void app.whenReady().then(async () => {
  try {
    await run();
  } catch (err) {
    ok(`the smoke run itself threw: ${err && err.message ? err.message : String(err)}`, false);
  }
  await sleep(1500); // let the engine's SIGTERM cleanup finish before the folders go
  // Cleanup can never decide the verdict. On Windows the running app still
  // holds files under its own userData (inside `home`), so removing it fails
  // with EPERM — measured on windows-latest 2026-12-26, where that unhandled
  // rejection kept the smoke from ever reaching app.exit after 16 of 16 passed.
  await mock.close().catch(() => undefined);
  for (const dir of [project, home]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.log(`· left ${dir} behind (${err && err.code ? err.code : "could not remove it"}); the OS clears its temp folder`);
    }
  }
  console.log(failures === 0 ? "\nAll desktop smoke checks passed" : `\n${failures} failure(s)`);
  app.exit(failures === 0 ? 0 : 1);
});
