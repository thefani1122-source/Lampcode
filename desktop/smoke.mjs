/**
 * THE WHOLE SURFACE, ONCE, FOR FREE.
 *
 * Run under Electron — `npm run smoke` in this directory — this file imports
 * the REAL `main.mjs`, so the window, the preload, the IPC handlers and the
 * engine spawn are the ones that ship. Nothing is faked and nothing test-only
 * was added to the app to make this possible: an env var in `main.mjs` that
 * auto-starts a build would be a backdoor wearing a test's clothes.
 *
 * It drives the PAGE and reads the PAGE, so what it proves is the whole chain:
 *
 *     Electron → ELECTRON_RUN_AS_NODE → bin.js → lampcode host
 *       → DesktopReporter → one JSON line per frame → stdout
 *       → FrameReader → ipcMain → preload → renderer.js → the DOM
 *
 * and then back the other way, which is the half a terminal cannot do:
 *
 *     a click → preload → sanitiseCommand → stdin → parseShellCommand
 *       → resolveApproval → a frame saying what became of it
 *
 * IT SPENDS NOTHING. No `build` command is ever sent. The return channel is
 * proved with an `approve` for a tool call that does not exist, whose honest
 * answer — "no approval is waiting for that" — travels the entire path and
 * costs nothing. The LLM_* values below are deliberate nonsense; the preflight
 * requires them to be PRESENT and nothing reads them unless a build is
 * dispatched, which never happens here.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserWindow, app } from "electron";
import "./main.mjs";

const results = [];
let failures = 0;

function ok(name, condition, detail = "") {
  results.push({ name, pass: condition === true, detail });
  if (condition !== true) failures++;
  console.log(`${condition === true ? "✔" : "✘"} ${name}${condition === true || !detail ? "" : `\n    ${detail}`}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls the page until `check` returns a truthy value, or gives up and says so. */
async function until(win, label, expression, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await win.webContents.executeJavaScript(expression);
    if (last) return last;
    if (Date.now() > deadline) return null;
    await sleep(200);
  }
}

// The values the comment at the top promises. Set unconditionally, BEFORE the
// engine is started (main.mjs hands it `process.env` at spawn time), and never
// taken from the caller's shell: until 2026-12-22 this file set none, so the
// smoke failed with "this machine cannot build yet" on a clean machine, and on
// one with a real key in its shell passed that key to the engine (unused, as
// no build is ever sent — but a smoke should not depend on a credential).
const NONSENSE_MODEL = {
  LLM_PROVIDER_MODE: "openai",
  LLM_ENDPOINT_URL: "http://127.0.0.1:9/lampcode-smoke-never-called",
  LLM_API_KEY: "lampcode-smoke-not-a-key",
  LLM_MODEL_NAME: "lampcode-smoke-no-model",
};
Object.assign(process.env, NONSENSE_MODEL);

async function run() {
  const projectDir = mkdtempSync(join(tmpdir(), "lampcode-smoke-"));
  try {
    const win = await new Promise((resolve) => {
      const existing = BrowserWindow.getAllWindows();
      if (existing.length > 0) return resolve(existing[0]);
      app.once("browser-window-created", (_event, created) => resolve(created));
    });
    if (!win.webContents.isLoading()) {
      /* already loaded */
    } else {
      await new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
    }

    // ── the window and the bridge ─────────────────────────────────────────
    ok("a window opened", win !== null && !win.isDestroyed());
    const title = await win.webContents.executeJavaScript("document.title");
    ok("the page loaded", title === "Lampcode", String(title));

    const keys = await win.webContents.executeJavaScript(
      "JSON.stringify(Object.keys(window.lampcode || {}).sort())",
    );
    ok("the preload bridge reached the page",
      keys === JSON.stringify(["chooseProject", "describe", "onEvent", "openPreview", "send", "start", "stop"]),
      String(keys));

    // If any of these is reachable the page is not isolated. Canaried: with
    // `contextIsolation: true` this still passes even if `sandbox` is off and
    // `nodeIntegration` is on, and goes red the moment isolation goes off — so
    // isolation is the flag this particular check measures. The other two are
    // guarded by a source assertion in `scripts/desktop-engine.test.ts`,
    // because nothing inside the page can see them.
    const reach = await win.webContents.executeJavaScript(
      "JSON.stringify({ require: typeof window.require, process: typeof window.process, module: typeof window.module })",
    );
    ok("the page cannot reach node", reach === JSON.stringify({ require: "undefined", process: "undefined", module: "undefined" }),
      String(reach));

    const described = await win.webContents.executeJavaScript(
      "window.lampcode.describe().then(d => JSON.stringify(d))",
    );
    ok("the page can ask where it is", JSON.parse(described).ok === true, described);

    // ── an empty prompt is refused by the page, before any process starts ──
    await win.webContents.executeJavaScript(
      "document.getElementById('prompt').value = ''; document.getElementById('build').click(); true",
    );
    const refusal = await until(win, "empty-prompt note",
      "(function(){var n=document.getElementById('composeNote').textContent; return n.indexOf('real money')>=0 ? n : null})()", 5_000);
    ok("an empty prompt is refused rather than started", refusal !== null, String(refusal));
    ok("and nothing was started by it",
      JSON.parse(await win.webContents.executeJavaScript("window.lampcode.describe().then(d=>JSON.stringify(d))")).running === false);

    // ── start the engine for real ─────────────────────────────────────────
    const started = JSON.parse(await win.webContents.executeJavaScript(
      `window.lampcode.start({ projectDir: ${JSON.stringify(projectDir)}, driver: "local" }).then(r => JSON.stringify(r))`,
    ));
    ok("the engine started", started.ok === true, JSON.stringify(started));
    if (started.ok !== true) return;
    ok("and it says which engine it found", typeof started.engine === "string" && started.engine.endsWith("bin.js"),
      String(started.engine));

    // A `ready` status is the host saying it has installed the three seams and
    // is reading stdin. Getting it here proves the entire outbound path.
    const ready = await until(win, "ready status",
      "(function(){var r=document.querySelectorAll('.row .what'); for (var i=0;i<r.length;i++){ if (r[i].textContent==='ready') return 'yes'; } return null})()");
    ok("a frame from the engine reached the page's DOM", ready === "yes",
      await win.webContents.executeJavaScript(
        "Array.prototype.slice.call(document.querySelectorAll('.row')).map(function(r){return r.textContent.slice(0,120)}).join(' | ')",
      ));

    // ── the return channel, for free ──────────────────────────────────────
    const sent = JSON.parse(await win.webContents.executeJavaScript(
      'window.lampcode.send({ command: "approve", toolCallId: "smoke-no-such-call", sessionId: "smoke-no-such-session", approved: true }).then(r => JSON.stringify(r))',
    ));
    ok("a decision was sent down the pipe", sent.ok === true, JSON.stringify(sent));

    const answered = await until(win, "the engine's answer",
      "(function(){var r=document.querySelectorAll('.row.problem .body'); for (var i=0;i<r.length;i++){ if (r[i].textContent.indexOf('smoke-no-such-call')>=0) return r[i].textContent; } return null})()");
    ok("the engine's answer to it came back", answered !== null, String(answered));
    ok("and the answer says no approval was waiting",
      answered !== null && answered.indexOf("no approval is waiting") >= 0, String(answered));

    // ── the main process refuses what the page should not be able to ask ──
    const emptyBuild = JSON.parse(await win.webContents.executeJavaScript(
      'window.lampcode.send({ command: "build", prompt: "   " }).then(r => JSON.stringify(r))',
    ));
    ok("the main process refuses an empty build even if the page asks",
      emptyBuild.ok === false && String(emptyBuild.problem).indexOf("money") >= 0, JSON.stringify(emptyBuild));

    const bogus = JSON.parse(await win.webContents.executeJavaScript(
      'window.lampcode.send({ command: "deploy", target: "production" }).then(r => JSON.stringify(r))',
    ));
    ok("and refuses a command that does not exist", bogus.ok === false, JSON.stringify(bogus));

    const noDecision = JSON.parse(await win.webContents.executeJavaScript(
      'window.lampcode.send({ command: "approve", toolCallId: "x", sessionId: "y" }).then(r => JSON.stringify(r))',
    ));
    ok("an approval with no decision in it is refused",
      noDecision.ok === false && String(noDecision.problem).indexOf("not a grant") >= 0, JSON.stringify(noDecision));

    // ── the folder commands (2026-12-22), still free ──────────────────────
    // Memory reads only, and an undo in a folder with no turns says so: both
    // travel the whole path — preload, sanitiseCommand, stdin, the host, the
    // real project-memory module, a result frame, the DOM — and change nothing.
    const askedMemory = JSON.parse(await win.webContents.executeJavaScript(
      'window.lampcode.send({ command: "memory" }).then(r => JSON.stringify(r))',
    ));
    ok("a memory request was sent down the pipe", askedMemory.ok === true, JSON.stringify(askedMemory));
    const memory = await until(win, "the memory answer",
      "(function(){var r=document.querySelectorAll('.row'); for (var i=0;i<r.length;i++){ var w=r[i].querySelector('.what'); if (w && w.textContent==='memory') return r[i].querySelector('.body').textContent; } return null})()");
    ok("the engine's memory answer reached the page", memory !== null && memory.indexOf("Project instructions") >= 0, String(memory));

    const askedUndo = JSON.parse(await win.webContents.executeJavaScript(
      'window.lampcode.send({ command: "undo", force: false }).then(r => JSON.stringify(r))',
    ));
    ok("an undo was sent down the pipe", askedUndo.ok === true, JSON.stringify(askedUndo));
    const undone = await until(win, "the undo answer",
      "(function(){var r=document.querySelectorAll('.row'); for (var i=0;i<r.length;i++){ var w=r[i].querySelector('.what'); if (w && w.textContent==='undo') return r[i].querySelector('.body').textContent; } return null})()");
    ok("and its honest answer came back: nothing to undo", undone !== null && undone.indexOf("Nothing to undo") >= 0, String(undone));

    const undecided = JSON.parse(await win.webContents.executeJavaScript(
      'window.lampcode.send({ command: "undo" }).then(r => JSON.stringify(r))',
    ));
    ok("an undo with no force decision is refused by the main process",
      undecided.ok === false && String(undecided.problem).indexOf("absent decision") >= 0, JSON.stringify(undecided));

    // ── stopping ──────────────────────────────────────────────────────────
    const stopped = JSON.parse(await win.webContents.executeJavaScript(
      "window.lampcode.stop().then(r => JSON.stringify(r))",
    ));
    ok("the engine was asked to stop", stopped.ok === true, JSON.stringify(stopped));
    const gone = await until(win, "the engine stopping",
      "(function(){return document.getElementById('status').textContent.indexOf('engine stopped')>=0 ? document.getElementById('status').textContent : null})()");
    ok("the page was told the engine stopped", gone !== null, String(gone));
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
}

void app.whenReady().then(async () => {
  try {
    await run();
  } catch (err) {
    ok(`the smoke run itself threw: ${err && err.message ? err.message : String(err)}`, false);
  }
  console.log(failures === 0 ? "\nAll desktop smoke checks passed" : `\n${failures} failure(s)`);
  app.exit(failures === 0 ? 0 : 1);
});
