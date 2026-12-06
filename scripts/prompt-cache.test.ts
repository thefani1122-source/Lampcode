/**
 * What a build is allowed to claim about the provider's prompt cache.
 *
 * The gateway has always read `prompt_tokens_details.cached_tokens` and priced
 * it at a tenth. Nothing ever reported it, so the one mechanism that makes a
 * long build affordable had never been observed on a real build. These cases
 * cover the three ways the raw ratio misleads: a zero that means "not
 * reported", a first round that could not have hit, and a compaction that
 * rewrote the prefix the cache matches on.
 */
import { summarisePromptCache } from "../src/agents/prompt-cache.js";

let failed = 0;
function ok(name: string, cond: boolean, why = ""): void {
  if (cond) { console.log(`✔ ${name}`); return; }
  failed += 1;
  console.log(`✘ ${name}`);
  if (why) console.log(`    ${why}`);
}

const input = (over: Partial<Parameters<typeof summarisePromptCache>[0]> = {}) =>
  summarisePromptCache({
    inputTokens: 100_000, cachedInputTokens: 70_000,
    reported: true, compactions: 0, rounds: 12, ...over,
  });

// -- 1. A reported figure ---------------------------------------------------
{
  const s = input();
  ok("the ratio is the cached share of what was billed", s.hitRatio === 0.7);
  ok("nothing is flagged as unknown", s.unknownReason === null);
  ok("the note names the share and the size", /70%/.test(s.note) && /100000/.test(s.note));
  ok("a clean build's note carries no caveat", !s.note.includes("("));
}

// -- 2. ZERO IS NOT THE SAME AS UNREPORTED. The rule. ----------------------
{
  const silent = input({ reported: false, cachedInputTokens: 0 });
  ok("a provider that never reported the field yields NULL, not 0",
     silent.hitRatio === null,
     "0% would read as 'the prefix is never reused' — a finding nobody established");
  ok("and it says the provider is the reason",
     (silent.unknownReason ?? "").includes("did not report"));
  ok("the note does not quote a percentage it does not have",
     !/%/.test(silent.note));

  const reportedZero = input({ reported: true, cachedInputTokens: 0 });
  ok("a provider that reported zero DOES yield 0, because that is an answer",
     reportedZero.hitRatio === 0 && reportedZero.unknownReason === null,
     "this is the real finding — the prefix is not being reused — and it must not hide behind 'unknown'");
}

// -- 3. Round one cannot hit ----------------------------------------------
{
  const first = input({ rounds: 1, cachedInputTokens: 0 });
  ok("a single-round dispatch says why a miss was inevitable",
     /no earlier prefix/.test(first.note),
     "there is nothing to reuse on the first request of a session");
  ok("but the figure is still reported", first.hitRatio === 0);
}

// -- 4. Compaction breaks the prefix --------------------------------------
{
  const compacted = input({ compactions: 3, cachedInputTokens: 20_000 });
  ok("the note says compaction rewrote earlier rounds",
     /3 compactions/.test(compacted.note) && /breaks the cached prefix/.test(compacted.note),
     "a low ratio on a compacted build is expected, not waste — without this the number gets misread");
  ok("one compaction is not called 'compactions'",
     /1 compaction rewrote/.test(input({ compactions: 1 }).note));
  ok("the ratio itself is untouched by the caveat", compacted.hitRatio === 0.2);
}

// -- 5. Figures that cannot be divided ------------------------------------
{
  const none = input({ inputTokens: 0, cachedInputTokens: 0 });
  ok("no billed prompt tokens yields null rather than a division",
     none.hitRatio === null && (none.unknownReason ?? "").includes("no prompt tokens"));

  const over = input({ inputTokens: 1000, cachedInputTokens: 4000 });
  ok("more cached than billed is clamped to 1, not left above it", over.hitRatio === 1);
  ok("and the clamp is disclosed, because it hides a provider bug otherwise",
     /more cached tokens than it billed/.test(over.note));
}

// -- 6. The counters are carried through for later comparison -------------
{
  const s = input({ inputTokens: 123, cachedInputTokens: 45, rounds: 7, compactions: 2 });
  ok("the raw numbers survive, so two builds can be compared without the ratio",
     s.inputTokens === 123 && s.cachedInputTokens === 45 && s.rounds === 7 && s.compactions === 2);
}

console.log(failed === 0 ? "\nAll prompt cache cases passed." : `\n${failed} case(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
