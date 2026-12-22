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

## Packaging it

```bash
npm run package:dir      # a runnable directory in release/linux-unpacked — the quickest proof
npm run package:linux    # AppImage + deb
npm run package:mac      # dmg   — stage on a Mac, see "One tree per OS" below
npm run package:win      # nsis  — stage on Windows
```

Each script **stages the engine first**. `desktop/scripts/stage-engine.mjs` writes
`desktop/engine-runtime/`: the backend's locked production dependency tree, installed with
`npm ci --omit=dev --ignore-scripts` — **176 packages, 161 MB, 0 advisories**. electron-builder
then copies it, and the whole of `../dist`, to `resources/engine/`, which is where
`resolveEnginePath` looks inside a packaged app.

Both of those have to travel, and both were measured rather than assumed:

* **`dist/` goes whole.** `dist/bin.js` dynamically imports a hashed sibling
  (`./main-XXXXXXXX.js`). Copy one file and you get an app that starts and then cannot build.
* **`node_modules` goes too.** tsup externalises `dependencies`, so the bundle still imports
  `hono`, `drizzle-orm`, `e2b` and the rest by bare specifier. The tree is *installed* here
  rather than copied from the repository root, because the root's `node_modules` holds the whole
  test toolchain.

`npm run build` has to have been run in the directory above this one. If it has not,
the stage **refuses** rather than producing an empty `engine/`, because electron-builder would
otherwise succeed and the app would fail the moment a user asked it to build something.

### One tree per OS

The only platform-specific thing in the engine's tree is **esbuild's prebuilt binary**, and npm
resolves `@esbuild/<os>-<cpu>` by the machine running the install. A tree staged on Linux
therefore carries a Linux binary, and a macOS app built from it would ship that. So each target
OS stages its own tree, and `--expect-platform` turns getting this wrong into a refusal:

```
stage-engine: --expect-platform darwin says darwin and this is linux.
The staged tree would carry the wrong esbuild binary. Stage on the target OS.
```

### What was measured here, 2026-12-18

`npm run package:dir` in this container: **exit 0**. `release/linux-unpacked` is **440 MB**
(Electron ~275 MB, `resources/engine` 165 MB with 172 installed packages). `resources/app.asar`
holds **exactly** the seven files `build.files` names — no `smoke.mjs`, no `scripts/`, no
`engine-runtime/`, no `release/`. `process.resourcesPath` inside the packaged binary resolves to
a directory that really contains `engine/bin.js`, which is the candidate `resolveEnginePath`
tries first. And the packaged engine runs on the packaged Node:

```
$ ELECTRON_RUN_AS_NODE=1 ./lampcode-desktop resources/engine/bin.js --version
1.0.0
$ ELECTRON_RUN_AS_NODE=1 ./lampcode-desktop resources/engine/bin.js doctor --dir /tmp/x --driver local
… toolchain, identity, driver, records, configuration, preflight …
This build cannot start. What is missing:  ✗ LLM_ENDPOINT_URL  ✗ LLM_API_KEY  ✗ LLM_MODEL_NAME
```

That exit 1 is the right answer — no model credential is set — and it is the proof that matters:
the whole engine dependency graph resolves inside the package, on Electron's own Node 24.24.0.

**`--version` printed `unknown` the first time.** `readVersion` walks up for a `package.json`
whose name is `lampcode`, deliberately, so that it cannot report a version read off whatever
manifest it happened to land on; the staged one was named `lampcode-engine`. The guard was right
and the name was wrong. `scripts/desktop-packaging.test.ts` now pins both halves, so renaming
either one goes red.

### On real Windows and macOS machines — `.github/workflows/desktop-release.yml`

Each installer is built on GitHub's own runner for its platform, on every push that touches the
window, its packaging, the end-to-end runs or the engine, and by hand. The artifacts are uploaded
for 14 days; nothing is published. After the upload, each job proves what it built, on that
machine:

```bash
node scripts/check-packaged.mjs   # in desktop/, after npm run package:*
```

runs the engine INSIDE the unpacked app with the app's own Electron as node — its esbuild binary,
`--version`, `doctor`, and the `ready` frame of `host`, which is what the window talks to. Then
the terminal end-to-end run (`scripts/e2e/cli-e2e.mjs`, free mock model) runs twice, on the
checkout's `dist/` and through the packaged engine (`LAMPCODE_E2E_EXEC` + `LAMPCODE_E2E_BIN`),
and the window's smoke runs with a real display.

The first real runs found four things nothing on Linux could:

* the workflow had never run at all — a job-level `if` read `matrix`, which GitHub rejects;
* `npm run build` failed on Windows, because the root lockfile held rollup's Linux binaries only;
* the Windows stage could not start `npm.cmd` without a shell;
* `doctor` on Windows reported npm and npx as **not installed**, so every Windows build was
  refused before it began.

**The Mac app is ad-hoc signed** (`"identity": "-"`, `hardenedRuntime: false`). Unsigned, Apple
silicon refuses a downloaded app as "damaged", with no override. Ad-hoc is not an identity: macOS
says it cannot verify the developer, and the user opens it from System Settings → Privacy &
Security → Open Anyway. Two Mac jobs, because esbuild's binary is per cpu: `macos-latest` (Apple silicon) and `macos-15-intel`.

The packager's own tree carries **11 moderate npm advisories** (0 high, 0 critical after
overriding `tar` to 8.x and `minimatch` to 11.x — both verified by re-running the package).
None of it ships: `build.files` is an allow-list that excludes `node_modules`, and the engine's
production tree is clean. `glob` is deliberately left alone — the patched line is 14.x and
`@electron/asar` uses the glob@7 API, so forcing it would break the packager to silence an
advisory in a tool that never reaches a user.

**There is no code signing with a certificate and no notarisation.** An ad-hoc `.dmg` needs Open
Anyway and an unsigned `.exe` warns through SmartScreen, so a real release needs an Apple Developer ID and a
Windows certificate. Neither exists, and neither is a thing a container can supply.
