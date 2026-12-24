import { randomUUID } from "node:crypto";
import { isUserWorkspace, noteWorkspaceCommand, runShellCommand } from "../../preview/e2b-service.js";
import { classifyShellCommand, redactShellOutput } from "../../verify/shell-policy.js";
import { createPendingApproval, resolveApproval, APPROVAL_TIMEOUT_MS } from "../pending-approvals.js";
import { buildReporter, requireReporter } from "../../websocket/build-reporter.js";
import { logger } from "../../server/logger.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * Run a command in the sandbox.
 *
 * The policy is in `src/verify/shell-policy.ts` and it is the real work; this
 * is the plumbing between it, the approval gate the MCP write proxies already
 * use, and the executor. Three things happen here and nowhere else:
 *
 *  - a REFUSED command never reaches the sandbox, and the model is told why in
 *    a sentence it can act on, naming the tool that does the job properly;
 *  - an APPROVAL-tier command waits for the user, exactly as a write to their
 *    GitHub does, and a timeout is a denial;
 *  - everything that comes back is REDACTED before it becomes a tool result —
 *    including the output of commands that looked harmless, because the output
 *    of `npm run build` can carry a connection string in an error message.
 */
/** The longest a single shell command may run, in seconds. */
export const MAX_COMMAND_SECONDS = 600;

/**
 * The deadline for one command. In the user's own folder the default is two
 * minutes, because a first `npm install` or a project generator routinely
 * takes longer than the sandbox's one; the model may ask for up to ten. A
 * value that is not a positive number is the default, never "no limit": a NaN
 * deadline never fires (bite 26).
 */
export function commandTimeoutMs(raw: unknown, userFolder: boolean): number {
  const fallback = userFolder ? 120 : 60;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  const seconds = Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), MAX_COMMAND_SECONDS) : fallback;
  return seconds * 1000;
}

export const shellHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => {
  const projectId = ctx.projectId;
  if (!projectId) return "Error: no project sandbox is attached to this build.";

  const command = typeof args["command"] === "string" ? args["command"].trim() : "";
  if (!command) return "Error: `command` is required.";

  const verdict = classifyShellCommand(command);

  // A question changes nothing and asks nothing: only reading commands run,
  // and a type check, which writes nothing either. Everything else is refused
  // here, never sent to an approval, because a person who asked a question has
  // not agreed to a change (2026-12-24).
  if (ctx.queryMode && !questionMayRun(command, verdict.tier)) {
    return (
      `Error: not run — while answering a question, shell runs only commands that read ` +
      `(git log, git diff, git blame, git status, cat, ls, grep, rg, npm ls) and a type check ` +
      `(npx tsc --noEmit). This one ${verdict.tier === "refused" ? "is refused anywhere" : "could change the project"}` +
      `. Answer from what you can read, and say what you could not run.`
    );
  }

  if (verdict.tier === "refused") {
    // Logged with the command, because a refusal is the single most useful
    // line in a build's log when someone asks later what the agent tried.
    logger.warn({ sessionId: ctx.sessionId, projectId, command: command.slice(0, 200) }, "[shell] refused");
    return `Refused: ${verdict.reason}`;
  }

  if (verdict.tier === "approval") {
    const refusal = await askForCommandApproval(command, verdict.reason, ctx, "shell");
    if (refusal !== null) return refusal;
  }

  // In the user's own folder, a command that may change something is written
  // into the turn's undo record BEFORE it runs, so `/undo` can name it as the
  // one thing it did not reverse (turn-journal.ts, rule 3). If that record
  // cannot be saved, the command does not run — the same rule as a file.
  if (verdict.tier !== "read" && isUserWorkspace(projectId)) {
    try {
      await noteWorkspaceCommand(projectId, command);
    } catch (err) {
      return `Not run: ${err instanceof Error ? err.message : String(err)}.`;
    }
  }

  const timeoutMs = commandTimeoutMs(args["timeout_seconds"], isUserWorkspace(projectId));
  const result = await runShellCommand(projectId, command, timeoutMs);
  if (!result.ran) {
    return (
      "The sandbox is not available, so nothing was run — and nothing can be: the type " +
      "check, the tests and the dev server all live inside it. read_logs still works. " +
      "This is infrastructure, not your code: do not rewrite working files to chase it."
    );
  }

  // Redacted even on the quiet path. `npm run build` can print a connection
  // string in a stack trace, and a tool result goes to the model, the chat and
  // build_messages at once — there is no taking it back afterwards.
  const out = redactShellOutput(
    [result.stdout, result.stderr].filter((part) => part.trim()).join("\n"),
    result.secrets,
  );
  if (out.redacted > 0) {
    logger.info(
      { sessionId: ctx.sessionId, projectId, redacted: out.redacted },
      "[shell] secrets removed from command output",
    );
  }

  const status = result.timedOut === true
    ? `TIMED OUT after ${Math.round(timeoutMs / 1000)} s and was stopped. A server, watcher or game that keeps running belongs in start_process, not shell; a long install or build can be given more time with timeout_seconds (up to ${MAX_COMMAND_SECONDS}).`
    : result.exitCode === 0 ? "exit 0" : `exit ${result.exitCode}`;
  const body = out.text.trim() || "(no output)";
  const note = out.redacted > 0
    ? `\n\n${out.redacted} secret value(s) were removed from this output. They are in the sandbox's .env; you do not need them and must not try to read them.`
    : "";
  return `$ ${command}\n${status}\n\n${body}${note}`;
};

/**
 * Asks the person to approve one approval-tier command, the same way for every
 * tool that runs one (shell, start_process). Null means approved; a string is
 * the refusal to hand back to the model.
 */
export async function askForCommandApproval(
  command: string,
  reason: string,
  ctx: ToolExecutionContext,
  toolName: string,
): Promise<string | null> {
  const projectId = ctx.projectId ?? "";
  const sessionId = ctx.sessionId ?? "";
  const toolCallId = ctx.toolCallId ?? randomUUID();

  // Same fail-all rule as the MCP write proxies: once the user has denied
  // something this turn, the rest of the turn is denied without asking
  // again. Half of a sequence of changes is worse than none of it.
  if (ctx.writeDenied?.value) return "Cancelled: a previous action was denied this turn.";

  const pending = createPendingApproval(toolCallId, sessionId);
  let asked = false;
  try {
    requireReporter("build:write_action_approval_required").emitToRoom(sessionId, "build:write_action_approval_required", {
      toolCallId,
      serverSlug: "sandbox",
      toolName,
      toolInput: { command },
      timeoutMs: APPROVAL_TIMEOUT_MS,
      tier: "approval",
      tierNote: isUserWorkspace(projectId)
        ? `Runs in your project folder: ${reason}.`
        : `Runs a command in this project's sandbox: ${reason}.`,
      sessionId,
    });
    asked = true;
  } catch {
    // Nobody is listening, so nobody can answer. Deny.
    resolveApproval(toolCallId, sessionId, false);
  }

  let approved = false;
  if (asked) {
    // The deadline is cleared once answered: left armed, it held a finished
    // one-shot `lampcode build` open for the rest of the two minutes.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    approved = await Promise.race([
      pending,
      new Promise<boolean>((resolve) => {
        deadline = setTimeout(() => {
          resolveApproval(toolCallId, sessionId, false);
          resolve(false);
        }, APPROVAL_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(deadline));
  }

  if (!approved) {
    if (ctx.writeDenied) ctx.writeDenied.value = true;
    try {
      buildReporter()?.emitToRoom(sessionId, "build:write_action_denied", {
        toolCallId, toolName, serverSlug: "sandbox", sessionId,
      });
    } catch { /* ws unavailable */ }
    return "Denied: the user did not approve that command. Carry on without it, or do the same thing with a tool that does not need approval.";
  }
  return null;
}

/**
 * Whether a question may run this command. The read tier, plus a type check
 * written plainly: `tsc --noEmit` (through npx or not, with an optional
 * `-p <config>`) emits nothing by definition. Tests are NOT here: a test run
 * writes a snapshot that does not exist yet and caches into the project.
 */
export function questionMayRun(command: string, tier: string): boolean {
  if (tier === "read") return true;
  return /^(?:npx\s+)?tsc\s+--noEmit(?:\s+(?:-p|--project)\s+[\w./-]+)?(?:\s+--pretty\s+false)?$/.test(command.trim());
}
