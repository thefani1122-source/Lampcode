/**
 * The TERMINAL installer: `install/install.sh` (macOS, Linux), `install/
 * install.ps1` (Windows) and the archive they download, which
 * `desktop/scripts/pack-cli.mjs` makes. Free, no network: the shell installer
 * is run for real against small fake archives in a temp HOME, through its
 * LAMPCODE_ARCHIVE_DIR door. The REAL archive — the whole engine plus Node —
 * is packed, installed and driven through the terminal end-to-end run on each
 * platform by `.github/workflows/desktop-release.yml`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  NODE_FLOOR, POSIX_LAUNCHER, WINDOWS_LAUNCHER, cliArchiveBase, cliArchiveFile, meetsFloor, sha256Of,
} from "../desktop/scripts/pack-cli.mjs";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const INSTALL_SH = resolve("install/install.sh");
const INSTALL_PS1 = resolve("install/install.ps1");

// ── 1. names and the Node floor ──────────────────────────────────────────────
ok("archive names are what the installers ask for",
  cliArchiveFile("linux", "x64") === "lampcode-cli-linux-x64.tar.gz" &&
    cliArchiveFile("darwin", "arm64") === "lampcode-cli-mac-arm64.tar.gz" &&
    cliArchiveFile("darwin", "x64") === "lampcode-cli-mac-x64.tar.gz" &&
    cliArchiveFile("win32", "x64") === "lampcode-cli-win-x64.zip");
let threw = 0;
for (const [p, a] of [["freebsd", "x64"], ["linux", "ia32"]] as const) {
  try { cliArchiveBase(p, a); } catch { threw++; }
}
ok("a platform with no build is refused rather than named", threw === 2);
ok("the floor is the engine's floor", NODE_FLOOR.join(".") === "22.19.0" &&
  readFileSync("src/cli/bin.ts", "utf8").includes("[22, 19, 0]"));
ok("versions are compared as numbers, not strings",
  meetsFloor("v22.19.0") && meetsFloor("v22.20.1") && meetsFloor("v24.1.0") &&
    !meetsFloor("v22.9.0") && !meetsFloor("v22.18.9") && !meetsFloor("v20.19.0") && !meetsFloor("garbage"));
ok("the Windows launcher runs the bundled node on the bundled engine",
  WINDOWS_LAUNCHER.includes('"%~dp0..\\node\\node.exe" "%~dp0..\\lib\\bin.js" %*'));

// ── 2. the shell installer, for real ─────────────────────────────────────────
const posix = process.platform === "linux" || process.platform === "darwin";
if (!posix) {
  console.log("· install.sh — NOT CHECKED: this machine is not macOS or Linux");
} else {
  const work = mkdtempSync(join(tmpdir(), "lampcode-installer-"));
  const base = cliArchiveBase(process.platform, process.arch === "arm64" ? "arm64" : "x64");
  const file = `${base}.tar.gz`;

  // A fake build: a "node" that prints what it was asked to run.
  function fakeArchive(dir: string, opts: { marker: string; broken?: boolean }): void {
    const tree = join(dir, "tree");
    rmSync(tree, { recursive: true, force: true });
    mkdirSync(join(tree, base, "node"), { recursive: true });
    mkdirSync(join(tree, base, "lib"), { recursive: true });
    mkdirSync(join(tree, base, "bin"), { recursive: true });
    writeFileSync(join(tree, base, "node", "node"), `#!/bin/sh\necho "fake-node ${opts.marker} $*"\n`);
    chmodSync(join(tree, base, "node", "node"), 0o755);
    if (!opts.broken) writeFileSync(join(tree, base, "lib", "bin.js"), "// engine\n");
    writeFileSync(join(tree, base, "lib", `${opts.marker}.txt`), opts.marker);
    writeFileSync(join(tree, base, "bin", "lampcode"), POSIX_LAUNCHER, { mode: 0o755 });
    const r = spawnSync("tar", ["-czf", join(dir, file), "-C", tree, base]);
    if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`);
    writeFileSync(join(dir, `${file}.sha256`), `${sha256Of(join(dir, file))}  ${file}\n`);
  }

  const home = join(work, "home");
  mkdirSync(home, { recursive: true });
  const dest = join(home, "it's my apps", "lampcode cli");
  const binDir = join(home, ".local", "bin");
  function install(archives: string, extra: Record<string, string> = {}) {
    const r = spawnSync("sh", [INSTALL_SH], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: home, LAMPCODE_ARCHIVE_DIR: archives, LAMPCODE_INSTALL_DIR: dest, ...extra },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  }

  const v1 = join(work, "v1");
  mkdirSync(v1);
  fakeArchive(v1, { marker: "one" });
  const first = install(v1);
  ok("it installs from a checked archive and says where", first.code === 0 && first.out.includes(`installed: ${binDir}/lampcode`), first.out);
  const command = join(binDir, "lampcode");
  const ran = spawnSync(command, ["--version", "two words"], { encoding: "utf8" });
  ok("the command runs the bundled node on the bundled engine, from a path with a space and a quote",
    ran.status === 0 && ran.stdout.trim() === `fake-node one ${dest}/lib/bin.js --version two words`, `${ran.stdout}${ran.stderr}`);
  ok("it says when its folder is not on PATH, and the line to add", /is not on your PATH/.test(first.out) && first.out.includes(`export PATH="${binDir}:$PATH"`));
  const unpackedLauncher = spawnSync(join(dest, "bin", "lampcode"), ["x"], { encoding: "utf8" });
  ok("the archive's own launcher works where it was unpacked", unpackedLauncher.stdout.trim() === `fake-node one ${dest}/lib/bin.js x`, unpackedLauncher.stdout);

  const bad = join(work, "bad");
  mkdirSync(bad);
  fakeArchive(bad, { marker: "evil" });
  writeFileSync(join(bad, `${file}.sha256`), `${"0".repeat(64)}  ${file}\n`);
  const badRun = install(bad);
  ok("a download that does not match its checksum installs NOTHING",
    badRun.code === 1 && /does not match its checksum, so nothing was installed/.test(badRun.out) &&
      existsSync(join(dest, "lib", "one.txt")) && !existsSync(join(dest, "lib", "evil.txt")), badRun.out);

  const noSum = join(work, "nosum");
  mkdirSync(noSum);
  fakeArchive(noSum, { marker: "unsummed" });
  rmSync(join(noSum, `${file}.sha256`));
  const noSumRun = install(noSum);
  ok("no checksum to compare against is a refusal, not a pass", noSumRun.code === 1 && existsSync(join(dest, "lib", "one.txt")), noSumRun.out);

  const broken = join(work, "broken");
  mkdirSync(broken);
  fakeArchive(broken, { marker: "broken", broken: true });
  const brokenRun = install(broken);
  ok("an archive that is not a Lampcode build is refused and the old one kept",
    brokenRun.code === 1 && /not a Lampcode build/.test(brokenRun.out) && existsSync(join(dest, "lib", "one.txt")), brokenRun.out);

  const v2 = join(work, "v2");
  mkdirSync(v2);
  fakeArchive(v2, { marker: "two" });
  const second = install(v2, { PATH: `${binDir}:/usr/bin:/bin` });
  ok("installing again replaces the old program whole", second.code === 0 && existsSync(join(dest, "lib", "two.txt")) && !existsSync(join(dest, "lib", "one.txt")), second.out);
  ok("…and says nothing about PATH when the folder is already on it", !/not on your PATH|comes first/.test(second.out), second.out);

  const other = join(work, "other-bin");
  mkdirSync(other);
  writeFileSync(join(other, "lampcode"), "#!/bin/sh\necho someone-else\n", { mode: 0o755 });
  const shadowed = install(v2, { PATH: `${other}:${binDir}:/usr/bin:/bin` });
  ok("a different `lampcode` earlier on PATH (npm's is someone else's product) is named",
    shadowed.code === 0 && shadowed.out.includes(`Another program named lampcode comes first on your PATH: ${other}/lampcode`), shadowed.out);

  const windowsShell = spawnSync("sh", [INSTALL_SH], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home, LAMPCODE_ARCHIVE_DIR: v1 } });
  ok("the shell installer never writes outside the two folders it names",
    !existsSync(join(home, ".bashrc")) && !existsSync(join(home, ".zshrc")) && !existsSync(join(home, ".profile")) && windowsShell.status === 0, `${windowsShell.stdout}${windowsShell.stderr}`);
  rmSync(work, { recursive: true, force: true });
}

// ── 3. the PowerShell installer (read, since no Windows runs here) ───────────
// It runs for real on windows-latest in the release workflow.
{
  const ps = readFileSync(INSTALL_PS1, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  ok("it compares the download against its .sha256 and refuses a mismatch",
    /Get-FileHash -Algorithm SHA256/.test(ps) && /\$want -ne \$have\) \{ Fail 'the download does not match its checksum, so nothing was installed\.'/.test(ps));
  ok("it changes only the USER's PATH, never the machine's", /SetEnvironmentVariable\('Path', .*'User'\)/.test(ps) && !/'Machine'/.test(ps));
  ok("it replaces the old program only after the new one is unpacked", ps.indexOf("Expand-Archive") > -1 && ps.indexOf("Expand-Archive") < ps.indexOf("Remove-Item -Recurse -Force $dest"));
  ok("both installers read the same release", ps.includes("releases/latest/download") && readFileSync(INSTALL_SH, "utf8").includes("releases/latest/download"));
}

// ── 4. the release workflow packs, proves and ships it ───────────────────────
{
  const wf = readFileSync(".github/workflows/desktop-release.yml", "utf8");
  ok("each platform packs the terminal archive and unpacks it to check it", /node scripts\/pack-cli\.mjs --check/.test(wf));
  ok("each platform installs it with its own installer and runs the terminal end-to-end through that copy",
    /sh install\/install\.sh/.test(wf) && /install\/install\.ps1/.test(wf) && /Terminal end-to-end, through the installed terminal app/.test(wf));
  ok("the archives travel in the platform's artifact", /desktop\/release\/lampcode-cli-\*/.test(wf));
  ok("a release carries the archives and both installers", /installers\/lampcode-cli-\*/.test(wf) && /install\/install\.sh install\/install\.ps1/.test(wf));
}

console.log(failures === 0 ? "\nAll cli-installer cases passed" : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
