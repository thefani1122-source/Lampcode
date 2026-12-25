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

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs, ArgumentError, USAGE, type ParsedArgs } from "./args.js";
import { setSurface } from "../lib/surface.js";
import { describeConfig, loadCliConfig, type LoadedConfig } from "./config.js";
import { installInterruptHandler } from "./interrupt.js";
import { describeIdentity, localIdentity, type LocalIdentity } from "./identity.js";
import { buildPreflight, describePreflight, PREFLIGHT_VARS } from "./preflight.js";
import { describePricing, resolvePricing } from "../agents/model-pricing.js";
import { recordLimitations } from "./project-records.js";
import { describeMigration, migrateLegacyState, projectStateDir } from "../preview/project-state.js";
import { withRecording } from "./recording-reporter.js";
import { TerminalReporter } from "./terminal-reporter.js";
import { describeToolchain, probeToolchain } from "./toolchain.js";
import { parseDriverName, UnknownDriverError } from "../preview/driver-selection.js";
import { localShell, portHint } from "../preview/local-shell.js";
import type { BuildReporter } from "../websocket/build-reporter.js";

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

/**
 * The exit code for one build, from what the build REPORTED.
 *
 * `runFastBuild` reports a failure through the reporter and returns normally,
 * so "it did not throw" is not evidence of success — `lampcode build` used to
 * read it that way and exit 0 after printing "✗ build failed". A build that
 * reported nothing at all is not a success either: unknown is not none.
 */
export function exitCodeForBuild(
  reporter: { outcomeFor(sessionId: string): "completed" | "failed" | "cancelled" | null },
  sessionId: string,
  io: CliIo,
): number {
  const outcome = reporter.outcomeFor(sessionId);
  if (outcome === "completed") return 0;
  if (outcome === null) {
    io.err("");
    io.err("The build ended without reporting whether it finished, so it is not counted as a success.");
  }
  return 1;
}

/** Runs a command. Returns the exit code; never calls `process.exit` itself. */
export async function runCli(argv: readonly string[], io: CliIo = stdio): Promise<number> {
  // First, before anything can load config.ts or redis.ts: both decide at load
  // time what to print and what to connect to (src/lib/surface.ts).
  setSurface("cli");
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
    // A terminal's default is the folder it is standing in (phase 2, M2): an
    // agent you run inside your repository should work on your repository.
    // The server's default stays e2b — that is DEFAULT_DRIVER, and the web
    // product has no folder of the user's to work in. Only an ABSENT flag
    // defaults; a present one is still validated and a typo still refuses.
    driverName = args.driver.trim() === "" ? CLI_DEFAULT_DRIVER : parseDriverName(args.driver, "--driver");
  } catch (err) {
    io.err(err instanceof UnknownDriverError ? err.message : String(err));
    return 2;
  }

  const projectDir = resolve(args.dir === "" ? process.cwd() : args.dir);
  // Lampcode's records for this folder live OUTSIDE it, in
  // ~/.lampcode/projects/<folder>-<hash>/ (project-state.ts), the way Claude
  // Code keeps its own in ~/.claude/projects/. Nothing is written here until a
  // command that records something runs.
  const storeDir = projectStateDir(projectDir);

  // Configuration is loaded HERE, before any command reads process.env and
  // before any dynamic import pulls `src/server/config.ts` — which validates the
  // whole environment at module load, so a value arriving after it would never
  // be seen. `--help` and `--version` returned above and never touch a file.
  const config = await loadCliConfig({ projectDir });
  for (const warning of config.warnings) io.err(`! ${warning}`);

  // Build scratch goes under the record directory, not into the user's
  // project: the server default is `<cwd>/workspace`, and in a terminal the
  // cwd IS the user's repository, so every build left a `workspace/` folder in
  // it (measured 2026-12-20). Read once at module load by workspace-base.ts,
  // which nothing has imported yet. An explicit WORKSPACE_BASE still wins.
  if (!process.env["WORKSPACE_BASE"]?.trim()) process.env["WORKSPACE_BASE"] = join(storeDir, "workspace");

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

  // Records an older Lampcode left INSIDE the folder move out, once, before
  // any command that reads or writes them. Never for doctor, config, mcp or
  // skills, which only report: doctor promises not to create the directory.
  if (["build", "session", "host", "serve", "undo", "memory"].includes(args.command)) {
    for (const line of describeMigration(await migrateLegacyState(projectDir), projectDir)) io.err(`! ${line}`);
  }

  if (args.command === "undo") {
    return undo(io, projectDir, args.prompt === "force");
  }

  if (args.command === "mcp") {
    return mcpCommand(io, projectDir, args.prompt);
  }

  if (args.command === "skills") {
    const { setSkillLibrary } = await import("../agents/skill-library.js");
    const { createLocalSkillLibrary } = await import("./local-skill-library.js");
    const restore = setSkillLibrary(createLocalSkillLibrary());
    try {
      const { skillsLines } = await import("./skills-command.js");
      for (const line of await skillsLines(projectDir, localIdentity(projectDir).userId)) io.out(line);
      return 0;
    } finally {
      restore();
    }
  }

  if (args.command === "memory") {
    const { memoryLines } = await import("../agents/project-memory.js");
    for (const line of await memoryLines(projectDir)) io.out(line);
    return 0;
  }

  if (args.command === "serve") {
    const port = args.port === "" ? 0 : Number(args.port);
    // Number, not parseInt: "3000abc" is a typo, not port 3000 (bite #26).
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      io.err(`--port must be a whole number from 0 to 65535; "${args.port}" is not.`);
      return 2;
    }
    const { serve } = await import("./serve.js");
    return serve(
      { io, projectDir, storeDir, driverName, config, port, uiDir: args.ui === "" ? null : resolve(args.ui) },
      {
        readyToBuild: (c) => readyToBuild(c),
        installPieces: (c, reporter) => installPieces(c, reporter),
      },
    );
  }

  if (args.command === "host") {
    const { host } = await import("./host.js");
    return host(
      { io, projectDir, storeDir, driverName, config },
      {
        readyToBuild,
        installPieces,
        registerCleanup,
        installInterruptHandler,
        identity: localIdentity,
        runBuild: async (sessionId, projectId, prompt, userId) => {
          const runTurn = await turnRunner(driverName);
          try {
            return await runTurn(sessionId, projectId, prompt, userId);
          } finally {
            await settleHistory();
          }
        },
        // Both approval modules are import-safe — plain Maps and timers, no
        // config and no transport — but they are reached the same dynamic way
        // as everything else here, so that printing `--help` pulls nothing.
        resolveApproval: async (toolCallId, sessionId, approved) => {
          const { resolveApproval } = await import("../agents/pending-approvals.js");
          return resolveApproval(toolCallId, sessionId, approved);
        },
        resolveAnswer: async (toolCallId, sessionId, answer) => {
          const { resolveAnswer } = await import("../agents/pending-answers.js");
          return resolveAnswer(toolCallId, sessionId, answer);
        },
        history: async (projectId) => {
          const { buildStore } = await import("../server/build-store.js");
          const { historyTurns, HISTORY_MAX_TURNS } = await import("../desktop/window-commands.js");
          return historyTurns(await buildStore().conversationSources(projectId, HISTORY_MAX_TURNS));
        },
        mcpList: async (dir) => {
          const { mcpServerList } = await import("../desktop/window-commands.js");
          return mcpServerList(dir);
        },
        mcpApprove: async (dir, name, fingerprint) => {
          const { approveShownServer } = await import("../desktop/window-commands.js");
          return approveShownServer(dir, name, fingerprint);
        },
        // The same three the session's /undo, /memory and /forget call, so the
        // window and the terminal cannot say different things about one folder.
        undo: async (dir, force) => {
          const { undoTurnWithMemory } = await import("../agents/project-memory.js");
          const { result, lines } = await undoTurnWithMemory(dir, { force });
          return { lines, refused: result.refused, failed: result.failure !== null };
        },
        memory: async (dir) => (await import("../agents/project-memory.js")).memoryLines(dir),
        forget: async (dir) => (await import("../agents/project-memory.js")).forgetLines(dir),
      },
    );
  }

  if (args.command === "session") {
    return session({
      io,
      projectDir,
      storeDir,
      driverName,
      config,
      color: args.color,
      assumeYes: args.assumeYes,
    });
  }
  return build({
    io,
    projectDir,
    storeDir,
    driverName,
    config,
    prompt: args.prompt,
    color: args.color,
    assumeYes: args.assumeYes,
  });
}

/**
 * Answers approval requests from this terminal (phase 2, M3 — approvals.ts).
 * `rl` is the session's readline when there is one; a one-shot build makes a
 * short-lived one per question, and only when stdin is a terminal.
 */
async function terminalApprover(
  ctx: CommandContext & { readonly assumeYes: boolean },
  rl: import("node:readline/promises").Interface | null,
): Promise<ReturnType<typeof import("./approvals.js").createApprover>> {
  const { approvalPolicy, createApprover } = await import("./approvals.js");
  const { resolveApproval } = await import("../agents/pending-approvals.js");
  const { resolveAnswer } = await import("../agents/pending-answers.js");
  const interactive = process.stdin.isTTY === true;
  return createApprover({
    policy: approvalPolicy({ assumeYes: ctx.assumeYes, interactive }),
    interactive,
    resolve: resolveApproval,
    answer: resolveAnswer,
    out: ctx.io.out,
    ask: async (question, signal) => {
      const { createInterface } = await import("node:readline/promises");
      const own = rl === null;
      const reader = rl ?? createInterface({ input: process.stdin, output: process.stdout, terminal: true });
      // readline swallows Ctrl-C while it holds the terminal; without this a
      // Ctrl-C at the question would close the reader and leave the build
      // running. Forwarded, it is the same interrupt as anywhere else.
      const forward = (): void => {
        process.kill(process.pid, "SIGINT");
      };
      reader.once("SIGINT", forward);
      try {
        process.stdin.setRawMode?.(true);
        return await reader.question(question, { signal });
      } catch {
        return null;
      } finally {
        reader.off("SIGINT", forward);
        if (own) reader.close();
        else reader.pause();
        // Back to cooked mode, so a Ctrl-C during the rest of the build
        // reaches the process as SIGINT (see session()).
        process.stdin.setRawMode?.(false);
      }
    },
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
  const shell = ctx.driverName === "local" ? localShell() : null;
  if (shell !== null) io.out(shell.ok ? `  ✓ commands run in ${shell.label}` : `  ✗ ${shell.reason}`);

  // MCP is reported from the FILES only: doctor must not start programs a
  // project's .mcp.json names. `lampcode mcp` is what connects them. Never a
  // reason for doctor to fail — no server is required to build.
  if (ctx.driverName === "local") {
    const { loadLocalMcpConfig } = await import("../mcp/local-config.js");
    const { isTrusted, readTrust } = await import("../mcp/local-trust.js");
    const mcp = await loadLocalMcpConfig(ctx.projectDir);
    const trust = await readTrust();
    const unapproved = mcp.servers.filter((s) => !isTrusted(s, ctx.projectDir, trust.record));
    io.out(
      `  · MCP: ${mcp.servers.length} server${mcp.servers.length === 1 ? "" : "s"} configured` +
        (unapproved.length > 0 ? `, ${unapproved.length} waiting for \`lampcode mcp approve\`` : "") +
        (mcp.problems.length > 0 ? `, ${mcp.problems.length} not usable` : "") +
        (mcp.servers.length + mcp.problems.length > 0 ? ". `lampcode mcp` connects them and says why any fails." : ""),
    );
  }

  io.out("");
  io.out(`Records ${ctx.storeDir}`);
  for (const line of recordLimitations(ctx.storeDir)) io.out(`  · ${line}`);
  if (existsSync(join(ctx.projectDir, ".lampcode", "checkpoints")) || existsSync(join(ctx.projectDir, ".lampcode", "db"))) {
    io.out(`  · An older Lampcode left records inside this folder (.lampcode/). The next build moves them to ${ctx.storeDir}.`);
  }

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
    const model = process.env["LLM_MODEL_NAME"];
    if (pre.providerMode !== "anthropic" && model) io.out(describePricing(model));
  } else {
    for (const line of describePreflight(pre)) io.out(line);
  }

  return report.canBuild && pre.ok && (shell === null || shell.ok) ? 0 : 1;
}

/**
 * The checks every build-capable command runs first, cheapest and most certain
 * first: the version floor needs no filesystem, the toolchain probe no network,
 * the preflight no request. Only once all three pass is a dispatch made, so a
 * misconfigured machine costs nothing to find out about.
 *
 * Returns null when it is safe to go on; otherwise the exit code to return.
 */
async function readyToBuild(ctx: CommandContext): Promise<number | null> {
  const { io } = ctx;

  const report = await probeToolchain(ctx.projectDir);
  if (!report.canBuild) {
    for (const line of describeToolchain(report)) io.err(line);
    io.err("");
    io.err("Nothing has been started. Resolve the ✗ lines above and run this again.");
    return 1;
  }
  // Before any money is spent: a local build whose commands cannot run would
  // pay for a model that is then told every command failed.
  if (ctx.driverName === "local") {
    const shell = localShell();
    if (!shell.ok) {
      io.err(`✗ ${shell.reason}`);
      io.err("Nothing has been started.");
      return 1;
    }
  }

  const pre = buildPreflight(process.env, ctx.driverName);
  if (!pre.ok) {
    for (const line of describePreflight(pre)) io.err(line);
    return 1;
  }
  // Said once, before any money: a limit computed at a guessed price is not
  // the limit the person thinks it is. Not a refusal — their key, their call.
  const model = process.env["LLM_MODEL_NAME"];
  if (pre.providerMode !== "anthropic" && model && resolvePricing(model).source === "guess") io.err(describePricing(model));

  return null;
}

/**
 * Installs the three seams a local build runs on and returns one restore.
 *
 * It also opens the folder's records — the ONE database the terminal and the
 * window share (project-records.ts) — and closes them in `restore`. It throws
 * an error named `LocalDatabaseBusyError` when another Lampcode has the folder
 * open; every caller prints its message.
 *
 * Installed ONCE per command rather than once per build: a session runs many
 * builds through the same driver, store and reporter, and re-registering them
 * between turns would mean a window in which the process points at a store
 * that has gone away.
 */
export async function installPieces<R extends BuildReporter | null>(
  ctx: CommandContext,
  reporter: R,
): Promise<{ readonly reporter: R; readonly identity: LocalIdentity; readonly restore: () => Promise<void> }> {
  const { openProjectRecords } = await import("./project-records.js");
  const records = await openProjectRecords(ctx.projectDir, ctx.io.err);
  let seams: Awaited<ReturnType<typeof installSeams<R>>>;
  try {
    seams = await installSeams(ctx, reporter);
  } catch (err) {
    // A database left open would hold the folder's lock until the process exits.
    await records.close();
    throw err;
  }
  return {
    reporter: seams.reporter,
    identity: records.identity,
    restore: async () => {
      try {
        await seams.restore();
      } finally {
        await records.close();
      }
    },
  };
}

async function installSeams<R extends BuildReporter | null>(
  ctx: CommandContext,
  reporter: R,
): Promise<{ readonly reporter: R; readonly restore: () => Promise<void> }> {
  const { installSandboxDriver } = await import("../preview/driver-selection.js");
  const { setBuildStore } = await import("../server/build-store.js");
  const { setBuildReporter } = await import("../websocket/build-reporter.js");
  const { setUsageLedger, localDatabaseLedger } = await import("../agents/usage-ledger.js");

  // The seam gets the reporter WRAPPED so the conversation is recorded, as
  // the socket server records it on the web; the caller keeps the bare one,
  // because `flush()` and `outcomeFor()` live on it and not on the interface.
  const { recordEvent } = await import("../websocket/message-recorder.js");
  // No reporter: the caller's transport installs its own — the desktop
  // engine's socket server registers itself and records the conversation as
  // it does on the web.
  const restoreReporter = reporter === null ? () => undefined : setBuildReporter(withRecording(reporter, recordEvent));
  // The web's own store over the folder's database: the same seventeen
  // operations production runs, so a turn here is a row the window reads.
  const restoreStore = setBuildStore((await import("../server/build-store-postgres.js")).postgresBuildStore);
  // Usage is recorded in that database and never billed: `billsLampcode` is
  // false, so the waitlist and budget gates stay off (usage-ledger.ts).
  const restoreLedger = setUsageLedger(localDatabaseLedger);
  // The user's own MCP servers (P2). Only on the local driver: the e2b driver
  // generates an app in a remote sandbox, where a server on this machine is
  // the wrong place for its tools to act. Connected lazily, on the first turn,
  // so a session that is opened and closed starts no server at all.
  const { LocalMcpHub, setLocalMcpHub } = await import("../mcp/local-hub.js");
  const hub = ctx.driverName === "local" ? new LocalMcpHub(ctx.projectDir) : null;
  const restoreHub = setLocalMcpHub(hub);
  const hiddenEnv = await hiddenFromCommands(ctx.config);
  // Self-authored tools (P3): the catalogue is ~/.lampcode/tools and a tool
  // runs as a program on this machine. Only on the local driver — the e2b
  // driver runs them in its sandbox, as the web does. Nothing is installed on
  // the server, so the web keeps its database-and-sandbox backend.
  const { setSelfToolBackend } = await import("../agents/self-tool-backend.js");
  const { createLocalSelfToolBackend } = await import("./local-self-tools.js");
  const restoreSelfTools = setSelfToolBackend(
    ctx.driverName === "local" ? createLocalSelfToolBackend({ projectDir: ctx.projectDir, hiddenNames: hiddenEnv }) : null,
  );
  // Installed skills and plugins (2026-12-24): ~/.lampcode/skills and
  // ~/.lampcode/plugins. On BOTH drivers — the library is this person's, not
  // the sandbox's, and a terminal has no database for the web's tables.
  const { setSkillLibrary } = await import("../agents/skill-library.js");
  const { createLocalSkillLibrary } = await import("./local-skill-library.js");
  const restoreLibrary = setSkillLibrary(createLocalSkillLibrary());
  const installed = await installSandboxDriver(ctx.driverName, "--driver", {
    projectDir: ctx.projectDir,
    hiddenEnv,
  });

  return {
    reporter,
    // Async, and awaited by every caller: it stops the MCP servers this
    // command started and waits until their processes are gone. Fire-and-forget
    // let a one-shot build exit with its server still alive (e2e, 2026-12-22).
    restore: async () => {
      await hub?.close().catch(() => undefined);
      installed.restore();
      restoreSelfTools();
      restoreLibrary();
      restoreHub();
      restoreLedger();
      restoreStore();
      restoreReporter();
    },
  };
}

/**
 * What the model's commands must not inherit: every name Lampcode reads as its
 * own setting, and every name this terminal took from `~/.lampcode/config.json`
 * — that file is Lampcode's, whatever names it holds. A name the user's shell
 * or the project's .env set for their own app is theirs and still passes.
 */
/** Another Lampcode has this folder's database open. Matched by name: the
 *  class lives in a module this file reaches only dynamically. */
export function isBusy(err: unknown): boolean {
  return err instanceof Error && err.name === "LocalDatabaseBusyError";
}

/** The CLI's driver when `--driver` is absent — see the comment at the parse. */
export const CLI_DEFAULT_DRIVER = "local" as const;

/** One turn, whichever loop runs it. */
export type TurnRunner = (sessionId: string, projectId: string, prompt: string, userId: string) => Promise<void>;

/**
 * Which loop a turn runs on (phase 2, M2).
 *
 * `local` works in the user's repository through `runLocalAgent`; `e2b`
 * generates a new app in a remote sandbox through `runFastBuild`, as the web
 * product does. Imported dynamically, like every heavy module here, so
 * `--help` pulls neither (bite 9).
 */
export async function turnRunner(driverName: "e2b" | "local"): Promise<TurnRunner> {
  const run: TurnRunner =
    driverName === "local"
      ? (await import("../build/run-local-agent.js")).runLocalAgent
      : await (async () => {
          const { runFastBuild } = await import("../build/run-fast-build.js");
          return (sessionId, projectId, prompt, userId) => runFastBuild(sessionId, projectId, prompt, userId, false, true);
        })();
  // A terminal turn has no route in front of it, so it inserts the session
  // row the route inserts on the web and in the window (project-records.ts).
  const { startTurnRow } = await import("./project-records.js");
  return async (sessionId, projectId, prompt, userId) => {
    await startTurnRow({ userId, projectId }, sessionId, prompt);
    await run(sessionId, projectId, prompt, userId);
  };
}

export async function hiddenFromCommands(config: Pick<LoadedConfig, "sources">): Promise<string[]> {
  const { SETTING_NAMES } = await import("../server/config.js");
  const fromUserConfig = [...config.sources].filter(([, source]) => source === "user-config").map(([name]) => name);
  return [...new Set([...SETTING_NAMES, ...fromUserConfig])];
}

/** How long a finished build may wait for its conversation rows to land. */
export const SETTLE_HISTORY_MS = 5_000;

/**
 * Waits for the conversation rows this build started writing.
 *
 * The recorder writes fire-and-forget, which is right for a server that keeps
 * running and wrong for a process that exits the moment the build returns:
 * the summary row written on `build:complete` is the last one started, and the
 * one a follow-up turn most needs. Bounded, because a terminal that hangs on
 * its own transcript is worse than a forgotten turn — and the reason a write
 * failed has already been logged by the recorder.
 */
async function settleHistory(): Promise<void> {
  const { settleRecorder } = await import("../websocket/message-recorder.js");
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    settleRecorder(),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SETTLE_HISTORY_MS);
      timer.unref();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/**
 * Where this invocation's log is, as lines for the terminal — or none when
 * the log is on the terminal already (LAMPCODE_DEBUG=1). Phase 2, M5: the log
 * left the screen, so the screen has to say where it went, or a failure's
 * reason is somewhere the user was never told about (bite 25).
 */
export function logLines(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const path = env["LAMPCODE_LOG_FILE"]?.trim();
  return path ? [`Full log: ${path}`] : [];
}

async function stopOneShotProcesses(projectId: string, io: CliIo): Promise<void> {
  const { stopAllProcesses } = await import("../agents/tools/processes.js");
  const stopped = await stopAllProcesses(projectId).catch(() => 0);
  if (stopped > 0) {
    io.out(`Stopped ${stopped} background process(es) this build started; \`lampcode session\` keeps them running between turns.`);
  }
}

/** The lines `/where` prints, and the ones a session opens with. */
function whereLines(ctx: CommandContext, identity: LocalIdentity): string[] {
  return [
    ...describeIdentity(identity),
    "",
    ...logLines().flatMap((l) => [l, ""]),
    `Driver ${ctx.driverName}`,
    ctx.driverName === "local"
      ? `  builds in ${ctx.projectDir} on this machine. Per-tool network limits cannot be applied here, so an approved-and-limited tool will refuse to run rather than run unlimited.`
      : `  builds in a remote E2B sandbox. Your project's files are uploaded to it.`,
    "",
    `Records ${ctx.storeDir}`,
    ...recordLimitations(ctx.storeDir).map((l) => `  · ${l}`),
  ];
}

/**
 * Registers the two things an interrupt has to release, in the order that
 * matters. See `interrupt.ts` for the reasoning; the short version is that
 * steps run in reverse, so the record is written about a sandbox that has
 * already been told to stop, and the sandbox step must be registered only after
 * the build route has pulled `e2b-service` into the module graph, because
 * importing that module cold hangs (bite #9).
 *
 * `currentSession` is read at STOP time, not at registration time, so one pair
 * of steps covers every turn of a session rather than accumulating a pair per
 * turn.
 */
function registerCleanup(
  ctx: CommandContext,
  interrupt: ReturnType<typeof installInterruptHandler>,
  projectId: string,
  currentSession: () => string,
): void {
  interrupt.onStop({
    what: "recorded this build as interrupted",
    ifUnfinished: `The record in ${ctx.storeDir} may still say this build is running. Nothing is lost; the next build overwrites it.`,
    run: async () => {
      const { buildStore } = await import("../server/build-store.js");
      await buildStore().markBuildFailed(
        projectId,
        currentSession(),
        "Interrupted from the terminal before it finished.",
      );
    },
  });
  interrupt.onStop({
    what: ctx.driverName === "e2b" ? "stopped the remote sandbox" : "stopped the local dev servers",
    ifUnfinished:
      ctx.driverName === "e2b"
        ? "The sandbox may still be RUNNING AND BILLING on E2B until its own 30-minute idle timeout. Stop it from the E2B dashboard."
        : `A dev server may still be holding its port. ${portHint(process.platform, [5173, 3001])}`,
    run: async () => {
      const { killSandbox } = await import("../preview/e2b-service.js");
      await killSandbox(projectId);
    },
  });
  if (ctx.driverName === "local") {
    interrupt.onStop({
      what: "stopped the MCP servers this session started",
      ifUnfinished:
        "An MCP server Lampcode started may still be running. It is killed when Lampcode exits; if one survives, stop it by its process id.",
      run: async () => {
        const { localMcpHub } = await import("../mcp/local-hub.js");
        await localMcpHub()?.close();
      },
    });
  }
}

/**
 * `lampcode mcp` — what is configured and whether it connects; `lampcode mcp
 * approve <name|all>` — allow a project server to run here (P2). Listing
 * CONNECTS each trusted server, because "configured" and "works" are
 * different claims and only one of them answers "why does the agent not have
 * my tools". Never prints an env or header value.
 */
async function mcpCommand(io: CommandContext["io"], projectDir: string, arg: string): Promise<number> {
  const { loadLocalMcpConfig } = await import("../mcp/local-config.js");
  const { LocalMcpHub, describeServerStates } = await import("../mcp/local-hub.js");
  const { approveServers, trustPath } = await import("../mcp/local-trust.js");
  const config = await loadLocalMcpConfig(projectDir);

  if (arg.startsWith("approve ")) {
    const which = arg.slice("approve ".length).trim();
    const project = config.servers.filter((s) => s.scope === "project");
    const chosen = which === "all" ? project : project.filter((s) => s.name === which);
    if (chosen.length === 0) {
      io.err(
        which === "all"
          ? "This project's .mcp.json has no server that can be approved."
          : `"${which}" is not a server in this project's .mcp.json${config.servers.some((s) => s.name === which) ? " (it is in ~/.lampcode/mcp.json, which needs no approval)" : ""}.`,
      );
      return 1;
    }
    try {
      await approveServers(chosen, projectDir);
    } catch (err) {
      io.err(err instanceof Error ? err.message : String(err));
      return 1;
    }
    for (const s of chosen) {
      io.out(`✓ approved ${s.name}: ${s.kind === "stdio" ? `runs \`${[s.command, ...s.args].join(" ")}\`` : `reaches ${s.url}`}`);
    }
    io.out(`Recorded in ${trustPath()}. A change to its definition in .mcp.json needs approving again.`);
    return 0;
  }

  for (const f of config.files) io.out(`${f.state === "read" ? "·" : f.state === "absent" ? "·" : "✗"} ${f.scope}: ${f.path} (${f.state})`);
  if (config.servers.length === 0 && config.problems.length === 0) {
    io.out("No MCP servers are configured. Add one to .mcp.json (this project) or ~/.lampcode/mcp.json (this machine).");
    return 0;
  }
  const hub = new LocalMcpHub(projectDir);
  try {
    const states = await hub.start();
    for (const line of describeServerStates(states)) io.out(line);
    return states.some((s) => s.state === "failed" || s.state === "refused") ? 1 : 0;
  } finally {
    await hub.close();
  }
}

/**
 * Reverses the last turn's file changes in this folder (phase 2, M3). Reads
 * only the undo record beside the project — no model, no store, no network —
 * so it works with no configuration at all, which is when it is most needed.
 * Exit 1 when it refused or stopped partway, so a script does not read a
 * folder that was NOT put back as one that was.
 */
async function undo(io: CommandContext["io"], projectDir: string, force: boolean): Promise<number> {
  const { undoTurnWithMemory } = await import("../agents/project-memory.js");
  try {
    const { result, lines } = await undoTurnWithMemory(projectDir, { force });
    for (const line of lines) io.out(line);
    return result.refused || result.failure !== null ? 1 : 0;
  } catch (err) {
    io.err(`Undo failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function build(
  ctx: CommandContext & { readonly prompt: string; readonly color: boolean; readonly assumeYes: boolean },
): Promise<number> {
  const { io } = ctx;

  // 0. Ctrl-C is handled from the FIRST line, before anything exists to clean
  //    up. An interrupt during sandbox creation is the likeliest one of all,
  //    and installing the handler only once there is something to stop leaves
  //    exactly that window uncovered. With no steps registered the handler
  //    says nothing had been started, which is true and useful.
  const interrupt = installInterruptHandler({ io, exit: (code) => process.exit(code) });

  try {
    return await buildInner(ctx, interrupt);
  } finally {
    interrupt.restore();
  }
}

async function buildInner(
  ctx: CommandContext & { readonly prompt: string; readonly color: boolean; readonly assumeYes: boolean },
  interrupt: ReturnType<typeof installInterruptHandler>,
): Promise<number> {
  const { io } = ctx;

  const notReady = await readyToBuild(ctx);
  if (notReady !== null) return notReady;

  const identity = localIdentity(ctx.projectDir);
  const approver = await terminalApprover(ctx, null);
  let pieces: Awaited<ReturnType<typeof installPieces<TerminalReporter>>>;
  try {
    pieces = await installPieces(
      ctx,
      new TerminalReporter({
        write: ctx.io.out,
        color: ctx.color,
        onApprovalRequired: approver.onApprovalRequired,
        onQuestionAsked: approver.onQuestionAsked,
      }),
    );
  } catch (err) {
    if (isBusy(err)) {
      io.err((err as Error).message);
      return 1;
    }
    throw err;
  }

  try {
    for (const line of describeIdentity(identity)) io.out(line);
    io.out("");

    // The build loop. Imported here, not at the top, because this module is
    // also what `--help` runs through: a static import would make printing
    // usage pull Drizzle, Redis and the whole route graph (bite #9).
    const runTurn = await turnRunner(ctx.driverName);
    registerCleanup(ctx, interrupt, identity.projectId, () => identity.sessionId);

    await runTurn(identity.sessionId, identity.projectId, ctx.prompt, identity.userId);
    pieces.reporter.flush();
    await settleHistory();
    const code = exitCodeForBuild(pieces.reporter, identity.sessionId, io);
    if (code !== 0) for (const l of logLines()) io.err(l);
    return code;
  } catch (err) {
    io.err("");
    io.err(`The build stopped: ${err instanceof Error ? err.message : String(err)}`);
    for (const l of logLines()) io.err(l);
    return 1;
  } finally {
    // A one-shot build ends here, and so would anything it left running —
    // stopped by name, failed build or not, rather than left holding a port.
    if (ctx.driverName === "local") await stopOneShotProcesses(identity.projectId, io);
    await pieces.restore();
  }
}

/**
 * The interactive session.
 *
 * Everything heavy is set up ONCE — the toolchain probe, the preflight, the
 * three seams, the build route's import, the interrupt handler — and each turn
 * only mints a fresh `sessionId`. A session row is one run; the project is the
 * directory, so the build loop's own history and memory carry between turns
 * without anything new being invented.
 */
async function session(
  ctx: CommandContext & { readonly color: boolean; readonly assumeYes: boolean },
): Promise<number> {
  const { io } = ctx;

  // Refused rather than attempted: a prompt loop fed by a pipe reads the pipe
  // as answers and then hits EOF, which looks like the tool ignoring its input.
  if (!process.stdin.isTTY) {
    io.err("A session needs a terminal to read from, and this input is not one.");
    io.err(`Use \`lampcode build "<prompt>"\` for a single build that can be scripted or piped.`);
    return 2;
  }

  const notReady = await readyToBuild(ctx);
  if (notReady !== null) return notReady;

  const interrupt = installInterruptHandler({ io, exit: (code) => process.exit(code) });

  // One identity for the project; one fresh session id per turn.
  const base = localIdentity(ctx.projectDir);
  let turn = base;

  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const approver = await terminalApprover(ctx, rl);
  let pieces: Awaited<ReturnType<typeof installPieces<TerminalReporter>>>;
  try {
    pieces = await installPieces(
      ctx,
      new TerminalReporter({
        write: ctx.io.out,
        color: ctx.color,
        onApprovalRequired: approver.onApprovalRequired,
        onQuestionAsked: approver.onQuestionAsked,
      }),
    );
  } catch (err) {
    rl.close();
    interrupt.restore();
    if (isBusy(err)) {
      io.err((err as Error).message);
      return 1;
    }
    throw err;
  }

  try {
    const runTurn = await turnRunner(ctx.driverName);
    registerCleanup(ctx, interrupt, base.projectId, () => turn.sessionId);

    const { runSession } = await import("./session.js");
    const result = await runSession({
      io,
      banner: [
        `lampcode — interactive session in ${ctx.projectDir}`,
        "",
        ...whereLines(ctx, base),
        "",
        // Said once, not per turn. Typing a prompt IS the ask; a confirmation
        // on every turn turns a conversation into a form. What it must not do
        // is leave the cost unsaid.
        `Every prompt you type runs a REAL build and spends real money, up to the`,
        `configured ceiling per build (MAX_BUILD_COST_USD, default $1.00).`,
        "",
        ctx.assumeYes
          ? `--yes: installs, deletes and other asking commands run without asking. Refused ones stay refused.`
          : `Installs, deletes and other changing commands ask you first (y/N). /undo reverses a turn's file changes.`,
        "",
        `/help for commands. Ctrl-D or /exit to leave.`,
        "",
      ],
      readLine: async () => {
        try {
          return await rl.question("lampcode> ");
        } catch {
          // readline rejects on close — Ctrl-C at an empty prompt, or the
          // stream ending. Both mean "no more input", which is not an error.
          return null;
        }
      },
      describeWhere: () => whereLines(ctx, base),
      undo: async (force) => {
        const { undoTurnWithMemory } = await import("../agents/project-memory.js");
        return (await undoTurnWithMemory(ctx.projectDir, { force })).lines;
      },
      memory: async () => (await import("../agents/project-memory.js")).memoryLines(ctx.projectDir),
      skills: async () => (await import("./skills-command.js")).skillsLines(ctx.projectDir, localIdentity(ctx.projectDir).userId),
      forget: async () => (await import("../agents/project-memory.js")).forgetLines(ctx.projectDir),
      mcp: async () => {
        const { localMcpHub, describeServerStates } = await import("../mcp/local-hub.js");
        const hub = localMcpHub();
        if (hub === null) return ["MCP servers are used on the local driver only; this session runs on e2b."];
        const lines = describeServerStates(await hub.start());
        return lines.length > 0 ? lines : ["No MCP servers are configured. Add one to .mcp.json (this project) or ~/.lampcode/mcp.json (this machine)."];
      },
      showConfig: () => {
        for (const line of describeConfig(ctx.config, [...PREFLIGHT_VARS])) io.out(line);
      },
      runDoctor: () => doctor(ctx),
      runBuild: async (prompt) => {
        // A fresh session id per turn: the store keys a record by it, and two
        // turns of the same project must not write over each other's record.
        turn = localIdentity(ctx.projectDir);
        // readline and the reporter both write to stdout; without this the
        // prompt redraws itself in the middle of the build's output.
        rl.pause();
        // And the terminal goes back to COOKED mode for the build. readline
        // leaves it raw when paused, and in raw mode Ctrl-C is a byte in a
        // paused stream, not a signal: measured 2026-12-21 in a pty, a Ctrl-C
        // during a build reached no handler at all, so the interrupt cleanup
        // this file's banner promises never ran — and the ^C then closed the
        // session the moment the prompt came back.
        process.stdin.setRawMode?.(false);
        try {
          await runTurn(turn.sessionId, base.projectId, prompt, base.userId);
          pieces.reporter.flush();
          // Before the next prompt can be typed: the next turn reads this
          // one's rows back, and a row still in flight is a turn forgotten.
          await settleHistory();
          const code = exitCodeForBuild(pieces.reporter, turn.sessionId, io);
          if (code !== 0) for (const l of logLines()) io.err(l);
          return code;
        } catch (err) {
          io.err("");
          io.err(`The build stopped: ${err instanceof Error ? err.message : String(err)}`);
          for (const l of logLines()) io.err(l);
          return 1;
        } finally {
          process.stdin.setRawMode?.(true);
          rl.resume();
        }
      },
    });
    return result.exitCode;
  } finally {
    rl.close();
    await pieces.restore();
    interrupt.restore();
  }
}
