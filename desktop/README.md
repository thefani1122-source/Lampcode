# The Lampcode window

The same build engine as the terminal, in a window. `lampcode host` runs as a
separate child process and speaks one JSON object per line on its stdin and
stdout; this app opens a window beside it.

## Why it exists

`TerminalReporter` renders an approval request — "the build wants to run
`rm -rf build/`, may it?" — and then **cannot answer it**. A CLI has no way
back, so an approval typed into a terminal waits out `APPROVAL_TIMEOUT_MS` and
is denied. Here the same request is a card with two buttons and the answer goes
back down the same pipe.

## Running it

```bash
npm install          # ~16 MB of JavaScript, then a ~290 MB Electron binary
npm start
```

If `node_modules/electron/dist` is missing after `npm install`, the download
step was skipped rather than failed — npm does that in some caches. Run it by
hand:

```bash
node node_modules/electron/install.js
```

In a container with no display, add Xvfb and Chromium's sandbox has to come
off (`--no-sandbox` is for a container, never for a shipped app):

```bash
npm run start:headless
```

The engine is found in this order, and a wrong `LAMPCODE_ENGINE` is an error
rather than a fallback — running a different engine than the one you named
would be worse than stopping:

1. `LAMPCODE_ENGINE`, if set
2. the engine bundled with a packaged app
3. `../dist/bin.js` — the backend checkout beside this folder, after
   `npm run build` there

## Proving it works

```bash
npm run smoke            # or: npm run smoke:headless
```

`smoke.mjs` imports the real `main.mjs`, so the window, the preload, the IPC
handlers and the engine spawn are the ones that ship — nothing test-only was
added to the app to make this possible. It drives the page and reads the page,
so it proves the whole chain in both directions:

```
Electron → ELECTRON_RUN_AS_NODE → bin.js → lampcode host
  → DesktopReporter → one JSON line per frame → stdout
  → FrameReader → ipcMain → preload → renderer.js → the DOM

a click → preload → sanitiseCommand → stdin → parseShellCommand
  → resolveApproval → a frame saying what became of it
```

**It spends nothing.** No `build` command is ever sent. The return channel is
proved with an `approve` for a tool call that does not exist, whose honest
answer — "no approval is waiting for that" — travels the entire path for free.

The half of this app that is not Electron lives in `engine.mjs`, and the
backend's own `npm test` drives it there — 135 cases, no Chromium, no display.

## Where the lines are drawn

* This package is **private**, has **no runtime dependencies**, is not a
  workspace of the backend and is not in its published `files`. The host runs
  `npm ci && npm run build`; a desktop dependency in the root manifest would
  download Electron on every deploy.
* The renderer is the **less trusted** side: it displays text a language model
  wrote. `contextIsolation` on, `nodeIntegration` off, `sandbox` on, a preload
  that exposes seven functions and nothing else, and nothing in the page ever
  assigns `innerHTML`.
* `openPreview` takes no argument. The page cannot name a URL; the main process
  opens the one the **engine** reported.
* Closing the window sends SIGTERM rather than killing, because the engine
  handles it and its first cleanup step stops the sandbox. An E2B sandbox left
  running bills until its own 30-minute idle timeout.
