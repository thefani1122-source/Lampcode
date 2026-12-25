/**
 * Cases for computeUsage. Run by `npm test`.
 *
 * This is the function that decides what a build cost, which feeds the cost
 * guard that aborts builds, the credits deducted from a user, and any price
 * ever set from `usage_usd`. It had no cases at all, and it has been wrong in
 * both directions:
 *
 *  - On the OpenAI-compatible path it billed every input token at the full
 *    rate, so an agentic build resending the conversation each round was
 *    overstated several times over — the provider dashboard read $0.42 across a
 *    day while this put one build at $0.555.
 *  - On the Anthropic path it read only `input_tokens`, which EXCLUDES cache
 *    reads and cache writes, so cache reads — most of an agentic build's input —
 *    were billed as free.
 *
 * The two providers' conventions differ, which is why the contract is that
 * `inputTokens` is the TOTAL and the cache figures are subsets of it.
 */

import { TokenTracker } from "../src/agents/token-tracker.js";

const t = new TokenTracker();

let failures = 0;
function near(name: string, got: number, want: number, tol = 1e-9): void {
  if (Math.abs(got - want) <= tol) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${got}\n    want: ${want}`);
}
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}

// Kimi K3, the model actually serving builds: $3.00 input / $15.00 output per
// MTok, cached prompt $0.30 — a tenth, which is what CACHED_INPUT_RATIO assumes
// when a row declares no explicit cached rate.
const KIMI = "moonshotai/kimi-k3";

// ── No cache: the simple case ─────────────────────────────────────────────────

near(
  "fresh input and output are priced at the headline rates",
  t.computeUsage(KIMI, 1_000_000, 1_000_000).costUsd,
  3.0 + 15.0,
);
near("zero tokens cost nothing", t.computeUsage(KIMI, 0, 0).costUsd, 0);

// ── Cache reads are a discount, and they are a subset of the total ────────────

// 1M prompt tokens of which 900k came from cache: 100k fresh at $3 + 900k at
// $0.30. Billing all of it fresh would be $3.00 — the overstatement that
// aborted a build at a ceiling it had not reached.
near(
  "a mostly-cached prompt costs a fraction of a fresh one",
  t.computeUsage(KIMI, 1_000_000, 0, 900_000).costUsd,
  0.1 * 3.0 + 0.9 * 0.3,
);
check(
  "the cached count is reported back",
  t.computeUsage(KIMI, 1_000_000, 0, 900_000).cachedInputTokens,
  900_000,
);
near(
  "a fully-cached prompt is billed entirely at the cached rate",
  t.computeUsage(KIMI, 1_000_000, 0, 1_000_000).costUsd,
  0.3,
);

// Defensive: a provider reporting more cached than total, or a negative, must
// not produce a negative bill or a credit.
near(
  "cached above the total is clamped, never negative",
  t.computeUsage(KIMI, 100_000, 0, 500_000).costUsd,
  0.1 * 0.3,
);
near(
  "a negative cached count is ignored",
  t.computeUsage(KIMI, 1_000_000, 0, -5_000).costUsd,
  3.0,
);

// ── Cache writes are a PREMIUM, not a discount ───────────────────────────────
// Anthropic bills a cache write at 1.25x input. Treating it as a discount, or
// ignoring it, both understate the first round of a cached conversation.

near(
  "a cache write costs more than fresh input, not less",
  t.computeUsage(KIMI, 1_000_000, 0, 0, 1_000_000).costUsd,
  3.0 * 1.25,
);
near(
  "reads and writes in one call are priced separately",
  // 1M total: 200k written at 1.25x, 700k read at 0.1x, 100k fresh.
  t.computeUsage(KIMI, 1_000_000, 0, 700_000, 200_000).costUsd,
  0.1 * 3.0 + 0.7 * 0.3 + 0.2 * 3.0 * 1.25,
);
near(
  "a write that would overflow the total is clamped against the read",
  t.computeUsage(KIMI, 100_000, 0, 90_000, 500_000).costUsd,
  0.09 * 0.3 + 0.01 * 3.0 * 1.25,
);

// ── The convention that makes the two providers comparable ───────────────────
// An Anthropic round reporting input_tokens=1k, cache_read=99k is normalised by
// the gateway to promptTokens=100k with cachedPromptTokens=99k. Priced that way
// it is cheap; priced the OLD way — input_tokens alone, cache read dropped —
// the 99k would have been free.
const anthropicNormalised = t.computeUsage(KIMI, 100_000, 0, 99_000).costUsd;
const anthropicOldWay = t.computeUsage(KIMI, 1_000, 0, 0).costUsd;
near("normalised Anthropic usage prices the cache read", anthropicNormalised, 0.001 * 3.0 + 0.099 * 0.3);
check(
  "dropping the cache read would have under-billed",
  anthropicOldWay < anthropicNormalised,
  true,
);

// ── An unknown model must not silently bill as free ──────────────────────────

const unknown = t.computeUsage("some-model-nobody-priced", 1_000_000, 1_000_000);
check("an unknown model still produces a non-zero cost", unknown.costUsd > 0, true);
// Model ids arrive with whatever casing a dashboard uses; a miss would fall
// back to a guess, so the lookup is case-insensitive.
near(
  "model lookup is case-insensitive",
  t.computeUsage("moonshotai/Kimi-K3", 1_000_000, 0).costUsd,
  t.computeUsage(KIMI, 1_000_000, 0).costUsd,
);

check(
  "totalTokens is input plus output",
  t.computeUsage(KIMI, 1_000, 500).totalTokens,
  1_500,
);

// ── the Azure GPT-6 rows, added 2026-11-29 ──────────────────────────────────
// DEFAULT_PRICING is $1/$4 and a miss is silent, so an unpriced gpt-6-astra
// build is costed at a TWELFTH of its real output rate — and MAX_BUILD_COST_USD
// is enforced against that number, so a $3 ceiling would pass roughly $37 of
// real spend. On a $200 credit that is the difference between ~11 builds and
// thinking there are 60.
near("gpt-6-astra input is $10/M", t.computeUsage("gpt-6-astra", 1_000_000, 0).costUsd, 10.0);
near("gpt-6-astra output is $50/M", t.computeUsage("gpt-6-astra", 0, 1_000_000).costUsd, 50.0);
near("gpt-6-luna is the cheap one", t.computeUsage("gpt-6-luna", 0, 1_000_000).costUsd, 0.5);
near("gpt-6.1-terra sits between", t.computeUsage("gpt-6.1-terra", 0, 1_000_000).costUsd, 5.0);
near("kimi-k3.1-pro output is $11.50/M", t.computeUsage("kimi-k3.1-pro", 0, 1_000_000).costUsd, 11.5);

// The lookup lowercases, and Foundry deployment names are typed by hand.
near(
  "a deployment name's casing does not change the bill",
  t.computeUsage("Kimi-K3.1-Pro", 0, 1_000_000).costUsd,
  11.5,
);

// The whole point of the rows: none of them may silently read as $1/$4.
for (const m of ["gpt-6-astra", "gpt-6.2-astra", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "kimi-k3.1-pro"]) {
  const got = t.computeUsage(m, 0, 1_000_000).costUsd;
  check(`${m} is priced, not falling through to DEFAULT_PRICING`, got !== 4.0, true);
}

// Azure publishes cached input at exactly a tenth, which is what
// CACHED_INPUT_RATIO already applies — so the rows need no explicit override.
near(
  "gpt-6-astra cached input bills at Azure's published $1/M",
  t.computeUsage("gpt-6-astra", 1_000_000, 0, 1_000_000).costUsd,
  1.0,
);


// ── Declared prices (2026-12-25) ─────────────────────────────────────────────
// A person on their own key can name any model; an unlisted one is billed at a
// $1/$4 guess and the spending ceiling is enforced against the guess. The
// person can declare the price, and every surface says which was used.
{
  const mp = await import("../src/agents/model-pricing.js");
  const yes = (name: string, cond: boolean, detail = ""): void => {
    if (cond) console.log(`✔ ${name}`);
    else { failures += 1; console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`); }
  };
  const env = (extra: Record<string, string>) => ({ LLM_MODEL_NAME: "their-model", ...extra });

  const guess = mp.resolvePricing("their-model", env({}));
  yes("an unlisted, undeclared model is a GUESS, at the default", guess.source === "guess" && guess.pricing.outputPerM === 4);
  const declared = mp.resolvePricing("Their-Model", env({ LLM_PRICE_INPUT_PER_M: "15", LLM_PRICE_OUTPUT_PER_M: "75" }));
  yes("a declared price is used for the configured model, whatever its casing",
    declared.source === "declared" && declared.pricing.inputPerM === 15 && declared.pricing.outputPerM === 75, JSON.stringify(declared));
  yes("…and wins over the table, since a renamed Azure deployment takes another model's row",
    mp.resolvePricing("gpt-6-sol", { LLM_MODEL_NAME: "gpt-6-sol", LLM_PRICE_INPUT_PER_M: "9", LLM_PRICE_OUTPUT_PER_M: "9" }).source === "declared");
  yes("a declaration says nothing about ANOTHER model (the small one keeps its own row or none)",
    mp.resolvePricing("gpt-6-luna", env({ LLM_PRICE_INPUT_PER_M: "15", LLM_PRICE_OUTPUT_PER_M: "75" })).source === "table");
  for (const bad of ["three", "3.0 dollars", "-1", "Infinity", "NaN"]) {
    const r = mp.resolvePricing("their-model", env({ LLM_PRICE_INPUT_PER_M: bad, LLM_PRICE_OUTPUT_PER_M: "1" }));
    yes(`"${bad}" is refused, named, and never becomes a price`, r.source === "guess" && /LLM_PRICE_INPUT_PER_M/.test(r.problem ?? "") && Number.isFinite(r.pricing.inputPerM), JSON.stringify(r));
  }
  const half = mp.resolvePricing("their-model", env({ LLM_PRICE_INPUT_PER_M: "2" }));
  yes("an input price alone is not a declaration, and says so", half.source === "guess" && /BOTH/.test(half.problem ?? ""));
  yes("zero is a real price (a model on the person's own machine)",
    mp.resolvePricing("their-model", env({ LLM_PRICE_INPUT_PER_M: "0", LLM_PRICE_OUTPUT_PER_M: "0" })).source === "declared");

  // The bill follows the declaration — through the tracker, not a copy of it.
  const before = { ...process.env };
  Object.assign(process.env, { LLM_MODEL_NAME: "their-model", LLM_PRICE_INPUT_PER_M: "15", LLM_PRICE_OUTPUT_PER_M: "75" });
  try {
    near("the tracker bills a declared model at the declared rate", t.computeUsage("their-model", 1_000_000, 1_000_000).costUsd, 90);
  } finally {
    for (const k of ["LLM_MODEL_NAME", "LLM_PRICE_INPUT_PER_M", "LLM_PRICE_OUTPUT_PER_M"]) {
      if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
    }
  }
  yes("the doctor line says GUESSED for an unknown model and names the remedy",
    /GUESSED/.test(mp.describePricing("their-model", env({}))) && /LLM_PRICE_INPUT_PER_M/.test(mp.describePricing("their-model", env({}))));
  yes("…and says where a listed price came from", /price list/.test(mp.describePricing("gpt-6-sol", { LLM_MODEL_NAME: "gpt-6-sol" })));
}

console.log(failures === 0 ? "\nall cases passed" : `\n${failures} case(s) failed`);
process.exit(failures === 0 ? 0 : 1);
