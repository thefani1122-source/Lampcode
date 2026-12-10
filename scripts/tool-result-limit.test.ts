/**
 * The ceiling on one tool result. Run by `npm test`.
 *
 * Measured 2026-11-29: nothing capped tool output, so a large read_file
 * entered the conversation whole and ContextCompactor could not reach it — it
 * spares the most recent round by design. Result: ~115,000 tokens per request
 * against a 24,000 compaction target, and the pacer holding each dispatch
 * ~55 s, which reads as a hung build.
 *
 * The invariant that matters is the second one: the output is never longer
 * than the limit. A cap that grows the payload by adding a marker is not a cap.
 */
import {
  capToolResult,
  DEFAULT_TOOL_RESULT_CHARS,
  MIN_TOOL_RESULT_CHARS,
} from "../src/agents/tool-result-limit.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (got === want) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}
const ok = (name: string, cond: boolean) => check(name, cond, true);

const small = "x".repeat(500);
const huge = "HEAD_MARKER" + "a".repeat(400_000) + "TAIL_MARKER";

// ── untouched when it fits ──────────────────────────────────────────────────
check("a short result is returned unchanged", capToolResult(small, 20_000), small);
check("an empty result is unchanged", capToolResult("", 20_000), "");
check("a result exactly at the limit is unchanged", capToolResult("y".repeat(5_000), 5_000), "y".repeat(5_000));

// ── the invariant ───────────────────────────────────────────────────────────
for (const limit of [1_000, 5_000, 20_000, 50_000]) {
  const out = capToolResult(huge, limit, "read_file");
  ok(`capped at ${limit} never exceeds the limit`, out.length <= limit);
}
ok("the default is applied when none is given", capToolResult(huge).length <= DEFAULT_TOOL_RESULT_CHARS);

// ── both ends survive ───────────────────────────────────────────────────────
// A source file's imports are at the top; a log's interesting part is the last
// lines. Keeping only one end loses whichever matters for that tool.
{
  const out = capToolResult(huge, 20_000, "read_file");
  ok("the head is kept", out.startsWith("HEAD_MARKER"));
  ok("the tail is kept", out.endsWith("TAIL_MARKER"));
  ok("and the result really is smaller", out.length < huge.length);
}

// ── the marker has to be actionable, not just decorative ───────────────────
{
  const out = capToolResult(huge, 20_000, "read_file");
  ok("it names the tool", out.includes("read_file"));
  ok("it says how much went", out.includes("elided"));
  ok("it says the content is recoverable", out.includes("call the tool again"));
  // Named the tool, not the behaviour: `search_code` was replaced by `grep` on
  // 2026-12-09. The property is that the marker tells the model how to get the
  // part it needs without re-reading the whole file — a marker that only says
  // "truncated" leaves it to either guess or pay again.
  ok("it points at a cheaper route than re-reading the whole file",
     out.includes("grep") || out.includes("code_intel"));
}

// ── a limit too small to be useful is raised, not honoured ─────────────────
{
  const out = capToolResult(huge, 10, "read_logs");
  ok("a tiny limit clamps to the floor", out.length <= MIN_TOOL_RESULT_CHARS);
  ok("and still says what happened", out.includes("elided"));
}

// ── bounded by construction, which is the whole point ──────────────────────
// Four rounds of two results each cannot exceed the budget, whatever the
// project contains — that is what the compactor could not promise.
{
  const perResult = 20_000;
  const worst = 4 * 2 * capToolResult(huge, perResult).length;
  ok("a worst-case four-round window is bounded", worst <= 4 * 2 * perResult);
}

console.log(failures === 0 ? "\nAll tool-result-limit cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
