/**
 * Runs the engine INSIDE a packaged app, on the machine that packaged it.
 *
 * WHY THIS EXISTS. A green electron-builder run has proved nothing twice in
 * this project: the first package printed `lampcode --version` as `unknown`,
 * and a staged tree carrying another platform's esbuild binary would package
 * cleanly and then fail on the first build. The only thing that proves an
 * installer's engine works is running THAT engine, from THAT app's resources,
 * with THAT app's own Electron acting as node — which is exactly how the
 * window starts it (`ELECTRON_RUN_AS_NODE`, see engine.mjs).
 *
 * Four checks, each one a different way a package has been or could be broken:
 *   1. the engine and its node_modules are in the resources, and the esbuild
 *      binary in them is for THIS os and cpu;
 *   2. `--version` answers the root package's version, not `unknown`;
 *   3. `doctor` runs its chain to the end on this platform;
 *   4. `serve --ui` — what the window starts — prints its ready line and serves
 *      the bundled web app's page.
 *
 * Nothing here talks to a model: the settings are nonsense on purpose, so a
 * check that reached one would fail rather than spend.
 *
 * Run from `desktop/` after `npm run package:*`:  node scripts/check-packaged.mjs
 * With GITHUB_OUTPUT set it also writes `exec=` and `bin=`, so a later step
 * can drive the terminal end-to-end run through the packaged engine.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP = dirname(dirname(fileURLToPath(import.meta.url)));
const ROOT = join(DESKTOP, "..");
const RELEASE = join(DESKTOP, "release");

let failures = 0;
const ok = (name, cond, detail) => {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${String(detail).split("\n").join("\n    ")}` : ""}`);
  }
};

/**
 * The unpacked app electron-builder leaves beside the installer. Named per
 * platform by electron-builder itself; found by looking rather than assumed,
 * because the macOS folder's name carries the cpu (`mac-arm64`, or `mac`).
 *
 * @returns {{ exec: string, resources: string } | { problem: string }}
 */
export function findUnpacked(release, platform, manifest) {
  if (!existsSync(release)) return { problem: `there is no ${release}; package first.` };
  const dirs = readdirSync(release, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  if (platform === "darwin") {
    for (const d of dirs.filter((n) => n.startsWith("mac"))) {
      const app = join(release, d, `${manifest.build.productName}.app`);
      if (existsSync(app)) {
        return { exec: join(app, "Contents", "MacOS", manifest.build.productName), resources: join(app, "Contents", "Resources") };
      }
    }
    return { problem: `no ${manifest.build.productName}.app under ${release}/mac*; found: ${dirs.join(", ") || "nothing"}` };
  }
  if (platform === "win32") {
    const dir = join(release, "win-unpacked");
    return existsSync(dir)
      ? { exec: join(dir, `${manifest.build.productName}.exe`), resources: join(dir, "resources") }
      : { problem: `no ${dir}; found: ${dirs.join(", ") || "nothing"}` };
  }
  const dir = join(release, "linux-unpacked");
  // On Linux electron-builder names the binary after the package, not the product.
  return existsSync(dir)
    ? { exec: join(dir, manifest.build.linux?.executableName ?? manifest.name), resources: join(dir, "resources") }
    : { problem: `no ${dir}; found: ${dirs.join(", ") || "nothing"}` };
}

/** The esbuild package npm installs for this machine — the one platform-specific thing in the engine's tree. */
export function esbuildPackageFor(platform, arch) {
  return `@esbuild/${platform}-${arch}`;
}

// Only when run, not when the suite imports the two functions above.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const manifest = JSON.parse(readFileSync(join(DESKTOP, "package.json"), "utf8"));
  const rootVersion = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  const found = findUnpacked(RELEASE, process.platform, manifest);
  if ("problem" in found) {
    console.log(`✘ the unpacked app was found\n    ${found.problem}`);
    process.exit(1);
  }
  const { exec, resources } = found;
  const bin = join(resources, "engine", "bin.js");
  console.log(`app ${exec}\nengine ${bin}\n`);

  ok("the app's executable exists", existsSync(exec), exec);
  ok("the engine is in the app's resources", existsSync(bin), bin);
  ok("so is the engine's node_modules", existsSync(join(resources, "engine", "node_modules")));
  const esbuildPkg = esbuildPackageFor(process.platform, process.arch);
  const esbuildDir = join(resources, "engine", "node_modules", ...esbuildPkg.split("/"));
  const others = existsSync(join(resources, "engine", "node_modules", "@esbuild"))
    ? readdirSync(join(resources, "engine", "node_modules", "@esbuild"))
    : [];
  ok(`its esbuild binary is for this machine (${esbuildPkg})`, existsSync(esbuildDir), `found: ${others.join(", ") || "none"}`);

  const home = mkdtempSync(join(tmpdir(), "lampcode-pkg-home-"));
  const project = mkdtempSync(join(tmpdir(), "lampcode-pkg-project-"));
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    HOME: home,
    USERPROFILE: home,
    LLM_PROVIDER_MODE: "openai",
    LLM_ENDPOINT_URL: "http://127.0.0.1:9/nonsense",
    LLM_API_KEY: "not-a-key",
    LLM_MODEL_NAME: "not-a-model",
  };
  const engine = (args, timeout = 120_000) =>
    spawnSync(exec, [bin, ...args], { env, encoding: "utf8", timeout, cwd: project });

  const version = engine(["--version"]);
  ok(
    `--version answers ${rootVersion}, through the app's own Electron`,
    version.status === 0 && version.stdout.trim().endsWith(rootVersion),
    `exit ${version.status} ${version.error ?? ""}\n${version.stdout}${version.stderr}`,
  );

  const doctor = engine(["doctor", "--dir", project]);
  const doctorText = `${doctor.stdout}${doctor.stderr}`;
  ok(
    "doctor runs its whole chain on this platform and finds nothing that blocks a build",
    doctor.status === 0,
    `exit ${doctor.status} ${doctor.error ?? ""}\n${doctorText.slice(-3000)}`,
  );

  // What the window starts: `serve --ui` with the UI bundled in this app. Its
  // first stdout line is the ready line; the page it serves must answer.
  const ui = join(resources, "ui");
  ok("the window's UI is in the app's resources", existsSync(join(ui, "_shell.html")), ui);
  const ready = await new Promise((resolveReady) => {
    const child = spawn(exec, [bin, "serve", "--dir", project, "--ui", ui], { env, stdio: ["pipe", "pipe", "pipe"], cwd: project });
    let out = "";
    let err = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      setTimeout(() => child.kill(), 3_000).unref();
      resolveReady(result);
    };
    const timer = setTimeout(() => finish({ ok: false, detail: `no ready line in 90 s\n${out}${err}` }), 90_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      out += d;
      const cut = out.indexOf("\n");
      if (cut === -1) return;
      let line;
      try {
        line = JSON.parse(out.slice(0, cut));
      } catch {
        return finish({ ok: false, detail: `the first line was not JSON: ${out.slice(0, cut)}` });
      }
      if (line?.lampcode !== "serve" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(String(line.url))) {
        return finish({ ok: false, detail: `not a serve ready line: ${out.slice(0, cut)}` });
      }
      fetch(`${line.url}/`)
        .then(async (r) => {
          const html = await r.text();
          finish({ ok: r.status === 200 && /<html/i.test(html), detail: `GET / → ${r.status}, ${html.length} bytes` });
        })
        .catch((e) => finish({ ok: false, detail: `GET / failed: ${e}` }));
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => finish({ ok: false, detail: String(e) }));
    child.on("exit", (code) => finish({ ok: false, detail: `serve exited ${code} before ready\n${out}${err}` }));
  });
  ok("`serve --ui`, which the window starts, is ready and serves the web app's page", ready.ok, ready.detail);

  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `exec=${exec}\nbin=${bin}\n`);

  console.log(failures === 0 ? "\nThe packaged engine works on this machine." : `\n${failures} packaged-engine check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}
