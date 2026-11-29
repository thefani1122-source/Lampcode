/**
 * Cases for the fallback delay. Run by `npm test`.
 *
 * Small surface, real bug. modal-gateway.ts reports `retryAfterMs: 60_000` for
 * a 429, and the dispatcher capped every fallback delay at 10 s — so on the
 * OpenAI-compatible path, where BOTH TIERS resolve to the same endpoint because
 * the model name comes from LLM_MODEL_NAME rather than MODEL_TIERS, the
 * "fallback" was a retry against the same throttled endpoint 10 s into a 60 s
 * window. Measured twice on 2026-10-07: builds failed outright at 25 s and 27 s
 * with build_outcome null, because the first dispatch never returned.
 */

import {
  fallbackDelayMs,
  RATE_LIMIT_MAX_ATTEMPTS,
  RATE_LIMIT_MIN_DELAY_MS,
} from "../src/agents/retry-policy.js";
import {
  parseRetryAfter,
  mapModalError,
  wantsMaxCompletionTokens,
  rejectsToolsWithReasoning,
  rejectsReasoningNone,
} from "../src/agents/modal-gateway.js";

let failures = 0;
const ok = (name: string, cond: boolean) => check(name, cond, true);
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}

// The regression: a 429 asking for 60 s must get 60 s, not 10.
check("a rate limit waits as long as the provider asked", fallbackDelayMs("RATE_LIMIT", 60_000), 60_000);
check("a rate limit is still bounded", fallbackDelayMs("RATE_LIMIT", 10 * 60_000), 65_000);

// ── the provider's hint is a floor to raise, not a ceiling to trust ─────────
// Measured 2026-11-28 on Azure AI Foundry. A TOKENS-per-minute budget refills
// over a minute, but Azure answers a 429 with `Retry-After: 3`, which is
// honest about a REQUEST-rate window and useless for a token one. The live
// logs show `delay: 3000`, then the same 429, then `build_failed` — the whole
// build dead seven seconds after the first throttle. A wait shorter than the
// window cannot succeed, so short hints are raised rather than obeyed.
check("a 3 s hint is raised to the token window", fallbackDelayMs("RATE_LIMIT", 3_000), RATE_LIMIT_MIN_DELAY_MS);
check("a 16 s hint is raised too", fallbackDelayMs("RATE_LIMIT", 16_000), RATE_LIMIT_MIN_DELAY_MS);
check("a hint longer than the floor is still honoured", fallbackDelayMs("RATE_LIMIT", 45_000), 45_000);
check("no hint means the floor, not the old 2 s", fallbackDelayMs("RATE_LIMIT", undefined), RATE_LIMIT_MIN_DELAY_MS);
ok("the floor is long enough to outlast a per-minute bucket", RATE_LIMIT_MIN_DELAY_MS >= 20_000);
ok("but never longer than the upper bound", RATE_LIMIT_MIN_DELAY_MS <= 65_000);

// The attempt budget exists because MODEL_TIERS has two entries and, on the
// OpenAI-compatible path, both resolve to the SAME deployment — so the tier
// loop alone offers exactly one retry against an endpoint that is already
// throttled. More than one attempt, and enough of them to span a window.
ok("a throttle gets more than the single retry the tier loop gave", RATE_LIMIT_MAX_ATTEMPTS > 2);
ok(
  "and the budget spans a token window at the floor delay",
  (RATE_LIMIT_MAX_ATTEMPTS - 1) * RATE_LIMIT_MIN_DELAY_MS >= 60_000,
);

// The short cap is right for these: the next tier is a DIFFERENT model, so
// trying it at once is the point and a long stall buys nothing.
check("a down model keeps the short cap", fallbackDelayMs("MODEL_DOWN", 60_000), 10_000);
check("an unknown error keeps the short cap", fallbackDelayMs("UNKNOWN", 60_000), 10_000);
check("a short hint is honoured as given", fallbackDelayMs("MODEL_DOWN", 1_500), 1_500);
// The floor is RATE_LIMIT-only: for these the next tier is a DIFFERENT model,
// so stalling 20 s before trying it would be pure delay.
check("the rate-limit floor does not leak into MODEL_DOWN", fallbackDelayMs("MODEL_DOWN", 3_000), 3_000);
check("nor into UNKNOWN", fallbackDelayMs("UNKNOWN", 3_000), 3_000);

// ── Retry-After ─────────────────────────────────────────────────────────────
// The hardcoded 60 s guess is wrong in both directions: a per-second throttle
// clears far sooner, and an hourly quota does not clear at all, so waiting 60 s
// and retrying just burns the attempt. Measured 2026-10-08: this account was
// refused for over an hour and three separate runs each waited and died with
// nothing saying how long to wait.
const NOW = Date.parse("2026-10-08T03:00:00Z");

check("seconds are read as seconds", parseRetryAfter("30", NOW), 30_000);
check("zero seconds is honoured, not treated as absent", parseRetryAfter("0", NOW), 0);
check(
  "an HTTP date becomes the remaining milliseconds",
  parseRetryAfter("Thu, 08 Oct 2026 03:01:40 GMT", NOW),
  100_000,
);
// A date already in the past means "retry now", not "wait a negative time".
check("a past date clamps to zero", parseRetryAfter("Thu, 08 Oct 2026 02:00:00 GMT", NOW), 0);
check("an absent header yields nothing so the caller keeps its default", parseRetryAfter(null, NOW), undefined);
check("an empty header yields nothing", parseRetryAfter("", NOW), undefined);
check("nonsense yields nothing rather than NaN", parseRetryAfter("soon", NOW), undefined);
// A float is not a valid Retry-After and must not be half-read as 1 second.
check("a non-integer is rejected", parseRetryAfter("1.5", NOW), undefined);

// ── a 429 about money is not a rate limit ───────────────────────────────────
// The real body, captured from Modal on 2026-10-08 after four runs had each
// waited and failed without ever showing it:
const REAL_BILLING_BODY =
  '{"error":"Plan credits cannot be applied to shared endpoint usage. Add a payment method or increase your spend limit"}';

check(
  "a billing 429 is PAYMENT_REQUIRED, which is not retryable",
  mapModalError(429, REAL_BILLING_BODY).code,
  "PAYMENT_REQUIRED",
);
// The whole point of the reclassification: no wait, because waiting cannot help.
check(
  "a billing 429 carries no retry delay",
  mapModalError(429, REAL_BILLING_BODY).retryAfterMs,
  undefined,
);
ok(
  "a billing 429 keeps the provider's own words, so the owner knows what to do",
  mapModalError(429, REAL_BILLING_BODY).message.includes("Add a payment method"),
);
ok(
  "and says plainly that it is not load",
  mapModalError(429, REAL_BILLING_BODY).message.includes("not load"),
);

// A genuine throttle must still be retryable — misreading one as unpayable
// would stop a build that waiting would fix.
check(
  "a real throttle stays RATE_LIMIT",
  mapModalError(429, '{"error":"Too many requests, slow down"}').code,
  "RATE_LIMIT",
);
check(
  "a real throttle still honours Retry-After",
  mapModalError(429, "too many requests", "45").retryAfterMs,
  45_000,
);

// ── a 403 is not always a bad credential ────────────────────────────────────
// The real body, captured from Amazon Bedrock on 2026-10-08. The URL, the API
// key and the model id were ALL correct; only the AWS account was on hold.
const REAL_PENDING_BODY =
  '{"error":{"message":"Your account is currently being verified. Verification normally takes less than 2 hours. Until your account is verified, you may not have access to this operation."}}';

ok(
  "an account-verification 403 says the ACCOUNT is not cleared, not that the key is bad",
  mapModalError(403, REAL_PENDING_BODY).message.includes("ACCOUNT is not cleared"),
);
ok(
  "and says outright that it is not a code problem, so nobody re-debugs the gateway",
  mapModalError(403, REAL_PENDING_BODY).message.includes("not a code problem"),
);
ok(
  "and keeps AWS's own wording, including how long it normally takes",
  mapModalError(403, REAL_PENDING_BODY).message.includes("less than 2 hours"),
);

// The error in the other direction is worse: a revoked key called "pending"
// has the reader waiting for something that will never clear.
ok(
  "a genuinely rejected credential is still named as the credential",
  mapModalError(401, '{"error":"The security token included in the request is invalid"}')
    .message.includes("rejected the credential"),
);
check(
  "either way it stays INVALID_KEY — only the wording changes",
  mapModalError(403, REAL_PENDING_BODY).code,
  "INVALID_KEY",
);

// Every branch keeps the provider's message now. It used to be deleted on
// exactly the two that most need it.
ok(
  "a 401 reports what the provider said, not a guess about the token",
  mapModalError(401, '{"error":"token revoked"}').message.includes("token revoked"),
);
ok(
  "a 503 reports what the provider said",
  mapModalError(503, "upstream overloaded").message.includes("upstream overloaded"),
);

// ── the provider naming its own preferred parameter ─────────────────────────
// Captured verbatim from Azure on 2026-11-29. gpt-6-astra is a reasoning
// model, and reasoning models reject `max_tokens` outright — five dispatches
// in a row failed this way and the build died without the model ever seeing
// the request. The refusal names the replacement, so it is read rather than
// guessed from the model name, which is the drift this codebase keeps hitting.
const REAL_MAX_TOKENS_REFUSAL =
  '{ "error": { "message": "Unsupported parameter: \'max_tokens\' is not supported with this ' +
  'model. Use \'max_completion_tokens\' instead.", "type": "invalid_request_error", ' +
  '"param": "max_tokens", "code": "unsupported_parameter" } }';

ok("the real Azure refusal is recognised", wantsMaxCompletionTokens(REAL_MAX_TOKENS_REFUSAL));
check(
  "and it is still an ordinary 400, not a rate limit or a bad key",
  mapModalError(400, REAL_MAX_TOKENS_REFUSAL).code,
  "UNKNOWN",
);

// It must not fire on anything else, or a real failure gets silently resent
// with a different body and the true error is never reported.
check(
  "a rate limit is not a parameter problem",
  wantsMaxCompletionTokens('{"error":{"code":"RateLimitReached","message":"exceeded token rate limit."}}'),
  false,
);
check(
  "an unrelated 400 is not",
  wantsMaxCompletionTokens('{"error":{"message":"Model does not support image modality"}}'),
  false,
);
check(
  "a refusal that only mentions max_tokens is not — it names no replacement",
  wantsMaxCompletionTokens('{"error":{"message":"max_tokens must be a positive integer"}}'),
  false,
);
check("an empty body is not", wantsMaxCompletionTokens(""), false);

// ── tools refused because reasoning is on ───────────────────────────────────
// Captured verbatim from Azure on 2026-11-29, the SECOND objection gpt-6-astra
// raises once max_tokens is corrected. It offers two remedies and only one is
// ours — this harness is /chat/completions end to end — so the gateway sends
// reasoning_effort "none", which is NOT the same as omitting the field:
// omitting leaves the model's own default effort in force, and that is what
// was refused.
const REAL_REASONING_REFUSAL =
  '{ "error": { "message": "Function tools with reasoning_effort are not supported for ' +
  'gpt-6-astra in /v1/chat/completions. To function tools, use /v1/responses or set ' +
  'reasoning_effort to \'none\'.", "type": "invalid_request_error", ' +
  '"param": "reasoning_effort", "code": null } }';

ok("the real reasoning refusal is recognised", rejectsToolsWithReasoning(REAL_REASONING_REFUSAL));

// The two corrections must not catch each other's refusal, or one objection
// would be answered with the wrong edit and the request fail a third time.
check(
  "the reasoning refusal is not read as a max_tokens problem",
  wantsMaxCompletionTokens(REAL_REASONING_REFUSAL),
  false,
);
check(
  "the max_tokens refusal is not read as a reasoning problem",
  rejectsToolsWithReasoning(REAL_MAX_TOKENS_REFUSAL),
  false,
);

check(
  "a rate limit is neither",
  rejectsToolsWithReasoning('{"error":{"code":"RateLimitReached","message":"exceeded token rate limit."}}'),
  false,
);
check(
  "a reasoning mention without a refusal is not enough",
  rejectsToolsWithReasoning('{"error":{"message":"reasoning_effort must be one of low, medium, high"}}'),
  false,
);
check("an empty body is not", rejectsToolsWithReasoning(""), false);

// ── the wall: 'none' itself refused ─────────────────────────────────────────
// Azure's two refusals contradict each other. The first says "set
// reasoning_effort to 'none'"; on these models the second answers that 'none'
// is not a supported value. Microsoft's reasoning page confirms it is not a
// bug: for gpt-6-astra, gpt-6.1-sol, gpt-6.2-astra and gpt-6.2-sol the
// Responses API is the ONLY route for function tools, and "the error message
// suggests none, but these models reject it". Captured 2026-11-29.
const REAL_NONE_REFUSAL =
  '{ "error": { "message": "Unsupported value: \'reasoning_effort\' does not support ' +
  '\'none\' with this model. Supported values are: \'low\', \'medium\', \'high\', and ' +
  '\'xhigh\'.", "type": "invalid_request_error", "param": "reasoning_effort", ' +
  '"code": "unsupported_value" } }';

ok("the wall is recognised", rejectsReasoningNone(REAL_NONE_REFUSAL));

// It must be told apart from the refusal that PRECEDES it, or the gateway
// would keep answering "set none" to a model that has just refused none.
check(
  "the tools-with-reasoning refusal is not the wall",
  rejectsReasoningNone(REAL_REASONING_REFUSAL),
  false,
);
check(
  "and the wall is not read as a retryable tools refusal",
  // "not supported" never appears in the wall body — it says "does not support".
  rejectsToolsWithReasoning(REAL_NONE_REFUSAL),
  false,
);
check("a rate limit is not the wall", rejectsReasoningNone(
  '{"error":{"code":"RateLimitReached","message":"exceeded token rate limit."}}'), false);
check("an empty body is not", rejectsReasoningNone(""), false);

console.log(failures === 0 ? "\nAll dispatch-retry cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
