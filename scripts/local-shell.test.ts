/**
 * Which shell the local agent's commands run in, per platform, and the other
 * cross-platform fixes of 2026-12-22.
 *
 *   1. Linux/macOS: bash -lc. Windows: Git Bash, found where Git for Windows
 *      puts it or derived from git on PATH — NEVER WSL's System32 bash — and a
 *      refusal naming the remedy when there is none;
 *   2. a tree is stopped with process groups on POSIX and `taskkill /T /F` on
 *      Windows;
 *   3. the driver, `doctor` and the build preflight all go through that one
 *      decision, and a build is refused before any money is spent;
 *   4. the model is told which machine it is on;
 *   5. glob and grep never return the undo journal's copies of the user's files.
 *
 * Nothing here has run on a real Windows machine; every Windows branch is
 * driven through the pure functions with a doctored environment.
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sh = await import("../src/preview/local-shell.js");
const { machineLine, localTaskDescription } = await import("../src/build/run-local-agent.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}
function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join("\n");
}
const only = (...paths: string[]) => (p: string): boolean => paths.includes(p);

// ── 1. the shell ──────────────────────────────────────────────────────────
{
  const linux = sh.resolveLocalShell({ platform: "linux", env: {} });
  ok("Linux runs bash -lc", linux.ok && linux.file === "bash" && linux.argsFor("x").join(" ") === "-lc x");
  const mac = sh.resolveLocalShell({ platform: "darwin", env: {} });
  ok("macOS runs bash -lc", mac.ok && mac.file === "bash");

  const std = "C:\\Program Files\\Git\\bin\\bash.exe";
  const win = sh.resolveLocalShell({ platform: "win32", env: { ProgramFiles: "C:\\Program Files" }, exists: only(std) });
  ok("Windows finds Git Bash where Git for Windows installs it", win.ok && win.file === std, JSON.stringify(win));
  ok("and runs it with -lc", win.ok && win.argsFor("npm test").join(" ") === "-lc npm test");
  ok("and names it", win.ok && /Git Bash/.test(win.label));

  const derived = "D:\\tools\\Git\\bin\\bash.exe";
  const fromPath = sh.resolveLocalShell({
    platform: "win32",
    env: {},
    pathDirs: ["C:\\Windows\\System32", "D:\\tools\\Git\\cmd"],
    exists: only(derived, "C:\\Windows\\System32\\bash.exe"),
  });
  ok("Git Bash is derived from git on PATH", fromPath.ok && fromPath.file === derived, JSON.stringify(fromPath));

  const wslOnly = sh.resolveLocalShell({
    platform: "win32",
    env: {},
    pathDirs: ["C:\\Windows\\System32", "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps"],
    exists: (p) => /bash\.exe$/i.test(p) && /System32|WindowsApps/i.test(p),
  });
  ok("WSL's bash is never chosen, even when it is the only bash", !wslOnly.ok, JSON.stringify(wslOnly));
  ok("no candidate is a System32 or WindowsApps path",
    sh.gitBashCandidates({}, ["C:\\Windows\\System32", "C:\\Windows\\System32\\bin", "C:\\x\\WindowsApps\\bin"]).every((p) => !/System32|WindowsApps/i.test(p)),
    JSON.stringify(sh.gitBashCandidates({}, ["C:\\Windows\\System32", "C:\\Windows\\System32\\bin"])));

  const none = sh.resolveLocalShell({ platform: "win32", env: { ProgramFiles: "C:\\Program Files" }, exists: () => false });
  ok("no Git Bash is a refusal, not a degraded shell", !none.ok);
  ok("which names the remedy and the override", !none.ok && /Git for Windows/.test(none.reason) && none.reason.includes(sh.GIT_BASH_ENV));

  const custom = "E:\\portable\\bash.exe";
  const over = sh.resolveLocalShell({ platform: "win32", env: { [sh.GIT_BASH_ENV]: custom }, exists: only(custom) });
  ok("the override is honoured", over.ok && over.file === custom);
  const gone = sh.resolveLocalShell({ platform: "win32", env: { [sh.GIT_BASH_ENV]: "E:\\nope\\bash.exe", ProgramFiles: "C:\\Program Files" }, exists: only(std) });
  ok("an override that does not exist is refused, not silently replaced", !gone.ok && /does not exist/.test(gone.reason));
  const wslOver = sh.resolveLocalShell({ platform: "win32", env: { [sh.GIT_BASH_ENV]: "C:\\Windows\\System32\\bash.exe" }, exists: () => true });
  ok("an override pointing at WSL's bash is refused", !wslOver.ok && /WSL/.test(wslOver.reason));
  const blank = sh.resolveLocalShell({ platform: "win32", env: { [sh.GIT_BASH_ENV]: "  ", ProgramFiles: "C:\\Program Files" }, exists: only(std) });
  ok("an empty override means absent (bite 30)", blank.ok && blank.file === std);
}

// ── 2. stopping a tree ────────────────────────────────────────────────────
{
  const posix = sh.treeKill("linux");
  ok("POSIX stops a tree by process group", posix.groups && posix.command === null);
  const w = sh.treeKill("win32");
  const cmd = w.command?.(4242);
  ok("Windows has no groups and uses taskkill /T /F", !w.groups && cmd?.file === "taskkill" && cmd.args.join(" ") === "/PID 4242 /T /F", JSON.stringify(cmd));
  ok("the port hint is lsof on POSIX", /lsof -i :5173/.test(sh.portHint("darwin", [5173, 3001])));
  ok("and netstat/taskkill on Windows", /netstat -ano \| findstr :5173/.test(sh.portHint("win32", [5173])) && /taskkill/.test(sh.portHint("win32", [5173])));
}

// ── 3. one decision, three readers ───────────────────────────────────────
{
  const driver = stripComments(readFileSync("src/preview/local-driver.ts", "utf8"));
  ok("the driver spawns the resolved shell", /const shell = localShell\(\);\s*if \(!shell\.ok\) throw new LocalShellUnavailableError\(shell\.reason\);\s*const child = spawn\(shell\.file, shell\.argsFor\(command\)/.test(driver));
  ok("and no longer spawns a literal bash", !/spawn\("bash"/.test(driver));
  ok("without a console window on Windows", /windowsHide: true/.test(driver));
  ok("groups come from the platform decision", /const GROUPS = KILL\.groups;/.test(driver));
  ok("a tree on Windows is stopped with the taskkill command", /if \(!GROUPS\) \{\s*killTreeWindows\(child\.pid\);\s*return;/.test(driver));
  ok("and the exit hook reaches it too, synchronously", /killGroup\(c\.pid\);\s*killTreeWindows\(c\.pid\);/.test(driver) && /execFileSync\(file, args/.test(driver));

  const main = stripComments(readFileSync("src/cli/main.ts", "utf8"));
  const doctor = main.slice(main.indexOf("async function doctor("), main.indexOf("async function readyToBuild("));
  ok("doctor reports the shell", doctor.length > 0 && /commands run in \$\{shell\.label\}/.test(doctor));
  ok("and fails when there is none", /\(shell === null \|\| shell\.ok\) \? 0 : 1/.test(doctor));
  const ready = main.slice(main.indexOf("async function readyToBuild("));
  ok("a local build is refused when there is no shell", ready.length > 0 && /if \(!shell\.ok\) \{\s*io\.err\(`✗ \$\{shell\.reason\}`\);\s*io\.err\("Nothing has been started\."\);\s*return 1;/.test(ready));
  ok("the leftover-server hint is per platform", /portHint\(process\.platform, \[5173, 3001\]\)/.test(main) && !/lsof -i :5173/.test(main));
}

// ── 4. the model is told the machine ─────────────────────────────────────
{
  ok("Windows: POSIX syntax and python, not python3", /Windows/.test(machineLine("win32", "Git Bash")) && /`python` \(not `python3`\)/.test(machineLine("win32", "Git Bash")));
  ok("macOS: BSD sed", /sed -i ''/.test(machineLine("darwin", "bash")));
  ok("Linux says Linux", /^MACHINE: Linux\. Commands run in bash\.$/.test(machineLine("linux", "bash")));
  const task = localTaskDescription({ history: [], repoMap: "REPOSITORY MAP", prompt: "hi", machine: machineLine("darwin", "bash") });
  ok("the line goes in the task, before the map", task.indexOf("MACHINE: macOS") >= 0 && task.indexOf("MACHINE: macOS") < task.indexOf("REPOSITORY MAP"));
  ok("and is left out when not given", !/MACHINE:/.test(localTaskDescription({ history: [], repoMap: "M", prompt: "p" })));
  const agent = stripComments(readFileSync("src/build/run-local-agent.ts", "utf8"));
  ok("the turn passes it", /machine: \(\(\) => \{\s*const shell = localShell\(\);\s*return machineLine\(process\.platform/.test(agent));
}

// ── 5. search never returns the undo journal ─────────────────────────────
{
  const dir = await mkdtemp(join(tmpdir(), "lampcode-shell-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, ".lampcode", "checkpoints", "t1"), { recursive: true });
    writeFileSync(join(dir, "src", "a.ts"), "export const newName = 1\n");
    writeFileSync(join(dir, ".lampcode", "checkpoints", "t1", "a.ts"), "export const oldName = 1\n");
    const service = await import("../src/preview/e2b-service.js");
    const { setSandboxDriver } = await import("../src/preview/sandbox-driver.js");
    const { createLocalDriver } = await import("../src/preview/local-driver.js");
    const restore = setSandboxDriver(createLocalDriver(dir));
    await service.attachUserWorkspace("shell-p");
    const { globHandler } = await import("../src/agents/tools/glob.js");
    const { grepHandler } = await import("../src/agents/tools/grep.js");
    const ctx = { projectId: "shell-p", sessionId: "s", projectFiles: {}, generatedFiles: {}, deletedFiles: new Set(), writeCounter: { value: 0 } } as never;
    const g = String(await globHandler({ pattern: "**/*.ts" }, ctx));
    ok("glob finds the real file", /src\/a\.ts/.test(g), g);
    ok("and not the journal's copy of it", !/\.lampcode/.test(g), g);
    ok("and says it searched the project folder", /your project folder/.test(g), g);
    const r = String(await grepHandler({ pattern: "Name" }, ctx));
    ok("grep finds the real line", /src\/a\.ts/.test(r), r);
    ok("and not the stale twin", !/oldName|\.lampcode/.test(r), r);
    restore();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

console.log(`\n${failures === 0 ? "all passed" : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
