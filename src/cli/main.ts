/**
 * THE CLI's COMMANDS.
 *
 * `bin.ts` is the entry point and does one thing before this file exists in
 * memory: it checks the Node version. Everything after that is here.
 *
 * WHAT IT DOES, AND WHERE IT STOPS. `doctor` works end to end. `build` carries
 * out every step a local build needs — the version floor, the toolchain probe,
 * the identity, the driver, the record store, the terminal reporter, the model
 * credential — and then runs the build loop. Each of those steps REFUSES
 * rather than half-running, because the alternative is what this codebase keeps
 * paying for: a command that starts, does part of the job, and reports
 * something that reads like success.
 *
 * ONE PROPERTY IS WORTH STATING. The order is: cheap, local, certain checks
 * first; anything that costs money last. The version floor needs no filesystem.
 * The toolchain probe needs no network. The preflight needs no request. Only
 * when all three have passed is a dispatch made, so a misconfigured machine
 * costs nothing to find out about.
 *
 * WHY IT EXITS EXPLICITLY. Importing the build route pulls Redis, whose client
 * reconnects on a timer; under a test that is clamped (`src/lib/redis.ts`) but
 * a CLI is not a test, so the loop would be held open and the command would
 * appear to hang after printing its result. `npm test`'s suites have the same
 * rule for the same reason.
 */

import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs, ArgumentError, USAGE, type ParsedArgs } from "./args.js";
import { describeConfig, loadCliConfig, type LoadedConfig } from "./config.js";
import { describeIdentity, localIdentity } from "./identity.js";
import { buildPreflight, describePreflight, PREFLIGHT_VARS } from "./preflight.js";
import { createLocalBuildStore, localStoreLimitations } from "./local-build-store.js";
import { TerminalReporter } from "./terminal-reporter.js";
import { describeToolchain, probeToolchain } from "./toolchain.js";
import { parseDriverName, UnknownDriverError } from "../preview/driver-selection.js";

export interface CliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const stdio: CliIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

/**
 * Finds this package's version by walking up for its package.json.
 *
 * Walking rather than a fixed `../../package.json`, because the depth differs
 * between running from `src/cli/` under tsx and from `dist/` after a build, and
 * a wrong relative path would report a version from whatever package.json it
 * happened to land on. Unknown is reported as unknown.
 */
export async function readVersion(startDir: string): Promise<string> {
  let dir = startDir;
  for (let i = 0; i < 5; i += 1) {
    try {
      const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === "lampcode" && typeof pkg.version === "string") return pkg.version;
    } catch {
      // Not here; keep walking.
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return "unknown";
}

/** Runs a command. Returns the exit code; never calls `process.exit` itself. */
export async function runCli(argv: readonly string[], io: CliIo = stdio): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof ArgumentError) {
      io.err(err.message);
      return 2;
    }
    throw err;
  }

  if (args.command === "help") {
    io.out(USAGE);
    return 0;
  }
  if (args.command === "version") {
    io.out(await readVersion(dirname(fileURLToPath(import.meta.url))));
    return 0;
  }

  // The driver name is validated BEFORE anything is probed or created, because
  // it changes what the other checks mean — e2b needs a key and local needs a
  // toolchain — and because a typo must stop the command rather than redirect
  // it (driver-selection.ts has the whole argument).
  let driverName: "e2b" | "local";
  try {
    driverName = parseDriverName(args.driver, "--driver");
  } catch (err) {
    io.err(err instanceof UnknownDriverError ? err.message : String(err));
    return 2;
  }

  const projectDir = resolve(args.dir === "" ? process.cwd() : args.dir);
  const storeDir = args.store === "" ? join(projectDir, ".lampcode") : resolve(args.store);

  // Configuration is loaded HERE, before any command reads process.env and
  // before any dynamic import pulls `src/server/config.ts` — which validates the
  // whole environment at module load, so a value arriving after it would never
  // be seen. `--help` and `--version` returned above and never touch a file.
  const config = await loadCliConfig({ projectDir });
  for (const warning of config.warnings) io.err(`! ${warning}`);

  if (args.command === "config") {
    io.out(`Configuration for ${projectDir}`);
    for (const line of describeConfig(config, [...PREFLIGHT_VARS])) io.out(line);
    // Exit 0 even with problems: this command's job is to REPORT the state of
    // the configuration, so "there is no key yet" is a successful answer to the
    // question asked. `doctor` is the command that judges.
    return 0;
  }

  if (args.command === "doctor") {
    return doctor({ io, projectDir, storeDir, driverName, config });
  }
  return build({
    io,
    projectDir,
    storeDir,
    driverName,
    config,
    prompt: args.prompt,
    color: args.color,
  });
}

interface CommandContext {
  readonly io: CliIo;
  readonly projectDir: string;
  readonly storeDir: string;
  readonly driverName: "e2b" | "local";
  readonly config: LoadedConfig;
}

async function doctor(ctx: CommandContext): Promise<number> {
  const { io } = ctx;
  const report = await probeToolchain(ctx.projectDir);
  for (const line of describeToolchain(report)) io.out(line);

  io.out("");
  for (const line of describeIdentity(localIdentity(ctx.projectDir))) io.out(line);

  io.out("");
  io.out(`Driver ${ctx.driverName}`);
  io.out(
    ctx.driverName === "local"
      ? `  builds in ${ctx.projectDir} on this machine. Per-tool network limits cannot be applied here, so an approved-and-limited tool will refuse to run rather than run unlimited.`
      : `  builds in a remote E2B sandbox. Your project's files are uploaded to it.`,
  );

  io.out("");
  io.out(`Records ${ctx.storeDir}`);
  for (const line of localStoreLimitations(ctx.storeDir)) io.out(`  · ${line}`);

  // The preflight is reported, not enforced, by `doctor`: the whole point of
  // the command is to say what is missing, so it must not stop at the first
  // thing.
  const pre = buildPreflight(process.env, ctx.driverName);
  io.out("");
  io.out("Configuration");
  for (const line of describeConfig(ctx.config, [...PREFLIGHT_VARS])) io.out(line);
  io.out("");
  if (pre.ok) {
    io.out(`Model configuration looks complete for provider mode "${pre.providerMode}".`);
  } else {
    for (const line of describePreflight(pre)) io.out(line);
  }

  return report.canBuild && pre.ok ? 0 : 1;
}

async function build(
  ctx: CommandContext & { readonly prompt: string; readonly color: boolean },
): Promise<number> {
  const { io } = ctx;

  // 1. Can this machine build at all? Costs nothing and needs no network.
  const report = await probeToolchain(ctx.projectDir);
  if (!report.canBuild) {
    for (const line of describeToolchain(report)) io.err(line);
    io.err("");
    io.err("Nothing has been started. Resolve the ✗ lines above and run this again.");
    return 1;
  }

  // 2. Is the model reachable at all? Still costs nothing.
  const pre = buildPreflight(process.env, ctx.driverName);
  if (!pre.ok) {
    for (const line of describePreflight(pre)) io.err(line);
    return 1;
  }

  // 3. From here on the pieces are installed. Each registration returns its
  //    own restore function and they are all undone in the finally, so a build
  //    cannot leave this process pointing at a store or a reporter that has
  //    gone away.
  const identity = localIdentity(ctx.projectDir);
  const { installSandboxDriver } = await import("../preview/driver-selection.js");
  const { setBuildStore } = await import("../server/build-store.js");
  const { setBuildReporter } = await import("../websocket/build-reporter.js");

  const reporter = new TerminalReporter({ write: io.out, color: ctx.color });
  const restoreReporter = setBuildReporter(reporter);
  const restoreStore = setBuildStore(createLocalBuildStore({ root: ctx.storeDir }));
  const installed = await installSandboxDriver(ctx.driverName, "--driver", {
    projectDir: ctx.projectDir,
  });

  try {
    for (const line of describeIdentity(identity)) io.out(line);
    io.out("");

    // 4. The build loop. Imported here, not at the top, because this module is
    //    also what `--help` runs through: a static import would make printing
    //    usage pull Drizzle, Redis and the whole route graph (bite #9).
    const { runFastBuild } = await import("../server/routes/build.js");
    await runFastBuild(
      identity.sessionId,
      identity.projectId,
      ctx.prompt,
      identity.userId,
      false,
      true,
    );
    return 0;
  } catch (err) {
    io.err("");
    io.err(`The build stopped: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    installed.restore();
    restoreStore();
    restoreReporter();
  }
}
