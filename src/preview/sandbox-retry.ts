/**
 * Whether a failed sandbox start is worth another attempt.
 *
 * Kept apart from e2b-service.ts on purpose. This is the part of the retry
 * that can be wrong in a way nothing would notice — a misclassified error
 * either stalls a build for seconds on something hopeless, or gives up
 * instantly on a blip — and e2b-service cannot be imported outside the server
 * process (it pulls config, Redis and the E2B SDK), so logic left in there
 * cannot be unit-tested at all. Here it is pure, and sandbox-retry.test.ts
 * runs it against real provider error text.
 */

/**
 * How hard to try, and how long to wait between tries.
 *
 * Three attempts, not twenty: a sandbox create is slow and someone is waiting
 * on it, so this absorbs a blip without turning a genuine outage into a
 * two-minute stall. Compare src/lib/redis.ts, which retries 20 times because
 * nobody is watching a reconnect.
 */
export const SANDBOX_CREATE_ATTEMPTS = 3;

/** Waits before attempts 2 and 3. One entry shorter than the attempt count. */
export const SANDBOX_CREATE_BACKOFF_MS: readonly number[] = [1_500, 4_000];

/** Errors where waiting and asking again is plausible. */
const TRANSIENT = /\b(408|425|429|500|502|503|504)\b|econnreset|etimedout|econnrefused|eai_again|enotfound|socket hang up|network|fetch failed|timeout|timed out|temporarily|unavailable|try again|too many requests|overloaded|capacity/i;

/** Errors where asking again cannot possibly help. */
const PERMANENT = /\b(401|403|404)\b|unauthor|forbidden|invalid api key|missing api key|no such template|template not|quota|billing|payment|insufficient|not entitled/i;

/**
 * Transient patterns are tested FIRST, because several read as permanent out
 * of context: ENOTFOUND is DNS, which is a blip, not a missing resource, and
 * "service unavailable" contains no status code at all.
 *
 * An error matching neither list is retried. The asymmetry decides it: a
 * permanent error retried twice costs about six seconds and then fails exactly
 * as it would have anyway, while a transient error not retried costs the build
 * every gate it had and reports an app nobody checked. Being wrong one way is
 * cheap; being wrong the other way is the bug this exists to fix.
 */
export function isRetryableSandboxError(err: unknown): boolean {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  if (TRANSIENT.test(text)) return true;
  if (PERMANENT.test(text)) return false;
  return true;
}
