/**
 * THE WINDOW. Electron's main process, and nothing else.
 *
 * Everything that can be wrong in a way a launch would not show lives in
 * `engine.mjs`, which `npm test` drives with no Electron at all. What is left
 * here is window plumbing: open one, start the engine beside it, pass frames in
 * and commands out, and shut the engine down when the window goes.
 *
 * THE RENDERER IS THE LESS TRUSTED SIDE. It displays text a language model
 * wrote, so it is the part of this app that could one day be made to ask for
 * something nobody clicked. Three consequences, all of them deliberate:
 *
 *   1. `contextIsolation` on, `nodeIntegration` off, `sandbox` on. The renderer
 *      reaches exactly the five functions `preload.cjs` exposes and nothing
 *      else — no `require`, no `fs`, no `child_process`.
 *   2. Every command is re-checked here by `sanitiseCommand`, which forwards a
 *      WHITELIST of fields. An extra field cannot reach the engine whatever the
 *      renderer puts on the object.
 *   3. The window cannot open a URL of its own choosing. `openPreview` takes no
 *      argument: it opens the preview URL THE ENGINE REPORTED, which is the
 *      only URL in this app that came from the product rather than from text.
 *
 * SHUTTING DOWN COSTS MONEY IF IT IS DONE WRONG. `src/cli/interrupt.ts` handles
 * SIGTERM and its first cleanup step stops the sandbox; an E2B sandbox left
 * running bills until its own 30-minute idle timeout. So closing the window
 * signals rather than kills, and only force-kills after a grace period it
 * reports.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow, app, dialog, ipcMain, shell } from "electron";
import {
  APPROVAL_EVENT,
  QUESTION_EVENT,
  resolveEnginePath,
  sanitiseCommand,
  startEngine,
} from "./engine.mjs";

const APP_DIR = dirname(fileURLToPath(import.meta.url));

/** How long a signalled engine gets to stop its sandbox before it is killed. */
const SHUTDOWN_GRACE_MS = 8_000;

/** @type {BrowserWindow | null} */
let win = null;
/** @type {ReturnType<typeof startEngine> | null} */
let engine = null;
/** @type {string | null} */
let projectDir = null;
/**
 * The last preview URL THE ENGINE reported. The renderer can ask for this one
 * to be opened and for no other, which is the whole point of remembering it.
 * @type {string | null}
 */
let previewUrl = null;

/** @param {Record<string, unknown>} message */
function toRenderer(message) {
  if (win !== null && !win.isDestroyed()) win.webContents.send("lampcode:event", message);
}

/** @param {string} text */
function problem(text) {
  toRenderer({ type: "problem", message: text });
}

function stopEngine() {
  if (engine === null) return;
  const dying = engine;
  engine = null;
  // SIGTERM, not SIGKILL: the engine's own handler stops the sandbox.
  dying.kill("SIGTERM");
  setTimeout(() => {
    if (dying.alive()) dying.kill("SIGKILL");
  }, SHUTDOWN_GRACE_MS).unref?.();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: "#0f1115",
    title: "Lampcode",
    webPreferences: {
      preload: join(APP_DIR, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  // A window that can be navigated is a window that can be replaced by
  // something that looks like it. Neither is ever wanted here: this app has one
  // page, and anything a user wants to OPEN goes to their real browser.
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });

  win.once("ready-to-show", () => {
    win?.show();
  });
  win.on("closed", () => {
    win = null;
    stopEngine();
  });

  void win.loadFile(join(APP_DIR, "renderer.html"));
}

ipcMain.handle("lampcode:choose-project", async () => {
  if (win === null) return { ok: false, problem: "there is no window to ask from" };
  const picked = await dialog.showOpenDialog(win, {
    title: "Choose the folder to build in",
    properties: ["openDirectory", "createDirectory"],
    buttonLabel: "Build here",
  });
  if (picked.canceled || picked.filePaths.length === 0) return { ok: false, cancelled: true };
  projectDir = picked.filePaths[0];
  return { ok: true, projectDir };
});

ipcMain.handle("lampcode:start", async (_event, request) => {
  if (engine !== null && engine.alive()) {
    return { ok: false, problem: "the engine is already running for this window" };
  }
  const dir = typeof request?.projectDir === "string" && request.projectDir.trim() !== ""
    ? request.projectDir
    : projectDir;
  if (dir === null || dir === undefined) {
    return { ok: false, problem: "choose a folder first — a build has to happen somewhere" };
  }
  if (!existsSync(dir)) {
    return { ok: false, problem: `there is no folder at ${dir}` };
  }
  projectDir = dir;

  const found = resolveEnginePath({
    env: process.env,
    exists: existsSync,
    appDir: APP_DIR,
    resourcesDir: app.isPackaged ? process.resourcesPath : undefined,
  });
  if (found.kind === "problem") {
    return { ok: false, problem: found.message, tried: found.tried };
  }

  const driver = typeof request?.driver === "string" ? request.driver : "";
  engine = startEngine({
    enginePath: found.path,
    projectDir: dir,
    // Electron's own binary, run as node — see the header of `engine.mjs`.
    execPath: process.execPath,
    env: process.env,
    spawn,
    driver,
    onFrame: (frame) => {
      if (frame["event"] === "build:preview_url") {
        const url = /** @type {Record<string, unknown> | undefined} */ (frame["data"])?.["url"];
        // Only http(s), and only as the engine reported it. This is the one
        // URL this app will ever open.
        previewUrl = typeof url === "string" && /^https?:\/\//.test(url) ? url : null;
      }
      toRenderer({ type: "frame", frame });
    },
    onProblem: problem,
    onStderr: (text) => toRenderer({ type: "stderr", text }),
    onExit: (code, signal) => {
      engine = null;
      toRenderer({ type: "exit", code, signal });
    },
  });

  return { ok: true, projectDir: dir, engine: found.path, how: found.how };
});

ipcMain.handle("lampcode:send", async (_event, raw) => {
  const read = sanitiseCommand(raw);
  if ("problem" in read) return { ok: false, problem: read.problem };
  if (engine === null || !engine.alive()) {
    return { ok: false, problem: "the engine is not running. Start a build to begin." };
  }
  const sent = engine.send(read.command);
  return sent ? { ok: true } : { ok: false, problem: "the engine did not take that command" };
});

ipcMain.handle("lampcode:stop", async () => {
  if (engine === null) return { ok: false, problem: "nothing is running" };
  // Closing stdin is how `lampcode host` is asked to finish what it is doing;
  // it waits for a build in flight rather than abandoning it.
  engine.close();
  return { ok: true };
});

ipcMain.handle("lampcode:open-preview", async () => {
  // Takes no argument ON PURPOSE. The renderer cannot name a URL; it can only
  // ask for the one the engine itself reported.
  if (previewUrl === null) return { ok: false, problem: "no preview has been reported yet" };
  await shell.openExternal(previewUrl);
  return { ok: true, url: previewUrl };
});

ipcMain.handle("lampcode:describe", async () => ({
  ok: true,
  projectDir,
  previewUrl,
  running: engine !== null && engine.alive(),
  approvalEvent: APPROVAL_EVENT,
  questionEvent: QUESTION_EVENT,
  versions: { electron: process.versions.electron, node: process.versions.node },
}));

if (!app.requestSingleInstanceLock()) {
  // Two windows in one directory would be two builds in one directory, which
  // nothing serialises — the host refuses the second one, and a user watching
  // two windows would have no idea why.
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win !== null && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  void app.whenReady().then(() => {
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    stopEngine();
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", stopEngine);
}
