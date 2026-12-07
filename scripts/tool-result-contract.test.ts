/**
 * The wire contract for `build:tool_result`, guarded from the backend side.
 *
 * A tool call the loop deliberately never ran is emitted `result: "cancelled"`
 * with `ok: false`. Before 2026-12-07 both cancellation sites emitted
 * `result: "error"` and carried neither flag, which produced two wrong things
 * at once: a red cross in the product on a GitHub call that was never made,
 * and — because the recorder's `ok` DEFAULTS to true — a stored row saying the
 * lookup succeeded. The second is the worse one, since `loadProjectConversation`
 * reads those rows back into later prompts.
 *
 * Why a source assertion rather than a behavioural one: the consumer that makes
 * this dangerous lives in the OTHER repository (`vibe-coder-suite`,
 * `src/routes/workspace.$projectId.tsx`), which settles a pending row on this
 * event and IGNORES any result value it does not recognise — so a fourth value
 * added here, alone, leaves that row spinning for the rest of the session. No
 * test in this repository can see that file. What this file can do is pin the
 * set of values this side emits, so adding one is a deliberate act that fails
 * here first. The matching assertion lives in that repository's
 * `scripts/tool-result-states.test.tsx`.
 */
import { readFileSync } from "node:fs";

let failures = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const dispatcherRaw = readFileSync(new URL("../src/agents/dispatcher.ts", import.meta.url), "utf8");
const recorder = readFileSync(new URL("../src/websocket/message-recorder.ts", import.meta.url), "utf8");

/**
 * Comments stripped before anything is matched. A canary caught why: the
 * helper's own docstring says `result: "cancelled"` in prose, so the set-of-
 * emitted-values check below read "cancelled" out of a COMMENT and stayed green
 * with the emit itself changed back to "error". A guard a comment can satisfy
 * is not a guard.
 *
 * Crude on purpose — a `//` inside a string literal would be cut too — which is
 * safe here because every assertion looks for code that must still be present,
 * so over-stripping can only produce a false RED, never a false green.
 */
const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

const dispatcher = stripComments(dispatcherRaw);

// ── the emitted set ──────────────────────────────────────────────────────────

const ALLOWED = new Set(["success", "error", "cancelled"]);
const emitted = [...dispatcher.matchAll(/result:\s*"([a-z-]+)"/g)].map((m) => m[1]);

ok("the dispatcher emits at least one result value", emitted.length > 0);
ok(
  "every result value the dispatcher emits is one the client handles",
  emitted.every((v) => v !== undefined && ALLOWED.has(v)),
  `emitted: ${JSON.stringify([...new Set(emitted)])}; allowed: ${JSON.stringify([...ALLOWED])}`,
);
ok(
  "the cancelled value is actually used, not merely allowed",
  emitted.includes("cancelled"),
);

// ── both cancellation sites go through the one helper ────────────────────────
//
// Two call sites emitted the same wrong thing independently, which is how they
// stayed wrong together. One helper means one place to be right.

ok(
  "the helper exists and says cancelled, not error",
  /function emitCancelledToolCalls\(/.test(dispatcher) &&
    /result: "cancelled",\s*\n\s*ok: false,/.test(dispatcher),
);
// Belt and braces on the stripping itself: if it ever stops working, the two
// assertions above go quiet, so pin that no comment survives into what they read.
ok(
  "comments really are stripped before matching",
  !dispatcher.includes("unknown-vs-none") && dispatcherRaw.includes("unknown-vs-none"),
);
ok(
  "it is used from both the budget ceiling and the round limit",
  (dispatcher.match(/emitCancelledToolCalls\(\s*\n?\s*sessionId,/g) ?? []).length === 2,
);
ok(
  "each site says which limit stopped the step",
  /reached its spending limit before this step ran/.test(dispatcher) &&
    /reached its work-turn limit before this step ran/.test(dispatcher),
);
// A cancellation with no reason is the unreadable absence this change exists to
// remove, so the helper must require one rather than default it.
ok(
  "the reason is a required argument, not an optional one",
  /reason: string,\s*\n\): void \{/.test(dispatcher),
);

// ── the stored row ───────────────────────────────────────────────────────────

ok(
  "the recorder reads the cancelled flag off the wire",
  /const cancelled = str\("result"\) === "cancelled";/.test(recorder),
);
ok(
  "a cancelled call is NOT stored as ok — the default here is true",
  /ok: !cancelled && data\["success"\] !== false && data\["ok"\] !== false,/.test(recorder),
);
ok(
  "the row keeps the cancellation and its reason",
  /\.\.\.\(cancelled \? \{ cancelled: true \} : \{\}\),/.test(recorder) &&
    /cancelReason: str\("reason"\)/.test(recorder),
);
// `cancelled` must be its own field rather than inferred from `ok: false`: a
// tool that was tried and failed is also `ok: false`, and the two are different
// facts about the build.
ok(
  "cancelled is a field of its own, not inferred from ok",
  /\{ cancelled: true \}/.test(recorder),
);

console.log(failures === 0 ? "\nAll tool-result contract cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
