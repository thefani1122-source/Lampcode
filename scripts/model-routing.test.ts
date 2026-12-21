/**
 * Which model answers which question.
 *
 * On the OpenAI-compatible path every dispatch runs on `LLM_MODEL_NAME`
 * whatever its agentType says (CLAUDE.md bite #14), so `gpt-6-astra` at
 * $10/$50 answers "is this an edit or a new build?" at the same rate as it
 * writes the application. These cases fix the boundary of the cheap route, in
 * both directions: what may take it, and — the part that protects output
 * quality — what may never.
 */
import { readFileSync } from "node:fs";
import {
  isSmallAgentType, resolveDispatchModel, SMALL_AGENT_TYPES,
} from "../src/agents/model-routing.js";
import { MODEL_TIERS, type AgentTaskType } from "../src/agents/model-gateway.js";

let failed = 0;
function ok(name: string, cond: boolean, why = ""): void {
  if (cond) { console.log(`✔ ${name}`); return; }
  failed += 1;
  console.log(`✘ ${name}`);
  if (why) console.log(`    ${why}`);
}

const BIG = "gpt-6-astra";
const SMALL = "gpt-6-luna";
const resolve = (over: Partial<Parameters<typeof resolveDispatchModel>[0]> = {}) =>
  resolveDispatchModel({
    agentType: "classify", provider: "modal",
    configuredModel: BIG, smallModel: SMALL, ...over,
  });

// -- 1. The route itself ---------------------------------------------------
{
  const r = resolve();
  ok("a closed-question dispatch takes the small model", r.model === SMALL && r.usedSmall);
}

// -- 2. WHAT MAY NEVER. This is the quality guard. ------------------------
{
  const protectedTypes: AgentTaskType[] = [
    "frontend", "backend", "db", "fix", "connection", "deploy", "security",
    "planning", "acceptance", "audit", "review", "query", "monitor", "local_agent",
  ];
  for (const agentType of protectedTypes) {
    const r = resolve({ agentType });
    ok(`${agentType} stays on the configured model`,
       r.model === BIG && !r.usedSmall,
       "this type either writes the user's code or decides/judges what gets built");
  }
  ok("every agent type is covered by this file, so a new one cannot default into the cheap route",
     Object.keys(MODEL_TIERS).every(
       (t) => t === "classify" || protectedTypes.includes(t as AgentTaskType)),
     `add the new agentType to this list: ${Object.keys(MODEL_TIERS).join(", ")}`);
  ok("only one type is eligible today", SMALL_AGENT_TYPES.size === 1 && isSmallAgentType("classify"));
}

// -- 3. Off by default -----------------------------------------------------
{
  ok("no small model configured means nothing is routed",
     resolve({ smallModel: undefined }).model === BIG,
     "this feature must change no behaviour until the owner sets one variable");
  ok("an empty variable is the same as unset",
     resolve({ smallModel: "   " }).model === BIG);
  ok("the same model named twice is not reported as a route",
     resolve({ smallModel: BIG }).usedSmall === false,
     "otherwise a log would claim a routing that did not happen");
}

// -- 4. The Anthropic path is never silently swapped ----------------------
{
  const r = resolve({ provider: "anthropic", configuredModel: "claude-sonnet-5" });
  ok("the Anthropic path keeps its tier model",
     r.model === "claude-sonnet-5" && !r.usedSmall,
     "there MODEL_TIERS is real, and a swap behind it would contradict the tier the caller asked for");
}

// -- 5. The request and the cost must name the SAME model -----------------
{
  const dispatcher = readFileSync("src/agents/dispatcher.ts", "utf8");
  ok("the dispatcher resolves the model once",
     (dispatcher.match(/resolveDispatchModel\(/g) ?? []).length === 1);
  ok("and bills against that resolution, not the config",
     /const billingModel = routed\.model;/.test(dispatcher),
     "MODEL_PRICING is an exact lookup that falls through to a GUESS, so costing a routed dispatch against the big model misprices it silently");
  ok("the gateway is told which model to send",
     /modelOverride: routed\.model/.test(dispatcher));

  const gateway = readFileSync("src/agents/modal-gateway.ts", "utf8");
  ok("the OpenAI path prefers the override over the configured name",
     /req\.modelOverride \?\? config\.LLM_MODEL_NAME/.test(gateway),
     "every model-keyed correction in that file — the max_tokens spelling, the forced reasoning — must describe the model that actually runs");
}

// -- 6. The two callers that were moved ------------------------------------
{
  for (const [file, label] of [
    ["src/agents/build-classifier.ts", "the build classifier"],
    ["src/agents/prompt-intent.ts", "the prompt intent pass"],
  ] as const) {
    const source = readFileSync(file, "utf8");
    ok(`${label} dispatches as classify`, /agentType: "classify"/.test(source));
    ok(`${label} does not borrow the planner's or the audit's type`,
       !/agentType: "(planning|acceptance|audit)"/.test(source),
       "those types carry work that decides what gets built and whether it was built");
  }
}

console.log(failed === 0 ? "\nAll model routing cases passed." : `\n${failed} case(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
