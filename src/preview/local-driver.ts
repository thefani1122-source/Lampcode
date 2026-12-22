/**
 * The LOCAL sandbox driver: the same twelve operations `e2b-service.ts` uses,
 * carried out on a directory on the machine this process is running on, with
 * `node:child_process` and `node:fs/promises` instead of a remote sandbox.
 *
 * WHY THIS EXISTS
 * ---------------
 * `sandbox-driver.ts` (2026-12-16) put an interface between `e2b-service.ts`
 * and the E2B SDK. An interface with one implementation proves nothing — it is
 * a promise that a second substrate COULD exist. This is the second one, and
 * writing it is what tells us whether the seam was drawn in the right place.
 *
 * WHAT IT IS NOT, STATED PLAINLY
 * ------------------------------
 * This driver does NOT materialise a template. The E2B template is an OS image
 * — `e2b-template/template.ts` runs apt, installs Node and Python, installs
 * `tsx`, `typescript` and `vite` globally, and scaffolds Vite — not a set of
 * files that can be copied into a folder. So `create()` here requires a
 * directory that is ALREADY a project, and says so when it is not, rather than
 * creating an empty folder and letting the first `npm run dev` fail with
 * something unrelated. Making the toolchain present is a separate job.
 *
 * THE RULE THAT DECIDED EVERY NO-OP IN THIS FILE
 * ---------------------------------------------
 * A no-op is honest when the substrate never promised the thing; it is a LIE
 * when the substrate promised it and cannot deliver.
 *
 *   - `setTimeout` extends a remote sandbox's lease. A local directory has no
 *     lease to extend, so there is nothing to fail at: it resolves.
 *   - `pause` stops a remote sandbox billing by the hour. A local directory
 *     costs nothing per hour, so pausing saves nothing and loses nothing: it
 *     resolves.
 *   - `updateNetwork` applies a limit the USER APPROVED. There is no such thing
 *     as "the limit was not applied but the tool ran anyway" — that is the
 *     2026-12-05 incident, where a tool approved for api.themoviedb.org ran with
 *     the sandbox's full network. So it THROWS. `tool-run-exec.ts` is
 *     fail-closed around it and returns a blank outcome with
 *     "network-refused", which is the correct answer: nothing runs.
 *
 * That last one is the whole reason this file is worth reviewing carefully. A
 * driver that resolved it silently would type-check, pass a smoke test, show a
 * green preview, and quietly hand every approved-and-limited tool the user's
 * entire home network.
 */

import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath, dirname, relative, sep } from "node:path";
import { protectedPathReason } from "./user-paths.js";
import { localShell, LocalShellUnavailableError, treeKill } from "./local-shell.js";

import type {
  SandboxCommandResult,
  SandboxCreateOptions,
  SandboxDriver,
  SandboxHandle,
  SandboxRunOptions,
} from "./sandbox-driver.js";

/** Thrown for a non-zero exit, shaped so `isCommandExit` recognises it. */
export class LocalCommandExitError extends Error implements SandboxCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the command was stopped by its deadline rather than exiting. */
  readonly timedOut: boolean;

  constructor(result: SandboxCommandResult, command: string) {
    super(
      result.error !== undefined
        ? `command ${result.error} and was stopped: ${command}`
        : `command exited with ${result.exitCode}: ${command}`,
    );
    this.name = "LocalCommandExitError";
    this.exitCode = result.exitCode;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
    this.timedOut = result.error !== undefined;
  }
}

/**
 * Thrown by `updateNetwork`. Named rather than anonymous so a caller that
 * wants to distinguish "this substrate cannot enforce limits" from "enforcing
 * this particular limit failed" is able to, without string-matching a message.
 */
export class NetworkIsolationUnsupportedError extends Error {
  constructor(driverName: string) {
    super(
      `the ${driverName} substrate cannot enforce per-tool network limits, so an approved limit cannot be applied`,
    );
    this.name = "NetworkIsolationUnsupportedError";
  }
}

/**
 * Thrown when a write or removal would touch a path the user's tools own.
 *
 * Added 2026-12-21 (phase 2, M1). On E2B the template owns `.env` and nothing
 * else lives in the VM; here the directory is the user's repository, and three
 * kinds of path in it are not the model's to change:
 *
 *  - `.env` and `.env.*` — the user's secrets. Phase 1 already stopped the
 *    preview writing one; this stops anything at all doing it, which is the
 *    difference between a fixed caller and a closed door. The example files
 *    (`.env.example`, `.env.sample`, `.env.template`) are documentation and
 *    stay writable, because a model adding a variable SHOULD document it.
 *  - anything under a `.git` directory — the history `/undo` will rely on.
 *  - `.lampcode/` at the top — this product's own records.
 *
 * Enforced HERE, at the substrate, not only in the tools: a tool layer can be
 * routed around (a new tool, a repair loop, a post-build sync), and this layer
 * is the one every write passes through.
 */
export class ProtectedPathError extends Error {
  readonly path: string;
  constructor(path: string, reason: string) {
    super(`refusing to change ${path}: ${reason}`);
    this.name = "ProtectedPathError";
    this.path = path;
  }
}

/**
 * The environment a command the model runs is given: this process's, minus
 * every name in `hidden`, plus `extra`.
 *
 * Added 2026-12-21. The local driver handed commands `{ ...process.env }`,
 * which on a terminal holds the model key the CLI itself is using — one
 * `printenv` from the model's own shell and it is in the transcript. On E2B
 * the VM never had it. The user's OTHER variables still pass: their nvm,
 * proxy and registry token are what their own tools need, and stripping those
 * would break the project instead of protecting it. `extra` is never filtered:
 * it is what a caller chose to pass on purpose (the preview's variables).
 */
export function commandEnvironment(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> | undefined,
  hidden: ReadonlySet<string>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (!hidden.has(name)) out[name] = value;
  }
  return { ...out, ...(extra ?? {}) };
}

/**
 * Hidden when the caller names nothing — never an empty set, so a driver built
 * without the full list still does not hand out the credentials that matter
 * most. The CLI passes Lampcode's whole configuration on top of these.
 */
export const DEFAULT_HIDDEN_ENV: readonly string[] = ["LLM_API_KEY", "ANTHROPIC_API_KEY", "E2B_API_KEY"];

/**
 * Keeps file access inside the project directory.
 *
 * E2B does not need this: the sandbox IS the blast radius, and a path escaping
 * `/home/user/app` still lands in a container that is thrown away. Here the
 * blast radius is the user's own machine, so the same escape reaches their home
 * directory. The tool layer already refuses `..` and absolute paths for
 * MODEL-supplied paths (`e2b-service.ts`'s `safeRelativePath`), but this driver
 * is lower than that and must not depend on a caller above it being careful —
 * that is bite 23: guard every caller, not the obvious one.
 */
function containedPath(projectDir: string, path: string): string {
  const abs = isAbsolute(path) ? resolvePath(path) : resolvePath(projectDir, path);
  const root = resolvePath(projectDir);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`refusing to touch a path outside the project directory: ${path}`);
  }
  return abs;
}

/** The first protected path under a directory, or null. A file is not a
 *  directory and contains nothing. */
async function protectedInside(root: string, abs: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(abs, { recursive: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const rel = relative(root, resolvePath(abs, entry));
    if (protectedPathReason(rel) !== null) return rel;
  }
  return null;
}

function refuseProtected(root: string, abs: string): void {
  const rel = relative(root, abs);
  const reason = protectedPathReason(rel);
  if (reason !== null) throw new ProtectedPathError(rel, reason);
}

/** Every descendant of `pid`, deepest first, read from `ps` — which Linux
 *  and macOS both carry with these flags. An unreadable table is no
 *  descendants: the child itself is still stopped. */
async function descendantsOf(pid: number): Promise<number[]> {
  const table = await new Promise<string>((resolveTable) => {
    execFile("ps", ["-A", "-o", "pid=,ppid="], { timeout: 5_000 }, (err, stdout) => {
      resolveTable(err ? "" : stdout);
    });
  });
  const kids = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(a) || !Number.isInteger(b)) continue;
    const list = kids.get(b!) ?? [];
    list.push(a!);
    kids.set(b!, list);
  }
  const out: number[] = [];
  const walk = (p: number): void => {
    for (const k of kids.get(p) ?? []) {
      walk(k);
      out.push(k);
    }
  };
  walk(pid);
  return out;
}

/** Stops a child this driver started, and everything it started. */
/**
 * On POSIX every command runs in a process group of its own (`detached`), so
 * the whole of what it started can be stopped with one signal to `-pgid` —
 * including a child it backgrounded and that was re-parented away from it,
 * which `descendantsOf` can no longer see. Windows has no process groups in
 * this sense; it keeps the descendant walk.
 */
const KILL = treeKill(process.platform);
const GROUPS = KILL.groups;

/** Windows: the whole tree by parent id, since there are no process groups.
 *  Synchronous on purpose — the exit hook below may not wait. */
function killTreeWindows(pid: number | undefined): void {
  if (KILL.command === null || pid === undefined) return;
  const { file, args } = KILL.command(pid);
  try {
    execFileSync(file, args, { stdio: "ignore", windowsHide: true, timeout: 5_000 });
  } catch {
    // Exit 128: no such process — already gone, which is the goal.
  }
}

function killGroup(pid: number | undefined): void {
  if (!GROUPS || pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH: nothing left in the group, which is the goal.
  }
}

/**
 * Every child any handle has started and that is still alive. Because each
 * runs in a group of its own, none of them dies with Lampcode on its own — a
 * dev server started by start_process would keep the port and run on after
 * the terminal closed. So when this process exits, for any reason, every group
 * still alive is killed. `process.kill` is synchronous, which is what an
 * `exit` listener requires.
 */
const LIVE = new Set<ChildProcess>();
let exitHookInstalled = false;
function track(child: ChildProcess): void {
  LIVE.add(child);
  child.once("exit", () => LIVE.delete(child));
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => {
      for (const c of LIVE) {
        killGroup(c.pid);
        killTreeWindows(c.pid);
        try {
          c.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });
  }
}

/** Resolves when the child has exited, or after `ms` — never rejects. */
function exited(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function killTree(child: ChildProcess): Promise<void> {
  killGroup(child.pid);
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (!GROUPS) {
    killTreeWindows(child.pid);
    return;
  }
  for (const pid of await descendantsOf(child.pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone between the read and the kill — the goal is met.
    }
  }
  child.kill("SIGKILL");
}

function makeHandle(projectDir: string, sandboxId: string, hidden: ReadonlySet<string>): SandboxHandle {
  const root = resolvePath(projectDir);
  /** Background children and the command each was started with, so `kill()`
   *  and `commands.stop()` act on what THIS driver started and nothing else. */
  const children = new Map<ChildProcess, string>();

  async function run(
    command: string,
    opts: SandboxRunOptions = {},
  ): Promise<SandboxCommandResult> {
    const cwd = opts.cwd ? containedPath(root, opts.cwd) : root;
    // A shell, not a bare exec: callers pass whole shell lines
    // (`cd x && npm run build`, pipes, `&&`), exactly as they do to E2B. Which
    // bash is a per-platform decision (local-shell.ts): Git Bash on Windows,
    // never WSL's, and a refusal naming the remedy when there is none.
    const shell = localShell();
    if (!shell.ok) throw new LocalShellUnavailableError(shell.reason);
    const child = spawn(shell.file, shell.argsFor(command), {
      cwd,
      env: commandEnvironment(process.env, opts.envs, hidden),
      stdio: ["ignore", "pipe", "pipe"],
      detached: GROUPS,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c: Buffer) => {
      const text = c.toString();
      stdout += text;
      opts.onStdout?.(text);
    });
    child.stderr?.on("data", (c: Buffer) => {
      const text = c.toString();
      stderr += text;
      opts.onStderr?.(text);
    });

    // Every child is tracked, foreground ones too: with its own process group
    // a foreground command no longer receives the terminal's Ctrl-C, so
    // `kill()` — which the interrupt handler calls — has to reach it.
    children.set(child, command);
    child.once("exit", () => children.delete(child));
    track(child);

    if (opts.background === true) {
      // A background command has not exited, so there is no exit code to
      // report. E2B returns a handle here; this interface does not model one,
      // and the callers that pass `background: true` never read the result.
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    // `timeoutMs: 0` means NO timeout — the dev server relies on that
    // (e2b-service.ts: "0 = no timeout; the dev server lives as long as the
    // sandbox"), so a falsy check here would kill it after the default.
    const timeoutMs = opts.timeoutMs ?? 60_000;
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            void killTree(child);
          }, timeoutMs)
        : undefined;

    // EXIT, not `close`. `close` waits for every holder of the output pipes,
    // and anything the command left running holds them: measured 2026-12-22,
    // `sleep 8; echo done` with a 1 s timeout returned after 8,021 ms, and a
    // dev server started this way never returns at all — the turn hung for
    // ever. After exit the streams get a moment to drain, then whatever the
    // command left behind in its group is stopped: a foreground command does
    // not get to leave processes running (start_process exists for that).
    const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
      child.once("error", rejectExit);
      child.once("exit", (code, signal) =>
        // A command killed by a signal has no exit code; E2B reports non-zero
        // for anything that did not succeed, so a signal is 1, not 0.
        resolveExit(code ?? (signal ? 1 : 0)),
      );
    }).finally(() => {
      if (timer) clearTimeout(timer);
    });
    await new Promise<void>((settle) => {
      if (child.stdout?.readableEnded !== false && child.stderr?.readableEnded !== false) return settle();
      const grace = setTimeout(settle, 250);
      let open = 2;
      const one = (): void => { if (--open === 0) { clearTimeout(grace); settle(); } };
      if (child.stdout) child.stdout.once("end", one); else one();
      if (child.stderr) child.stderr.once("end", one); else one();
    });
    killGroup(child.pid);
    child.stdout?.destroy();
    child.stderr?.destroy();

    const result: SandboxCommandResult = {
      exitCode,
      stdout,
      stderr,
      ...(timedOut ? { error: `timed out after ${timeoutMs}ms` } : {}),
    };

    // E2B THROWS on a non-zero exit, and `e2b-service.ts` is built around that
    // — two call sites catch it and read `stdout`/`exitCode` off the error via
    // `isCommandExit`. A driver that returned the failure instead would make
    // every one of those sites read success. Matching the behaviour matters
    // more than preferring the nicer shape.
    if (exitCode !== 0) throw new LocalCommandExitError(result, command);
    return result;
  }

  return {
    sandboxId,
    projectDir: root,
    previewScheme: "http",
    commands: {
      run,
      // NEVER `pkill -f`: this is the user's own machine, and a pattern match
      // there reaches every process they have. Only children this handle
      // started, matched on the command it started them with.
      async stop(pattern: string) {
        const matching = [...children.entries()].filter(([, cmd]) => cmd.includes(pattern));
        await Promise.all(matching.map(([child]) => killTree(child)));
        // A signal is delivered, not obeyed, by the time kill() returns. Wait
        // (bounded) for each to be gone, so "stopped" means its port is free —
        // otherwise restarting a server on the same port can fail EADDRINUSE.
        await Promise.all(matching.map(([child]) => exited(child, 3000)));
        for (const [child] of matching) children.delete(child);
      },
      async running(pattern: string) {
        return [...children.entries()].some(
          ([child, cmd]) => cmd.includes(pattern) && child.exitCode === null && child.signalCode === null,
        );
      },
    },
    files: {
      async write(path, content) {
        const abs = containedPath(root, path);
        refuseProtected(root, abs);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(
          abs,
          typeof content === "string" ? content : Buffer.from(content),
        );
        return { path: abs };
      },
      read: (path) => readFile(containedPath(root, path), "utf8"),
      // `recursive` because E2B's remove takes a directory too; `force: false`
      // because E2B throws on a path that is not there and both call sites in
      // `e2b-service.ts` are written for that (one `.catch(() => {})`, one
      // behind an `exists` check).
      remove: async (path) => {
        const abs = containedPath(root, path);
        refuseProtected(root, abs);
        // A directory removal is refused if anything protected is inside it:
        // `rm -r src` is fine, `rm -r .` would take .git and .env with it.
        if (abs === root) throw new ProtectedPathError(".", "it is the whole project");
        const inside = await protectedInside(root, abs);
        if (inside !== null) {
          throw new ProtectedPathError(relative(root, abs), `it contains ${inside}, which ${protectedPathReason(inside) ?? "is protected"}`);
        }
        await rm(abs, { recursive: true });
      },
      exists: async (path) => {
        try {
          await access(containedPath(root, path));
          return true;
        } catch {
          return false;
        }
      },
    },
    // No region, no public domain: the dev server is on this machine's
    // loopback. The scheme above is `http` for the same reason.
    getHost: (port) => `localhost:${port}`,
    // See the no-op rule in this file's header: nothing is leased, so nothing
    // needs extending, and nothing is billed, so nothing needs pausing.
    setTimeout: async () => undefined,
    pause: async () => undefined,
    async kill() {
      // The whole tree, not just bash: `next dev` forks workers that would
      // otherwise outlive the build and keep the port.
      await Promise.all([...children.keys()].map((child) => killTree(child)));
      children.clear();
    },
    // THROWS. See the no-op rule. An approved network limit that cannot be
    // applied must stop the tool, not be reported as applied.
    updateNetwork: async () => {
      throw new NetworkIsolationUnsupportedError("local");
    },
  };
}

/**
 * Builds a driver bound to one directory on this machine.
 *
 * A factory rather than a singleton because the project directory is an
 * argument to the SUBSTRATE, not to `create()` — `SandboxDriver.create` takes a
 * template id, and a local substrate has no templates. Which directory to use
 * is the caller's decision (the folder the user opened), and it is fixed for
 * the life of the driver.
 */
export interface LocalDriverOptions {
  /** Names the model's commands must not inherit, ADDED to
   *  `DEFAULT_HIDDEN_ENV`. The CLI passes Lampcode's whole configuration. */
  readonly hiddenEnv?: Iterable<string>;
}

export function createLocalDriver(projectDir: string, options: LocalDriverOptions = {}): SandboxDriver {
  const root = resolvePath(projectDir);
  const hidden: ReadonlySet<string> = new Set([...DEFAULT_HIDDEN_ENV, ...(options.hiddenEnv ?? [])]);
  const id = `local:${root}`;

  async function requireProject(): Promise<SandboxHandle> {
    try {
      await access(root);
    } catch {
      throw new Error(
        `local sandbox directory does not exist: ${root}. This driver does not create or populate one — the E2B template is an OS image (apt, Node, Python, global tsx/typescript/vite), not a file set that can be copied here, so the toolchain has to be present already.`,
      );
    }
    return makeHandle(root, id, hidden);
  }

  return {
    name: "local",
    requiresApiKey: false,
    usesTemplates: false,
    userOwnsDirectory: true,
    create: async (_templateId: string, _opts: SandboxCreateOptions) => requireProject(),
    // There is nothing remote to reconnect to: the directory is the sandbox and
    // it outlives this process. Reconnecting to a DIFFERENT id would silently
    // hand back this driver's own directory under someone else's name, so it
    // refuses instead.
    connect: async (sandboxId: string, _opts: SandboxCreateOptions) => {
      if (sandboxId !== id) {
        throw new Error(
          `this local driver serves ${id}, not ${sandboxId}; a local directory cannot be reconnected to under another id`,
        );
      }
      return requireProject();
    },
  };
}
