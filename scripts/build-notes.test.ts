/**
 * The model can write something down, and compaction cannot take it away.
 *
 * Why this suite exists, measured 2026-12-08. A build's tool output is capped
 * at 1,800 chars once it is more than `AGENTIC_KEEP_RECENT_ROUNDS` old, and at
 * 900 under pressure, so that requests fit Azure's 250,000-token minute
 * (CLAUDE.md bite 17). That is correct for output and wrong for a CONCLUSION:
 * what the model worked out in round 3 could not survive to round 20, and it
 * had no way to write it down — the engineering memory tools it is offered are
 * read-only, and the only writer runs after the dispatch is over, with the
 * rationale "no separate design rationale was emitted".
 *
 * The first case below is the one that matters. Everything else can be
 * rewritten; if that one goes red, a note is not durable and this feature is a
 * lie told to the model in a tool description.
 */

import { readFileSync } from "node:fs";
import {
  BuildNotes,
  renderNoteBlock,
  NOTE_MAX_CHARS,
  NOTE_MAX_COUNT,
  type BuildNote,
} from "../src/agents/build-notes.js";
import { ContextCompactor, type ConversationMessage } from "../src/agents/context-compactor.js";
import { gateNudgeMessage, MAX_GATE_NUDGES } from "../src/agents/unfinished-gates.js";
import { noteFindingHandler } from "../src/agents/tools/note-finding.js";
import { AGENTIC_BUILD_TOOLS, type ToolExecutionContext } from "../src/agents/tools.js";

let failures = 0;
function ok(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}

// ── 1. A note survives what a tool result does not ─────────────────────────
//
// Built the way the dispatcher builds it: the note is a TEXT block in the same
// user message as the round's tool_result. The compactor is then given a
// budget it cannot meet, so it compacts everything it is willing to compact.
{
  const finding =
    "The Next.js dev server listens on 3000, not 5173 — devPort read react from an empty Map.";
  const bulky = "x".repeat(40_000);

  const messages: ConversationMessage[] = [
    { role: "user", content: "Build me an invoicing app." },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "c1", name: "read_file", input: {} }],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "c1", content: bulky },
        { type: "text", text: renderNoteBlock({ round: 3, tag: "port", text: finding, clipped: 0 }, 1) },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "c2", name: "read_file", input: {} }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c2", content: bulky }] },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "c3", name: "read_file", input: {} }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c3", content: bulky }] },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "c4", name: "read_file", input: {} }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c4", content: bulky }] },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "c5", name: "read_file", input: {} }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c5", content: bulky }] },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "c6", name: "read_file", input: {} }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c6", content: bulky }] },
  ];

  const result = ContextCompactor.compact(messages, 4_000, 1);
  ok("the compactor did compact, so this is a real test of it", result.didCompact, true);
  ok("and the message protocol still holds", result.protocolValid, true);

  const all = JSON.stringify(result.compactedMessages);
  ok("the note survives compaction word for word", all.includes(finding), true);

  // The tool result it travelled with did NOT survive, which is what makes the
  // line above a finding rather than a coincidence.
  const round1 = result.compactedMessages[2];
  const toolResult = Array.isArray(round1?.content)
    ? round1.content.find((b) => b.type === "tool_result")
    : undefined;
  const resultText = toolResult && toolResult.type === "tool_result" ? toolResult.content : "";
  ok("the tool result beside it was shortened", resultText.length < bulky.length, true);
  ok("and the note is still in that same message", JSON.stringify(round1).includes(finding), true);
}

// ── 2. The caps, and which direction each fails in ─────────────────────────
{
  const notes = new BuildNotes();
  const empty = notes.record(1, "x", "   ");
  ok("an empty finding is refused", empty.ok, false);
  ok("and nothing was stored", notes.count, 0);

  const long = notes.record(2, "long", "y".repeat(NOTE_MAX_CHARS + 250));
  ok("an over-long finding is KEPT, not refused", long.ok, true);
  if (long.ok) {
    ok("it says how much was clipped", long.note.clipped, 250);
    ok("and names the clipping in the text itself", long.note.text.includes("250 characters clipped"), true);
  }

  const full = new BuildNotes();
  for (let i = 0; i < NOTE_MAX_COUNT; i++) full.record(1, "t", `finding ${i}`);
  const overflow = full.record(1, "t", "one too many");
  ok("the note after the limit is REFUSED, not silently dropped", overflow.ok, false);
  if (!overflow.ok) {
    ok("and the refusal says the earlier notes are intact", overflow.reason.includes("intact"), true);
  }
  ok("nothing was evicted to make room", full.count, NOTE_MAX_COUNT);

  const tag = new BuildNotes().record(1, "", "a finding with no tag");
  ok("a missing tag gets a usable default", tag.ok && tag.note.tag, "note");
}

// ── 3. The note as the conversation carries it ─────────────────────────────
//
// A model re-reading its own note as a fresh order from the system is the
// failure mode of any self-written context, so the block has to say whose
// words these are.
{
  const block = renderNoteBlock({ round: 7, tag: "auth", text: "RLS is already on", clipped: 0 }, 2);
  ok("the block says it is the model's own note", block.includes("your own note"), true);
  ok("it says which round it came from", block.includes("round 7"), true);
  ok("it says it is not an instruction", block.includes("not an instruction"), true);
  ok("and the finding itself is verbatim", block.includes("RLS is already on"), true);
}

// ── 4. The handler records, and never claims to when it cannot ─────────────
{
  const notes = new BuildNotes();
  const pending: Array<{ note: BuildNote; index: number }> = [];
  const ctx = { buildNotes: { notes, round: 4, pending } } as unknown as ToolExecutionContext;

  const said = await noteFindingHandler({ finding: "the template owns vite.config.ts", tag: "baked" }, ctx);
  ok("the handler reports the note number", said.includes("note #1"), true);
  ok("it stored one note", notes.count, 1);
  ok("and handed it to the dispatcher to place", pending.length, 1);
  ok("the pending note carries the round it was written in", pending[0]?.note.round, 4);

  // No store means no memory. Saying "recorded" here would promise one that
  // does not exist — the same disease as a gate that did not run reporting a
  // pass.
  const noStore = await noteFindingHandler({ finding: "something" }, {} as ToolExecutionContext);
  ok("without a store it does not claim to have recorded anything", noStore.includes("nothing was recorded"), true);
  ok("and it does not say it succeeded", noStore.includes("Recorded as note"), false);
}

// ── 5. The tool is actually offered to the model ───────────────────────────
//
// A handler in the registry with no definition in the array sent to the
// provider is a tool the model can never call.
{
  const offered = AGENTIC_BUILD_TOOLS.some((t) => t.name === "note_finding");
  ok("note_finding is offered on agentic builds", offered, true);
  const registry = readFileSync("src/agents/tools/registry.ts", "utf8");
  ok("and it has a handler behind it", registry.includes('["note_finding", noteFindingHandler]'), true);
}

// ── 6. The placement IS the mechanism ──────────────────────────────────────
//
// Case 1 proves a text block survives today. This proves the dispatcher puts
// notes in one — if a later change returns them as the tool's own result
// string, case 1 would still pass against a hand-built conversation while the
// product quietly lost the feature.
{
  const dispatcher = readFileSync("src/agents/dispatcher.ts", "utf8");
  const code = dispatcher
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  ok("comment stripping left the source intact", code.length > dispatcher.length * 0.4, true);
  ok(
    "the dispatcher places notes as text blocks",
    /resultBlocks\.push\(\{ type: "text", text: renderNoteBlock\(/.test(code),
    true,
  );

  // ORDER, not just placement. Anthropic requires every tool_result block to
  // sit at the START of the user message, so a note emitted between two tool
  // results makes the round invalid on that path — while working fine on the
  // OpenAI-compatible gateway production runs, which is how such a thing ships
  // and then breaks the day a paid plan routes to Anthropic. The first draft of
  // this feature drained notes beside each call and had exactly that bug.
  ok(
    "every note block is pushed after the last tool_result block",
    (() => {
      const lastResult = code.lastIndexOf('type: "tool_result"');
      const drain = code.indexOf("while (notesPending.length > 0)");
      return lastResult > 0 && drain > lastResult;
    })(),
    true,
  );
  // The durability argument rests on the compactor caring about exactly three
  // block types — it RE-WRITES tool_result and image, and only READS tool_use
  // to learn tool names. A fourth name appearing here means a text block may no
  // longer be out of reach, and the argument has to be re-made rather than
  // assumed. This is why the first case alone is not enough: that one proves
  // today's behaviour, this one notices the day it changes.
  {
    const compactor = readFileSync("src/agents/context-compactor.ts", "utf8");
    const touched = new Set(
      [...compactor.matchAll(/block\.type (?:===|!==) "([a-z_]+)"/g)].map((m) => m[1]),
    );
    ok(
      "the compactor still only concerns itself with tool_result, image and tool_use",
      [...touched].sort(),
      ["image", "tool_result", "tool_use"],
    );
  }
}

// ── 7. The second nudge asks for a reason, and there is no third ───────────
{
  const gates = [{ gate: "page" as const, state: "failing" as const }];

  const first = gateNudgeMessage(gates, undefined, 1) ?? "";
  // The property, not the sentence. It used to match "re-run the check that
  // failed", which was an instruction to call `check_page` — a tool deleted on
  // 2026-12-09 (the note in `tools.ts`). The checks now re-measure themselves
  // when a file is written, so the first nudge asks for the FIX and names the
  // commands that produce the evidence.
  ok("the first nudge asks for a fix", /Fix the cause/.test(first), true);
  ok(
    "and tells the model how to get fresh evidence",
    /tsc --noEmit/.test(first) && /read_logs/.test(first) && /curl/.test(first),
    true,
  );
  ok("and does not yet call itself the last", first.includes("last time"), false);

  const last = gateNudgeMessage(gates, undefined, MAX_GATE_NUDGES) ?? "";
  ok("the final nudge says it is the last", last.includes("last time"), true);
  ok("it asks what was measured", last.includes("what you measured"), true);
  ok("it accepts 'I cannot clear this' as an answer", last.includes("Either is accepted"), true);
  ok("and it still refuses a bare claim of completion", last.includes("recorded verdict is what the user is shown"), true);

  ok("no objections means no nudge, at any attempt", gateNudgeMessage([], undefined, 2), null);

  // Bounded, deliberately. CLAUDE.md bite 28: "may not finish while a gate is
  // failing" is unbounded and spends the ceiling on a build nobody can fix.
  ok("the nudge count is bounded", MAX_GATE_NUDGES <= 3 && MAX_GATE_NUDGES >= 2, true);

  const dispatcher = readFileSync("src/agents/dispatcher.ts", "utf8");
  ok(
    "the loop honours that bound",
    dispatcher.includes("gateNudges < MAX_GATE_NUDGES"),
    true,
  );
  ok(
    "and tells the message which attempt this is",
    dispatcher.includes("gateNudgeMessage(objections, gateResults.pageFailure, gateNudges + 1)"),
    true,
  );
}

// ── 8. A page failure travels with the servers' own output ─────────────────
//
// Source-asserted: the real path needs a live sandbox. What is checked is that
// the attachment is gated on the FAILURE — a passing sweep must not pay for
// logs nobody asked for — and that a failure to read them cannot replace the
// verdict being reported.
{
  const shared = readFileSync("src/agents/tools/shared.ts", "utf8");
  ok("the sweep reads the servers' own logs", shared.includes("serverAccountOfFailure"), true);
  ok(
    "only when a route actually failed",
    /if \(!allRoutesOk\(report\)\) \{\s*const account = await serverAccountOfFailure/.test(shared),
    true,
  );
  ok("the model is told it is raw output, not a summary", shared.includes("their own output, not a summary of it"), true);
  ok(
    "silence from the servers is reported as itself",
    shared.includes("The servers have logged NOTHING"),
    true,
  );
  ok("the tail is bounded", shared.includes("FAILURE_LOG_CHARS"), true);
}

console.log(failures === 0 ? "\nAll build-notes cases passed." : `\n${failures} case(s) failed.`);
if (failures > 0) process.exit(1);
