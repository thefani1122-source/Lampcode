/**
 * What a model costs, and how sure we are (2026-12-25).
 *
 * The table moved here from token-tracker.ts unchanged, so the terminal's
 * preflight can ask "is this model priced?" without importing the database
 * client. One table, read by both.
 *
 * Why the question matters off the web: a person running Lampcode with their
 * OWN key may name any model, and a miss falls to DEFAULT_PRICING ($1/$4). The
 * spending ceiling is enforced against that number, so for a model costing
 * $15/$75 a "$1" ceiling lets about $19 through, silently. The person can now
 * DECLARE the price, and the terminal says which of the three it is using —
 * listed, declared or guessed.
 */

export interface ModelPrice {
  inputPerM: number;
  outputPerM: number;
  cachedInputPerM?: number;
}

export const MODEL_PRICING: Record<
  string,
  { inputPerM: number; outputPerM: number; cachedInputPerM?: number }
> = {
  // Claude 4.x
  "anthropic/claude-opus-4-6":   { inputPerM: 15.00, outputPerM: 75.00 },
  "anthropic/claude-sonnet-4-6": { inputPerM: 3.00,  outputPerM: 15.00 },
  "anthropic/claude-haiku-4-5":  { inputPerM: 0.25,  outputPerM: 1.25  },
  // Legacy 4.5 entries
  "anthropic/claude-opus-4-5":   { inputPerM: 15.00, outputPerM: 75.00 },
  "anthropic/claude-sonnet-4-5": { inputPerM: 3.00,  outputPerM: 15.00 },
  // Kimi
  // Rates as shown on the Modal Shared Endpoint's own usage page
  // (prompt $3.00 / cached prompt $0.30 / completion $15.00 per MTok).
  // Cached prompt IS modelled now: modal-gateway reads
  // `prompt_tokens_details.cached_tokens` and computeUsage bills it at
  // CACHED_INPUT_RATIO, which for Kimi K3 works out at exactly its published
  // $0.30. Before that, an agentic build — which resends the whole conversation
  // each round — was costed as if every repeated prefix token were fresh, and
  // overstated by several times: the provider dashboard read $0.42 across a day
  // of builds while this put a single build at $0.555.
  "moonshotai/kimi-k3":          { inputPerM: 3.00,  outputPerM: 15.00 },
  // ── Azure OpenAI, GPT-6 family (added 2026-11-29) ────────────────────────
  // Short-context Global Standard rates from Azure's own pricing page. The key
  // is `model.toLowerCase()` of LLM_MODEL_NAME, which on Azure is the
  // DEPLOYMENT name — so these only hit when the deployment is named after the
  // model, which is Foundry's default and what this account uses.
  //
  // Added together rather than one at a time because this budget is being
  // shopped between them, and a miss is silent: DEFAULT_PRICING is $1/$4, so
  // gpt-6-astra would be costed at a TWELFTH of its real output rate and
  // MAX_BUILD_COST_USD would let roughly $37 through a $3 ceiling.
  //
  // No cachedInputPerM: Azure's published cached rate is exactly
  // CACHED_INPUT_RATIO (1/10) of input and its cache-write rate exactly
  // CACHE_WRITE_RATIO (1.25x), for every row here — checked against the
  // pricing page, not assumed.
  "gpt-6-astra":                 { inputPerM: 10.00, outputPerM: 50.00 },
  "gpt-6.2-astra":               { inputPerM: 8.00,  outputPerM: 40.00 },
  "gpt-6-sol":                   { inputPerM: 2.00,  outputPerM: 10.00 },
  "gpt-6.1-sol":                 { inputPerM: 2.00,  outputPerM: 10.00 },
  "gpt-6.1-terra":               { inputPerM: 1.00,  outputPerM: 5.00  },
  "gpt-6-luna":                  { inputPerM: 0.10,  outputPerM: 0.50  },
  // Foundry Models sold by Azure, not Azure OpenAI. Deployment name as created.
  "kimi-k3.1-pro":               { inputPerM: 2.30,  outputPerM: 11.50 },
  // The SAME model on Amazon Bedrock, keyed by its inference-profile ids.
  // The lookup below is an exact match on LLM_MODEL_NAME, and on Bedrock that
  // value is "global.moonshotai.kimi-k3", not "moonshotai/kimi-k3" — a miss
  // falls to DEFAULT_PRICING ($1.00/$4.00) with only a warning, so every build
  // would be costed at roughly a third of its real price. That understates the
  // MAX_BUILD_COST_USD guard and the credits deducted, in silence. This is the
  // same wrong-row failure as the 2026-09-28 modelUsed bug, one layer along.
  // Bedrock's published cache rates are exactly CACHED_INPUT_RATIO (1/10) and
  // CACHE_WRITE_RATIO (1.25x) of these, so no explicit cachedInputPerM is
  // needed — checked against the model card, not assumed.
  "global.moonshotai.kimi-k3":   { inputPerM: 3.00,  outputPerM: 15.00 }, // Global CRIS
  "moonshotai.kimi-k3":          { inputPerM: 3.00,  outputPerM: 15.00 },
  "us.moonshotai.kimi-k3":       { inputPerM: 3.30,  outputPerM: 16.50 }, // US CRIS
  "in.moonshotai.kimi-k3":       { inputPerM: 3.30,  outputPerM: 16.50 }, // IN CRIS
  // K2.5 is what this account can actually reach — K3 answers "not available
  // for this account" on Bedrock (confirmed in the console playground, not
  // just through our API). Rates are REGION-SPECIFIC and this row is Sydney,
  // the region configured: US regions are $0.60/$3.00 and several others
  // $0.72/$3.60, so moving region without moving this row misprices the build.
  // K2.5 has no Geo or Global inference profile at all, hence the bare id.
  "moonshotai.kimi-k2.5":        { inputPerM: 0.618, outputPerM: 3.09  }, // ap-southeast-2
  // MiniMax — agent-native, and on Bedrock it is HALF K2.5's price. Same
  // region caveat: these are Sydney rates (US regions are $0.30/$1.20,
  // London $0.47/$1.86), so a region move needs this row moved with it.
  "minimax.minimax-m2.5":        { inputPerM: 0.31,  outputPerM: 1.24  }, // ap-southeast-2
  "moonshotai/kimi-k2.7-code":   { inputPerM: 0.95,  outputPerM: 4.00  },
  "moonshotai/kimi-k2.6":        { inputPerM: 0.60,  outputPerM: 2.50  },
  "moonshotai/kimi-k2":          { inputPerM: 0.60,  outputPerM: 2.50  },
  // GLM (Z.ai rates)
  "zai-org/glm-5.3":             { inputPerM: 1.40,  outputPerM: 4.40  },
  "zai-org/glm-5.3-flash":       { inputPerM: 1.40,  outputPerM: 4.40  },
  // DeepSeek
  "deepseek/deepseek-v4-pro":    { inputPerM: 0.55,  outputPerM: 2.19  },
  "deepseek/deepseek-v4-flash":  { inputPerM: 0.14,  outputPerM: 0.28  },
  "deepseek/deepseek-r1":        { inputPerM: 0.55,  outputPerM: 2.19  },
  "deepseek/deepseek-chat":      { inputPerM: 0.27,  outputPerM: 1.10  },
  // OpenAI
  "openai/gpt-4o":               { inputPerM: 5.00,  outputPerM: 15.00 },
  "openai/gpt-4o-mini":          { inputPerM: 0.15,  outputPerM: 0.60  },
  // Bare format (no anthropic/ prefix) — matches model-gateway.ts dispatch
  // claude-sonnet-5 pricing: same per-token rate as claude-sonnet-4-6 (Anthropic
  // confirms per-token pricing is unchanged between the two; only the tokenizer
  // changed, producing ~30% more tokens for the same text).
  "claude-sonnet-5":              { inputPerM: 3.00,  outputPerM: 15.00 },
  "claude-opus-4-8":             { inputPerM: 15.00, outputPerM: 75.00 },
  "claude-opus-4-7":             { inputPerM: 15.00, outputPerM: 75.00 },
  "claude-opus-4-6":             { inputPerM: 15.00, outputPerM: 75.00 },
  "claude-sonnet-4-6":           { inputPerM: 3.00,  outputPerM: 15.00 },
  "claude-haiku-4-5":            { inputPerM: 0.25,  outputPerM: 1.25  },
  "claude-haiku-4-5-20251001":   { inputPerM: 0.25,  outputPerM: 1.25  },
};

export const DEFAULT_PRICING: { inputPerM: number; outputPerM: number; cachedInputPerM?: number } =
  { inputPerM: 1.00, outputPerM: 4.00 };

export type PricingSource = "table" | "declared" | "guess";

export interface ResolvedPricing {
  pricing: ModelPrice;
  source: PricingSource;
  /** A declaration that was present and could not be used, in words. */
  problem?: string;
}

const PRICE_VARS = ["LLM_PRICE_INPUT_PER_M", "LLM_PRICE_OUTPUT_PER_M", "LLM_PRICE_CACHED_INPUT_PER_M"] as const;

/**
 * A price per million tokens read from the environment. `Number`, never
 * `parseFloat`: "3.0 dollars" is a typo to report, not a 3 (bite 26). Zero is
 * allowed — a model on the person's own machine costs nothing — and NaN,
 * negative and infinite are refused, because a NaN in the ceiling's
 * comparison is no ceiling at all.
 */
function price(raw: string | undefined): number | null | "absent" {
  if (raw === undefined || raw.trim() === "") return "absent";
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * The price for `model`: a DECLARED one when the person set both input and
 * output prices and `model` is the one they configured (LLM_MODEL_NAME — a
 * declaration says nothing about the small model, which has its own row or
 * none), else the table row, else the guess. A declaration wins over the
 * table because it is the person's own account: on Azure the key is the
 * DEPLOYMENT name, and a renamed deployment silently takes another model's row.
 */
export function resolvePricing(model: string, env: Record<string, string | undefined> = process.env): ResolvedPricing {
  const key = model.toLowerCase();
  const listed = MODEL_PRICING[key];
  const fallback = (problem?: string): ResolvedPricing => listed
    ? { pricing: listed, source: "table", ...(problem ? { problem } : {}) }
    : { pricing: DEFAULT_PRICING, source: "guess", ...(problem ? { problem } : {}) };

  const configured = (env["LLM_MODEL_NAME"] ?? "").trim().toLowerCase();
  const anySet = PRICE_VARS.some((v) => price(env[v]) !== "absent");
  if (!anySet || configured === "" || configured !== key) return fallback();

  const values = PRICE_VARS.map((v) => price(env[v]));
  const bad = PRICE_VARS.filter((_, i) => values[i] === null);
  if (bad.length > 0) return fallback(`${bad.join(" and ")} must be a number of dollars per million tokens, 0 or more`);
  const [input, output, cached] = values;
  if (typeof input !== "number" || typeof output !== "number") {
    return fallback("LLM_PRICE_INPUT_PER_M and LLM_PRICE_OUTPUT_PER_M must BOTH be set for a declared price to be used");
  }
  return {
    pricing: { inputPerM: input, outputPerM: output, ...(typeof cached === "number" ? { cachedInputPerM: cached } : {}) },
    source: "declared",
  };
}

/** One line for a person deciding whether the spending limit means anything. */
export function describePricing(model: string, env: Record<string, string | undefined> = process.env): string {
  const r = resolvePricing(model, env);
  const rate = `$${r.pricing.inputPerM}/$${r.pricing.outputPerM} per million input/output tokens`;
  const note = r.problem ? ` (${r.problem})` : "";
  switch (r.source) {
    case "declared":
      return `· Pricing for ${model}: ${rate}, as you declared it.`;
    case "table":
      return `· Pricing for ${model}: ${rate}, from Lampcode's own price list${note}.`;
    case "guess":
      return `⚠ Pricing for ${model}: unknown to Lampcode, so costs and the spending limit are computed at a GUESSED ${rate}${note}. ` +
        "Set LLM_PRICE_INPUT_PER_M and LLM_PRICE_OUTPUT_PER_M to your provider's prices for a limit that means what it says.";
  }
}
