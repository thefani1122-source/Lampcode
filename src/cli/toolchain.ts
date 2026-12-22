/**
 * THE LOCAL DRIVER'S MISSING HALF: finding out whether this machine can build.
 *
 * WHY THIS EXISTS. `local-driver.ts` says so in its own header: *"This driver
 * does NOT materialise a template… Making the toolchain present is a separate
 * job."* The E2B template is an OS image that runs apt, installs Node and
 * Python, installs `tsx`, `typescript` and `vite`, and scaffolds Vite. On a
 * user's own machine none of that is guaranteed and none of it can be assumed:
 * the driver creates a handle over a directory and every gate the build runs
 * — `npx tsc --noEmit`, `npx vitest run`, a dev server on a port, uvicorn for
 * the Python path — would then fail one at a time, each with an error about
 * something else.
 *
 * SO THIS MODULE ANSWERS ONE QUESTION, BEFORE ANY OF THAT: what is here, what
 * is not, and which of the missing things actually stops a build.
 *
 * FOUR RULES DECIDED EVERY LINE.
 *
 * 1. **"Not installed" and "could not be checked" are different answers.**
 *    `spawn` failing with ENOENT means the program is not on the PATH.
 *    EACCES means it is there and this process may not run it; EPERM, a
 *    sandbox; a timeout, a machine under load. Collapsing those into "missing"
 *    would tell a user to install something they already have. Each probe
 *    reports `found`, `unavailable` or `missing`, and `unavailable` carries
 *    the reason (the unknown-vs-none doctrine, applied to a PATH lookup).
 *
 * 2. **A version is compared numerically, never as a string.** The Node floor
 *    is 22.19.0 because the E2B client declares it from 2.56.0 onward and Node
 *    20 is past end of life; below 20.19.0 it would die at boot anyway (bite
 *    #13: the client is CJS and requires ESM-only `chalk`, which only 20.19.0
 *    unflagged, so 20.18.1 exits before it can listen). And `"20.9.0" >
 *    "20.19.0"` is TRUE lexicographically — a string comparison passes the
 *    exact version that is known to be fatal.
 *
 * 3. **A tool the PROJECT owns is not a tool the MACHINE is missing.** `vite`,
 *    `vitest`, `tsx` and `typescript` live in the project's `node_modules`,
 *    installed by `npm install`, and are run through `npx`. Probing for them
 *    globally reports a perfectly good machine as broken — the prompt-vs-
 *    reality drift that is this codebase's #1 bug class (bite #4), aimed at a
 *    user's terminal. They are probed where they actually are, and an absent
 *    one that package.json declares is reported as "installs with the
 *    project", not as missing.
 *
 * 4. **An install that was not observed to succeed is not reported as having
 *    succeeded.** `installDependencies` checks the exit code AND that
 *    `node_modules` exists afterwards, keeps the tail of the output either
 *    way, and is bounded by a timeout it names.
 *
 * IMPORT SAFETY. `node:` modules only, so a CLI loads it without the server
 * graph (bite #9).
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * How to start `program` by NAME on this platform — the Windows half of it.
 *
 * Found on a real Windows machine on 2026-12-22, by the installer workflow's
 * packaged-engine check: `lampcode doctor` said "npm is not installed" and
 * "npx is not installed" on a runner that had both, and so refused to build.
 * On Windows `npm` and `npx` are `npm.cmd` and `npx.cmd`; `spawn("npm")` with
 * no shell looks for an executable called `npm`, finds none, and fails with
 * ENOENT — which this module rightly reads as "not on the PATH". Every Windows
 * user would have been told to install a tool they already had, and refused.
 *
 * So the PATH is searched here the way Windows does it, with PATHEXT: an `.exe`
 * or `.com` starts directly; a `.cmd` or `.bat` can only be run by `cmd.exe`,
 * which is used then and only then, with the resolved full path. Not found at
 * all is `null`, which the callers turn into the same ENOENT a POSIX spawn
 * gives — so "missing" still means missing, rather than a cmd.exe exit code
 * being read as an answer. Off Windows it is the name itself, unchanged.
 */
export function resolveLaunch(
  program: string,
  args: string[],
  opts: {
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    exists?: (path: string) => boolean;
  } = {},
): { file: string; args: string[]; viaCmd: boolean } | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return { file: program, args, viaCmd: false };
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const pathVar = env["Path"] ?? env["PATH"] ?? "";
  const exts = (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  for (const dir of pathVar.split(";").filter(Boolean)) {
    for (const ext of exts) {
      const full = `${dir.replace(/[\\/]+$/, "")}\\${program}${ext.toLowerCase()}`;
      if (!exists(full)) continue;
      if (/^\.(cmd|bat)$/i.test(ext)) {
        // cmd.exe reads its own syntax in the line it is handed, so an argument
        // holding `&`, `|`, `%` or a quote would be a second command, not an
        // argument. Every caller here passes fixed words; anything else is
        // REFUSED rather than escaped, because escaping cmd.exe is a known trap.
        const unsafe = args.find((a) => !/^[\w@.\/\\:=+,-]+$/.test(a));
        if (unsafe !== undefined) {
          throw Object.assign(new Error(`refusing to pass ${JSON.stringify(unsafe)} through cmd.exe to ${program}`), { code: "EUNSAFEARG" });
        }
        // cmd.exe /d (no AutoRun) /s /c "<"full" args>": the outer quotes are
        // the ones /s strips, so a path with spaces stays one argument.
        return { file: env["ComSpec"] ?? env["COMSPEC"] ?? "cmd.exe", args: ["/d", "/s", "/c", `""${full}" ${args.join(" ")}"`], viaCmd: true };
      }
      return { file: full, args, viaCmd: false };
    }
  }
  return null;
}

/**
 * The Node floor, duplicated from `package.json` engines ON PURPOSE.
 *
 * This module must run BEFORE anything is installed and must not read a file
 * that may not be there. `scripts/toolchain.test.ts` asserts the two agree, so
 * the duplication cannot drift silently — which is the only safe form of
 * duplication this codebase allows (bite #4).
 */
export const NODE_FLOOR = "22.19.0";

/** Why the Node floor is where it is, in the words a user needs. */
export const NODE_FLOOR_REASON =
  `Node ${NODE_FLOOR} or newer is required. The E2B client declares it: every release from ` +
  `e2b@2.56.0 onward asks for Node 22.19.0 or newer, and Node 20 is past end of life. Below ` +
  `that the client is also CommonJS and requires an ESM-only dependency, which Node only ` +
  `allowed from 20.19.0 — on 20.18.1 the process exits before it can do anything, and the ` +
  `error names neither package.`;

export type ProbeState = "found" | "missing" | "unavailable";

export interface ToolProbe {
  /** The program as it is invoked. */
  readonly name: string;
  readonly state: ProbeState;
  /** Parsed version, or null when the program answered with something unparsable. */
  readonly version: string | null;
  /** The first line the program printed, kept whether or not it parsed. */
  readonly raw: string | null;
  /** Set only for `unavailable`: why the check could not be made. */
  readonly reason: string | null;
  /** A build cannot run without this one. */
  readonly required: boolean;
  /** What is lost when this one is missing. Always present, for every tool. */
  readonly matters: string;
}

export interface ProjectToolProbe {
  readonly name: string;
  /** Present in the project's node_modules/.bin right now. */
  readonly installed: boolean;
  /** Named in the project's package.json dependencies or devDependencies. */
  readonly declared: boolean;
}

export interface ToolchainReport {
  readonly projectDir: string;
  readonly tools: readonly ToolProbe[];
  readonly projectTools: readonly ProjectToolProbe[];
  /** True when node_modules exists; nothing project-local can run without it. */
  readonly dependenciesInstalled: boolean;
  /** Whether package.json could be read, and why not when it could not. */
  /**
   * Three states, not two, for the reason the tool probes have three.
   *
   * `absent` means there is no package.json — which is what a NEW PROJECT looks
   * like, and the whole product is "type a prompt, get an app", so an empty
   * directory is the normal starting point rather than a fault. `unreadable`
   * means one is there and could not be read or parsed, which IS a fault and
   * must stop a build: writing into a project whose manifest is broken loses
   * whatever that manifest was supposed to say.
   *
   * These were one boolean until 2026-12-17, and `canBuild` required it: a
   * build refused to start in an empty directory, i.e. in exactly the place a
   * person starts a new app. Bite #25 — the two states had opposite remedies
   * and the only thing telling them apart was a sentence in `problem`.
   */
  readonly packageJson: {
    readonly state: "absent" | "readable" | "unreadable";
    readonly problem: string | null;
  };
  /** Required tools that are missing or could not be checked. */
  readonly blockers: readonly ToolProbe[];
  /** Node is present but older than the floor. Its own field: it is a different fix. */
  readonly nodeTooOld: { readonly version: string; readonly floor: string } | null;
  /** True only when nothing stops a build. */
  readonly canBuild: boolean;
}

/**
 * Compares two dotted versions numerically.
 *
 * Returns <0, 0 or >0. Non-numeric tails (`-rc.1`, `+build`) are ignored:
 * a prerelease of the floor is treated as the floor, which errs towards
 * letting a build start rather than refusing a version that will work.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .trim()
      .replace(/^v/, "")
      .split(/[-+]/)[0]!
      .split(".")
      .map((p) => {
        const n = Number.parseInt(p, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Pulls the first dotted number out of a `--version` line. */
export function parseVersion(output: string): string | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
  return m ? `${m[1]}.${m[2]}.${m[3] ?? "0"}` : null;
}

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the program could not be started or did not finish. */
  readonly failure: { readonly code: string; readonly message: string } | null;
}

/**
 * Runs `<program> <args>` and reports what happened, without throwing.
 *
 * A probe that threw would make every caller wrap it, and the first caller to
 * forget would report a machine as broken because one optional tool was
 * un-runnable.
 */
async function runProbe(program: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise<RunResult>((resolveRun) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (r: RunResult): void => {
      if (settled) return;
      settled = true;
      resolveRun(r);
    };

    let child: ReturnType<typeof spawn>;
    try {
      const launch = resolveLaunch(program, args);
      if (launch === null) {
        finish({ code: null, stdout: "", stderr: "", failure: { code: "ENOENT", message: `${program} was not found on the PATH` } });
        return;
      }
      child = spawn(launch.file, launch.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: launch.viaCmd });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      finish({ code: null, stdout: "", stderr: "", failure: { code: e.code ?? "SPAWN_FAILED", message: e.message } });
      return;
    }

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        code: null,
        stdout,
        stderr,
        failure: { code: "ETIMEDOUT", message: `did not answer within ${timeoutMs}ms` },
      });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", (err) => {
      clearTimeout(timer);
      const e = err as NodeJS.ErrnoException;
      finish({ code: null, stdout, stderr, failure: { code: e.code ?? "SPAWN_FAILED", message: e.message } });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ code, stdout, stderr, failure: null });
    });
  });
}

interface ToolSpec {
  readonly name: string;
  readonly args: string[];
  readonly required: boolean;
  readonly matters: string;
}

/**
 * What is probed, and why each one is on the list.
 *
 * An allow-list, not a deny-list, for bite #30's reason: a tool nobody thought
 * about is simply not probed, rather than silently assumed present.
 */
export const PROBED_TOOLS: readonly ToolSpec[] = [
  {
    name: "node",
    args: ["--version"],
    required: true,
    matters: "runs the build, the dev server and every type check.",
  },
  {
    name: "npm",
    args: ["--version"],
    required: true,
    matters: "installs the project's dependencies; nothing project-local exists without it.",
  },
  {
    name: "npx",
    args: ["--version"],
    required: true,
    matters: "runs the project's own tsc, vitest and vite — the three gates go through it.",
  },
  {
    name: "git",
    args: ["--version"],
    required: false,
    matters: "needed to pull an existing repository into a build; a fresh build does not use it.",
  },
  {
    name: "python3",
    args: ["--version"],
    required: false,
    matters: "needed only for a FastAPI/uvicorn backend. A JavaScript-only build never calls it.",
  },
  {
    name: "pip3",
    args: ["--version"],
    required: false,
    matters: "installs a Python backend's dependencies. Not used by a JavaScript-only build.",
  },
];

/** The tools that come from the PROJECT, not from the machine. */
export const PROJECT_TOOLS: readonly string[] = ["tsc", "vite", "vitest", "tsx"];

export interface ProbeOptions {
  /** How long one `--version` call may take. Default 5s. */
  readonly timeoutMs?: number;
}

export async function probeToolchain(
  projectDir: string,
  options: ProbeOptions = {},
): Promise<ToolchainReport> {
  const timeoutMs = options.timeoutMs ?? 5_000;

  const tools: ToolProbe[] = [];
  for (const spec of PROBED_TOOLS) {
    const r = await runProbe(spec.name, spec.args, timeoutMs);
    const raw = (r.stdout || r.stderr).split("\n")[0]?.trim() || null;

    if (r.failure && r.failure.code === "ENOENT") {
      tools.push({ ...spec, state: "missing", version: null, raw: null, reason: null });
      continue;
    }
    if (r.failure) {
      // NOT "missing": the program may well be installed. Saying "install
      // node" to someone whose node is there but unexecutable sends them the
      // wrong way entirely.
      tools.push({
        ...spec,
        state: "unavailable",
        version: null,
        raw,
        reason: `${r.failure.code}: ${r.failure.message}`,
      });
      continue;
    }
    if (r.code !== 0) {
      tools.push({
        ...spec,
        state: "unavailable",
        version: parseVersion(raw ?? ""),
        raw,
        reason: `exited ${r.code} when asked for its version`,
      });
      continue;
    }
    // A version that will not parse is kept as raw with `version: null`. The
    // program answered; we could not read it. That is not the same as absent,
    // and the raw line is what a person needs in order to see why.
    tools.push({ ...spec, state: "found", version: parseVersion(raw ?? ""), raw, reason: null });
  }

  const dependenciesInstalled = await exists(join(projectDir, "node_modules"));

  let declared = new Set<string>();
  let packageJson: ToolchainReport["packageJson"] = { state: "absent", problem: null };
  try {
    const parsed = JSON.parse(await readFile(join(projectDir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    declared = new Set([
      ...Object.keys(parsed.dependencies ?? {}),
      ...Object.keys(parsed.devDependencies ?? {}),
    ]);
    packageJson = { state: "readable", problem: null };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    packageJson =
      e.code === "ENOENT"
        ? {
            state: "absent",
            problem:
              "there is no package.json here yet, so this is a new project. A build starts one; " +
              "it is not something to fix first.",
          }
        : {
            state: "unreadable",
            problem: `package.json is here but could not be read: ${e.message}`,
          };
  }

  const projectTools: ProjectToolProbe[] = [];
  for (const name of PROJECT_TOOLS) {
    projectTools.push({
      name,
      installed: await exists(join(projectDir, "node_modules", ".bin", name)),
      // `tsc` ships inside `typescript`, so the declared name is not the
      // binary's name. Checking the binary's name alone would report a project
      // that declares typescript as not declaring a type checker.
      declared: declared.has(name) || (name === "tsc" && declared.has("typescript")),
    });
  }

  const node = tools.find((t) => t.name === "node");
  const nodeTooOld =
    node?.state === "found" && node.version !== null && compareVersions(node.version, NODE_FLOOR) < 0
      ? { version: node.version, floor: NODE_FLOOR }
      : null;

  const blockers = tools.filter((t) => t.required && t.state !== "found");

  return {
    projectDir,
    tools,
    projectTools,
    dependenciesInstalled,
    packageJson,
    blockers,
    nodeTooOld,
    // A MISSING package.json does not stop a build; an unreadable one does.
    // Requiring one meant `lampcode build` refused in an empty directory, which
    // is where a new app begins — and on the e2b driver the local directory is
    // not even where the build runs, since that template is an OS image.
    canBuild: blockers.length === 0 && nodeTooOld === null && packageJson.state !== "unreadable",
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The report as lines a person reads.
 *
 * Separate from the probe so the decision and the wording can be tested apart,
 * and so a caller that wants the data is not handed prose.
 */
export function describeToolchain(report: ToolchainReport): string[] {
  const lines: string[] = [`Toolchain for ${report.projectDir}`];

  for (const t of report.tools) {
    if (t.state === "found") {
      lines.push(`  ✓ ${t.name} ${t.version ?? `(version unreadable: ${t.raw ?? "no output"})`}`);
    } else if (t.state === "missing") {
      lines.push(`  ${t.required ? "✗" : "–"} ${t.name} is not installed — ${t.matters}`);
    } else {
      lines.push(
        `  ${t.required ? "✗" : "–"} ${t.name} could not be checked (${t.reason ?? "no reason given"}) — ` +
          `it may well be installed; this is not the same as missing.`,
      );
    }
  }

  if (report.nodeTooOld) {
    lines.push(`  ✗ node ${report.nodeTooOld.version} is older than ${report.nodeTooOld.floor}. ${NODE_FLOOR_REASON}`);
  }

  if (report.packageJson.state !== "readable") {
    // An absent manifest is reported with a "·", not a "✗": it is information
    // about where the build will start, not something blocking it. Only an
    // unreadable one is a fault.
    const mark = report.packageJson.state === "unreadable" ? "✗" : "·";
    lines.push(`  ${mark} ${report.packageJson.problem ?? "package.json is not readable"}`);
  }

  if (!report.dependenciesInstalled) {
    lines.push("  – node_modules is not there yet, so nothing the project owns can run until dependencies are installed.");
  }

  for (const p of report.projectTools) {
    if (p.installed) continue;
    lines.push(
      p.declared
        ? `  – ${p.name} is not installed yet but the project declares it: installing dependencies provides it.`
        : `  – ${p.name} is not available and the project does not declare it. A build that needs it will have to add it.`,
    );
  }

  lines.push(
    report.canBuild
      ? "  → nothing here stops a build."
      : "  → a build cannot start until the ✗ lines above are resolved.",
  );
  return lines;
}

export interface InstallResult {
  /** True ONLY when the command exited 0 AND node_modules is there afterwards. */
  readonly ok: boolean;
  readonly exitCode: number | null;
  /** The tail of what the installer printed, kept whether it worked or not. */
  readonly output: string;
  /** Why it is not ok. Null when it is. */
  readonly problem: string | null;
  /** The command that was run, so a person can run it themselves. */
  readonly command: string;
  readonly durationMs: number;
}

export interface InstallOptions {
  /** Hard limit on the whole install. Default 10 minutes. */
  readonly timeoutMs?: number;
  /** Characters of output kept. Default 4,000, tail-biased. */
  readonly maxOutputChars?: number;
  /** Override the command, e.g. `["ci"]`. Default `["install"]`. */
  readonly args?: readonly string[];
}

/**
 * Installs the project's dependencies, bounded, and reports what it observed.
 *
 * `ok` is not the exit code. npm can exit 0 having installed nothing (a
 * workspace misconfiguration, an empty dependency set written by something
 * else), and a caller that trusts the code then runs `npx vitest` against a
 * directory with no `node_modules` and reports a test failure. So the
 * post-condition is checked on the disk, exactly as a build's own gates are.
 */
export async function installDependencies(
  projectDir: string,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const timeoutMs = options.timeoutMs ?? 600_000;
  const maxOutputChars = options.maxOutputChars ?? 4_000;
  const args = [...(options.args ?? ["install"])];
  const command = `npm ${args.join(" ")}`;
  const startedAt = Date.now();

  const r = await new Promise<RunResult>((resolveRun) => {
    let settled = false;
    let out = "";
    const finish = (res: RunResult): void => {
      if (settled) return;
      settled = true;
      resolveRun(res);
    };

    let child: ReturnType<typeof spawn>;
    try {
      const launch = resolveLaunch("npm", args);
      if (launch === null) {
        finish({ code: null, stdout: "", stderr: "", failure: { code: "ENOENT", message: "npm was not found on the PATH" } });
        return;
      }
      child = spawn(launch.file, launch.args, { cwd: projectDir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: launch.viaCmd });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      finish({ code: null, stdout: "", stderr: "", failure: { code: e.code ?? "SPAWN_FAILED", message: e.message } });
      return;
    }

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        code: null,
        stdout: out,
        stderr: "",
        failure: { code: "ETIMEDOUT", message: `install exceeded ${timeoutMs}ms and was stopped` },
      });
    }, timeoutMs);
    timer.unref?.();

    const take = (d: Buffer): void => {
      out += d.toString();
      // Bounded as it arrives, not at the end: a pathological install can
      // print megabytes, and holding all of it to then throw most of it away
      // is how a helper becomes the thing that runs the machine out of memory.
      if (out.length > maxOutputChars * 4) out = out.slice(-maxOutputChars * 2);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", (err) => {
      clearTimeout(timer);
      const e = err as NodeJS.ErrnoException;
      finish({ code: null, stdout: out, stderr: "", failure: { code: e.code ?? "SPAWN_FAILED", message: e.message } });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ code, stdout: out, stderr: "", failure: null });
    });
  });

  const output = r.stdout.length > maxOutputChars ? r.stdout.slice(-maxOutputChars) : r.stdout;
  const durationMs = Date.now() - startedAt;

  if (r.failure) {
    return {
      ok: false,
      exitCode: null,
      output,
      problem:
        r.failure.code === "ENOENT"
          ? "npm is not installed, so dependencies cannot be installed on this machine."
          : `${r.failure.code}: ${r.failure.message}`,
      command,
      durationMs,
    };
  }
  if (r.code !== 0) {
    return {
      ok: false,
      exitCode: r.code,
      output,
      problem: `${command} exited ${r.code}. Its output is above; nothing has been assumed about what it installed.`,
      command,
      durationMs,
    };
  }
  if (!(await exists(join(projectDir, "node_modules")))) {
    return {
      ok: false,
      exitCode: r.code,
      output,
      problem:
        `${command} reported success but there is no node_modules afterwards, so nothing the project ` +
        `owns can run. The exit code is not evidence on its own.`,
      command,
      durationMs,
    };
  }
  return { ok: true, exitCode: r.code, output, problem: null, command, durationMs };
}
