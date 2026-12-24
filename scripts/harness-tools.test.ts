/**
 * The harness's tools as the MODEL meets them — 2026-12-24.
 *
 * Reported from the product: a model asked about a project said it could not
 * read files because it had no read_file tool, and that its other tools had
 * failed. Every tool turned out to be wired (57 definitions, 57 handlers, all
 * load); what failed was what they ANSWERED on the query path, which never
 * starts a sandbox:
 *
 *  - read_file of anything past the 60,000-character edit context, web_fetch,
 *    fetch_reference and read_logs all answered "the sandbox is still
 *    starting… write your files with write_files" — a build's sentence, in a
 *    turn that offers no write tool;
 *  - and a call to a tool the round did NOT offer was run anyway, so a
 *    read-only code-review turn that named write_files got it.
 *
 * Driven through the REAL dispatcher against a scripted model on loopback —
 * no money, no network — because the property is what reaches the model.
 */
import http from "node:http";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) { pass += 1; console.log(`✔ ${name}`); }
  else { fail += 1; console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`); }
}

// ── A scripted model: each dispatch gets its script, round by round ─────────
type Call = { name: string; args: Record<string, unknown> };
let script: Array<Call[] | string> = [];
const seen: Array<Record<string, unknown>> = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const j = JSON.parse(body || "{}") as Record<string, unknown>;
    seen.push(j);
    const step = script.shift() ?? "done";
    const delta = typeof step === "string"
      ? { content: step }
      : { tool_calls: step.map((c, i) => ({ index: i, id: `call_${seen.length}_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) };
    const finish = typeof step === "string" ? "stop" : "tool_calls";
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const c of [
      { choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } },
    ]) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as { port: number }).port;

Object.assign(process.env, {
  LLM_PROVIDER_MODE: "openai",
  LLM_ENDPOINT_URL: `http://127.0.0.1:${port}/openai`,
  LLM_API_KEY: "test-key",
  LLM_MODEL_NAME: "gpt-6-sol",
  LLM_TRANSPORT: "chat",
  MODAL_REASONING_EFFORT: "off",
});

const { getDispatcher, notOfferedThisRound, toolResultFailed } = await import("../src/agents/dispatcher.js");
const { setUsageLedger, unrecordedLedger } = await import("../src/agents/usage-ledger.js");
const { setBuildReporter } = await import("../src/websocket/build-reporter.js");
const { noSandboxAnswer, NOT_READY } = await import("../src/agents/tools/shared.js");
const { queryProjectFiles } = await import("../src/build/query-files.js");
const { failedActions, localTurnStatus } = await import("../src/build/run-local-agent.js");
const { skillIndexBlock } = await import("../src/agents/skill-library.js");
const { readFileSync } = await import("node:fs");

const restoreLedger = setUsageLedger(unrecordedLedger);
const events: Array<{ event: string; data: unknown }> = [];
const restoreReporter = setBuildReporter({ emitToRoom(_room: string, event: string, data: unknown) { events.push({ event, data }); } } as unknown as Parameters<typeof setBuildReporter>[0]);
/** What one dispatch of two requests at the mock's token counts costs. */
async function childCost(): Promise<number> {
  const { TokenTracker } = await import("../src/agents/token-tracker.js");
  return 2 * new TokenTracker().computeUsage("gpt-6-sol", 100, 10, 0, 0).costUsd;
}

/** The tool results the model was handed, by tool name, from the LAST request. */
function resultsHanded(): Record<string, string> {
  const last = seen[seen.length - 1] as { messages?: Array<{ role: string; content?: unknown; tool_call_id?: string }> };
  const msgs = last.messages ?? [];
  const names = new Map<string, string>();
  for (const m of msgs as Array<{ role: string; tool_calls?: Array<{ id: string; function: { name: string } }> }>) {
    for (const tc of m.tool_calls ?? []) names.set(tc.id, tc.function.name);
  }
  const out: Record<string, string> = {};
  for (const m of msgs) {
    if (m.role === "tool" && m.tool_call_id) out[names.get(m.tool_call_id) ?? "?"] = String(m.content);
  }
  return out;
}

const project = {
  "app/page.tsx": "export default function Page() { return <h1>Shop</h1>; }\n",
  "lib/cart.ts": "export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);\n",
};
import { randomUUID } from "node:crypto";
const query = (_label: string) => ({
  agentType: "query" as const,
  usageCategory: "build" as const,
  provider: "modal" as const,
  task: { description: "USER MESSAGE: review the cart", outputFormat: "markdown" as const },
  sessionId: randomUUID(),
  userId: randomUUID(),
  projectId: randomUUID(),
  enableTools: true,
  queryMode: true,
  agenticBuild: false,
  userPrompt: "review the cart",
  projectFiles: project,
  projectFilesAreSavedCopy: true,
  costGuard: { cumulativeUsd: 0, maxUsd: 1 },
});

try {
  // ── 1. A tool the round did not offer is not run ──────────────────────────
  script = [[
    { name: "write_files", args: { files: [{ path: "lib/cart.ts", content: "export const total = () => 0;\n" }] } },
    { name: "read_file", args: { path: "lib/cart.ts" } },
  ], "The cart sums its items."];
  const r1 = await getDispatcher().dispatch(query("s1"));
  const handed1 = resultsHanded();
  const offered1 = ((seen[0] as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map((t) => t.function.name);
  ok("the query round does not offer write_files", offered1.length > 0 && !offered1.includes("write_files"), offered1.join(","));
  ok("a write_files call on a read-only question is refused, not run",
    /^Error: "write_files" is not one of the tools offered in this conversation, so it was not run\./.test(handed1["write_files"] ?? ""), handed1["write_files"]);
  ok("the refusal lists the tools that ARE offered", /The tools you have: .*read_file/.test(handed1["write_files"] ?? ""));
  ok("and nothing was written", Object.keys(r1.generatedFiles ?? {}).length === 0, JSON.stringify(Object.keys(r1.generatedFiles ?? {})));
  ok("an offered tool in the same round still runs", (handed1["read_file"] ?? "").includes("xs.reduce"), handed1["read_file"]);
  ok("toolOutcomes records the refusal as a failure and the read as a success",
    JSON.stringify(r1.toolOutcomes) === JSON.stringify([{ name: "write_files", ok: false }, { name: "read_file", ok: true }]), JSON.stringify(r1.toolOutcomes));

  // ── 2. With no sandbox, a question's reads say what they read ─────────────
  seen.length = 0;
  script = [[
    { name: "glob", args: { pattern: "**/*.ts" } },
    { name: "grep", args: { pattern: "reduce" } },
    { name: "web_fetch", args: { url: "https://example.com/docs" } },
    { name: "read_logs", args: {} },
  ], "Done."];
  const r2 = await getDispatcher().dispatch(query("s2"));
  const handed2 = resultsHanded();
  ok("glob on a question with no sandbox searches the saved copy and says so",
    /the project's saved copy/.test(handed2["glob"] ?? "") && /lib\/cart\.ts/.test(handed2["glob"] ?? ""), handed2["glob"]);
  ok("grep says it searched the saved copy, not 'this build's own files'",
    /searched the project's saved copy/.test(handed2["grep"] ?? "") && !/this build holds/.test(handed2["grep"] ?? ""), handed2["grep"]);
  for (const tool of ["web_fetch", "read_logs"]) {
    const text = handed2[tool] ?? "";
    ok(`${tool} with no sandbox on a question says so, as an error`, /^Error: no sandbox is running for this project while answering a question/.test(text), text.slice(0, 160));
    ok(`${tool}'s answer never tells a question to write files`, !/write_files|write your files/.test(text));
    ok(`${tool}'s answer names the reads that do work`, /read_file, glob and grep still work/.test(text));
  }
  ok("those two are recorded as failures", (r2.toolOutcomes ?? []).filter((o) => !o.ok).map((o) => o.name).join(",") === "web_fetch,read_logs", JSON.stringify(r2.toolOutcomes));

  // ── 3. With no sandbox at all, a question is not offered what cannot work ─
  seen.length = 0;
  script = [[{ name: "web_fetch", args: { url: "https://example.com/docs" } }], "Done."];
  const r3 = await getDispatcher().dispatch({ ...query("s3"), sandboxAbsent: true });
  const offered3 = ((seen[0] as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map((t) => t.function.name);
  const { SANDBOX_ONLY_TOOLS } = await import("../src/agents/dispatcher.js");
  ok("no sandbox: none of the sandbox-only tools is offered", offered3.length > 0 && offered3.every((n) => !SANDBOX_ONLY_TOOLS.has(n)), offered3.filter((n) => SANDBOX_ONLY_TOOLS.has(n)).join(","));
  ok("and the reads that work from the saved copy still are", ["read_file", "glob", "grep"].every((n) => offered3.includes(n)), offered3.join(","));
  ok("a call to one anyway is refused as not offered", /^Error: "web_fetch" is not one of the tools offered/.test(resultsHanded()["web_fetch"] ?? ""));
  ok("that refusal is recorded as a failure", JSON.stringify(r3.toolOutcomes) === '[{"name":"web_fetch","ok":false}]', JSON.stringify(r3.toolOutcomes));

  // ── 4. research: a fresh, read-only, silent look-up that spends the parent's budget
  seen.length = 0;
  events.length = 0;
  script = [
    [{ name: "research", args: { question: "How is the cart total computed?" } }],   // parent round 1
    [{ name: "read_file", args: { path: "lib/cart.ts" } }],                          // child round 1
    "The total is a reduce over the items in lib/cart.ts:1.",                        // child round 2
    "Done: the cart sums its items.",                                                // parent round 2
  ];
  const parent = await getDispatcher().dispatch({
    ...query("s4"),
    agentType: "local_agent",
    queryMode: false,
    agenticBuild: true,
    noPreview: true,
    projectFilesAreSavedCopy: false,
  });
  const childRequest = seen[1] as { tools?: Array<{ function: { name: string } }>; messages?: Array<{ role: string; content?: unknown }> };
  const childTools = (childRequest.tools ?? []).map((t) => t.function.name);
  const parentTools = ((seen[0] as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map((t) => t.function.name);
  ok("the local agent is offered research", parentTools.includes("research"), parentTools.join(","));
  ok("a model that cannot take images is not offered view_image", !parentTools.includes("view_image"));
  ok("the look-up starts from a FRESH conversation: none of the parent's messages",
    JSON.stringify(childRequest.messages ?? []).includes("RESEARCH TASK") && !JSON.stringify(childRequest.messages ?? []).includes("USER MESSAGE: review the cart"));
  ok("the look-up is offered no way to write, and no research of its own",
    childTools.length > 0 && !childTools.some((n) => ["write_files", "edit_file", "delete_file", "research", "start_process"].includes(n)), childTools.join(","));
  ok("the look-up read the project the parent holds", JSON.stringify(seen[2] ?? {}).includes("xs.reduce"));
  const handedBack = resultsHanded()["research"] ?? "";
  ok("the parent gets back the conclusion, with what it cost", /^Research \(1 tool call, \$\d\.\d{3}\):\nThe total is a reduce over the items in lib\/cart\.ts:1\./.test(handedBack), handedBack);
  ok("the parent does NOT get the files the look-up read", !handedBack.includes("xs.reduce"));
  const resultEvents = events.filter((e) => e.event === "build:tool_result").map((e) => String((e.data as { tool?: string }).tool));
  ok("the look-up's own calls never reach the chat — only the parent's research result does",
    JSON.stringify(resultEvents) === '["research"]', JSON.stringify(resultEvents));
  ok("the parent's returned cost includes the look-up's (2 child requests + 2 parent)",
    parent.costUsd > 0 && Math.abs(parent.costUsd - 2 * (await childCost())) < 1e-9, `${parent.costUsd}`);

  // ── 5. a question is not cut off mid-read, and always gets to answer ─────
  // Measured 2026-12-24 on a real project: 3 round trips, the third still
  // reading, and the turn ended with no answer at all.
  seen.length = 0;
  const read = [{ name: "read_file", args: { path: "lib/cart.ts" } }];
  script = [read, read, read, read, read, "Four reads later: the cart sums its items."];
  const r5 = await getDispatcher().dispatch(query("s5"));
  ok("a question may take more than three rounds of reading", (r5.finalContent || r5.content).includes("Four reads later") && !r5.turnsExhausted, `${r5.finalContent} turnsExhausted=${r5.turnsExhausted}`);

  seen.length = 0;
  script = [read, read, "Answered from two reads."];
  const r6 = await getDispatcher().dispatch({ ...query("s6"), maxRounds: 2 });
  const lastUser = JSON.stringify((seen[2] as { messages?: unknown[] } | undefined)?.messages?.slice(-2) ?? []);
  const { LAST_TOOL_ROUND_NOTE } = await import("../src/agents/dispatcher.js");
  ok("after its last tool round, a question is told to answer now", lastUser.includes(LAST_TOOL_ROUND_NOTE.slice(0, 40)), lastUser.slice(0, 300));
  ok("the last round's tools still ran (their result came with the note)", lastUser.includes("xs.reduce"));
  ok("and the answer round produced the answer", (r6.finalContent || r6.content).includes("Answered from two reads.") && !r6.turnsExhausted && seen.length === 3);

  seen.length = 0;
  script = [read, read, read, "never reached"];
  const r7 = await getDispatcher().dispatch({ ...query("s7"), maxRounds: 2 });
  ok("a model that still calls tools in the answer round is cut off there, once", r7.turnsExhausted && seen.length === 3, `requests=${seen.length} turnsExhausted=${r7.turnsExhausted}`);
} finally {
  restoreLedger();
  restoreReporter();
  server.close();
}

// ── 3. The pieces, directly ─────────────────────────────────────────────────
{
  const { researchHandler, RESEARCH_MIN_USD } = await import("../src/agents/tools/research.js");
  const h = researchHandler as (a: unknown, c: unknown) => Promise<unknown>;
  const spend = (left: number) => ({ remainingUsd: () => left, spentUsd: () => 0, add() {} });
  ok("research refuses to nest", /cannot start another research/.test(String(await h({ question: "x" }, { sessionId: "s", spend: spend(1), researchDepth: 1 }))));
  ok("research refuses when the turn has too little left", /too little for a look-up/.test(String(await h({ question: "x" }, { sessionId: "s", spend: spend(RESEARCH_MIN_USD / 2) }))));
  ok("research refuses a dispatch with no budget to spend from", /not available in this dispatch/.test(String(await h({ question: "x" }, { sessionId: "s" }))));
  ok("research needs a question", /`question` is required/.test(String(await h({}, { sessionId: "s", spend: spend(1) }))));
  const { roundCap, QUERY_MAX_ROUNDS } = await import("../src/agents/dispatcher.js");
  ok("a question's round cap is its own, not the 3 of a plain dispatch", roundCap(false, undefined, 12, true) === QUERY_MAX_ROUNDS && QUERY_MAX_ROUNDS > 3);
  ok("research's 12 rounds are honoured (they were silently 3)", roundCap(false, 12, 40, true) === 12);
  ok("a plain dispatch is unchanged", roundCap(false, 60, 12) === 3 && roundCap(false, undefined, 12) === 3);
}
ok("a build still gets the build's sentence (it IS starting there)", noSandboxAnswer({}, "x") === NOT_READY && noSandboxAnswer({ queryMode: false }, "x") === NOT_READY);
ok("an approval refusal is a failure", toolResultFailed("Denied: the user did not approve that command.") && toolResultFailed("Cancelled: a previous action was denied this turn."));
ok("an error is a failure; an ordinary answer is not", toolResultFailed("Error: x") && !toolResultFailed("Read 3 files. Error: appears later") && !toolResultFailed("No matches."));
ok("the not-offered answer with nothing offered says so", /No tools are offered here\./.test(notOfferedThisRound("x", [])));

const existing = { "a.ts": "old" };
const download = async () => ({ "a.ts": "new", "b.ts": "b" });
const qf1 = await queryProjectFiles({ projectId: "p", inUserFolder: false, liveSandbox: false, existing, download });
ok("no sandbox: the saved copy is read whole and wins where both hold a path", qf1.savedCopy && qf1.files["a.ts"] === "new" && qf1.files["b.ts"] === "b");
let downloads = 0;
const counting = async () => { downloads += 1; return { "b.ts": "b" }; };
const qf2 = await queryProjectFiles({ projectId: "p", inUserFolder: false, liveSandbox: true, existing, download: counting });
const qf3 = await queryProjectFiles({ projectId: "p", inUserFolder: true, liveSandbox: false, existing, download: counting });
ok("a live sandbox or the user's own folder downloads nothing", !qf2.savedCopy && !qf3.savedCopy && downloads === 0 && qf2.files === existing);
const qf4 = await queryProjectFiles({ projectId: "p", inUserFolder: false, liveSandbox: false, existing, download: async () => { throw new Error("storage down"); } });
ok("a storage failure keeps what was loaded and says why", !qf4.savedCopy && qf4.files === existing && qf4.unavailable === "storage down");
const qf5 = await queryProjectFiles({ projectId: "p", inUserFolder: false, liveSandbox: false, existing, download: async () => ({}) });
ok("an empty saved copy is not claimed as one", !qf5.savedCopy && qf5.files === existing);

ok("an install that never succeeded is a failed action",
  JSON.stringify(failedActions([{ name: "install_skill_from_github", ok: false }, { name: "read_file", ok: true }])) === '["install_skill_from_github"]');
ok("an install that failed and then succeeded is not",
  failedActions([{ name: "install_skill_from_github", ok: false }, { name: "install_skill_from_github", ok: true }]).length === 0);
ok("a no-change turn whose install failed is completed, not success",
  localTurnStatus({ answered: true, changed: 0, cutShort: false, failedActions: ["install_skill_from_github"] }) === "completed");
ok("a no-change turn that only answered is still success",
  localTurnStatus({ answered: true, changed: 0, cutShort: false, failedActions: [] }) === "success" &&
  localTurnStatus({ answered: true, changed: 0, cutShort: false }) === "success");
ok("a failed read is not an action: a question that read a missing file still answered",
  failedActions([{ name: "read_file", ok: false }]).length === 0);

ok("the skill index says to describe skills from its lines, not by loading them",
  /To say WHICH skills exist or what\s+one is for, answer from these lines/.test(skillIndexBlock([{ name: "x", description: "y" }] as never, [])));

const code = (p: string) => readFileSync(p, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");

// ── a question's shell reads and never changes or asks ─────────────────────
{
  const { shellHandler, questionMayRun } = await import("../src/agents/tools/shell.js");
  const { classifyShellCommand } = await import("../src/verify/shell-policy.js");
  const { QUERY_MODE_READONLY_TOOL_NAMES } = await import("../src/agents/tool-disclosure.js");
  ok("a question is offered shell (and loses it with no sandbox, above)", QUERY_MODE_READONLY_TOOL_NAMES.has("shell"));
  const q = { projectId: "no-such-project", sessionId: randomUUID(), queryMode: true };
  for (const cmd of ["npm install lodash", "rm -rf src", "npx vitest run", "sed -i s/a/b/ lib/cart.ts", "git branch -D main", "cat a > b"]) {
    const r = String(await (shellHandler as (a: unknown, c: unknown) => Promise<unknown>)({ command: cmd }, q));
    ok(`a question refuses \`${cmd}\` without asking anyone`, /^Error: not run — while answering a question, shell runs only commands that read/.test(r), r.slice(0, 120));
  }
  for (const cmd of ["git log --oneline -5", "git blame app/page.tsx", "git status", "cat package.json | grep next", "npx tsc --noEmit", "tsc --noEmit -p tsconfig.json"]) {
    ok(`a question may run \`${cmd}\``, questionMayRun(cmd, classifyShellCommand(cmd).tier));
  }
  for (const cmd of ["npx tsc", "npx tsc --noEmit && rm x", "tsc --noEmit; npm i"]) {
    ok(`but not \`${cmd}\``, !questionMayRun(cmd, classifyShellCommand(cmd).tier));
  }
  const build = String(await (shellHandler as (a: unknown, c: unknown) => Promise<unknown>)({ command: "git branch -D main" }, { projectId: "no-such-project", sessionId: randomUUID() }));
  ok("a build is unchanged: it does not get the question's refusal", !/while answering a question/.test(build));
  for (const cmd of ["git branch -D main", "git branch --delete x", "git branch -m a b", "git diff --output=x.patch", "git log --output x", "tree -o out.txt"]) {
    ok(`\`${cmd}\` is not a read`, classifyShellCommand(cmd).tier !== "read");
  }
  ok("the review a real model ran on 2026-12-24 is a read, so a question can run it",
    classifyShellCommand("nl -ba lib/streaks.ts && printf '\\n--- provider ---\\n' && nl -ba components/habit-provider.tsx").tier === "read");
  ok("and nl/printf into a file is still a write", classifyShellCommand("printf 'x' > out.txt").tier !== "read" && classifyShellCommand("nl a > b").tier !== "read");
  for (const cmd of ["git branch", "git branch -a", "git branch --list", "git blame f", "git diff HEAD~1", "tree src"]) {
    ok(`\`${cmd}\` is still a read`, classifyShellCommand(cmd).tier === "read");
  }
}

// ── update_plan reaches the web build, with words true for each surface ─────
{
  const tools = await import("../src/agents/tools.js");
  const local = await import("../src/agents/local-agent-tools.js");
  const web = tools.AGENTIC_BUILD_TOOLS.find((t) => t.name === "update_plan");
  ok("the web build offers update_plan", web !== undefined);
  ok("no list carries update_plan twice",
    [...tools.TOOL_DEFINITIONS, ...tools.AGENTIC_BUILD_TOOLS, ...tools.LOCAL_ONLY_TOOLS].filter((t) => t.name === "update_plan").length === 1);
  ok("the web description does not claim the person sees the plan (the web page does not render build:plan)",
    web !== undefined && !/user sees/i.test(web.description));
  ok("the terminal keeps the description that says the person sees it",
    /The user sees it as it changes/.test(local.LOCAL_TOOL_DESCRIPTIONS["update_plan"] ?? ""));
  ok("a question is not offered update_plan", !(await import("../src/agents/tool-disclosure.js")).QUERY_MODE_READONLY_TOOL_NAMES.has("update_plan"));
  ok("the web build forgets its plan when it ends", /finally \{\s*runningSessions\.delete\(sessionId\);[\s\S]{0,120}forgetPlan\(sessionId\);/.test(code("src/build/run-fast-build.ts")));
}

// ── the classifier's line between a question and an analysis build ─────────
{
  const { INTENT_CLASSIFY_INSTRUCTION: I } = await import("../src/agents/prompt-intent.js");
  ok("a question answered by reading is a query, even asking for line numbers or no changes",
    /A question answered by READING the code[\s\S]{0,200}is 'query', even when it asks for file paths, line numbers or 'don't\s*"?\s*\+?\s*"?\s*change anything'/.test(I) || /is 'query', even when it asks for file paths, line numbers or 'don't change anything'/.test(I.replace(/\s+/g, " ")));
  ok("it is a build only when something must be RUN or WRITTEN",
    /It is 'build' only when answering needs something RUN or WRITTEN/.test(I.replace(/\s+/g, " ")));
  ok("the old sentence that sent every review to a build is gone", !/These still need project tools, which is why they are 'build'/.test(I));
  ok("the real prompt that was misrouted on 2026-12-24 is now an example of a query",
    I.indexOf("where is the streak calculated") > 0 && I.indexOf("where is the streak calculated") < I.indexOf("EXAMPLES OF 'build'"));
}

// ── 4. The wiring that the behaviour above depends on ───────────────────────
const run = code("src/build/run-fast-build.ts");
ok("the query dispatch reads the saved copy, not the capped edit context",
  /projectFiles: queryFiles\.files,/.test(run) && /queryProjectFiles\(\{/.test(run) && !/agentType: "query",[\s\S]{0,900}projectFiles: existingFiles,/.test(run));
ok("the query prompt no longer carries a hand-written tool list", !run.includes("AVAILABLE INSPECTION TOOLS"));
ok("the query dispatch drops sandbox-only tools exactly when no sandbox runs",
  /\.\.\.\(!inUserFolder && !hasSandbox\(projectId\) \? \{ sandboxAbsent: true \} : \{\}\),/.test(run));
const dispatcher = code("src/agents/dispatcher.ts");
ok("the event, the row and toolOutcomes share one failure rule",
  (dispatcher.match(/toolResultFailed\(result\)/g) ?? []).length === 2 && !/result\.startsWith\("Error:"\)/.test(dispatcher));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
