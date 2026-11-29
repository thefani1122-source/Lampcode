/**
 * A client-side tokens-per-minute budget, so requests are paced to fit the
 * provider's limit instead of discovering it with a 429.
 *
 * WHY THIS EXISTS — measured 2026-11-29 against Azure `gpt-6-sol` with its TPM
 * slider at its maximum, 250,000. The build still failed. Counting dispatches
 * in the live logs showed why: the loop fires in bursts of six requests in
 * twenty-five seconds, and each one carries the system prompt (~17k), the
 * compacted conversation (up to 48k) and an 8k output reservation — roughly
 * 73,000 tokens. Six of those inside half a minute is about 2.3x the budget.
 *
 * So the quota was never small; the loop is fast. Reacting to 429s cannot fix
 * that, because by the time one arrives the window is already spent. The only
 * thing that does is not sending the request yet.
 *
 * Two facts make this the right place to count, both from the providers' own
 * documentation rather than inference:
 *
 *  - The reservation is what counts, not the result. Microsoft: "If you set
 *    max_tokens to 4,000 and get 200 tokens back, OpenAI and Azure OpenAI
 *    still count the 4,000 against your limit." So the output cap is added to
 *    the estimate here, not the tokens actually produced.
 *  - Moving to the Responses API would NOT help. OpenAI: "Even when using
 *    previous_response_id, all previous input tokens for responses in the
 *    chain are billed as input tokens." Server-side conversation state saves
 *    bytes on the wire; the model still reads the whole history, and the
 *    budget still counts it.
 *
 * No imports, so its cases run without loading the server's graph — the same
 * reason retry-policy.ts is its own file.
 */

/** Fraction of the stated limit this will actually use. */
export const DEFAULT_HEADROOM = 0.85;

/** The provider's window. Azure and OpenAI both bill tokens per minute. */
export const WINDOW_MS = 60_000;

interface Reservation {
  /** When the request is sent. */
  at: number;
  tokens: number;
}

export class TokenBudget {
  private readonly window: Reservation[] = [];

  /**
   * @param tokensPerMinute the deployment's stated limit; 0 or less disables
   *        pacing entirely, which is the default so no other provider is
   *        slowed down by a limit that only Azure enforces this way.
   */
  constructor(
    private readonly tokensPerMinute: number,
    private readonly headroom: number = DEFAULT_HEADROOM,
  ) {}

  get enabled(): boolean {
    return this.tokensPerMinute > 0;
  }

  /** What this will actually spend per window, after headroom. */
  get budget(): number {
    return Math.floor(this.tokensPerMinute * this.headroom);
  }

  /** Tokens reserved in the window ending at `now`. */
  usedAt(now: number): number {
    this.evict(now);
    return this.window.reduce((sum, r) => sum + r.tokens, 0);
  }

  /**
   * How long to wait before a request of this size may be sent.
   *
   * Returns 0 when it fits now, and 0 ALSO when it could never fit — a single
   * request larger than the whole budget must still be attempted, because
   * waiting for room that will never appear would hang the build forever and
   * hide the real problem. The provider's own 429 is the backstop there.
   */
  delayFor(tokens: number, now: number): number {
    if (!this.enabled) return 0;
    if (tokens >= this.budget) return 0;

    this.evict(now);
    let used = this.window.reduce((sum, r) => sum + r.tokens, 0);
    if (used + tokens <= this.budget) return 0;

    // Wait for exactly as many of the oldest reservations to age out as this
    // request needs, and no longer.
    for (const r of this.window) {
      used -= r.tokens;
      if (used + tokens <= this.budget) {
        return Math.max(0, r.at + WINDOW_MS - now);
      }
    }
    return 0;
  }

  /** Record a request of this size as sent at `at`. */
  record(tokens: number, at: number): void {
    if (!this.enabled) return;
    this.window.push({ at, tokens });
  }

  /**
   * The normal call: how long to wait, with the request booked for the moment
   * it will actually go. Booking it up front is what stops several concurrent
   * dispatches from each seeing the same free room and all going at once.
   */
  reserve(tokens: number, now: number): number {
    const delay = this.delayFor(tokens, now);
    this.record(tokens, now + delay);
    return delay;
  }

  private evict(now: number): void {
    const cutoff = now - WINDOW_MS;
    while (this.window.length > 0 && (this.window[0] as Reservation).at <= cutoff) {
      this.window.shift();
    }
  }
}
