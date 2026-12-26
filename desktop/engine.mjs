/**
 * THE HALF OF THE DESKTOP APP THAT IS NOT ELECTRON.
 *
 * Since S3 (2026-12-25) the window has NO UI OF ITS OWN. It starts
 * `lampcode serve --ui` for one folder and loads the web product's own React
 * app from it — the same routes, the same Socket.IO events, the same question
 * and approval cards as the website. Before, the window had its own renderer
 * and its own JSON-lines wire (`lampcode host`), every feature was written
 * twice, and the copies drifted: the question card was right in the browser
 * and read `[object Object]` in the window.
 *
 * What is left here is what a launch would not show: finding the engine and
 * the UI (or saying exactly why not), reading the engine's ready line,
 * deciding which navigations stay in the window, and choosing the folder.
 * None of it imports `electron`, so `npm test` in the backend drives it with
 * no display.
 *
 * WHY THE ENGINE IS A SEPARATE PROCESS. Electron pins its own Node and V8 ABI;
 * a turn that crashes must not take down the window that explains the crash;
 * and the engine is exactly the one `lampcode serve` a test can start.
 *
 * WHY `ELECTRON_RUN_AS_NODE`. The user installs ONE thing. Electron ships its
 * own Node — over the 22.19.0 floor (bite #13) — and with that variable set
 * `process.execPath` behaves as `node`.
 */

/** The ready line's own markers (src/cli/serve.ts, `ReadyLine`). */
export const READY_VERSION = 1;

/** Where the token goes: the URL FRAGMENT, which no request carries, so a
 *  local program that GETs the served HTML never sees it. The web app reads it
 *  out of the address bar and strips it (vibe-coder-suite src/lib/surface.ts). */
export const TOKEN_PARAM = "lampcode-token";

/** The longest first line the window will wait for. Past this it is not a
 *  ready line, and waiting for more of it would hang the window. */
export const MAX_READY_BYTES = 64 * 1024;

/** How long the engine gets to say it is ready. The first open of a folder
 *  creates its database, which was measured at ~4 s; this is generous. */
export const READY_TIMEOUT_MS = 90_000;

/** Minimal path join: dependency-free, because tests run this outside Electron. */
function join(...parts) {
  return parts
    .join("/")
    .replace(/\/{2,}/g, "/")
    .replace(/\/\.\//g, "/");
}

/**
 * Finds a file the app needs, or says why it is nowhere — states kept apart.
 * A variable set to a path that does not exist is somebody's typo and is said
 * out loud; falling through to the next candidate would run a DIFFERENT thing
 * than the one named (bite #30, other direction).
 *
 * @param {{ envName: string, env: Record<string, string | undefined>, exists: (p: string) => boolean,
 *           candidates: Array<[string, string]>, missing: string }} opts
 */
function resolveNamed(opts) {
  const named = opts.env[opts.envName];
  if (named !== undefined && named.trim() !== "") {
    const path = named.trim();
    if (opts.exists(path)) return { kind: "found", path, how: opts.envName };
    return {
      kind: "problem",
      message:
        `${opts.envName} is set to ${path}, and there is nothing there. Nothing else was tried, ` +
        `because using a different one than you named would be worse than stopping.`,
      tried: [path],
    };
  }
  for (const [path, how] of opts.candidates) {
    if (opts.exists(path)) return { kind: "found", path, how };
  }
  return { kind: "problem", message: opts.missing, tried: opts.candidates.map(([p]) => p) };
}

/**
 * Where the engine is.
 * @param {{ env: Record<string, string | undefined>, exists: (p: string) => boolean, appDir: string, resourcesDir?: string }} opts
 */
export function resolveEnginePath(opts) {
  /** @type {Array<[string, string]>} */
  const candidates = [];
  if (opts.resourcesDir !== undefined) candidates.push([join(opts.resourcesDir, "engine", "bin.js"), "the engine bundled with this app"]);
  candidates.push([join(opts.appDir, "..", "dist", "bin.js"), "the dist/ beside this checkout"]);
  return resolveNamed({
    envName: "LAMPCODE_ENGINE",
    env: opts.env,
    exists: opts.exists,
    candidates,
    missing:
      "the engine was not found. In a checkout, run `npm run build` in the directory above this one; " +
      "otherwise set LAMPCODE_ENGINE to the path of lampcode's bin.js.",
  });
}

/**
 * Where the web app's desktop build is — the page the window shows. It must
 * hold `_shell.html`, which is what `lampcode serve --ui` serves at "/".
 * @param {{ env: Record<string, string | undefined>, exists: (p: string) => boolean, appDir: string, resourcesDir?: string }} opts
 */
export function resolveUiDir(opts) {
  /** @type {Array<[string, string]>} */
  const candidates = [];
  if (opts.resourcesDir !== undefined) candidates.push([join(opts.resourcesDir, "ui"), "the UI bundled with this app"]);
  candidates.push([join(opts.appDir, "ui"), "desktop/ui, staged in this checkout"]);
  const shelled = (p) => opts.exists(p) && opts.exists(join(p, "_shell.html"));
  return resolveNamed({
    envName: "LAMPCODE_UI",
    env: opts.env,
    exists: shelled,
    candidates,
    missing:
      "the window's UI was not found. Build the web app's desktop version in vibe-coder-suite " +
      "(VITE_LAMPCODE_SURFACE=desktop npx vite build --config vite.desktop.config.ts) and stage it " +
      "with `npm run stage:engine -- --ui <its dist/client>`, or set LAMPCODE_UI to that folder.",
  });
}

/**
 * Reads the engine's ready line. Anything that is not exactly what
 * `lampcode serve` prints is refused, with what was wrong: the window will put
 * this URL in its address bar and this token in front of every request, so a
 * line that merely parses is not good enough. Above all the URL must be
 * LOOPBACK — the window never loads a page from anywhere else.
 *
 * @param {string} line
 * @returns {{ ok: true, ready: { url: string, token: string, projectId: string, projectDir: string } } | { ok: false, problem: string }}
 */
export function parseReadyLine(line) {
  let v;
  try {
    v = JSON.parse(line);
  } catch {
    return { ok: false, problem: `the engine's first line was not its ready line: ${clipText(line)}` };
  }
  if (v === null || typeof v !== "object" || v.lampcode !== "serve") {
    return { ok: false, problem: `the engine's first line was not a lampcode serve ready line: ${clipText(line)}` };
  }
  if (v.version !== READY_VERSION) {
    return { ok: false, problem: `the engine speaks ready-line version ${String(v.version)} and this window ${READY_VERSION}; the two were installed separately.` };
  }
  if (typeof v.url !== "string" || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(v.url)) {
    return { ok: false, problem: `the engine reported an address that is not this machine's loopback, so it was not opened: ${clipText(String(v.url))}` };
  }
  if (typeof v.token !== "string" || !/^[A-Za-z0-9_-]{40,}$/.test(v.token)) {
    return { ok: false, problem: "the engine's ready line carried no usable token." };
  }
  if (typeof v.projectId !== "string" || v.projectId === "" || typeof v.projectDir !== "string" || v.projectDir === "") {
    return { ok: false, problem: "the engine's ready line did not name its project and folder." };
  }
  return { ok: true, ready: { url: v.url, token: v.token, projectId: v.projectId, projectDir: v.projectDir } };
}

/** The address the window loads: the engine's page, the token in the fragment. */
export function windowUrl(ready) {
  return `${ready.url}/#${TOKEN_PARAM}=${ready.token}`;
}

/**
 * What happens when the page tries to go somewhere.
 *
 *   "stay"     — the engine's own origin: the app routing inside itself.
 *   "external" — an ordinary web page (a preview, a docs link): opened in the
 *                person's real browser, never inside this window, which holds
 *                a token a page of someone else's must never sit beside.
 *   "deny"     — anything else (file:, javascript:, a custom scheme).
 *
 * @param {string} target
 * @param {string} engineUrl
 * @returns {"stay" | "external" | "deny"}
 */
export function navigationDecision(target, engineUrl) {
  let to;
  let engine;
  try {
    to = new URL(target);
    engine = new URL(engineUrl);
  } catch {
    return "deny";
  }
  if (to.origin === engine.origin) return "stay";
  if (to.protocol === "http:" || to.protocol === "https:") return "external";
  return "deny";
}

/**
 * Which folder the window opens on start: one named with `--folder` (an
 * "open with" from the OS or a script), else the last one used if it still
 * exists, else none — and then the window asks. Positional arguments are NOT
 * read: `electron .` passes the app's own directory as one, and opening that
 * as a project would be a silent wrong guess.
 *
 * @param {{ argv: string[], remembered: string | null, isDir: (p: string) => boolean }} opts
 * @returns {{ folder: string, how: string } | { folder: null, problem?: string }}
 */
export function chooseStartFolder(opts) {
  for (let i = 0; i < opts.argv.length; i++) {
    const a = opts.argv[i];
    let value = null;
    if (a === "--folder") value = opts.argv[i + 1] ?? "";
    else if (a.startsWith("--folder=")) value = a.slice("--folder=".length);
    if (value === null) continue;
    if (value.trim() === "") return { folder: null, problem: "--folder was given no folder." };
    if (!opts.isDir(value)) return { folder: null, problem: `--folder names ${value}, which is not a folder.` };
    return { folder: value, how: "--folder" };
  }
  if (opts.remembered !== null && opts.isDir(opts.remembered)) return { folder: opts.remembered, how: "the last folder you opened" };
  return { folder: null };
}

/**
 * Starts `lampcode serve` for one folder and waits for its ready line.
 *
 * Every collaborator is injected, because what goes wrong here — a line split
 * across chunks, an engine that dies before it is ready, one that never
 * answers — is exactly what a launch would not show.
 *
 * @param {{
 *   enginePath: string, uiDir: string, projectDir: string, execPath: string,
 *   env: Record<string, string | undefined>, spawn: Function,
 *   onReady: (ready: { url: string, token: string, projectId: string, projectDir: string }) => void,
 *   onProblem: (message: string) => void,
 *   onExit: (code: number | null, signal: string | null, stderrTail: string) => void,
 *   readyTimeoutMs?: number, setTimer?: (fn: () => void, ms: number) => unknown, clearTimer?: (t: unknown) => void,
 * }} opts
 */
export function startServe(opts) {
  const args = [opts.enginePath, "serve", "--dir", opts.projectDir, "--ui", opts.uiDir];
  const child = opts.spawn(opts.execPath, args, {
    // Electron's own binary, told to behave as node.
    env: { ...opts.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t) => clearTimeout(/** @type {any} */ (t)));

  let alive = true;
  let settled = false;
  let buffer = "";
  let stderr = "";

  const settle = () => {
    settled = true;
    clearTimer(timer);
  };
  const timer = setTimer(() => {
    if (settled) return;
    settle();
    opts.onProblem(`the engine did not say it was ready within ${Math.round((opts.readyTimeoutMs ?? READY_TIMEOUT_MS) / 1000)} s, so it was stopped.${tail(stderr)}`);
    if (alive) child.kill("SIGTERM");
  }, opts.readyTimeoutMs ?? READY_TIMEOUT_MS);

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (settled) return; // after the ready line, stdout is not the window's
    buffer += String(chunk);
    const cut = buffer.indexOf("\n");
    if (cut === -1) {
      if (buffer.length > MAX_READY_BYTES) {
        settle();
        opts.onProblem("the engine's first line was too long to be its ready line, so it was stopped.");
        child.kill("SIGTERM");
      }
      return;
    }
    settle();
    const read = parseReadyLine(buffer.slice(0, cut).replace(/\r$/, ""));
    if (read.ok) opts.onReady(read.ready);
    else {
      opts.onProblem(read.problem);
      child.kill("SIGTERM");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + String(chunk)).slice(-8_000);
  });
  // A write to a pipe whose far end is gone raises on the stream, not at the
  // call site, so it is handled here or it closes the window.
  child.stdin.on("error", () => undefined);
  child.on("error", (err) => {
    alive = false;
    if (!settled) {
      settle();
      opts.onProblem(`the engine could not be started: ${err && err.message ? err.message : String(err)}. It was looked for at ${opts.enginePath}.`);
    }
  });
  child.on("exit", (code, signal) => {
    alive = false;
    if (!settled) {
      settle();
      opts.onProblem(`the engine stopped before it was ready (exit ${code ?? signal}).${tail(stderr)}`);
    }
    opts.onExit(code ?? null, signal ?? null, stderr);
  });

  return {
    alive: () => alive,
    /**
     * Stops the engine the way that does not cost money: closing stdin is how
     * `lampcode serve` is asked to stop, and SIGTERM runs the same cleanup
     * (which stops an E2B sandbox — left running it bills until its own idle
     * timeout). SIGKILL only after the grace period.
     * @param {number} graceMs
     */
    stop(graceMs) {
      if (!alive) return;
      try {
        child.stdin.end();
      } catch {
        /* already gone */
      }
      child.kill("SIGTERM");
      const t = setTimer(() => {
        if (alive) child.kill("SIGKILL");
      }, graceMs);
      /** @type {any} */ (t)?.unref?.();
    },
    child,
  };
}

function tail(stderr) {
  const t = stderr.trim();
  return t === "" ? "" : ` What it said: ${clipText(t.split("\n").slice(-6).join(" / "))}`;
}

function clipText(text) {
  const t = text.trim();
  return t.length > 400 ? `${t.slice(0, 400)}… (${t.length} characters)` : t;
}

/**
 * The window's only page of its own: a message while the engine starts, or
 * why it could not. Every value is HTML-escaped, and the page carries no
 * script at all.
 *
 * @param {{ title: string, lines: string[] }} msg
 */
export function statusPage(msg) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const body = msg.lines.map((l) => `<p>${esc(l)}</p>`).join("");
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` +
    `<title>Lampcode</title><style>body{font:15px system-ui,sans-serif;background:#0f1115;color:#d7dae0;margin:48px;max-width:720px}` +
    `h1{font-size:18px;font-weight:600}p{line-height:1.5;white-space:pre-wrap}</style></head>` +
    `<body><h1>${esc(msg.title)}</h1>${body}</body></html>`
  );
}
