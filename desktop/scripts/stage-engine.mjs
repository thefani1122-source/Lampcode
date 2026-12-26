/**
 * Stages the build engine for packaging: `desktop/engine-runtime/`.
 *
 * WHY THIS EXISTS. `resolveEnginePath` looks for `<resources>/engine/bin.js` in
 * a packaged app, and `dist/bin.js` dynamically imports a HASHED sibling
 * (`./main-XXXXXXXX.js`), so the whole of `dist/` has to travel, not one file.
 * And tsup externalises `dependencies`: the bundle still carries bare imports
 * of `hono`, `drizzle-orm`, `@anthropic-ai/sdk`, `e2b` and the rest, so the
 * engine needs a real `node_modules` beside it or it dies on its first import.
 * Measured 2026-12-18: `npm ci --omit=dev` is **176 packages, 161 MB**.
 *
 * THE TREE IS INSTALLED HERE RATHER THAN COPIED FROM THE ROOT, on purpose. The
 * root's `node_modules` holds devDependencies — tsx, tsup, vitest, the whole
 * test toolchain — and copying it would put several hundred megabytes of build
 * tooling inside a user's application. `npm ci` against the root's own lockfile
 * installs exactly the locked production tree and nothing else.
 *
 * PLATFORM. Only one thing in that tree is platform-specific: esbuild ships a
 * prebuilt binary and npm resolves `@esbuild/<os>-<cpu>` by the machine it runs
 * on. So a tree staged on Linux carries `@esbuild/linux-x64` and a macOS build
 * made from it would ship a Linux binary. Each target OS stages its own tree;
 * `--expect-platform` makes that a refusal rather than a silent mistake.
 *
 * Run from `desktop/`:  node scripts/stage-engine.mjs
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP = dirname(dirname(fileURLToPath(import.meta.url)));
const ROOT = join(DESKTOP, "..");
const STAGE = join(DESKTOP, "engine-runtime");

const args = process.argv.slice(2);
function flag(name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function die(message) {
  process.stderr.write(`stage-engine: ${message}\n`);
  process.exit(1);
}

// 1. The engine must have been built. A stage that silently produces an empty
//    `engine/` directory is worse than a refusal: electron-builder would succeed
//    and the app would fail at the moment a user asks it to build something.
const distBin = join(ROOT, "dist", "bin.js");
if (!existsSync(distBin)) {
  die(
    `there is no ${distBin}. Run \`npm run build\` in ${ROOT} first — ` +
      `packaging without it would produce an app whose engine is missing.`,
  );
}

// 2. The expected platform, when one is named. npm resolves esbuild's prebuilt
//    binary by the machine it runs on, so this is the one thing a cross-platform
//    release can get silently wrong.
// The window's page: the web app's desktop build (vibe-coder-suite,
// VITE_LAMPCODE_SURFACE=desktop). Required, because an app without it opens a
// window that can show nothing but an error. Copied to desktop/ui/, which the
// packager carries to resources/ui and main.mjs finds there.
const uiFrom = flag("--ui") ?? process.env.LAMPCODE_UI_BUILD;
if (uiFrom === undefined || uiFrom.trim() === "") {
  die(
    "no UI was given. Build the web app's desktop version in vibe-coder-suite " +
      "(VITE_LAMPCODE_SURFACE=desktop npx vite build --config vite.desktop.config.ts) and pass " +
      "--ui <its dist/client>, or set LAMPCODE_UI_BUILD.",
  );
}
if (!existsSync(join(uiFrom, "_shell.html"))) {
  die(`${uiFrom} has no _shell.html, so it is not the web app's desktop build. Nothing has been staged.`);
}

const expect = flag("--expect-platform");
if (expect !== undefined && expect !== process.platform) {
  die(
    `--expect-platform says ${expect} and this is ${process.platform}. ` +
      `The staged tree would carry the wrong esbuild binary. Stage on the target OS.`,
  );
}

// 3. A clean stage every time. An incremental one keeps a dependency that has
//    since been removed from the lockfile, which is a tree nobody can reproduce.
rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });

// 4. The root's own manifest and lockfile, so `npm ci` installs the locked
//    production tree exactly. `type: module` has to survive, because every file
//    in dist/ is ESM with a `.js` extension and Node reads that from the nearest
//    package.json — without it the engine dies on `Cannot use import statement
//    outside a module`, which names neither this file nor the cause.
const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
if (manifest.type !== "module") {
  die(`the root package.json is no longer \`"type": "module"\`; dist/*.js would not load as ESM.`);
}
writeFileSync(
  join(STAGE, "package.json"),
  `${JSON.stringify(
    {
      // `lampcode`, not `lampcode-engine`. `readVersion` in src/cli/main.ts walks
      // up for a package.json whose NAME is `lampcode`, deliberately, so that it
      // cannot report a version read off whatever manifest it happened to land
      // on. A staged manifest under any other name makes `lampcode --version`
      // print `unknown` inside the packaged app — measured 2026-12-18, before
      // this line said `lampcode`. The guard is right; the name was wrong.
      name: "lampcode",
      version: manifest.version ?? "0.0.0",
      private: true,
      type: "module",
      // Scripts are dropped deliberately: nothing in a packaged app should be
      // able to run `npm test` or a postinstall hook.
      dependencies: manifest.dependencies ?? {},
    },
    null,
    2,
  )}\n`,
);
cpSync(join(ROOT, "package-lock.json"), join(STAGE, "package-lock.json"));

// 5. Install. `--ignore-scripts` because a packaged app must not carry whatever
//    a dependency's postinstall decided to write, and nothing in the production
//    tree needs one (measured: no `.node` addons, esbuild resolves a prebuilt
//    binary through an optional dependency).
process.stdout.write("stage-engine: installing the production tree…\n");
// `npm` is `npm.cmd` on Windows, and execFile cannot start a .cmd without a
// shell — Node refuses it with EINVAL since the 2024 batch-file fix — so the
// Windows installer could never have been staged. Under `npm run`, npm names
// its own JS entry in `npm_execpath`; running that with this node works the
// same everywhere and needs no shell. Outside `npm run`, fall back to `npm`,
// through a shell only on Windows.
const npmCli = process.env.npm_execpath;
const viaNode = typeof npmCli === "string" && /\.c?js$/.test(npmCli);
execFileSync(
  viaNode ? process.execPath : "npm",
  [...(viaNode ? [npmCli] : []), "ci", "--omit=dev", "--ignore-scripts"],
  { cwd: STAGE, stdio: "inherit", shell: !viaNode && process.platform === "win32" },
);

if (!existsSync(join(STAGE, "node_modules"))) {
  die("npm ci reported success and there is no node_modules. Nothing has been staged.");
}

// 6. The lockfile has done its job; leaving it in the app would invite someone
//    to run an install inside a user's application directory.
rmSync(join(STAGE, "package-lock.json"), { force: true });

const UI = join(DESKTOP, "ui");
rmSync(UI, { recursive: true, force: true });
cpSync(uiFrom, UI, { recursive: true });
process.stdout.write(`stage-engine: UI from ${uiFrom} at ${UI}\n`);

process.stdout.write(`stage-engine: ready at ${STAGE}\n`);
