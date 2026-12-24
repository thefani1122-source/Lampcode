/**
 * research — a read-only look-up in a FRESH context, returning only its
 * conclusion (2026-12-24).
 *
 * WHY. A long build or review pays for every byte it has read on every round
 * after: reading twenty files to answer "where is the auth check done?" leaves
 * twenty files in the conversation for the rest of the turn, and the compactor
 * then shortens exactly the results the work depends on. Claude Code's answer
 * is a subagent: the search happens somewhere else and only the answer comes
 * back. This is that, bounded on every side:
 *
 *  - READ-ONLY. The sub-dispatch runs as a question (`queryMode`), so it is
 *    offered only the read tools and its shell runs only reading commands —
 *    the same gate a user's question gets, not a second one.
 *  - IT DOES NOT NEST. A research dispatch is not offered `research`, and the
 *    handler refuses at depth one as well, for the race where it is named.
 *  - IT SPENDS THE PARENT'S MONEY, VISIBLY. Its ceiling is the smaller of
 *    RESEARCH_MAX_USD and what the parent has left, and its cost is added to
 *    the parent's loop, so the two together cannot pass the build's ceiling.
 *  - IT IS SILENT. Its prose is a report to the agent that asked; none of it
 *    reaches the user's chat or the session's stored tool rows.
 */
import { currentProjectFiles } from "../file-deletion.js";
import { logger } from "../../server/logger.js";
import type { ToolHandler } from "./registry.js";

/** The most one look-up may spend. A real build costs $0.30–0.85 in all. */
export const RESEARCH_MAX_USD = 0.15;
/** Rounds inside one look-up. */
export const RESEARCH_MAX_ROUNDS = 12;
/** Below this the parent has too little left to fund a useful look-up. */
export const RESEARCH_MIN_USD = 0.02;
/** The answer handed back is clipped here: it is meant to be a conclusion. */
export const RESEARCH_ANSWER_CHARS = 6_000;

export const researchHandler: ToolHandler = async (args, ctx) => {
  const question = typeof args["question"] === "string" ? args["question"].trim() : "";
  if (question === "") return "Error: `question` is required — say what to find out, and what a good answer contains.";
  if ((ctx.researchDepth ?? 0) > 0) return "Error: research cannot start another research. Answer from what you have found.";
  if (!ctx.spend || !ctx.sessionId) return "Error: research is not available in this dispatch.";

  const remaining = ctx.spend.remainingUsd();
  if (remaining < RESEARCH_MIN_USD) {
    return `Error: only $${remaining.toFixed(3)} of this turn's budget is left, too little for a look-up. Read the files yourself.`;
  }
  const budget = Math.min(RESEARCH_MAX_USD, remaining);
  const local = ctx.agentType === "local_agent";

  // Imported here, not at the top: the dispatcher imports the tool registry,
  // which would make this a cycle at load time.
  const { getDispatcher } = await import("../dispatcher.js");
  const files = currentProjectFiles(ctx.projectFiles, ctx.generatedFiles ?? {}, ctx.deletedFiles);
  try {
    const result = await getDispatcher().dispatch({
      agentType: local ? "local_agent" : "query",
      usageCategory: "build",
      provider: ctx.provider ?? "modal",
      task: {
        description:
          "RESEARCH TASK — from the agent working on this project, not from the user.\n" +
          "Find out what it asks by reading the code; change nothing. Reply with the answer only: " +
          "the conclusion first, then the evidence as file paths with line numbers, then anything " +
          "you could not establish. No greeting, no offer of further help, no advice to the user.\n\n" +
          `QUESTION: ${question}`,
        outputFormat: "markdown",
      },
      sessionId: ctx.sessionId,
      ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}),
      ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
      ...(ctx.projectSkillDir !== undefined ? { projectSkillDir: ctx.projectSkillDir } : {}),
      projectFiles: files,
      enableTools: true,
      queryMode: true,
      agenticBuild: false,
      maxRounds: RESEARCH_MAX_ROUNDS,
      researchDepth: 1,
      userPrompt: question,
      costGuard: { cumulativeUsd: 0, maxUsd: budget },
    });
    ctx.spend.add(result.costUsd);
    const answer = (result.finalContent || result.content).trim();
    const cut = result.turnsExhausted || result.budgetExhausted
      ? `\n\n(The look-up stopped at its ${result.budgetExhausted ? `$${budget.toFixed(2)} budget` : `${RESEARCH_MAX_ROUNDS}-round limit`}; this is what it had found.)`
      : "";
    const read = (result.toolOutcomes ?? []).length;
    const body = answer === ""
      ? "The look-up ended without an answer."
      : answer.length > RESEARCH_ANSWER_CHARS
        ? `${answer.slice(0, RESEARCH_ANSWER_CHARS)}\n[… ${answer.length - RESEARCH_ANSWER_CHARS} more characters cut]`
        : answer;
    logger.info({ sessionId: ctx.sessionId, costUsd: result.costUsd, budget, tools: read }, "[research] look-up finished");
    return `Research (${read} tool call${read === 1 ? "" : "s"}, $${result.costUsd.toFixed(3)}):\n${body}${cut}`;
  } catch (err) {
    return `Error: the look-up failed: ${err instanceof Error ? err.message : String(err)}`;
  }
};

