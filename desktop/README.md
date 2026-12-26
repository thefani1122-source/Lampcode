# The Lampcode window

The web product's own app, in a window, for one folder on this machine. The
window starts `lampcode serve --dir <folder> --ui <ui>` as a separate child
process — production's own routes and Socket.IO server, on 127.0.0.1, behind a
token printed once — and loads the page that engine serves. There is **no UI of
the window's own**: a feature written for the website is a feature here, and
its question and approval cards are the website's.

(Until 2026-12-25 the window had its own renderer and its own JSON-lines wire,
`lampcode host`. Every feature was written twice and the copies drifted, so
both were deleted.)

## Running it

```bash
npm install          # ~16 MB of JavaScript, then a ~290 MB Electron binary
npm start            # asks for a folder; or: npm start -- --folder /path/to/project
```

The window needs the web app's **desktop build**. Build it in `vibe-coder-suite`:

```bash
VITE_LAMPCODE_SURFACE=desktop npx vite build --config vite.desktop.config.ts
```

and either set `LAMPCODE_UI` to its `dist/client`, or stage it into `desktop/ui`
(`npm run stage:engine -- --ui <that dist/client>`). It also needs the engine:
`npm run build` in the directory above this one.

If `node_modules/electron/dist` is missing after `npm install`, the download
step was skipped rather than failed — npm does that in some caches:

```bash
node node_modules/electron/install.js
```

In a container with no display, add Xvfb and Chromium's sandbox has to come
off (`--no-sandbox` is for a container, never for a shipped app):

```bash
npm run start:headless
```

The engine and the UI are each found in this order, and a wrong variable is an
error rather than a fallback — using a different one than you named would be
worse than stopping:

1. `LAMPCODE_ENGINE` / `LAMPCODE_UI`, if set
2. the copy bundled in a packaged app (`resources/engine/bin.js`, `resources/ui`)
3. a checkout: `../dist/bin.js`, and `desktop/ui`

## Proving it works

```bash
LAMPCODE_UI=… npm run smoke            # or: npm run smoke:headless
```

`smoke.mjs` imports the real `main.mjs` with `--folder` and the repository's
mock model, so it costs nothing, and proves the chain the window is:

```
Electron → ELECTRON_RUN_AS_NODE → bin.js → lampcode serve --ui
  → its ready line → the window loads the web app from it
  → the app talks to the engine over HTTP and Socket.IO
```

— including one real turn typed into the website's own composer, and the engine
process ending when the window closes. The half of this app that is not
Electron lives in `engine.mjs`, and the backend's own `npm test` drives it there
(`scripts/desktop-engine.test.ts`, the real `serve` included), with no Chromium
and no display.

## Where the lines are drawn

* This package is **private**, has **no runtime dependencies**, is not a
  workspace of the backend and is not in its published `files`.
* The page is the **less trusted** side: it displays text a language model
  wrote. `contextIsolation` on, `nodeIntegration` off, `sandbox` on, and **no
  preload and no IPC** — the page reaches nothing of Electron's.
* The engine's ready line is refused unless its URL is exactly
  `http://127.0.0.1:<port>`, and the token goes in the URL **fragment**, which no
  request carries.
* Navigation stays on the engine's origin. Any other web page opens in your
  real browser, never beside the token; `file:`, `javascript:` and custom
  schemes are refused; every permission request is denied.
* Closing the window closes the engine's stdin and sends SIGTERM rather than
  killing, because its first cleanup step stops a sandbox. An E2B sandbox left
  running bills until its own 30-minute idle timeout.

## Packaging it

```bash
npm run package:dir      # a runnable directory in release/linux-unpacked — the quickest proof
npm run package:linux    # AppImage + deb
npm run package:mac      # dmg   — stage on a Mac, see "One tree per OS" below
npm run package:win      # nsis  — stage on Windows
```

Each script **stages the engine and the UI first**, and refuses without a UI
(`--ui <dir>` or `LAMPCODE_UI_BUILD`; the release workflow builds it from
`vibe-coder-suite` at the commit pinned in `UI_REF`). `desktop/scripts/stage-engine.mjs` writes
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

### What was measured here, 2026-12-18 (re-checked 2026-12-25)

Since S3 `resources/app.asar` holds `main.mjs`, `engine.mjs` and `package.json`, and
`resources/ui` the web app's desktop build (2.3 MB); `check-packaged.mjs` passed 8 of 8 on a
`package:dir` build here.

`npm run package:dir` in this container: **exit 0**. `release/linux-unpacked` is **440 MB**
(Electron ~275 MB, `resources/engine` 165 MB with 172 installed packages). `resources/app.asar`
held **exactly** the seven files `build.files` then named (three since S3) — no `smoke.mjs`, no `scripts/`, no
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
`--version`, `doctor`, and `serve --ui` with the bundled UI, which is what the window starts. Then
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
