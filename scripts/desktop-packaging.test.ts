/**
 * THE WINDOW CAN BE PACKAGED, AND WHAT IT PACKAGES IS RIGHT. Run by `npm test`.
 * Costs nothing, needs no Electron, no display and no electron-builder.
 *
 * What a packaged Electron app gets wrong is not what a launch from a checkout
 * shows. From a checkout `resolveEnginePath` finds `../dist/bin.js` and every
 * file sits where the source expects it; packaged, the app is an asar whose
 * contents are whatever `build.files` named, beside a `resources/` directory
 * whose contents are whatever `extraResources` named. A file left out of either
 * list is absent only in the shipped app.
 *
 * Three things were measured on the real package on 2026-12-18 and are pinned
 * here as properties rather than as the literals that happened to be true:
 *
 *  1. `dist/` has to travel WHOLE. `dist/bin.js` dynamically imports a hashed
 *     sibling (`./main-XXXXXXXX.js`), so copying one file produces an app that
 *     starts and then cannot build.
 *  2. The production `node_modules` has to travel too. tsup externalises
 *     `dependencies`, so the bundle still carries bare imports of `hono`,
 *     `drizzle-orm`, `e2b` and the rest. Case 4 derives that from the manifest
 *     and the bundle rather than asserting it from memory.
 *  3. The staged manifest must be named `lampcode`. It was `lampcode-engine`
 *     first, and `lampcode --version` printed `unknown` inside the packaged app,
 *     because `readVersion` walks up for that exact name on purpose.
 *
 * What this suite cannot do is run electron-builder — it needs a ~290 MB
 * Electron download and a 161 MB staged tree. The real packaging run is
 * `npm run package:dir` in `desktop/`, and 2026-12-18's result is in HISTORY.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP = join(ROOT, "desktop");

let failures = 0;
function ok(name: string, value: boolean, detail?: string): void {
  if (value) {
    console.log(`✔ ${name}`);
  } else {
    failures++;
    console.log(`✘ ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}
function skip(name: string, why: string): void {
  console.log(`· ${name} — NOT CHECKED: ${why}`);
}

/**
 * Drops comment lines. LINE BY LINE, because a block-comment regex eats
 * everything between a `/*` inside a string literal and the next `*\/`
 * thousands of lines away (bite 27).
 */
function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

const desktopPkg = JSON.parse(readFileSync(join(DESKTOP, "package.json"), "utf8")) as {
  private?: boolean;
  author?: string;
  scripts: Record<string, string>;
  devDependencies: Record<string, string>;
  build?: {
    appId?: string;
    productName?: string;
    asar?: boolean;
    files?: string[];
    extraResources?: Array<{ from: string; to?: string }>;
    publish?: unknown;
    linux?: { target?: string[] };
    mac?: { target?: string[]; identity?: string | null; hardenedRuntime?: boolean };
    win?: { target?: string[] };
  };
};
const build = desktopPkg.build;

// ---------------------------------------------------------------------------
// 1. The configuration exists at all, and the packager is pinned.
// ---------------------------------------------------------------------------
ok("the desktop package carries an electron-builder configuration", build !== undefined);
ok(
  "electron-builder is a devDependency pinned to an exact version",
  /^\d+\.\d+\.\d+$/.test(desktopPkg.devDependencies["electron-builder"] ?? ""),
  desktopPkg.devDependencies["electron-builder"],
);
ok("the app has an appId", typeof build?.appId === "string" && build.appId.includes("."));
ok(
  "the app has an author, which the deb and AppImage targets require",
  typeof desktopPkg.author === "string" && desktopPkg.author.trim() !== "",
);
// `publish: null` rather than absent: electron-builder's default is to infer a
// publisher from the repository, and a release is a deliberate act.
ok("nothing publishes as a side effect of packaging", build?.publish === null);
ok("the package is still private", desktopPkg.private === true);

// ---------------------------------------------------------------------------
// 2. `files` is an ALLOW-LIST, and it holds everything the window loads.
//
// Derived from the sources rather than compared with a list: a literal list is
// bite 35, and it would pass on the day someone adds a file the window needs.
// ---------------------------------------------------------------------------
const files = build?.files ?? [];
ok("files is an allow-list, not a set of exclusions", files.length > 0 && !files.some((f) => f.startsWith("!")));

const mainSrc = readFileSync(join(DESKTOP, "main.mjs"), "utf8");
// Everything main.mjs imports locally. Since S3 the window has no page of its
// own: what it shows is the web app, which ships as a RESOURCE (below).
const needed = new Set<string>();
for (const m of mainSrc.matchAll(/APP_DIR,\s*"([^"]+)"/g)) needed.add(m[1] as string);
for (const m of mainSrc.matchAll(/from\s+"\.\/([^"]+)"/g)) needed.add(m[1] as string);
ok("the window's own file references were found", needed.has("engine.mjs"), `${[...needed].join(", ")}`);
const missing = [...needed].filter((f) => !files.includes(f));
ok(
  "every file the window loads is in the packaged allow-list",
  missing.length === 0,
  `would be absent from the app: ${missing.join(", ")}`,
);
ok("package.json itself ships, so Electron can read `main`", files.includes("package.json"));

// Things that must NOT ship. The staged tree is 161 MB and the release output
// contains a whole previous build of the app.
for (const unwanted of ["engine-runtime", "release", "smoke.mjs", "scripts", "node_modules"]) {
  ok(
    `the app does not ship ${unwanted}`,
    !files.some((f) => f === unwanted || f.startsWith(`${unwanted}/`)),
  );
}
// With `asar: false` the `files` list still decides what is copied, but the app
// directory becomes browsable; the real reason to pin it is that the smoke and
// the source assertions above all describe an asar-packed app.
ok("the app is packed into an asar", build?.asar === true);

// ---------------------------------------------------------------------------
// 3. extraResources puts the engine exactly where resolveEnginePath looks.
//
// The expected directory is read out of engine.mjs rather than written here, so
// moving one without the other goes red.
// ---------------------------------------------------------------------------
const engineSrc = readFileSync(join(DESKTOP, "engine.mjs"), "utf8");
const candidate = /join\(opts\.resourcesDir,\s*"([^"]+)",\s*"([^"]+)"\)/.exec(engineSrc);
ok("resolveEnginePath's packaged candidate was read from engine.mjs", candidate !== null);
const engineDir = candidate?.[1] ?? "";
const engineEntry = candidate?.[2] ?? "";
const resources = build?.extraResources ?? [];
const distEntry = resources.find((r) => r.to === engineDir && /dist/.test(r.from));
ok(
  `the backend's dist/ is copied to resources/${engineDir}, where resolveEnginePath looks`,
  distEntry !== undefined,
  `extraResources: ${JSON.stringify(resources)}`,
);
// Whole directory, not one file: bin.js imports a hashed sibling.
ok(
  "the whole of dist/ travels, not a single file",
  distEntry !== undefined && !distEntry.from.endsWith(engineEntry),
  distEntry?.from,
);
const modsEntry = resources.find((r) => r.to === `${engineDir}/node_modules`);
ok(
  `the staged production node_modules is copied to resources/${engineDir}/node_modules`,
  modsEntry !== undefined,
);
ok(
  `a package.json is copied to resources/${engineDir}, so dist/*.js loads as ESM`,
  resources.some((r) => r.to === `${engineDir}/package.json`),
);

// ---------------------------------------------------------------------------
// 4. WHY node_modules has to travel — derived, not remembered.
//
// If tsup ever starts bundling dependencies this case stops being the reason,
// and whoever reads it should find that out from the measurement rather than
// from a sentence written in December.
// ---------------------------------------------------------------------------
const distDir = join(ROOT, "dist");
if (!existsSync(join(distDir, "bin.js"))) {
  skip("the bundle still imports its dependencies by bare specifier", "dist/ is absent; CI builds after it tests");
  skip("dist/bin.js imports a hashed sibling, so one file is not enough", "dist/ is absent");
} else {
  const deps = Object.keys(
    (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string> })
      .dependencies ?? {},
  );
  const bundle = readdirSync(distDir)
    .filter((f) => f.endsWith(".js"))
    .map((f) => readFileSync(join(distDir, f), "utf8"))
    .join("\n");
  const external = deps.filter((d) => bundle.includes(`"${d}"`) || bundle.includes(`from"${d}"`));
  ok(
    "the bundle still imports its dependencies by bare specifier, so node_modules must ship",
    external.length > 0,
    `externalised: ${external.slice(0, 5).join(", ")}`,
  );
  const binSrc = readFileSync(join(distDir, "bin.js"), "utf8");
  const sibling = /import\("\.\/([A-Za-z0-9._-]+\.js)"\)/.exec(binSrc);
  ok(
    "dist/bin.js imports a hashed sibling, so one file is not enough",
    sibling !== null && existsSync(join(distDir, sibling[1] as string)),
    sibling?.[1],
  );
}

// ---------------------------------------------------------------------------
// 5. The staging script's two load-bearing refusals and its one name.
// ---------------------------------------------------------------------------
const stageRaw = readFileSync(join(DESKTOP, "scripts", "stage-engine.mjs"), "utf8");
const stage = stripComments(stageRaw);
ok(
  "stripping comments left the staging script roughly intact",
  stage.length > stageRaw.length * 0.3,
  `${stageRaw.length} → ${stage.length}`,
);
// Named `lampcode` because readVersion walks up for that name; under any other
// name the packaged app reports its version as `unknown`.
ok(
  'the staged manifest is named "lampcode", so --version works in the packaged app',
  /name:\s*"lampcode"/.test(stage),
);
ok(
  "and readVersion is still the thing that requires it",
  /pkg\.name === "lampcode"/.test(stripComments(readFileSync(join(ROOT, "src", "cli", "main.ts"), "utf8"))),
);
ok('the staged manifest declares "type": "module"', /type:\s*"module"/.test(stage));
ok(
  "a missing dist/bin.js is a refusal, not an empty engine directory",
  /existsSync\(distBin\)/.test(stage) && /!existsSync\(distBin\)/.test(stage),
);
ok(
  "--expect-platform refuses a mismatch rather than warning",
  /--expect-platform/.test(stage) && /expect !== process\.platform/.test(stage),
);
ok("the install omits devDependencies", /"--omit=dev"/.test(stage));
ok("the install runs no package scripts", /"--ignore-scripts"/.test(stage));
ok(
  "npm ci reporting success with no node_modules is still a refusal",
  /node_modules/.test(stage) && stage.includes("Nothing has been staged"),
);
ok("the lockfile does not stay inside the app", /rmSync\(join\(STAGE, "package-lock\.json"\)/.test(stage));

// ---------------------------------------------------------------------------
// 6. Every packaging script stages FIRST. A packaged app built on a stale or
//    absent engine-runtime is the failure this ordering exists to prevent.
// ---------------------------------------------------------------------------
const packageScripts = Object.entries(desktopPkg.scripts).filter(([name]) => name.startsWith("package:"));
ok("there are packaging scripts", packageScripts.length >= 1, `${packageScripts.length} found`);
for (const [name, body] of packageScripts) {
  const stageAt = body.indexOf("stage:engine");
  const builderAt = body.indexOf("electron-builder");
  ok(
    `${name} stages the engine before it packages`,
    stageAt !== -1 && builderAt !== -1 && stageAt < builderAt,
    body,
  );
}
// The two cross-platform scripts must assert the platform they are for: npm
// resolves esbuild's prebuilt binary by the machine running the install, so a
// tree staged on Linux carries a Linux binary whatever the target says.
for (const [name, platform] of [
  ["package:mac", "darwin"],
  ["package:win", "win32"],
] as const) {
  const body = desktopPkg.scripts[name];
  ok(
    `${name} refuses to stage on the wrong platform`,
    body !== undefined && body.includes(`--expect-platform ${platform}`),
    body,
  );
}

// ---------------------------------------------------------------------------
// 6b. The packager's own dependency tree, pinned where it was patched.
//
// electron-builder 26.18.1 pulls in 13 npm advisories of its own — all in BUILD
// tooling, none of it shipped: `build.files` is an allow-list that excludes
// node_modules, and the engine's own production tree has **0** advisories
// (measured 2026-12-18 on the 176-package staged install). `npm audit fix`
// changes nothing there and the only fix npm offers is a DOWNGRADE to
// electron-builder 24.13.3.
//
// Two overrides take it to 11 moderate, 0 high, 0 critical, and packaging was
// re-run and still works with them. `glob` is deliberately NOT overridden: the
// patched line is 14.x and @electron/asar uses the glob@7 API, so forcing it
// would break the packager to silence an advisory in a tool that never ships.
//
// The lockfile is read, not the declaration — an `overrides` block that npm has
// not applied yet is a statement of intent, not a resolved version.
// ---------------------------------------------------------------------------
const overrides = (desktopPkg as { overrides?: Record<string, string> }).overrides ?? {};
const lock = JSON.parse(readFileSync(join(DESKTOP, "package-lock.json"), "utf8")) as {
  packages: Record<string, { version?: string }>;
};
function lockedVersion(name: string): string | undefined {
  const exact = lock.packages[`node_modules/${name}`];
  return exact?.version;
}
function atLeast(version: string | undefined, floor: readonly number[]): boolean {
  if (version === undefined) return false;
  const parts = version.split(/[-+]/)[0]?.split(".").map((n) => Number.parseInt(n, 10)) ?? [];
  for (let i = 0; i < floor.length; i += 1) {
    const have = Number.isFinite(parts[i] as number) ? (parts[i] as number) : 0;
    if (have !== floor[i]) return have > (floor[i] as number);
  }
  return true;
}
for (const [name, floor] of [
  ["tar", [8, 0, 2]],
  ["minimatch", [11, 0, 8]],
] as const) {
  ok(`${name} is overridden away from the advisory`, typeof overrides[name] === "string", JSON.stringify(overrides));
  ok(
    `and the lockfile really resolves ${name} to ${floor.join(".")} or newer`,
    atLeast(lockedVersion(name), floor),
    `locked: ${lockedVersion(name) ?? "absent"}`,
  );
}
// Not an oversight: see the header of this section.
ok("glob is left alone, because the patched line breaks the packager", overrides["glob"] === undefined);

// ---------------------------------------------------------------------------
// 7. The generated directories are ignored. 161 MB of staged dependencies and a
//    whole packaged app are both easy to commit by accident.
// ---------------------------------------------------------------------------
const ignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
for (const dir of ["desktop/engine-runtime/", "desktop/release/"]) {
  ok(`${dir} is gitignored`, ignore.split("\n").some((l) => l.trim() === dir));
}

// ---------------------------------------------------------------------------
// 8. Each installer is built ON its own platform.
//
//    The engine's tree carries esbuild's PREBUILT BINARY, which npm resolves
//    from the machine running the install — so a macOS app staged on Linux
//    starts and then cannot build anything. `stage-engine.mjs` refuses that via
//    `--expect-platform`, and these cases are the other half: that the workflow
//    actually pairs each target with a runner of its own kind, rather than
//    quietly running all three on ubuntu where two would then REFUSE.
//
//    The Windows and macOS targets had never been built at all until this
//    workflow existed, and an unbuilt target is not a target.
// ---------------------------------------------------------------------------
const releaseWorkflowPath = join(ROOT, ".github/workflows/desktop-release.yml");
ok("there is a workflow that builds the installers", existsSync(releaseWorkflowPath));
if (existsSync(releaseWorkflowPath)) {
  const wf = readFileSync(releaseWorkflowPath, "utf8");

  // Read as PAIRS, from the matrix entries, so a wrong pairing is what fails —
  // not the mere presence of the words "macos-latest" and "package:mac"
  // somewhere in a 150-line file, which a comment would satisfy (bite 27).
  const pairs = [...wf.matchAll(/os:\s*([a-z0-9-]+)\s*\n\s*script:\s*(package:[a-z]+)/g)]
    .map((m) => `${m[1]}=${m[2]}`);
  ok("the matrix declares an os/script pair per installer, Intel Macs included", pairs.length === 4, pairs.join(" "));
  for (const expected of ["ubuntu-latest=package:linux", "macos-latest=package:mac", "macos-15-intel=package:mac", "windows-latest=package:win"]) {
    const [os, script] = expected.split("=");
    ok(`the workflow builds ${script} on ${os}`, pairs.includes(expected), pairs.join(" "));
  }

  // Unsigned is a DECISION here, not an accident, and the flag that records it
  // is also what stops electron-builder failing the macOS job hunting for a
  // keychain identity. If it goes, the workflow's header has to say why.
  ok("signing is explicitly not attempted", wf.includes("CSC_IDENTITY_AUTO_DISCOVERY: false"));

  // An upload that matches nothing must FAIL. Otherwise a packaging change
  // that produces no installer at all reads as a green release run — which is
  // the shape of every "green proved nothing" entry in HISTORY.
  ok("an empty artifact is an error, not a pass", wf.includes("if-no-files-found: error"));

  // Nothing here may publish. The npm name belongs to someone else and the
  // release decision is the owner's, so a workflow that publishes on a button
  // press is a workflow that publishes a mistake.
  ok("the workflow publishes nothing", !/npm publish|action-gh-release|publish: always/.test(wf));
  // Since 2026-12-26 it can make a DRAFT release — only when run by hand with a
  // tag — so the owner presses Publish. Every release call must be a draft, and
  // nothing may turn one public.
  const releaseCalls = wf.split("\n").filter((l) => /\bgh release\b/.test(l) && !l.trim().startsWith("#"));
  ok("a release is only ever a DRAFT", releaseCalls.length >= 1 &&
    wf.includes("--notes-file notes.md --draft") && !/--draft=false|gh release edit|--latest|make_latest/.test(wf), releaseCalls.join(" | "));
  ok("and only on a run by hand that names a tag, after the installers were proved",
    /needs: package\n\s+if: \$\{\{ !cancelled\(\) && github\.event_name == 'workflow_dispatch' && inputs\.release_tag != '' \}\}/.test(wf));
  ok("only that job may write to the repository", (wf.match(/contents: write/g) ?? []).length === 1 && /^permissions:\n  contents: read/m.test(wf));
  ok("a tag that is not desktop-v<version> is refused", /desktop-v\[0-9\]\*\) ;; \*\) echo "release_tag must look like/.test(wf));
  ok("a run that proved nothing makes no release", wf.includes('no installer was produced, so no release is made"; exit 1'));
  ok("the two Mac installers cannot share a file name", (desktopPkg.build as { artifactName?: string }).artifactName === "${productName}-${version}-${os}-${arch}.${ext}");

  // Same hard floor as everywhere else (bite 13): below it the engine cannot
  // boot, so a runner on an older default Node would package an app that dies
  // at start — and the packaging step would not notice.
  ok("the runners are pinned to the Node floor", (wf.match(/node-version: '22\.19\.0'/g) ?? []).length >= 1);
}

// ---------------------------------------------------------------------------
// 9. The workflow can RUN, not just read well (2026-12-22).
//
//    Every case above passed for four days while GitHub rejected the file
//    outright: a job-level `if` read `matrix.key`, and a job's `if` is evaluated
//    before its matrix expands, so `matrix` is not a context there. Each push
//    made a failed run with zero jobs. These are actionlint's rule for that,
//    done by hand over the YAML's indentation, because actionlint is not a
//    dependency here; and the push trigger, because `workflow_dispatch` alone
//    can only start a file that is on the default branch.
// ---------------------------------------------------------------------------
if (existsSync(releaseWorkflowPath)) {
  const wfLines = readFileSync(releaseWorkflowPath, "utf8").split("\n");
  const jobsAt = wfLines.findIndex((l) => /^jobs:\s*$/.test(l));
  ok("the workflow has a jobs: block", jobsAt !== -1);
  // Job-level keys sit at exactly four spaces under `jobs:`; a key's value runs
  // until the next line at four spaces or fewer.
  const jobKeys: Array<{ key: string; text: string }> = [];
  for (let i = jobsAt + 1; i < wfLines.length; i++) {
    const m = /^ {4}([a-z-]+):(.*)$/.exec(wfLines[i] ?? "");
    if (!m) continue;
    let text = m[2] ?? "";
    for (let j = i + 1; j < wfLines.length && !/^ {0,4}\S/.test(wfLines[j] ?? ""); j++) text += `\n${wfLines[j] ?? ""}`;
    jobKeys.push({ key: m[1] ?? "", text });
  }
  ok("the job-level keys were found (so the next two cases are not vacuous)", jobKeys.some((k) => k.key === "runs-on"));
  const badIf = jobKeys.filter((k) => k.key === "if" && /\bmatrix\./.test(k.text.replace(/#.*$/gm, "")));
  ok("no job-level `if` reads `matrix` — GitHub rejects the whole file for that", badIf.length === 0, badIf.map((k) => k.text).join(" | "));
  ok("no job is `continue-on-error`, which turned a failed job into a green run",
    !jobKeys.some((k) => k.key === "continue-on-error"));
  const onBlock = wfLines.slice(wfLines.findIndex((l) => /^on:\s*$/.test(l)), jobsAt).join("\n");
  ok("it runs on push as well as by hand, so a branch can prove its packaging",
    /^ {2}push:/m.test(onBlock) && /^ {2}workflow_dispatch:/m.test(onBlock), onBlock);
  ok("the push trigger includes the workflow's own file", /- '\.github\/workflows\/desktop-release\.yml'/.test(onBlock));
  // A fix to the engine has to reach the machines that found the bug: the
  // npm.cmd fix lived in src/ and, with only desktop/** here, never ran there.
  ok("and the engine and its lockfile, which the installers ship",
    /- 'src\/\*\*'/.test(onBlock) && /- 'package-lock\.json'/.test(onBlock), onBlock);

  // The proof steps, and where they sit: after the upload, so a failing check
  // never hides an installer — and present at all, which is the point.
  const wfText = wfLines.filter((l) => !l.trim().startsWith("#")).join("\n");
  const uploadAt = wfText.indexOf("actions/upload-artifact");
  const steps = ["node scripts/check-packaged.mjs", "node scripts/e2e/cli-e2e.mjs", "npm run smoke"];
  for (const step of steps) {
    const at = wfText.indexOf(step);
    ok(`the workflow runs \`${step}\``, at !== -1);
    ok(`  after the artifact upload`, uploadAt !== -1 && at > uploadAt);
  }
  ok("one end-to-end run goes THROUGH the packaged engine",
    /LAMPCODE_E2E_EXEC: \$\{\{ steps\.packaged\.outputs\.exec \}\}/.test(wfText) &&
      /LAMPCODE_E2E_BIN: \$\{\{ steps\.packaged\.outputs\.bin \}\}/.test(wfText));
}

// ---------------------------------------------------------------------------
// 10. The Windows stage could never have run, and the Mac app would not open.
// ---------------------------------------------------------------------------
// `npm` is `npm.cmd` on Windows; execFile refuses a .cmd without a shell.
ok("the stage runs npm through npm's own JS entry, not a bare `npm` executable",
  /process\.env\.npm_execpath/.test(stage) && /viaNode \? process\.execPath : "npm"/.test(stage));
ok("  and outside `npm run` it falls back to a shell on Windows only",
  /shell: !viaNode && process\.platform === "win32"/.test(stage));
// Unsigned on Apple silicon is "damaged", with no override; ad-hoc is overridable.
ok("the Mac app is ad-hoc signed", desktopPkg.build?.mac?.identity === "-");
ok("  with the hardened runtime off, which ad-hoc signing needs to launch", desktopPkg.build?.mac?.hardenedRuntime === false);

// The packaged-engine check, as functions: where electron-builder leaves each
// platform's unpacked app. Read from a fake release/ folder, not the real one.
{
  const { findUnpacked: find, esbuildPackageFor } = await import("../desktop/scripts/check-packaged.mjs");
  const findUnpacked = (...a: Parameters<typeof find>) => find(...a) as { exec?: string; resources?: string; problem?: string };
  const { mkdtempSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const rel = mkdtempSync(join(tmpdir(), "lampcode-release-"));
  const manifest = { name: "lampcode-desktop", build: { productName: "Lampcode" } };
  ok("no release/ is a problem, not a path", "problem" in findUnpacked(join(rel, "absent"), "linux", manifest));
  mkdirSync(join(rel, "mac-arm64", "Lampcode.app"), { recursive: true });
  mkdirSync(join(rel, "win-unpacked"), { recursive: true });
  mkdirSync(join(rel, "linux-unpacked"), { recursive: true });
  const mac = findUnpacked(rel, "darwin", manifest);
  ok("macOS: the executable inside the .app, whatever the cpu folder is called",
    mac.exec === join(rel, "mac-arm64", "Lampcode.app", "Contents", "MacOS", "Lampcode") &&
      mac.resources === join(rel, "mac-arm64", "Lampcode.app", "Contents", "Resources"), JSON.stringify(mac));
  const win = findUnpacked(rel, "win32", manifest);
  ok("Windows: Lampcode.exe in win-unpacked", win.exec === join(rel, "win-unpacked", "Lampcode.exe"), JSON.stringify(win));
  const lin = findUnpacked(rel, "linux", manifest);
  ok("Linux: named after the PACKAGE, not the product", lin.exec === join(rel, "linux-unpacked", "lampcode-desktop"), JSON.stringify(lin));
  ok("the esbuild package is named the way npm installs it", esbuildPackageFor("win32", "x64") === "@esbuild/win32-x64");
  const checkSrc = stripComments(readFileSync(join(DESKTOP, "scripts", "check-packaged.mjs"), "utf8"));
  ok("the check starts the engine with the app's own Electron acting as node",
    /ELECTRON_RUN_AS_NODE: "1"/.test(checkSrc) && /spawnSync\(exec, \[bin, \.\.\.args\]/.test(checkSrc));
  ok("and starts what the window starts — serve, with the bundled UI — and fetches its page",
    /\[bin, "serve", "--dir", project, "--ui", ui\]/.test(checkSrc) && /line\?\.lampcode !== "serve"/.test(checkSrc) && /fetch\(`\$\{line\.url\}\/`\)/.test(checkSrc));
  const wfSrc = readFileSync(join(ROOT, ".github", "workflows", "desktop-release.yml"), "utf8");
  ok("the workflow builds the web app's desktop version, from a PINNED commit",
    /UI_REF: [0-9a-f]{40}\n/.test(wfSrc) && /VITE_LAMPCODE_SURFACE: desktop/.test(wfSrc) && /vite\.desktop\.config\.ts/.test(wfSrc));
  ok("and hands it to the stage, which refuses to package without one",
    /LAMPCODE_UI_BUILD: \$\{\{ github\.workspace \}\}\/ui-src\/dist\/client/.test(wfSrc) &&
      /no UI was given/.test(readFileSync(join(DESKTOP, "scripts", "stage-engine.mjs"), "utf8")));
}

// The end-to-end run, portable: a HOME-only environment points ~/.lampcode at
// a Windows runner's real profile, because Node reads USERPROFILE there.
{
  const e2e = stripComments(readFileSync(join(ROOT, "scripts", "e2e", "cli-e2e.mjs"), "utf8"));
  ok("the e2e sets USERPROFILE beside HOME on Windows", /WINDOWS \? \{ HOME: dir, USERPROFILE: dir \}/.test(e2e));
  ok("  for every temp home it uses", (e2e.match(/\.\.\.homeVars\(/g) ?? []).length >= 3);
  ok("the e2e can drive a packaged engine", /process\.env\.LAMPCODE_E2E_EXEC/.test(e2e) && /spawn\(EXEC, \[BIN/.test(e2e));
}

// ---------------------------------------------------------------------------
// 11. Found by the first real run (2026-12-22): what only another OS shows.
// ---------------------------------------------------------------------------
// The root lockfile held rollup's Linux binaries and none of the other 23 —
// npm's optional-dependency bug (npm/cli#4828) when a lock is rewritten on one
// platform. `npm ci` on Windows then installed no rollup binary at all, and
// `npm run build` died on "Cannot find module @rollup/rollup-win32-x64-msvc".
// Nothing on Linux can see this, so it is checked from the lock itself: every
// optional dependency a locked package declares must be locked too.
for (const lockPath of ["package-lock.json", "desktop/package-lock.json"]) {
  const packages = (JSON.parse(readFileSync(join(ROOT, lockPath), "utf8")) as { packages: Record<string, { optionalDependencies?: Record<string, string> }> }).packages;
  const resolves = (from: string, dep: string): boolean => {
    let base = from;
    for (;;) {
      if (packages[`${base ? `${base}/` : ""}node_modules/${dep}`]) return true;
      if (base === "") return false;
      const i = base.lastIndexOf("/node_modules/");
      base = i < 0 ? "" : base.slice(0, i);
    }
  };
  const missing: string[] = [];
  let declared = 0;
  for (const [key, entry] of Object.entries(packages)) {
    if (key === "") continue;
    for (const dep of Object.keys(entry.optionalDependencies ?? {})) {
      declared += 1;
      if (!resolves(key, dep)) missing.push(`${dep} (for ${key})`);
    }
  }
  ok(`${lockPath}: the optional dependencies were found (so the next case is not vacuous)`, declared > 0, String(declared));
  ok(`${lockPath}: every optional platform package is locked, for every OS`, missing.length === 0,
    `${missing.length} missing: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " …" : ""}`);
}

// electron-builder refuses to make a .deb without a homepage and a maintainer
// (the author has no email, and none is invented here).
ok("the desktop package names a homepage — the .deb target refuses to build without one",
  typeof (desktopPkg as { homepage?: unknown }).homepage === "string");
ok("and a Linux maintainer, since the author carries no email",
  typeof (desktopPkg.build?.linux as { maintainer?: unknown } | undefined)?.maintainer === "string");

if (failures > 0) {
  console.log(`\n${failures} desktop-packaging checks FAILED`);
  process.exit(1);
}
console.log("\nAll desktop-packaging checks passed.");
