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

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath, dirname, sep } from "node:path";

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

  constructor(result: SandboxCommandResult, command: string) {
    super(`command exited with ${result.exitCode}: ${command}`);
    this.name = "LocalCommandExitError";
    this.exitCode = result.exitCode;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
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
async function killTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  for (const pid of await descendantsOf(child.pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone between the read and the kill — the goal is met.
    }
  }
  child.kill("SIGKILL");
}

function makeHandle(projectDir: string, sandboxId: string): SandboxHandle {
  const root = resolvePath(projectDir);
  /** Background children and the command each was started with, so `kill()`
   *  and `commands.stop()` act on what THIS driver started and nothing else. */
  const children = new Map<ChildProcess, string>();

  async function run(
    command: string,
    opts: SandboxRunOptions = {},
  ): Promise<SandboxCommandResult> {
    const cwd = opts.cwd ? containedPath(root, opts.cwd) : root;
    // bash -lc, not a bare exec: callers pass whole shell lines
    // (`cd x && npm run build`, pipes, `&&`), exactly as they do to E2B.
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env: { ...process.env, ...(opts.envs ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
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

    if (opts.background === true) {
      children.set(child, command);
      child.once("exit", () => children.delete(child));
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
            child.kill("SIGKILL");
          }, timeoutMs)
        : undefined;

    const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
      child.once("error", rejectExit);
      child.once("close", (code, signal) =>
        // A command killed by a signal has no exit code; E2B reports non-zero
        // for anything that did not succeed, so a signal is 1, not 0.
        resolveExit(code ?? (signal ? 1 : 0)),
      );
    }).finally(() => {
      if (timer) clearTimeout(timer);
    });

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
      remove: (path) => rm(containedPath(root, path), { recursive: true }),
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
export function createLocalDriver(projectDir: string): SandboxDriver {
  const root = resolvePath(projectDir);
  const id = `local:${root}`;

  async function requireProject(): Promise<SandboxHandle> {
    try {
      await access(root);
    } catch {
      throw new Error(
        `local sandbox directory does not exist: ${root}. This driver does not create or populate one — the E2B template is an OS image (apt, Node, Python, global tsx/typescript/vite), not a file set that can be copied here, so the toolchain has to be present already.`,
      );
    }
    return makeHandle(root, id);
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
