/**
 * Running a self-authored tool: the order of operations, and nothing else.
 *
 * This file exists for one reason. The risky part of running a tool is not the
 * plan and not the policy — both of those are pure and already covered. The
 * risky part is the SEQUENCE: the egress limit has to be applied BEFORE the
 * command, the restore has to happen even when the command throws, a path
 * outside the tools root has to stop the write, a non-zero exit has to arrive
 * as a result rather than as a failure, and a timeout has to be told apart
 * from a crash. Get any of those backwards and the approval card's "Internet:
 * no" becomes a lie, or a tool run leaves the sandbox with the wrong network
 * for everything that follows.
 *
 * None of that can be tested while it lives inside `e2b-service.ts`:
 *   - that module reads its sandbox from a module-level map, so there is
 *     nothing to substitute, and
 *   - importing it outside the server process hangs (CLAUDE.md, bite #9),
 *     because it pulls in config, Redis and the E2B SDK.
 *
 * So the sequence lives here, takes its sandbox as an argument, and is
 * described by the narrowest interface that fits — three methods. A test
 * passes a fake that records the call order; `e2b-service.ts` passes the real
 * E2B sandbox, which satisfies the same three methods, and keeps only the
 * plumbing: warm-up, the map lookup, the secret list.
 *
 * `ToolSandbox` is deliberately NOT the E2B type. It is the subset this
 * sequence uses. If E2B's shape changes, the compiler points at the one line
 * in `e2b-service.ts` that passes the real sandbox, instead of at this logic.
 */

import type { ToolRunPlan, ToolRunOutcome, NetworkSetting, NotRunReason } from "./tool-run-plan.js";
import { SELF_TOOL_ROOT } from "../agents/tool-manifest.js";

/** How long the `mkdir -p` is given. Not a tool's own budget. */
export const MKDIR_TIMEOUT_MS = 15_000;

export interface ToolSandboxCommandResult {
  exitCode?: number | undefined;
  stdout?: string | undefined;
  stderr?: string | undefined;
}

export interface ToolSandboxRunOptions {
  timeoutMs?: number | undefined;
  envs?: Record<string, string> | undefined;
}

/**
 * The only three things this sequence asks of a sandbox. The real E2B sandbox
 * has all three; a fake needs nothing more.
 */
export interface ToolSandbox {
  commands: {
    run(command: string, options?: ToolSandboxRunOptions): Promise<ToolSandboxCommandResult>;
  };
  files: {
    write(path: string, content: string): Promise<unknown>;
  };
  updateNetwork(update: NetworkSetting): Promise<unknown>;
}

/** Just enough of a logger to record the two things worth recording. */
export interface ToolRunLog {
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

/**
 * The outcome of a run that never happened. Spelled out once so that every
 * early return reports the same thing, and so that the timeout bound and the
 * missing secret names survive a run that did not start — the caller still has
 * to be able to say WHY nothing ran.
 */
export function blankToolOutcome(plan: ToolRunPlan, notRunReason: NotRunReason = "no-sandbox"): ToolRunOutcome {
  return {
    notRunReason,
    ran: false,
    exitCode: null,
    stdout: "",
    stderr: "",
    networkEnforced: false,
    restoreFailed: false,
    timedOut: false,
    timeoutMsUsed: plan.timeoutMs,
    missingSecretsReported: plan.missingSecrets,
  };
}

/**
 * Paths the sequence refuses to write, in the order given.
 *
 * This is not the security boundary — the sandbox is. It is a disagreement
 * detector: every path here is produced by the planner, so anything outside
 * the tools root means the planner and this file have drifted apart, and the
 * correct response is to write nothing rather than to write somewhere else.
 */
export function pathsOutsideToolRoot(files: Record<string, string>): string[] {
  return Object.keys(files).filter(
    (path) => !path.startsWith(`${SELF_TOOL_ROOT}/`) || path.includes(".."),
  );
}

/**
 * Read a thrown command error. A non-zero exit code arrives as a throw in the
 * E2B SDK, and it is a RESULT: a self-test that fails is exactly what the
 * caller asked to find out. Only an error with no exit code and no output is
 * a genuine failure to run.
 */
function readCommandError(err: unknown): {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  carriedOutput: boolean;
} {
  const e = err as { exitCode?: number; stdout?: string; stderr?: string; message?: string; name?: string };
  const message = String(e?.message ?? "");
  const timedOut = e?.name === "TimeoutError" || /timed?\s*out/i.test(message);
  const carriedOutput = typeof e?.exitCode === "number" || typeof e?.stdout === "string";
  if (carriedOutput) {
    return { exitCode: e.exitCode ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? message, timedOut, carriedOutput };
  }
  return { exitCode: null, stdout: "", stderr: message, timedOut, carriedOutput };
}

/**
 * Materialise a tool, apply its egress limit, run it, and put the sandbox's
 * network back — in that order, with the restore in a `finally` so it happens
 * whether the command succeeded, failed, or timed out.
 *
 * Returns facts. It never decides whether the run was good enough; that is the
 * caller's job, and `networkEnforced` is the field that stops a run being
 * reported as if the limits held when they did not.
 */
export async function executeToolRun(
  sandbox: ToolSandbox,
  materialise: Record<string, string>,
  plan: ToolRunPlan,
  log: ToolRunLog,
  context: Record<string, unknown> = {},
): Promise<ToolRunOutcome> {
  const files = { ...materialise, ...plan.write };

  const stray = pathsOutsideToolRoot(files);
  if (stray.length > 0) {
    log.error({ ...context, path: stray[0] }, "[e2b] refused to write a tool file outside the tools root");
    return blankToolOutcome(plan, "path-refused");
  }

  try {
    await sandbox.commands.run(`mkdir -p '${plan.scratchDir}'`, { timeoutMs: MKDIR_TIMEOUT_MS });
    await Promise.all(Object.entries(files).map(([path, content]) => sandbox.files.write(path, content)));
  } catch (err) {
    log.warn({ ...context, err }, "[e2b] could not materialise a tool into the sandbox");
    return blankToolOutcome(plan, "materialise-failed");
  }

  // The limit goes on BEFORE the command, and the command does not run
  // without it.
  //
  // This was the other way round until 2026-12-05: a failed update let the run
  // proceed and reported it as "unverified". A live build then showed what
  // that costs. The egress update was refused (a malformed allowlist, see
  // NetworkSetting.denyOut), so a tool the user had approved for
  // api.themoviedb.org ran with the sandbox's full network — and the only
  // trace was a warn row on the receipt, after the fact. An approval is a
  // limit the user agreed to, not a preference: if it cannot be applied, the
  // honest outcome is that nothing runs.
  let networkEnforced = false;
  try {
    await sandbox.updateNetwork(plan.network);
    networkEnforced = true;
  } catch (err) {
    log.error(
      { ...context, err },
      "[e2b] refused to run a tool whose approved network limits could not be applied",
    );
  }

  const refused = blankToolOutcome(plan, "network-refused");
  if (!networkEnforced) {
    // The restore still runs: the update is atomic, so nothing should have
    // changed, but putting the sandbox back is cheap and assuming is not.
    try {
      await sandbox.updateNetwork(plan.restore);
    } catch (err) {
      log.error({ ...context, err }, "[e2b] could not restore the sandbox network after a refused tool run");
      return { ...refused, restoreFailed: true };
    }
    return refused;
  }

  // Past this point the run happened, so there is no reason it did not.
  const { notRunReason: _unused, ...ranBlank } = refused;
  let out: ToolRunOutcome = { ...ranBlank, ran: true, networkEnforced };
  try {
    const r = await sandbox.commands.run(plan.command, {
      timeoutMs: plan.timeoutMs,
      ...(Object.keys(plan.env).length > 0 ? { envs: plan.env } : {}),
    });
    out = { ...out, exitCode: r.exitCode ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  } catch (err) {
    const read = readCommandError(err);
    out = {
      ...out,
      exitCode: read.exitCode,
      stdout: read.stdout,
      stderr: read.stderr,
      timedOut: read.timedOut,
      // A timeout is a run that happened and was cut off. An error with no
      // exit code and no output never started.
      ran: read.carriedOutput || read.timedOut,
    };
  } finally {
    // The whole sandbox shares one egress configuration, so leaving a tool's
    // limit in place would silently apply it to the build that follows.
    try {
      await sandbox.updateNetwork(plan.restore);
    } catch (err) {
      out = { ...out, restoreFailed: true };
      log.error({ ...context, err }, "[e2b] could not restore the sandbox network after a tool run");
    }
  }

  return out;
}
