/**
 * Packs the TERMINAL installer's archive: `release/lampcode-cli-<os>-<arch>`
 * as `.tar.gz` (macOS, Linux) or `.zip` (Windows), with a `.sha256` beside it.
 *
 * It holds the same engine the window ships — `../dist` plus the production
 * `node_modules` that `stage-engine.mjs` installed into `engine-runtime/` —
 * and the Node that is running this script, so a person needs nothing
 * installed first. `install/install.sh` and `install/install.ps1` download it.
 *
 *   lampcode-cli-<os>-<arch>/
 *     node/node            (node.exe on Windows)
 *     lib/bin.js …         the engine, with package.json named "lampcode"
 *     bin/lampcode         a launcher (lampcode.cmd on Windows)
 *
 * The Node must meet the engine's floor (bite 13 in CLAUDE.md), so a runner
 * below it is a refusal, not an archive that cannot boot. Run it after
 * `npm run package:*` (which stages the engine). `--check` then unpacks the
 * archive somewhere else and asks the launcher for `--version`; with
 * GITHUB_OUTPUT set it writes `exec=` and `bin=` for the end-to-end run.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The engine's floor; the same three numbers as `bin.ts`'s inlined check. */
export const NODE_FLOOR = [22, 19, 0];

/** `lampcode-cli-<os>-<arch>` — the name the installers ask for. */
export function cliArchiveBase(platform, arch) {
  const os = platform === "darwin" ? "mac" : platform === "win32" ? "win" : platform === "linux" ? "linux" : null;
  if (os === null) throw new Error(`pack-cli: no terminal installer is made for ${platform}`);
  if (arch !== "x64" && arch !== "arm64") throw new Error(`pack-cli: no terminal installer is made for ${arch}`);
  return `lampcode-cli-${os}-${arch}`;
}

export function cliArchiveFile(platform, arch) {
  return `${cliArchiveBase(platform, arch)}${platform === "win32" ? ".zip" : ".tar.gz"}`;
}

/** True when `version` ("v22.19.0") is at or above the floor, compared as numbers. */
export function meetsFloor(version) {
  const parts = String(version).replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const have = parts[i] ?? 0;
    if (!Number.isFinite(have)) return false;
    if (have !== NODE_FLOOR[i]) return have > NODE_FLOOR[i];
  }
  return true;
}

export const POSIX_LAUNCHER = `#!/bin/sh
# Lampcode, run on the Node that came with it.
d=$(cd "$(dirname "$0")/.." && pwd)
exec "$d/node/node" "$d/lib/bin.js" "$@"
`;

export const WINDOWS_LAUNCHER = `@echo off\r\n"%~dp0..\\node\\node.exe" "%~dp0..\\lib\\bin.js" %*\r\n`;

/** A tar that understands `-a` (auto-compress by suffix) on Windows is bsdtar, not Git's GNU tar. */
function tarCommand(platform) {
  if (platform !== "win32") return "tar";
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  return existsSync(system) ? system : "tar";
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.error || r.status !== 0) {
    throw new Error(`pack-cli: ${cmd} ${args.join(" ")} failed: ${r.error?.message ?? r.stderr?.trim() ?? `exit ${r.status}`}`);
  }
  return r.stdout;
}

export function sha256Of(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function pack({ desktopDir, platform, arch, nodeExec }) {
  const dist = resolve(desktopDir, "..", "dist");
  const runtime = join(desktopDir, "engine-runtime");
  if (!existsSync(join(dist, "bin.js"))) throw new Error(`pack-cli: ${dist}/bin.js is missing — run npm run build at the repository root first.`);
  if (!existsSync(join(runtime, "node_modules")) || !existsSync(join(runtime, "package.json"))) {
    throw new Error(`pack-cli: ${runtime} is not staged — run npm run package:* (or stage:engine) first.`);
  }
  const manifest = JSON.parse(readFileSync(join(runtime, "package.json"), "utf8"));
  if (manifest.name !== "lampcode") throw new Error(`pack-cli: the staged manifest is named ${manifest.name}; --version would read "unknown".`);
  if (!meetsFloor(process.version)) {
    throw new Error(`pack-cli: this Node is ${process.version}, below the engine's floor ${NODE_FLOOR.join(".")}; the archive would not boot.`);
  }

  const base = cliArchiveBase(platform, arch);
  const out = join(desktopDir, "release");
  const work = join(out, "cli-stage");
  const root = join(work, base);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(root, "node"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  cpSync(dist, join(root, "lib"), { recursive: true });
  cpSync(join(runtime, "node_modules"), join(root, "lib", "node_modules"), { recursive: true });
  copyFileSync(join(runtime, "package.json"), join(root, "lib", "package.json"));
  if (platform === "win32") {
    copyFileSync(nodeExec, join(root, "node", "node.exe"));
    writeFileSync(join(root, "bin", "lampcode.cmd"), WINDOWS_LAUNCHER);
  } else {
    copyFileSync(nodeExec, join(root, "node", "node"));
    chmodSync(join(root, "node", "node"), 0o755);
    writeFileSync(join(root, "bin", "lampcode"), POSIX_LAUNCHER, { mode: 0o755 });
  }

  const file = join(out, cliArchiveFile(platform, arch));
  rmSync(file, { force: true });
  if (platform === "win32") run(tarCommand(platform), ["-a", "-c", "-f", file, "-C", work, base]);
  else run("tar", ["-czf", file, "-C", work, base]);
  writeFileSync(`${file}.sha256`, `${sha256Of(file)}  ${cliArchiveFile(platform, arch)}\n`);
  rmSync(work, { recursive: true, force: true });
  return file;
}

function check({ file, platform, arch }) {
  const into = mkdtempSync(join(tmpdir(), "lampcode-cli-check-"));
  const want = readFileSync(`${file}.sha256`, "utf8").split(/\s+/)[0];
  if (want !== sha256Of(file)) throw new Error("pack-cli --check: the archive does not match its .sha256");
  run(tarCommand(platform), ["-xf", file, "-C", into]);
  const root = join(into, cliArchiveBase(platform, arch));
  const exec = join(root, "node", platform === "win32" ? "node.exe" : "node");
  const bin = join(root, "lib", "bin.js");
  const launcher = join(root, "bin", platform === "win32" ? "lampcode.cmd" : "lampcode");
  const r = platform === "win32"
    ? spawnSync("cmd.exe", ["/d", "/c", launcher, "--version"], { encoding: "utf8" })
    : spawnSync(launcher, ["--version"], { encoding: "utf8" });
  const version = (r.stdout ?? "").trim();
  if (r.status !== 0 || !/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error(`pack-cli --check: the unpacked launcher answered "${version}" (exit ${r.status}) ${r.stderr ?? ""}`);
  }
  console.log(`✔ the unpacked archive's launcher answers ${version}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `exec=${exec}\nbin=${bin}\n`);
  return { exec, bin, version };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const file = pack({ desktopDir, platform: process.platform, arch: process.arch, nodeExec: process.execPath });
    console.log(`✔ packed ${file}`);
    if (process.argv.includes("--check")) check({ file, platform: process.platform, arch: process.arch });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
