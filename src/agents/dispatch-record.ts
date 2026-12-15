/**
 * What each dispatch ACTUALLY sent, recorded per build session.
 *
 * WHY THIS EXISTS — 2026-12-14, from reading the logs of build `9275a67b`.
 * The question was simple: did that build reason, and on which transport? The
 * answer was not in the logs, the row, or anywhere else. What was available:
 *
 *   - zero lines matching "Provider refused" (so the chat transport's
 *     tools-with-reasoning pin never fired),
 *   - zero lines matching "responses" (so the 404 fallback never fired),
 *   - about forty `[reasoning] summary: via=field` lines (so SOMETHING
 *     reasoned).
 *
 * Every one of those is an absence. The transport was inferred from two
 * warnings that did not appear, which is exactly the reasoning CLAUDE.md's own
 * bite 28 was written to stop — and the inference happens to have been right
 * only because both fallbacks happen to log. `MODAL_REASONING_EFFORT` cannot be
 * read back through the Railway connector either (names only, values redacted),
 * so there was no way at all to state what effort a dispatch carried.
 *
 * THE POINT IS THE EFFECTIVE VALUE, NOT THE CONFIGURED ONE. Production is set
 * to `medium`, and on `/v1/chat/completions` a tool-carrying request to a model
 * in `FORCE_REASONING_NONE` is overwritten to `none` by the provider's own
 * refusal — so config and reality disagree by design, and only the gateway
 * knows which won. That is why this is recorded where the request body is
 * built and nowhere else.
 *
 * Deliberately NOT part of the chunk contract. `modalStream`'s header says the
 * dispatcher, the stream handler and the cost accounting do not know which
 * transport ran, and that is a property worth keeping: a transport choice
 * inside one provider is not the provider selection. So the facts travel out of
 * band, keyed by session, and the build reads them at the end.
 *
 * No imports, so its cases run without loading the server's graph — the same
 * reason `token-budget.ts`, `retry-policy.ts` and `tool-result-limit.ts` are
 * their own files.
 */

/** Which dialect carried the request. `"anthropic"` is here so a build on the
 *  Anthropic path records what it was rather than nothing — an absent transport
 *  must mean "not recorded", never "chat". */
export type DispatchTransport = "chat" | "responses" | "anthropic";

export interface DispatchFacts {
  transport: DispatchTransport;
  /** The deployment name actually sent, which on Azure is what `MODEL_PRICING`
   *  is keyed on and may be the small-model override rather than
   *  `LLM_MODEL_NAME`. */
  model: string;
  /** The effort actually sent, or `null` when no reasoning field was sent at
   *  all. `null` and `"none"` are different things and must stay so: bite 16
   *  exists because they were confused once already. */
  reasoningEffort: string | null;
  /** Whether this request carried tools, because that is what decides whether
   *  the chat transport's pin applies. */
  withTools: boolean;
}

/** Tallies for one session. Counts, not a list: a 40-round build makes 40+
 *  dispatches and nobody needs them individually — what a reader asks is "did
 *  this build ever fall back", and a count answers it. */
export interface DispatchSummary {
  dispatches: number;
  transports: Partial<Record<DispatchTransport, number>>;
  models: Record<string, number>;
  /** Keyed by the effort string, with `"(none sent)"` standing for `null` so
   *  the two stay distinguishable once this is JSON in a jsonb column. */
  reasoningEfforts: Record<string, number>;
  withTools: number;
}

/**
 * How many sessions are tracked at once.
 *
 * This is a long-lived process and `clear` is best-effort — a build that throws
 * past its own cleanup must not leak a row for ever. At the cap the oldest key
 * is evicted, so the worst case is a very old concurrent build losing its
 * tallies, not unbounded growth. Map preserves insertion order, which is what
 * makes the eviction one line.
 */
const MAX_SESSIONS = 64;

const records = new Map<string, DispatchSummary>();

function blank(): DispatchSummary {
  return { dispatches: 0, transports: {}, models: {}, reasoningEfforts: {}, withTools: 0 };
}

/** Record one dispatch. A missing or empty session id is dropped rather than
 *  pooled under a shared key: tallies attributed to the wrong build are worse
 *  than no tallies, which is the whole complaint this module answers. */
export function recordDispatch(sessionId: string | undefined, facts: DispatchFacts): void {
  if (!sessionId) return;

  let row = records.get(sessionId);
  if (!row) {
    row = blank();
    records.set(sessionId, row);
    if (records.size > MAX_SESSIONS) {
      const oldest = records.keys().next();
      if (!oldest.done) records.delete(oldest.value);
    }
  }

  row.dispatches += 1;
  row.transports[facts.transport] = (row.transports[facts.transport] ?? 0) + 1;
  const model = facts.model || "(unnamed)";
  row.models[model] = (row.models[model] ?? 0) + 1;
  const effort = facts.reasoningEffort ?? "(none sent)";
  row.reasoningEfforts[effort] = (row.reasoningEfforts[effort] ?? 0) + 1;
  if (facts.withTools) row.withTools += 1;
}

/**
 * The tallies for a session, or `null` when nothing was recorded.
 *
 * `null` means NOT RECORDED — a build that never dispatched, a session id that
 * never reached the gateway, or a row evicted by the cap. It does not mean
 * "no transport", and the field it lands in says so.
 */
export function dispatchSummary(sessionId: string): DispatchSummary | null {
  const row = records.get(sessionId);
  if (!row || row.dispatches === 0) return null;
  // A copy, so a caller that stores this cannot have it mutated by a dispatch
  // that arrives afterwards — the repair loops dispatch after the outcome
  // draft is first assembled.
  return {
    dispatches: row.dispatches,
    transports: { ...row.transports },
    models: { ...row.models },
    reasoningEfforts: { ...row.reasoningEfforts },
    withTools: row.withTools,
  };
}

/** Drop a session's tallies once the build has stored them. */
export function clearDispatchRecord(sessionId: string): void {
  records.delete(sessionId);
}

/** One line for a log. The three facts a reader of Railway's logs is actually
 *  chasing, in the order they are asked about. */
export function dispatchSummaryLine(summary: DispatchSummary | null): string {
  if (summary === null) return "dispatch=not-recorded";
  const part = (obj: Record<string, number>): string =>
    Object.entries(obj)
      .map(([k, v]) => `${k}:${v}`)
      .join(",") || "none";
  return (
    `dispatch=${summary.dispatches} ` +
    `transport=${part(summary.transports as Record<string, number>)} ` +
    `model=${part(summary.models)} ` +
    `effort=${part(summary.reasoningEfforts)} ` +
    `withTools=${summary.withTools}`
  );
}

/** Test-only: how many sessions currently hold tallies.
 *
 *  Exported for one case that cannot be written any other way: "a dispatch with
 *  no session id creates no row". Reading a named key cannot prove it, because
 *  the wrong implementation pools those dispatches under a key the case would
 *  have to guess. */
export function recordedSessionCount(): number {
  return records.size;
}

/** Test-only: forget everything. Exported because the cases need a clean slate
 *  between them and reaching into the Map from outside would pin the
 *  implementation rather than the behaviour. */
export function resetDispatchRecords(): void {
  records.clear();
}
