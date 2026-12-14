/**
 * A hard ceiling on what one tool result may contribute to the conversation.
 *
 * WHY THIS EXISTS — measured 2026-11-29. Nothing capped tool output. Not
 * read_file, not search_code, not read_logs, not shared.ts: a 300 KB file came
 * back as 300 KB and went into the history whole. `ContextCompactor` cannot
 * save you from that, because it caps only OLDER rounds (1,800 chars) and
 * leaves the most recent round intact by design, so the agent keeps its
 * working state. One large read in the latest round is therefore unbounded,
 * and the live log showed the consequence: `tokensBefore=86754
 * tokensAfter=82287` against a 24,000 target, ~115,000 tokens per request, and
 * the pacer holding each one ~55 seconds. That reads as a hung build.
 *
 * Lowering the compaction target could not fix it and neither could a bigger
 * quota; the context had no bound to begin with. So the bound is applied where
 * the result ENTERS the conversation — one choke point, every tool, including
 * tools added later — and the context becomes predictable by construction:
 * rounds x results x this cap, whatever the project contains.
 *
 * Head AND tail are kept because the two shapes that matter want opposite
 * ends: a source file's imports and exports sit at the top and bottom, while
 * a log's interesting part is almost always the last lines. The marker between
 * them states the tool, the exact number of characters dropped, and how to get
 * them back — the agent has read_file, search_code and code_intel, so this is
 * re-reading, not forgetting.
 *
 * No imports, so its cases run without loading the server's graph — the same
 * reason retry-policy.ts and token-budget.ts are their own files.
 */

/** Chars one tool result may contribute. ~5,000 tokens at 4 chars/token. */
export const DEFAULT_TOOL_RESULT_CHARS = 20_000;

/** Never cap below this: a marker alone must not crowd out the content. */
export const MIN_TOOL_RESULT_CHARS = 1_000;

/** How much of the budget goes to the head; the rest goes to the tail. */
const HEAD_SHARE = 0.6;

/**
 * Keep the head AND the tail of `value` inside `limit` characters, with
 * `marker` naming the gap between them.
 *
 * The mechanism, separated from the wording on 2026-12-14 because a second
 * caller needed it with a different sentence. `capToolResult` tells an agent to
 * call the tool again; the completion audit cannot say that, because the
 * auditor dispatch has NO tools and must be told instead that it may not
 * conclude absence from what it was shown. One mechanism, two markers — a
 * second hand-written head/tail slice is the kind where one copy gets the fix.
 *
 * `marker` is built from the exact dropped count by the caller and is paid for
 * out of the budget, so the result never grows past `limit`.
 */
export function clipHeadAndTail(value: string, limit: number, marker: string): string {
  if (value.length <= limit) return value;
  const forContent = Math.max(0, limit - marker.length);
  const head = Math.floor(forContent * HEAD_SHARE);
  const tail = forContent - head;
  return value.slice(0, head) + marker + (tail > 0 ? value.slice(value.length - tail) : "");
}

export function capToolResult(
  value: string,
  maxChars: number = DEFAULT_TOOL_RESULT_CHARS,
  toolName = "tool",
): string {
  const limit = Math.max(MIN_TOOL_RESULT_CHARS, Math.floor(maxChars));
  if (value.length <= limit) return value;

  const dropped = value.length - limit;
  const marker =
    `\n\n[... ${dropped.toLocaleString()} characters elided from this ${toolName} result ` +
    `(${value.length.toLocaleString()} total, capped at ${limit.toLocaleString()}). ` +
    `The middle is not lost — call the tool again for the part you need, ` +
    `or use grep / code_intel to go straight to it. ...]\n\n`;

  return clipHeadAndTail(value, limit, marker);
}

/**
 * How much of a tool result is kept in the STORED transcript.
 *
 * Far smaller than `AGENTIC_TOOL_RESULT_CHARS` (20,000), and for a different
 * reason. That cap bounds what one result contributes to the live
 * conversation; this one bounds what a finished build leaves behind in
 * `build_messages`, which is read back on every reload and can be fed to a
 * later turn. A 40-round build at the conversation cap would be 800 KB in the
 * database per build.
 */
export const STORED_RESULT_CHARS = 1_500;

/** At most this many rows per session carry a result at all. Beyond it the row
 *  records `resultDropped: true`, the same way an oversized diff already does
 *  — a visible gap, never a silent one. */
export const STORED_RESULT_ROWS = 20;

/**
 * Clip a tool result for storage, keeping the START.
 *
 * Head-only here, unlike `capToolResult`, and deliberately: this text exists
 * so a later turn can tell WHAT was found, and tool results lead with their
 * finding — the repository name, the file list, the error. The tail of a long
 * result is the part a summary would drop anyway.
 */
export function clipStoredResult(raw: string, max: number = STORED_RESULT_CHARS): string {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  if (text === "") return "";
  if (text.length <= max) return text;
  const dropped = text.length - max;
  return `${text.slice(0, max)}\n… ${dropped} more characters were not stored`;
}
