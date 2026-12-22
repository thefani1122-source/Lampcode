/**
 * Which shell runs the local agent's commands, and how a command's whole tree
 * is stopped — per platform (2026-12-22).
 *
 * Until this the local driver spawned `bash -lc` unconditionally and stopped a
 * tree with POSIX process groups and `ps`. On Windows the first is ENOENT on a
 * machine without Git, and WSL's bash when System32 wins the PATH lookup —
 * which runs the command inside a Linux VM, against a different filesystem
 * view, with a different `node`. The second does nothing at all.
 *
 * **Why bash on Windows too, and not cmd.exe or PowerShell.** Every command
 * this product sends is a bash line: `grep` and `glob` build `find … 2>/dev/null`
 * pipelines, the shell policy parses POSIX syntax, the prompt teaches
 * `curl -s -o /dev/null`, and the background-process wrapper reads `$?`. A
 * cmd.exe fallback would not fail — it would make those tools quietly return
 * nothing, which reads as "no matches" (bite 25). So Windows uses Git Bash,
 * the same choice Claude Code makes, and a machine without it gets a REFUSAL
 * that names the remedy rather than a degraded shell.
 *
 * Everything here is pure over its inputs (platform, environment, an `exists`
 * probe), so every branch is tested on Linux. What has NOT been done is a run
 * on a real Windows machine: that is stated, not assumed.
 */
import { existsSync } from "node:fs";
import { win32 } from "node:path";

export type LocalShell =
  | { readonly ok: true; readonly file: string; readonly argsFor: (command: string) => string[]; readonly label: string }
  | { readonly ok: false; readonly reason: string };

export interface ShellInputs {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly exists?: (path: string) => boolean;
  /** Directories of PATH, already split — only read on Windows. */
  readonly pathDirs?: readonly string[];
}

/** The variable a Windows user sets when Git Bash is somewhere unusual. */
export const GIT_BASH_ENV = "LAMPCODE_GIT_BASH_PATH";

export const NO_GIT_BASH_REASON =
  "Lampcode runs commands in bash, and on Windows that is Git Bash, which was not found. " +
  "Install Git for Windows (https://git-scm.com/download/win), or set " +
  `${GIT_BASH_ENV} to the full path of bash.exe. WSL's bash is not used: it runs commands inside Linux, ` +
  "against a different view of your files.";

/** WSL's launcher, which must never be mistaken for Git Bash. */
function isWslBash(path: string): boolean {
  // Anywhere under a system directory, not only directly in it: nothing Git
  // for Windows installs lives there.
  return /\\(?:system32|sysnative|syswow64)(?:\\|$)/i.test(path) || /\\WindowsApps(?:\\|$)/i.test(path);
}

/** Candidate Git Bash paths, most specific first. Pure. */
export function gitBashCandidates(env: ShellInputs["env"], pathDirs: readonly string[]): string[] {
  const out: string[] = [];
  const pushRoot = (root: string | undefined): void => {
    if (root) out.push(win32.join(root, "Git", "bin", "bash.exe"));
  };
  pushRoot(env["ProgramFiles"]);
  pushRoot(env["ProgramW6432"]);
  pushRoot(env["ProgramFiles(x86)"]);
  if (env["LOCALAPPDATA"]) out.push(win32.join(env["LOCALAPPDATA"], "Programs", "Git", "bin", "bash.exe"));
  // git.exe on PATH lives in <Git>\cmd or <Git>\bin (or mingw64\bin); bash.exe
  // is in <Git>\bin. Derive it from where git is, never from where bash is.
  for (const dir of pathDirs) {
    const tail = win32.basename(dir).toLowerCase();
    const parent = win32.dirname(dir);
    if (tail === "cmd" || tail === "bin") out.push(win32.join(parent, "bin", "bash.exe"));
    if (tail === "bin" && win32.basename(parent).toLowerCase().startsWith("mingw")) {
      out.push(win32.join(win32.dirname(parent), "bin", "bash.exe"));
    }
  }
  return [...new Set(out)].filter((p) => !isWslBash(p));
}

export function resolveLocalShell(inputs: ShellInputs): LocalShell {
  const exists = inputs.exists ?? existsSync;
  if (inputs.platform !== "win32") {
    // -l so the user's PATH additions (nvm, pyenv, cargo) are present, exactly
    // as they are in the terminal the user typed `lampcode` into.
    return { ok: true, file: "bash", argsFor: (c) => ["-lc", c], label: "bash" };
  }
  const override = inputs.env[GIT_BASH_ENV]?.trim();
  if (override) {
    if (isWslBash(override)) {
      return { ok: false, reason: `${GIT_BASH_ENV} points at WSL's bash (${override}). ${NO_GIT_BASH_REASON}` };
    }
    if (!exists(override)) return { ok: false, reason: `${GIT_BASH_ENV} is set to ${override}, which does not exist.` };
    return { ok: true, file: override, argsFor: (c) => ["-lc", c], label: `Git Bash (${override})` };
  }
  for (const candidate of gitBashCandidates(inputs.env, inputs.pathDirs ?? [])) {
    if (exists(candidate)) return { ok: true, file: candidate, argsFor: (c) => ["-lc", c], label: `Git Bash (${candidate})` };
  }
  return { ok: false, reason: NO_GIT_BASH_REASON };
}

/** The shell for THIS process, resolved once. */
let cached: LocalShell | null = null;
export function localShell(): LocalShell {
  if (cached === null) {
    const pathVar = process.env["PATH"] ?? process.env["Path"] ?? "";
    cached = resolveLocalShell({
      platform: process.platform,
      env: process.env,
      pathDirs: process.platform === "win32" ? pathVar.split(";").filter(Boolean) : [],
    });
  }
  return cached;
}

/** For tests: forget the cached answer. */
export function resetLocalShellForTests(): void {
  cached = null;
}

/** Thrown by the driver when no usable shell exists, naming the remedy. */
export class LocalShellUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "LocalShellUnavailableError";
  }
}

/**
 * How a command's whole tree is stopped. POSIX: each command has its own
 * process group, so one signal to `-pid` reaches everything, re-parented
 * children included. Windows: `taskkill /T /F` walks the tree by parent id —
 * there are no groups, and `detached` would open a console window instead.
 */
export function treeKill(platform: NodeJS.Platform): {
  readonly groups: boolean;
  readonly command: ((pid: number) => { file: string; args: string[] }) | null;
} {
  if (platform === "win32") {
    return { groups: false, command: (pid) => ({ file: "taskkill", args: ["/PID", String(pid), "/T", "/F"] }) };
  }
  return { groups: true, command: null };
}

/** Where a project's leftover dev server is found, in words the platform understands. */
export function portHint(platform: NodeJS.Platform, ports: readonly number[]): string {
  if (platform === "win32") {
    return `Find it with \`netstat -ano | findstr :${ports[0]}\`${ports.length > 1 ? ` (and :${ports.slice(1).join(", :")})` : ""}, then \`taskkill /PID <pid> /T /F\`.`;
  }
  return `Find it with \`lsof -i :${ports[0]}\`${ports.length > 1 ? ` (and :${ports.slice(1).join(", :")})` : ""} and stop it.`;
}

