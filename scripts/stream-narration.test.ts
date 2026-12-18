/**
 * Which passes are allowed to talk to the user.
 *
 * The acceptance, audit and review passes dispatch on the USER'S sessionId —
 * they have to, for cost attribution — so every token they streamed landed in
 * the chat as "thinking". Seen in production on 2026-10-14: a notes-app build
 * opened with
 *
 *     { "criteria": [ { "text": "User can create new notes", "kind": …
 *
 * in the THOUGHTS panel. That is the acceptance pass talking to the audit,
 * shown to the user as though the builder were reasoning out loud in JSON.
 *
 * Their results do reach the user — through `formatCriteriaForUser` and
 * `formatAuditForUser`, in the user's own words. The raw stream never should.
 */

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAgentStream } from "../src/agents/stream-handler.js";
import type { UsageCategory } from "../src/db/schema.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}

const dir = mkdtempSync(join(tmpdir(), "narration-"));

/** Records what reached the room, instead of a real socket server. */
function recorder() {
  const events: Array<{ event: string; data: Record<string, unknown> | undefined }> = [];
  return {
    events,
    wsServer: {
      emitToRoom: (_room: string, event: string, data?: Record<string, unknown>) => {
        events.push({ event, data });
      },
    },
  };
}

async function* reasoningThenText() {
  yield { type: "reasoning", reasoning: "weighing the options" };
  yield { type: "content", content: 'I will plan the best approach. { "criteria": [ { "text": "User can create notes" } ] }' };
  yield { type: "done", inputTokens: 1, outputTokens: 1 };
}

async function* proseThenText() {
  yield { type: "reasoning", reasoning: "tracing the failure" };
  yield { type: "content", content: "Found the bug in the router.\n\nFixing the guard now, then I will write the tests." };
  yield { type: "done", inputTokens: 1, outputTokens: 1 };
}

async function narrationFor(agentType: string): Promise<number> {
  const { events, wsServer } = recorder();
  await handleAgentStream(reasoningThenText() as never, {
    sessionId: "s1",
    agentType,
    taskId: "t1",
    outputPath: join(dir, `${agentType}.txt`),
    wsServer: wsServer as never,
    usageCategory: "build",
  });
  return events.filter((e) => e.event === "build:thinking" || e.event === "build:token").length;
}

/** Runs the builder's own agentType and returns what reached the chat. */
async function repairNarration(usageCategory: UsageCategory): Promise<{
  message: string;
  thinking: number;
}> {
  const { events, wsServer } = recorder();
  await handleAgentStream(proseThenText() as never, {
    sessionId: "s1",
    // Deliberately the SAME agentType the real build uses. That is the whole
    // point: build.ts dispatches every repair loop as "frontend", so a gate
    // reading agentType alone cannot tell this dispatch from the build.
    agentType: "frontend",
    taskId: "t1",
    outputPath: join(dir, `repair-${usageCategory}.txt`),
    wsServer: wsServer as never,
    usageCategory,
  });
  return {
    message: events
      .filter((e) => e.event === "build:message")
      .map((m) => (m.data?.text as string) ?? "")
      .join(""),
    thinking: events.filter((e) => e.event === "build:thinking" && e.data?.internal === false).length,
  };
}

// Every pass that produces structured data for the system rather than prose
// for a person.
//
// `planning` was on the other list until 2026-10-23, on the grounds that it is
// part of the build rather than plumbing. True about its role and wrong about
// its OUTPUT: its prompt says "Output ONLY this JSON object", so narrating it
// put a raw plan object in the chat — the identical failure the acceptance
// pass caused, and the reason this file exists. It went unnoticed while
// planning ran on a minority of builds; making every build plan put it in
// front of every user at once. The pass still reports itself to the user, as
// "Planning the file layout…" and then the plan's summary.
for (const agentType of ["acceptance", "audit", "review", "planning"]) {
  check(`${agentType} narrates nothing to the user`, await narrationFor(agentType), 0);
}

// The build agent reports a concise, typed phase AND streams its provider
// reasoning to the chat (2026-10-31): the thinking row shows what the model
// is weighing, the way Claude Code does. Pre-code planning prose in `content`
// (the criteria JSON) is still not progress and stays out of the chat.
for (const agentType of ["frontend", "backend", "fix"]) {
  const { events, wsServer } = recorder();
  await handleAgentStream(reasoningThenText() as never, {
    sessionId: "s1",
    agentType,
    taskId: "t1",
    outputPath: join(dir, `${agentType}-build.txt`),
    wsServer: wsServer as never,
    usageCategory: "build",
  });
  const thinking = events.filter((event) => event.event === "build:thinking");
  const internalPhase = thinking.find((event) => event.data?.internal === true);
  const reasoningDelta = thinking.find(
    (event) => event.data?.internal === false && event.data?.text === "weighing the options",
  );
  check(`${agentType} still emits the structured phase`, internalPhase?.data?.text, "Understanding your request");
  check(`${agentType} streams provider reasoning to the chat`, reasoningDelta !== undefined, true);
  check(
    `${agentType} does not expose planning prose as progress`,
    events.some((event) => JSON.stringify(event.data).includes("criteria")),
    false,
  );
}

// build:message (2026-11): the builder's own sentences between tool rounds
// stream to the chat the way Lovable narrates — prose outside the code
// fences only, closed with a done event, and a structured plan object in
// `content` still never reaches it. The emission is buffered to sentences and
// guarded by `looksStructured`; these cases pin both halves of that contract.
{
  const { events, wsServer } = recorder();
  await handleAgentStream(proseThenText() as never, {
    sessionId: "s1",
    agentType: "frontend",
    taskId: "t1",
    outputPath: join(dir, "prose-build.txt"),
    wsServer: wsServer as never,
    usageCategory: "build",
  });
  const messages = events.filter((e) => e.event === "build:message");
  const text = messages.map((m) => (m.data?.text as string) ?? "").join("");
  check("builder prose streams to the user as build:message", text.includes("Found the bug in the router."), true);
  check("the streamed prose carries no code fences", text.includes("```"), false);
  check("the streamed prose message closes with done", messages.some((m) => m.data?.done === true), true);
}
{
  const { events, wsServer } = recorder();
  await handleAgentStream(reasoningThenText() as never, {
    sessionId: "s1",
    agentType: "frontend",
    taskId: "t1",
    outputPath: join(dir, "structured-build.txt"),
    wsServer: wsServer as never,
    usageCategory: "build",
  });
  const leaked = events
    .filter((e) => e.event === "build:message")
    .map((m) => (m.data?.text as string) ?? "")
    .join("")
    .includes("criteria");
  check("a structured plan object never reaches build:message", leaked, false);
}

// ── The repair loops (2026-12-08) ───────────────────────────────────────────
//
// Reported from the product: a build's chat carried the model's answers to
// prompts the user never saw —
//
//     "These files require the project's Supabase SSR dependency"
//     "The three named imports are unused in the file contents you supplied"
//     "No files need changing, so there are no corrected files to return"
//
// Those are replies to build.ts's internal repair dispatches. Each one runs as
// agentType "frontend", exactly like the build, so SILENT_AGENT_TYPES above
// could not see them; the only field that distinguishes them is
// `usageCategory`. The last line is the worst of the three: at the end of a
// build that in fact succeeded, it reads as the builder saying it did nothing.
//
// Every member of the enum is driven here, not a sample, so a repair loop
// added later fails this file until somebody states which side it is on.
{
  const repairCategories: UsageCategory[] = [
    "empty_output_fix",
    "missing_files_retry",
    "syntax_fix",
    "security_fix",
    "backend_crash_fix",
    "typecheck_fix",
    "browser_render_fix",
  ];
  for (const category of repairCategories) {
    const { message, thinking } = await repairNarration(category);
    check(`${category} prose never reaches the user's chat`, message, "");
    check(`${category} streams no reasoning to the user either`, thinking, 0);
  }

  // The direction that matters more. The cheap way to pass every case above is
  // to stop narrating at all, which would take the live build commentary — the
  // product's most visible feature — down with it.
  const build = await repairNarration("build");
  check("the build itself still narrates its prose", build.message.includes("Found the bug in the router."), true);
  check("the build itself still streams its reasoning", build.thinking > 0, true);
}

// An allow-list, not another deny-list entry — asserted on the source,
// because the two are behaviourally identical TODAY and differ only in what
// happens when the eighth repair loop is added. A deny-list makes "talk to the
// customer" the default for anything new, and SILENT_AGENT_TYPES is the
// evidence: `planning` was added to it only after it put a raw plan object in
// front of every user. So the gate must name the categories that MAY speak.
{
  const handler = readFileSync("src/agents/stream-handler.ts", "utf8");
  // Line-by-line, because build.ts-sized block stripping eats string literals
  // whole (CLAUDE.md bite 27) and this file's comments quote the very prose
  // the gate exists to suppress.
  const code = handler
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  check("comment stripping left the source intact", code.length > handler.length * 0.4, true);

  const allow = /NARRATING_USAGE_CATEGORIES = new Set<UsageCategory>\(\[([^\]]*)\]\)/.exec(code)?.[1];
  check("the narrating categories are an explicit allow-list", allow !== undefined, true);
  check("and nothing but the build is on it", allow?.replace(/\s/g, ""), '"build"');
  check(
    "narrate() consults it on every emission",
    /if \(!NARRATING_USAGE_CATEGORIES\.has\(usageCategory\)\) return/.test(code),
    true,
  );
  // A required field, so a new caller cannot inherit a default nobody chose.
  check(
    "usageCategory is required, not optional",
    /\n\s*usageCategory: UsageCategory\n/.test(code),
    true,
  );
}

// And the loops really are indistinguishable by agentType — the premise the
// cases above rest on. Read from build.ts rather than trusted: if a repair
// dispatch ever gets its own agentType, this goes red and the gate can be
// reconsidered rather than silently doing nothing.
{
  const build = readFileSync("src/build/run-fast-build.ts", "utf8");
  const repairDispatches = build
    .split("\n")
    .filter((line) => /usageCategory: "(?!build")/.test(line)).length;
  check("build.ts still dispatches repair loops by usageCategory alone", repairDispatches >= 6, true);
}

// The guard that would have caught this: a pass told to answer in JSON must
// never be on the narrating list. Both facts live in source, so they are
// checked against each other rather than trusted.
{
  const handler = readFileSync("src/agents/stream-handler.ts", "utf8");
  const prompts = readFileSync("src/agents/prompt-builder.ts", "utf8");
  const silent = /SILENT_AGENT_TYPES = new Set\(\[([^\]]+)\]\)/.exec(handler)?.[1] ?? "";
  for (const agentType of ["planning", "acceptance", "audit"]) {
    const asksForJson = new RegExp(`${agentType}:\\s*\`[\\s\\S]{0,4000}?Output ONLY this JSON`).test(prompts);
    check(
      `${agentType} asks for JSON, so it must be silent`,
      !asksForJson || silent.includes(`"${agentType}"`),
      true,
    );
  }
}

console.log(failures === 0 ? "\nAll narration cases passed." : `\n${failures} case(s) failed.`);
if (failures > 0) process.exit(1);
