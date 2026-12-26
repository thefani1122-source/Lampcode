/**
 * THE WINDOW. Electron's main process, and nothing else.
 *
 * Since S3 (2026-12-25) the window shows the WEB PRODUCT'S OWN APP. It starts
 * `lampcode serve --ui` for one folder — production's own routes and Socket.IO
 * server, on 127.0.0.1, over this folder's records — and loads the page that
 * engine serves. There is no renderer of the window's own any more, and no
 * wire of its own: a feature written for the website is a feature here.
 *
 * Everything that can be wrong in a way a launch would not show is in
 * `engine.mjs`, which `npm test` drives with no Electron. What is left here is
 * plumbing: a window, a folder, an engine, and shutting the engine down.
 *
 * THE PAGE IS THE LESS TRUSTED SIDE. It displays text a language model wrote.
 * So: `contextIsolation`, `sandbox`, no `nodeIntegration` and NO preload — the
 * page reaches nothing of Electron's at all; it talks to the engine over HTTP
 * like the website does. Navigation stays on the engine's own origin; any
 * other web page opens in the person's real browser, never beside the token
 * this window holds. Every permission a page can ask for is refused.
 *
 * SHUTTING DOWN COSTS MONEY IF IT IS DONE WRONG. The engine's SIGTERM handler
 * stops an E2B sandbox, which left running bills until its own idle timeout,
 * so closing the window signals and only force-kills after a grace period.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow, Menu, app, dialog, session, shell } from "electron";
import {
  chooseStartFolder,
  navigationDecision,
  resolveEnginePath,
  resolveUiDir,
  startServe,
  statusPage,
  windowUrl,
} from "./engine.mjs";

const APP_DIR = dirname(fileURLToPath(import.meta.url));

/** How long a signalled engine gets to stop its sandbox before it is killed. */
const SHUTDOWN_GRACE_MS = 8_000;

/** @type {BrowserWindow | null} */
let win = null;
/** @type {ReturnType<typeof startServe> | null} */
let engine = null;
/** The engine's origin while its page is showing; navigation may stay on it. */
let engineUrl = "";
/** @type {string | null} */
let folder = null;

const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const rememberedPath = () => join(app.getPath("userData"), "last-folder.json");
function readRemembered() {
  try {
    const v = JSON.parse(readFileSync(rememberedPath(), "utf8"));
    return typeof v?.folder === "string" ? v.folder : null;
  } catch {
    return null;
  }
}
function remember(dir) {
  try {
    mkdirSync(dirname(rememberedPath()), { recursive: true });
    writeFileSync(rememberedPath(), JSON.stringify({ folder: dir }), { mode: 0o600 });
  } catch {
    /* only a convenience: the next launch asks instead */
  }
}

function show(title, lines) {
  engineUrl = "";
  if (win !== null && !win.isDestroyed()) {
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(statusPage({ title, lines }))}`);
  }
}

function stopEngine() {
  if (engine === null) return;
  const dying = engine;
  engine = null;
  engineUrl = "";
  dying.stop(SHUTDOWN_GRACE_MS);
}

/** Opens `dir` as the window's project: one engine, one folder. */
function openFolder(dir) {
  stopEngine();
  folder = dir;
  if (win !== null) win.setTitle(`Lampcode — ${dir}`);
  show("Starting Lampcode…", [`Opening ${dir}.`, "The first time a folder is opened its records are created, which takes a few seconds."]);

  const where = { env: process.env, exists: existsSync, appDir: APP_DIR, resourcesDir: app.isPackaged ? process.resourcesPath : undefined };
  const enginePath = resolveEnginePath(where);
  if (enginePath.kind === "problem") return show("Lampcode could not start", [enginePath.message, `Looked at: ${enginePath.tried.join(", ")}`]);
  const ui = resolveUiDir(where);
  if (ui.kind === "problem") return show("Lampcode could not start", [ui.message, `Looked at: ${ui.tried.join(", ")}`]);

  const started = startServe({
    enginePath: enginePath.path,
    uiDir: ui.path,
    projectDir: dir,
    // Electron's own binary, run as node — see the header of `engine.mjs`.
    execPath: process.execPath,
    env: process.env,
    spawn,
    onReady: (ready) => {
      if (engine !== started) return;
      remember(dir);
      engineUrl = ready.url;
      if (win !== null && !win.isDestroyed()) void win.loadURL(windowUrl(ready));
    },
    onProblem: (message) => {
      if (engine === started) show("Lampcode could not open this folder", [message, "Choose File → Open Folder… to try again or pick another."]);
    },
    onExit: (code, signal) => {
      if (engine !== started) return; // stopped on purpose
      engine = null;
      if (engineUrl !== "") {
        show("Lampcode's engine stopped", [`It exited (${code ?? signal}) while this folder was open. Its log is in ~/.lampcode/logs/.`, "Choose File → Open Folder… to start it again."]);
      }
    },
  });
  engine = started;
}

async function askForFolder() {
  if (win === null) return;
  const picked = await dialog.showOpenDialog(win, {
    title: "Choose the folder to work in",
    properties: ["openDirectory", "createDirectory"],
    buttonLabel: "Open",
  });
  if (picked.canceled || picked.filePaths.length === 0) {
    if (engine === null) show("No folder is open", ["Lampcode works in one folder at a time.", "Choose File → Open Folder… to pick one."]);
    return;
  }
  openFolder(picked.filePaths[0]);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: "#0f1115",
    title: "Lampcode",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  const route = (url) => {
    const decision = navigationDecision(url, engineUrl);
    if (decision === "external") void shell.openExternal(url);
    return decision;
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    route(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (route(url) !== "stay") event.preventDefault();
  });
  win.webContents.on("will-redirect", (event, url) => {
    if (navigationDecision(url, engineUrl) !== "stay") event.preventDefault();
  });

  win.once("ready-to-show", () => win?.show());
  win.on("closed", () => {
    win = null;
    stopEngine();
  });

  const start = chooseStartFolder({ argv: process.argv, remembered: readRemembered(), isDir });
  if (start.folder !== null) openFolder(start.folder);
  else {
    show("Choose a folder", [start.problem ?? "Lampcode works in one folder at a time."]);
    void askForFolder();
  }
}

function buildMenu() {
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [
    ...(process.platform === "darwin" ? [{ role: /** @type {const} */ ("appMenu") }] : []),
    {
      label: "File",
      submenu: [
        { label: "Open Folder…", accelerator: "CmdOrCtrl+O", click: () => void askForFolder() },
        { type: "separator" },
        process.platform === "darwin" ? { role: "close" } : { role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        ...(app.isPackaged ? [] : [{ role: /** @type {const} */ ("toggleDevTools") }]),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(/** @type {any} */ (template)));
}

if (!app.requestSingleInstanceLock()) {
  // One window, one engine: a second instance on the same folder would be
  // refused by the engine anyway, and a person would not know why.
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win !== null && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  void app.whenReady().then(() => {
    // No page this window shows needs the camera, notifications or anything
    // else a permission guards.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    buildMenu();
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

/** For the smoke: what the window is showing, and for which folder. Read-only. */
export function describeWindow() {
  return { folder, engineUrl, running: engine !== null && engine.alive(), pid: engine === null ? null : (/** @type {any} */ (engine.child).pid ?? null) };
}
