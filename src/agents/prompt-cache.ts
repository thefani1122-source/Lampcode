/**
 * How much of this build's prompt the provider served from its own cache.
 *
 * WHY THIS NUMBER IS WORTH STORING. The model is stateless: every round
 * re-sends the whole conversation, which is why cost grows with the build
 * rather than with the request. The only mechanism that makes that cheaper is
 * PROMPT CACHING — the provider keeps the key/value vectors for a prefix it has
 * already read, and re-reading that prefix costs about a tenth. It does not
 * stop the tokens being sent or counted; it stops them being recomputed.
 *
 * The gateway has always read `prompt_tokens_details.cached_tokens` off the
 * response and priced it. Nothing ever reported it, so the one lever that
 * makes a long build affordable has never been observed on a real build. This
 * module turns those raw counters into a figure with its own caveats attached,
 * because the raw ratio is easy to misread in three specific ways.
 *
 * 1. ZERO CAN MEAN "NOT REPORTED". `cached_tokens ?? 0` collapses "the
 *    provider says nothing was cached" into "the provider does not report
 *    caching at all". Those are opposite findings — one is a problem to fix,
 *    the other is a blind spot — so a build where the field never appeared
 *    reports `hitRatio: null` and says why. Same rule as the checks card: a
 *    gate that did not run is not a gate that failed.
 *
 * 2. ROUND ONE CANNOT HIT. There is nothing to reuse on the first request of a
 *    session, so a one-round dispatch with no cache hit is not a finding.
 *
 * 3. COMPACTION BREAKS THE PREFIX. A cache matches from the START of the
 *    prompt. The compactor rewrites older tool results IN PLACE, so from the
 *    first rewritten message onward the prefix is new text and must be read at
 *    full price again. A low ratio on a compacted build is therefore expected,
 *    and the note says so rather than leaving someone to read it as waste.
 *    Whether compaction is a net saving — fewer tokens, but a cache miss on
 *    everything after the rewrite — is exactly what this measurement is for.
 *    It has not been measured.
 */

export interface PromptCacheInput {
  /** Prompt tokens billed across every round of the dispatch. */
  inputTokens: number;
  /** The part of them the provider said came from its cache. */
  cachedInputTokens: number;
  /** Did any response carry the cached-tokens field at all? */
  reported: boolean;
  /** How many times the conversation was compacted during the dispatch. */
  compactions: number;
  /** Rounds the dispatch actually used. */
  rounds: number;
}

export interface PromptCacheSummary {
  inputTokens: number;
  cachedInputTokens: number;
  /** 0..1, or null when the question cannot be answered from what came back. */
  hitRatio: number | null;
  compactions: number;
  rounds: number;
  /** Why hitRatio is null, when it is. */
  unknownReason: string | null;
  /** One line a log or a card can print without explaining it again. */
  note: string;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function summarisePromptCache(input: PromptCacheInput): PromptCacheSummary {
  const base = {
    inputTokens: input.inputTokens,
    cachedInputTokens: input.cachedInputTokens,
    compactions: input.compactions,
    rounds: input.rounds,
  };

  if (!input.reported) {
    return {
      ...base,
      hitRatio: null,
      unknownReason: "the provider did not report cached prompt tokens on any round",
      note: "prompt cache: not reported by the provider — this build says nothing about whether the prefix was reused",
    };
  }
  if (input.inputTokens <= 0) {
    return {
      ...base,
      hitRatio: null,
      unknownReason: "no prompt tokens were billed, so there is no ratio to take",
      note: "prompt cache: no prompt tokens billed",
    };
  }

  // A provider reporting more cached than billed is reporting something we do
  // not understand. Clamping keeps the figure readable; the reason keeps it
  // honest, because silently clamping would hide a provider bug.
  const overReported = input.cachedInputTokens > input.inputTokens;
  const hitRatio = round3(Math.min(1, Math.max(0, input.cachedInputTokens / input.inputTokens)));
  const percent = Math.round(hitRatio * 100);

  const caveats: string[] = [];
  if (input.rounds <= 1) caveats.push("one round, so there was no earlier prefix to reuse");
  if (input.compactions > 0) {
    caveats.push(
      `${input.compactions} compaction${input.compactions === 1 ? "" : "s"} rewrote earlier rounds, which breaks the cached prefix from that point`,
    );
  }
  if (overReported) caveats.push("the provider reported more cached tokens than it billed");

  return {
    ...base,
    hitRatio,
    unknownReason: null,
    note:
      `prompt cache: ${percent}% of ${input.inputTokens} prompt tokens served from cache` +
      (caveats.length > 0 ? ` (${caveats.join("; ")})` : ""),
  };
}
