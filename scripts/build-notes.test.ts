/**
 * The model can write something down, and compaction cannot take it away.
 *
 * Why this suite exists, measured 2026-12-08. A build's tool output is capped
 * at 1,800 chars once it is more than `AGENTIC_KEEP_RECENT_ROUNDS` old, and at
 * 900 under pressure, so that requests fit Azure's 250,000-token minute
 * (CLAUDE.md bite 17). That is correct for output and wrong for a CONCLUSION:
 * what the model worked out in round 3 could not survive to round 20, and it
 * had no way to write it down — the engineering memory tools it is offered are
 * read-only, and the only writer ran after the dispatch was over, with the
 * rationale "no separate design rationale was emitted".
 *
 * That last clause stopped being true on 2026-12-10: the notes a build records
 * now BECOME that writer's rationale, so they outlive the build. The section at
 * the end of this file guards it, and the measurement that forced it is in
 * HISTORY — eight rows in the live table, one distinct rationale between them.
 *
 * The first case below is the one that matters. Everything else can be
 * rewritten; if that one goes red, a note is not durable and this feature is a
 * lie told to the model in a tool description.
 */

import { REGISTRY } from "../src/agents/tools/registry.js";
import { readFileSync } from "node:fs";
import {
  BuildNotes,
  renderNoteBlock,
  notesAsRationale,
  NOTE_MAX_CHARS,
  NOTE_MAX_COUNT,
  RATIONALE_MAX_CHARS,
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
  // Asked of the map itself, not of the file's text. The old form matched the
  // literal `["note_finding", noteFindingHandler]`, which a COMMENT holding
  // that string would also have satisfied (bite 27) and which went red the day
  // the registry's values became loaders without anything about note_finding
  // changing (bite 35). `has` cannot be satisfied by prose, and it does not
  // import the handler — which matters, because several handlers reach for
  // e2b-service and importing that outside the server process hangs (bite 9).
  ok("and it has a handler behind it", REGISTRY.has("note_finding"), true);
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
  //
  // Note the counts: this is about the three names the COMPACTOR handles, not
  // about the size of MessageContentBlock, which grew to five on 2026-12-12
  // when `reasoning_item` landed. That block type makes its own durability
  // argument, in responses-transport.test.ts, and does not inherit this one —
  // it rests on a different property (the compactor returns any non-user turn
  // untouched, and a reasoning item only ever sits on an assistant turn).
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
  // Was `last.includes("Either is accepted")` and went red on 2026-12-11, when
  // option 2 became two numbered parts and the sentence read "Either 1 or 2 is
  // accepted" — every property this case protects still held. Same mistake
  // CLAUDE.md names five times: assert WHAT, not the punctuation.
  ok("it accepts 'I cannot clear this' as an answer", /is accepted/.test(last), true);
  // And the diagnosis must be asked for where it is KEPT. Until 2026-12-11 it
  // was asked for in the chat report alone, which is why `note_finding` was
  // called zero times on build fc514b16 and the engineering record read
  // root_cause unknown on a build whose cause the model had stated.
  ok("the diagnosis is asked for as a note, not only as prose", last.includes("note_finding"), true);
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
  // The property, not the call's punctuation: the SECOND case in this repo to
  // pin the exact argument list of this one call, and the second to go red on
  // 2026-12-10 when a fourth argument was added while every property it
  // protects still held. Two suites asserting the same string is how one change
  // breaks two unrelated files.
  ok(
    "and tells the message which attempt this is",
    /gateNudgeMessage\([\s\S]{0,200}?gateNudges \+ 1/.test(dispatcher),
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

// ── THE NOTES OUTLIVE THE BUILD ─────────────────────────────────────────────
//
// Measured against the live `engineering_decisions` table on 2026-12-10: eight
// rows, ONE distinct rationale, ONE distinct decision, `root_cause` "unknown"
// on every one of them. So the memory persisted, indexed and searched exactly
// as designed, and carried no information — a model asking what was decided on
// this project before got eight copies of "no separate design rationale was
// emitted". The notes are the answer and they cost nothing: the model already
// writes them, and they already sit in the same scope as the record.

console.log("\n— notes become the project's stored reasoning —");
{
  const notes = new BuildNotes();
  notes.record(3, "root-cause", "The dev server listens on 3000 because the template is Next.js, not 5173.");
  notes.record(7, "decision", "Kept the existing Supabase client rather than adding a second one.");
  const out = notesAsRationale(notes.list());
  ok("notes produce a rationale", "rationale" in out, true);
  if ("rationale" in out) {
    ok("it carries the model's own words", out.rationale.includes("listens on 3000"), true);
    ok("and every note, not just the first", out.rationale.includes("second one"), true);
    ok("each one says which round it came from", /round 3/.test(out.rationale), true);
    ok("and its tag, which is what a later build searches by", /root-cause/.test(out.rationale), true);
    ok("a note tagged as a cause becomes the root cause", out.rootCause?.includes("Next.js"), true);
    ok("the count is reported", out.noteCount, 2);
  }
}
{
  // An untagged note must not be promoted to a diagnosis. The manager stores a
  // root cause as FACT on a verified record, and an agent's aside is not one.
  const notes = new BuildNotes();
  notes.record(1, "progress", "Wrote the invoice list component.");
  const out = notesAsRationale(notes.list());
  ok("an untagged note is not treated as a root cause", "rationale" in out && out.rootCause, null);
}
{
  // Bite 25. "No reasoning was recorded" and "the reasoning was lost" lead a
  // later build to opposite conclusions, so the absence has to say which.
  const out = notesAsRationale([]);
  ok("no notes gives a named absence, not an empty rationale", "absent" in out, true);
  if ("absent" in out) {
    ok("which says nothing was recorded", /wrote no notes/.test(out.absent), true);
    ok("and refuses to be read as a decision", /not a decision/.test(out.absent), true);
  }
}
{
  // 30 notes x 600 chars is 18,000, and ten of those in one search result is
  // 180,000 against a 20,000 cap — the row would arrive severed, and a severed
  // sentence reads as a whole reason.
  const notes = new BuildNotes();
  for (let i = 0; i < NOTE_MAX_COUNT; i++) notes.record(i, `t${i}`, "x".repeat(NOTE_MAX_CHARS));
  const out = notesAsRationale(notes.list());
  ok("a long build's rationale is bounded", "rationale" in out && out.rationale.length <= RATIONALE_MAX_CHARS + 200, true);
  ok(
    "and says how many notes did not fit, rather than dropping them silently",
    "rationale" in out && /further note\(s\).*did not fit/.test(out.rationale),
    true,
  );
}

{
  const dispatcher = readFileSync("src/agents/dispatcher.ts", "utf8")
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) && !/^import\b/.test(t);
    })
    .join("\n");
  ok("the constant rationale is gone from the dispatcher", /no separate design rationale/.test(dispatcher), false);
  ok("the record's rationale comes from the notes", /notesAsRationale\(buildNotes\.list\(\)\)/.test(dispatcher), true);
  ok("and the absence is stored when there are none", /noteRationale\.absent/.test(dispatcher), true);
  ok(
    "a row with no reasoning is filterable by tag",
    /"no-findings"/.test(dispatcher) && /"has-findings"/.test(dispatcher),
    true,
  );
  // Nothing extra may be dispatched for this: the notes are already in hand,
  // and a second model call to summarise them would be the owner's money spent
  // on something already written down.
  const window = dispatcher.slice(
    dispatcher.indexOf("notesAsRationale(buildNotes.list())"),
    dispatcher.indexOf("EngineeringMemoryManager.recordDecision"),
  );
  ok("and no new dispatch is made to produce it", /dispatch\(|complete\(/.test(window), false);
}

{
  // A memory nobody is told to read is a memory nobody reads.
  const prompt = readFileSync("src/agents/prompt-builder.ts", "utf8");
  ok("the prompt tells the model to search past decisions", prompt.includes("search_engineering_decisions"), true);
  ok("it names the project's own past builds", prompt.includes("this project's own past builds"), true);
  ok("tells it to look before changing, not after", prompt.includes("change it, and get_engineering_decision"), true);
  ok("and says an empty search is an answer too", prompt.includes("is an answer too"), true);

  const defs = readFileSync("src/agents/tools.ts", "utf8");
  ok("note_finding says the notes outlive the build", defs.includes("the NEXT build on this project"), true);
  ok("and names the tag a later build searches for", defs.includes("Tag a note root-cause"), true);

  // This file calls itself metadata-first; it has to actually be.
  const mem = readFileSync("src/agents/tools/engineering-memory.ts", "utf8");
  // Per FIELD, asserted per field. `mem.includes("clipForList")` passed while
  // the rationale — the one field that grew from a one-line constant to 3,000
  // characters — was printed whole, because the helper was still used on the
  // two short fields beside it. Found by this file's own canary run.
  ok("the requirement is shortened in a list entry", /Requirement: \$\{clipForList\(r\.userRequirement/.test(mem), true);
  ok("the decision too", /Decision: \$\{clipForList\(r\.decision/.test(mem), true);
  ok("and the rationale, which is the field that grew", /Rationale: \$\{clipForList\(r\.rationale/.test(mem), true);
  ok("and says where the full record is", mem.includes("get_engineering_decision for the full text"), true);
  ok("an empty search says it looked and found nothing", mem.includes("is not that the memory could not be read"), true);
}

console.log(failures === 0 ? "\nAll build-notes cases passed." : `\n${failures} case(s) failed.`);
if (failures > 0) process.exit(1);
