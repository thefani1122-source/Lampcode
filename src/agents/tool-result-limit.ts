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
    `or use search_code / code_intel to go straight to it. ...]\n\n`;

  // The marker is paid for out of the budget, so the result never grows.
  const forContent = Math.max(0, limit - marker.length);
  const head = Math.floor(forContent * HEAD_SHARE);
  const tail = forContent - head;

  return value.slice(0, head) + marker + (tail > 0 ? value.slice(value.length - tail) : "");
}
