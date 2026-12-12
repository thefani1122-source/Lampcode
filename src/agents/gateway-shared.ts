/**
 * What the two transports to the same provider have to share.
 *
 * Both `modal-gateway.ts` (/v1/chat/completions) and `responses-gateway.ts`
 * (/v1/responses) talk to the SAME deployment with the same credential, so the
 * per-minute token budget and the HTTP error mapping are facts about the
 * provider, not about the dialect. They used to live in the Chat Completions
 * gateway because it was the only one.
 *
 * The budget in particular cannot be duplicated: it is a rolling 60-second
 * window over one deployment's quota, and two windows counting half the
 * traffic each would pace neither (bite 31 is the same mistake with tool
 * counts — two correct per-category limits still overflow the one limit the
 * provider enforces).
 *
 * Its own module rather than a shared import between the two gateways, because
 * the routing goes Chat Completions -> Responses: importing back the other way
 * would make a cycle, and a `const` initialised at module load is exactly what
 * a cycle resolves to `undefined`.
 */

import { config } from "../server/config.js";
import { GatewayError } from "./model-gateway.js";
import { TokenBudget } from "./token-budget.js";

/**
 * One budget for the whole process, because the limit is per DEPLOYMENT and
 * every dispatch in this process shares that deployment.
 */
export const sharedTokenBudget = new TokenBudget(config.LLM_TOKENS_PER_MINUTE);

/** Same 4-chars-per-token rule the context compactor budgets against. */
const CHARS_PER_TOKEN = 4;

/**
 * What this request will RESERVE from the per-minute budget.
 *
 * The output cap is added because that is how the limit is counted, not a
 * guess — Microsoft: "If you set max_tokens to 4,000 and get 200 tokens back,
 * OpenAI and Azure OpenAI still count the 4,000 against your limit."
 */
export function estimateRequestTokens(messages: unknown, maxOutputTokens: number): number {
  return Math.ceil(JSON.stringify(messages ?? []).length / CHARS_PER_TOKEN) + maxOutputTokens;
}

/**
 * How long a 429 says to wait, from the standard header.
 *
 * `Retry-After` is either a number of seconds or an HTTP date. Honouring it
 * matters because the hardcoded 60 s guess is wrong in both directions: a
 * per-second throttle clears far sooner, and a quota that resets hourly does
 * not clear at all — so waiting 60 s and retrying just burns the attempt. On
 * 2026-10-08 this account was refused for over an hour and three separate runs
 * each waited 60 s and died, with nothing anywhere saying how long to wait.
 *
 * Exported for its own cases. Returns undefined when the header is absent or
 * unparseable, and the caller keeps its default.
 */
export function parseRetryAfter(header: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!header) return undefined;
  const raw = header.trim();
  if (/^\d+$/.test(raw)) return Number(raw) * 1_000;
  // Date.parse is permissive enough to accept junk — it reads "1.5" as a date
  // and yields a time in the past, which would then clamp to 0 and mean "retry
  // immediately" on a header we did not understand. Every HTTP-date form
  // carries a weekday or month name, so requiring a letter is a sound guard.
  if (!/[A-Za-z]/.test(raw)) return undefined;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
  const delta = at - nowMs;
  return delta > 0 ? delta : 0;
}

/** A 429 body that is about billing rather than load. Deliberately narrow —
 *  these are the words providers actually use for money — because misreading a
 *  genuine throttle as unpayable would stop a build that waiting would fix. */
const BILLING_RE =
  /payment method|spend limit|credit|billing|insufficient funds|quota exceeded|subscription/i;

/** A 401/403 body describing an ACCOUNT that is not cleared yet, rather than a
 *  bad credential. A new AWS account answers every Bedrock call this way while
 *  it is under review. Narrow on purpose: calling a genuinely revoked key
 *  "pending" would have the reader wait for something that never clears. */
const ACCOUNT_PENDING_RE =
  /being verified|account verification|pending activation|not yet activated|under review/i;

/**
 * Map fetch/HTTP failures to our GatewayError codes — same codes
 * model-gateway.ts uses.
 *
 * The provider's own message is kept on every branch now. It used to be
 * discarded on exactly the two that most need it: a 429 became the fixed string
 * "Modal rate limit exceeded" and a 401 became "Invalid Modal proxy token",
 * with the response body thrown away. So when the endpoint refused this
 * account for over an hour on 2026-10-08 — every build, down to a one-file
 * counter, failing with no spend — there was no way to tell a spend cap from a
 * concurrency throttle from a revoked token, and the body saying which was
 * already in hand and deleted. An error that hides the provider's reason costs
 * hours of guessing.
 */
export function mapModalError(
  status: number | undefined,
  message: string,
  retryAfter?: string | null,
): GatewayError {
  const detail = message.trim().slice(0, 300);
  if (status === 401 || status === 403) {
    // A 403 is not always a bad credential. A brand-new AWS account answers
    // every Bedrock call with "Your account is currently being verified" —
    // measured 2026-10-08, where the key, the URL and the model id were all
    // correct and only the ACCOUNT was on hold. Naming the token as the
    // culprit sends the reader to regenerate a key that was never wrong, so
    // the holds that clear by themselves are called out separately.
    const pending = ACCOUNT_PENDING_RE.test(detail);
    return new GatewayError(
      "INVALID_KEY",
      pending
        ? `The provider accepted the request but the ACCOUNT is not cleared for it yet — this is not a bad key and not a code problem (HTTP ${status}): ${detail}`
        : `The provider rejected the credential (HTTP ${status})${detail ? `: ${detail}` : ""}`,
    );
  }
  if (status === 429) {
    // A 429 whose body is about MONEY is not a rate limit, and treating it as
    // one is strictly harmful: it can never clear by waiting, so every retry is
    // spent and the real cause stays hidden. Measured on 2026-10-08 — four runs
    // over more than an hour, each waiting and failing, until the body was
    // finally surfaced and read:
    //
    //   {"error":"Plan credits cannot be applied to shared endpoint usage.
    //             Add a payment method or increase your spend limit"}
    //
    // That is the note already in HISTORY.md — Modal plan credits do not cover
    // shared-endpoint usage — arriving as an HTTP status that means something
    // else. PAYMENT_REQUIRED is NOT in FALLBACK_CODES, so this now fails in one
    // second with the provider's own words instead of 75 s of pointless waiting.
    if (BILLING_RE.test(detail)) {
      return new GatewayError(
        "PAYMENT_REQUIRED",
        `The model provider refused the request for billing reasons, not load: ${detail}`,
      );
    }
    return new GatewayError(
      "RATE_LIMIT",
      `Modal rate limit exceeded${detail ? `: ${detail}` : ""}`,
      parseRetryAfter(retryAfter) ?? 60_000,
    );
  }
  if (status !== undefined && status >= 500) {
    return new GatewayError("MODEL_DOWN", `Modal endpoint unavailable (${status})${detail ? `: ${detail}` : ""}`);
  }
  if (status !== undefined) return new GatewayError("UNKNOWN", `HTTP ${status}: ${detail}`);
  return new GatewayError("NETWORK", message);
}

