/**
 * Which model answers which question.
 *
 * THE PROBLEM. On the OpenAI-compatible path every dispatch runs on
 * `LLM_MODEL_NAME`, whatever its `agentType` says, because `MODEL_TIERS`
 * holds first-party Anthropic names that this path never uses (CLAUDE.md
 * bite #14). So `gpt-6-astra` at $10 in / $50 out answers "is this prompt an
 * edit or a new build?" — a closed question with a checkable answer — at the
 * same rate as it writes the application. `gpt-6-luna` is $0.10 / $0.50: a
 * hundredth of the output rate, with unqualified tool calling.
 *
 * THE RULE THAT KEEPS QUALITY SAFE. A cheap model is given only work where a
 * wrong answer is CAUGHT rather than shipped:
 *
 *   - its own dispatch, with no build transcript, so no style or decision from
 *     the build leaks in and nothing of the build's leaks out;
 *   - a closed question whose answer is parsed, so a bad answer fails to parse
 *     and the caller's existing retry or deterministic backstop takes over;
 *   - never a line of the user's code.
 *
 * Nothing that writes, edits, reviews or audits code is eligible, and this
 * module is the only place that decides, so "just this once" cannot happen in
 * a caller.
 *
 * IT IS OPT-IN, AND OFF BY DEFAULT. With `LLM_SMALL_MODEL_NAME` unset, every
 * dispatch resolves to exactly the model it resolves to today — this file
 * changes no behaviour until the owner sets one variable, and reverts by
 * clearing it. The Anthropic path is never touched: there `MODEL_TIERS` is
 * real and a silent swap would contradict it.
 *
 * BILLING MUST USE THE SAME ANSWER. `MODEL_PRICING` is an exact lookup on the
 * model name, and a miss falls through to a guess with only a warning. If a
 * dispatch runs on the small model and is costed against the big one, every
 * figure the product reports about that dispatch is wrong — so the dispatcher
 * resolves once and uses that one name for the request AND for the cost.
 */
import type { AgentTaskType } from "./model-gateway.js";

/**
 * The agent types eligible for a cheap model.
 *
 * `classify` exists for exactly this: the build classifier and the prompt
 * intent pass. Both ask one closed question, return JSON, and already have a
 * second attempt plus a deterministic fallback behind them. They were using
 * `planning` and `acceptance`, which also carry the real build planner and
 * the completion audit — routing those two to a cheap model would have
 * degraded work that decides what gets built and whether it was built.
 */
export const SMALL_AGENT_TYPES: ReadonlySet<AgentTaskType> = new Set<AgentTaskType>([
  "classify",
]);

export function isSmallAgentType(agentType: AgentTaskType): boolean {
  return SMALL_AGENT_TYPES.has(agentType);
}

export interface ModelResolution {
  /** The model name to send, and to bill against. */
  model: string;
  /** Whether the small model was chosen, for the log line. */
  usedSmall: boolean;
}

export function resolveDispatchModel(opts: {
  agentType: AgentTaskType;
  provider: "anthropic" | "modal";
  /** What this path would use with no routing at all. */
  configuredModel: string;
  /** `LLM_SMALL_MODEL_NAME`, or undefined when the owner has not set one. */
  smallModel: string | undefined;
}): ModelResolution {
  const big = { model: opts.configuredModel, usedSmall: false };

  // The Anthropic path picks per tier from MODEL_TIERS and means it.
  if (opts.provider !== "modal") return big;
  // Off by default.
  if (!opts.smallModel || opts.smallModel.trim() === "") return big;
  // The same name is not a route; saying it is would put "usedSmall" in a log
  // where nothing was routed.
  if (opts.smallModel === opts.configuredModel) return big;
  if (!isSmallAgentType(opts.agentType)) return big;

  return { model: opts.smallModel, usedSmall: true };
}
