import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentTasks, type UsageCategory } from "../db/schema.js";
import { logger } from "../server/logger.js";
import { resolvePricing } from "./model-pricing.js";

// ── Pricing table (USD per 1M tokens) ────────────────────────────────────────

// What a provider charges for a prompt token it served from cache, as a share
// of its normal input rate. Anthropic reads cache at a tenth, and Kimi K3 is
// $0.30 against $3.00 — the same tenth — so this is the rate to assume when a
// model has no explicit entry.
const CACHED_INPUT_RATIO = 0.1;

// What a provider charges to WRITE a prompt token into its cache. Anthropic
// bills a cache write at 1.25x the normal input rate; providers that do not
// charge separately report no write tokens, so this never applies to them.
const CACHE_WRITE_RATIO = 1.25;

// ── Result types ──────────────────────────────────────────────────────────────

export interface TokenUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  /** Part of inputTokens the provider served from its own cache. */
  cachedInputTokens?: number;
}

export interface SessionUsage {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  taskCount: number;
}

// Credit alert threshold: warn when a single task costs more than this
const ALERT_THRESHOLD_USD = 0.50;

// ── TokenTracker ──────────────────────────────────────────────────────────────

export class TokenTracker {
  /** Create an agent_tasks row before the API call starts. Returns the task ID. */
  async begin(
    sessionId: string,
    agentType: string,
    modelUsed: string,
    tierUsed: number,
    userId?: string | undefined,
    projectId?: string | undefined,
    usageCategory?: UsageCategory | undefined,
  ): Promise<string> {
    const id = randomUUID();
    await db.insert(agentTasks).values({
      id,
      sessionId,
      userId: userId ?? null,
      projectId: projectId ?? null,
      agentType,
      usageCategory: usageCategory ?? null,
      modelUsed,
      tierUsed,
      status: "running",
      startedAt: new Date(),
    });
    return id;
  }

  /** Update the agent_tasks row once the stream is complete. */
  async complete(
    taskId: string,
    usage: TokenUsage,
  ): Promise<void> {
    await db
      .update(agentTasks)
      .set({
        status: "complete",
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costUsd: usage.costUsd,
        completedAt: new Date(),
      })
      .where(eq(agentTasks.id, taskId));

    if (usage.costUsd >= ALERT_THRESHOLD_USD) {
      logger.warn(
        { taskId, costUsd: usage.costUsd, model: usage.model },
        "Agent task cost alert: approaching credit limit",
      );
    }
  }

  /** Mark a task as failed with an error message. */
  async fail(taskId: string, error: string): Promise<void> {
    await db
      .update(agentTasks)
      .set({ status: "failed", error, completedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  /** Compute usage from raw token counts + model name. */
  computeUsage(
    model: string,
    /** TOTAL prompt tokens, cache included. Both gateways normalise to this —
     *  see the usage chunk in model-gateway.ts for why that needs saying. */
    inputTokens: number,
    outputTokens: number,
    /** Prompt tokens the provider served from ITS cache, as reported in the
     *  usage response. Counted inside inputTokens, billed far cheaper. */
    cachedInputTokens = 0,
    /** Prompt tokens written INTO the provider's cache on this call. Also
     *  inside inputTokens, but billed ABOVE the normal rate, not below. */
    cacheWriteTokens = 0,
  ): TokenUsage {
    // Case-insensitive: model ids arrive from config and provider dashboards
    // with whatever casing they use there (e.g. "moonshotai/Kimi-K3"), and a
    // miss here silently falls back to DEFAULT_PRICING rather than failing —
    // so a casing difference becomes a wrong bill, not an error.
    const { pricing, source, problem } = resolvePricing(model);
    if (source === "guess") {
      logger.warn(
        { model, ...(problem ? { problem } : {}) },
        "No pricing entry for this model — billing at DEFAULT_PRICING, which is a guess. Add it to MODEL_PRICING, " +
          "or declare LLM_PRICE_INPUT_PER_M and LLM_PRICE_OUTPUT_PER_M.",
      );
    }
    // An agentic build resends the whole conversation every round, so most
    // input tokens are a prefix the provider already has and charges a
    // fraction for. Billing all of them at the full rate overstated a build by
    // several times over — enough that a 14-round build was aborted at a $3
    // "ceiling" it had probably not reached. Only tokens the provider itself
    // reports as cached are discounted; anything unreported is billed in full.
    const cached = Math.max(0, Math.min(cachedInputTokens, inputTokens));
    const written = Math.max(0, Math.min(cacheWriteTokens, inputTokens - cached));
    const fresh = Math.max(0, inputTokens - cached - written);
    const cachedPerM = pricing.cachedInputPerM ?? pricing.inputPerM * CACHED_INPUT_RATIO;
    const costUsd =
      (fresh / 1_000_000) * pricing.inputPerM +
      (cached / 1_000_000) * cachedPerM +
      (written / 1_000_000) * pricing.inputPerM * CACHE_WRITE_RATIO +
      (outputTokens / 1_000_000) * pricing.outputPerM;

    return {
      model,
      inputTokens,
      outputTokens,
      cachedInputTokens: cached,
      totalTokens: inputTokens + outputTokens,
      costUsd: Math.round(costUsd * 1_000_000) / 1_000_000, // 6 decimal places
    };
  }

  /** Approximate token count for a string (4 chars ≈ 1 token). */
  estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }

  /** Aggregate all agent task usage for a session from the database. */
  async getSessionUsage(sessionId: string): Promise<SessionUsage> {
    const rows = await db
      .select({
        inputTokens: agentTasks.inputTokens,
        outputTokens: agentTasks.outputTokens,
        costUsd: agentTasks.costUsd,
      })
      .from(agentTasks)
      .where(eq(agentTasks.sessionId, sessionId));

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;

    for (const row of rows) {
      totalInputTokens += row.inputTokens ?? 0;
      totalOutputTokens += row.outputTokens ?? 0;
      totalCostUsd += row.costUsd ?? 0;
    }

    return {
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      taskCount: rows.length,
    };
  }
}
