/**
 * ask_user and approvals on the terminal and in the window (2026-12-25).
 *
 * The question tool was withheld from the local agent because nothing on the
 * terminal could answer it; offered, every question would have waited ten
 * minutes and read as the person declining. And the window's card did
 * `String(option)` on options that are OBJECTS, so every button read
 * "[object Object]" and sent exactly that back as the answer.
 *
 * Each case below says what one edit would turn it red. The end-to-end runs
 * (`npm run e2e:cli`, `npm run e2e:desktop-page`) drive the real engine; this
 * suite pins the decisions with no browser and no pty.
 */
import { readFileSync } from "node:fs";

let failures = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

const { createApprover, readAnswer, readQuestionRequest } = await import("../src/cli/approvals.js");
const { LOCAL_AGENT_TOOLS, LOCAL_TOOL_DESCRIPTIONS } = await import("../src/agents/local-agent-tools.js");
const { TerminalReporter } = await import("../src/cli/terminal-reporter.js");

const QUESTION = {
  toolCallId: "t1",
  sessionId: "s1",
  question: "Which colour?",
  timeoutMs: 60_000,
  options: [
    { label: "Blue", description: "calm", recommended: true },
    { label: "Green", description: "", recommended: false },
    { label: "", description: "no label, so not an option" },
    "a bare string is not an option object",
  ],
};

// ── 1. reading the request ──────────────────────────────────────────────────
console.log("── reading a question ──");
const req = readQuestionRequest(QUESTION as unknown as Record<string, unknown>);
ok("a question is read with its options", req !== null && req.options.length === 2, JSON.stringify(req));
ok("…labels, descriptions and the recommended mark kept", req?.options[0]?.label === "Blue" && req.options[0].recommended && req.options[0].description === "calm");
ok("no id is not a question anyone can answer", readQuestionRequest({ ...QUESTION, toolCallId: "" }) === null);
ok("no text is not a question", readQuestionRequest({ ...QUESTION, question: "   " }) === null);
ok("a nonsense timeout falls back to a finite one", readQuestionRequest({ ...QUESTION, timeoutMs: "soon" })?.timeoutMs === 600_000);

console.log("── reading what was typed ──");
ok("a number names the option, and the LABEL is the answer", readAnswer("2", req!) === "Green");
ok("…with spaces around it", readAnswer("  1 ", req!) === "Blue");
ok("a number past the options is the person's own words", readAnswer("7", req!) === "7");
ok("zero is not option zero", readAnswer("0", req!) === "0");
ok("their own words are passed through", readAnswer("purple, please", req!) === "purple, please");
ok("Enter is NO answer, which ask_user tells the model to settle itself", readAnswer("", req!) === "" && readAnswer(null, req!) === "");

// ── 2. answering, in each situation ─────────────────────────────────────────
async function answerWith(opts: {
  interactive: boolean;
  policy?: "ask" | "allow" | "deny";
  typed?: (q: string) => string | null;
  answer?: "ok" | "late" | "none";
}): Promise<{ sent: string[]; out: string[]; asked: string[] }> {
  const sent: string[] = [];
  const out: string[] = [];
  const asked: string[] = [];
  const approver = createApprover({
    policy: opts.policy ?? (opts.interactive ? "ask" : "deny"),
    interactive: opts.interactive,
    resolve: () => true,
    ...(opts.answer === "none"
      ? {}
      : { answer: (_id: string, _s: string, text: string) => { sent.push(text); return opts.answer !== "late"; } }),
    out: (l) => out.push(l),
    ask: async (q) => { asked.push(q); return opts.typed ? opts.typed(q) : null; },
  });
  approver.onQuestionAsked(QUESTION as unknown as Record<string, unknown>);
  await approver.idle();
  return { sent, out, asked };
}

console.log("── answering ──");
const noTty = await answerWith({ interactive: false });
ok("with no terminal the answer is nothing, sent at once", noTty.sent.length === 1 && noTty.sent[0] === "" && noTty.asked.length === 0, JSON.stringify(noTty));
ok("…and the person is told the agent decides", noTty.out.some((l) => /no terminal to ask, so the agent will decide/.test(l)));
const typed2 = await answerWith({ interactive: true, typed: () => "2" });
ok("in a terminal the options are printed, recommended marked", typed2.out.some((l) => /1\. Blue \(recommended\) — calm/.test(l)) && typed2.out.some((l) => /2\. Green$/.test(l)), typed2.out.join("\n"));
ok("…typing 2 sends the label Green", JSON.stringify(typed2.sent) === JSON.stringify(["Green"]));
ok("…and says what was answered", typed2.out.some((l) => l.includes("✓ answered: Green")));
const yes = await answerWith({ interactive: true, policy: "allow", typed: () => "1" });
ok("--yes does not answer a question: a terminal that can ask still asks", yes.asked.length === 1 && yes.sent[0] === "Blue", JSON.stringify(yes));
const yesNoTty = await answerWith({ interactive: false, policy: "allow" });
ok("--yes with no terminal is still nothing, never an invented choice", yesNoTty.sent[0] === "" && yesNoTty.asked.length === 0);
const late = await answerWith({ interactive: true, typed: () => "1", answer: "late" });
ok("an answer that arrives after the question expired says so", late.out.some((l) => /too late: that question had already expired/.test(l)));
const unwired = await answerWith({ interactive: true, typed: () => "1", answer: "none" });
ok("an approver with no answer function claims no answer was taken", unwired.out.some((l) => /too late/.test(l)) && !unwired.out.some((l) => /✓ answered/.test(l)));
const nothing = await answerWith({ interactive: true, typed: () => "" });
ok("Enter in a terminal sends nothing and says the agent decides", nothing.sent[0] === "" && nothing.out.some((l) => /no answer, so the agent will decide/.test(l)));

console.log("── one prompt at a time ──");
{
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const approver = createApprover({
    policy: "ask",
    interactive: true,
    resolve: () => { order.push("approval settled"); return true; },
    answer: () => { order.push("answer settled"); return true; },
    out: () => {},
    ask: async (q) => {
      order.push(q.includes("[y/N]") ? "asked approval" : "asked question");
      if (!q.includes("[y/N]")) await gate;
      return q.includes("[y/N]") ? "n" : "1";
    },
  });
  approver.onQuestionAsked(QUESTION as unknown as Record<string, unknown>);
  approver.onApprovalRequired({ toolCallId: "t2", sessionId: "s1", toolInput: { command: "npm install x" }, timeoutMs: 60_000 });
  await new Promise((r) => setTimeout(r, 50));
  ok("an approval that arrives while a question is open waits for it", JSON.stringify(order) === JSON.stringify(["asked question"]), JSON.stringify(order));
  release();
  await approver.idle();
  ok("…and is asked after the answer, never over it",
    JSON.stringify(order) === JSON.stringify(["asked question", "answer settled", "asked approval", "approval settled"]), JSON.stringify(order));
}

// ── 3. the reporter hands questions to the approver ─────────────────────────
console.log("── the terminal reporter ──");
{
  const got: string[] = [];
  const lines: string[] = [];
  const reporter = new TerminalReporter({ write: (l) => lines.push(l), color: false, onQuestionAsked: (d) => got.push(String(d["question"])) });
  reporter.emitToRoom("s1", "build:question_asked", QUESTION as unknown as Record<string, unknown>);
  reporter.flush();
  ok("build:question_asked reaches onQuestionAsked", JSON.stringify(got) === JSON.stringify(["Which colour?"]), JSON.stringify(got));
  ok("…after the question line is printed", lines.some((l) => l.includes("? Which colour?")), lines.join("\n"));
}
const mainSrc = readFileSync("src/cli/main.ts", "utf8");
ok("both terminal reporters (build and session) are given the question handler",
  (mainSrc.match(/onQuestionAsked: approver\.onQuestionAsked/g) ?? []).length === 2);
ok("the terminal's approver is handed resolveAnswer", /answer: resolveAnswer,/.test(mainSrc));

// ── 4. the local agent is offered the tool, with terminal wording ───────────
console.log("── the local agent ──");
ok("ask_user is offered to the local agent", LOCAL_AGENT_TOOLS.has("ask_user"));
const localDesc = LOCAL_TOOL_DESCRIPTIONS["ask_user"] ?? "";
ok("…described for the terminal and the window, not a web build", /terminal or in the Lampcode window/.test(localDesc) && !/build pauses/.test(localDesc));
ok("…and told it is never for permission", /Never use it for permission/.test(localDesc));

// ── 5. ask_user does not hold the process open once answered ────────────────
console.log("── ask_user's deadline ──");
{
  const { setBuildReporter } = await import("../src/websocket/build-reporter.js");
  const { resolveAnswer } = await import("../src/agents/pending-answers.js");
  const { askUserHandler } = await import("../src/agents/tools/ask-user.js");
  const timeoutsBefore = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const restore = setBuildReporter({
    emitToRoom: (_room: string, _event: string, data: Record<string, unknown>) => {
      queueMicrotask(() => resolveAnswer(String(data["toolCallId"]), String(data["sessionId"]), "Blue"));
    },
  } as unknown as Parameters<typeof setBuildReporter>[0]);
  try {
    const result = await askUserHandler({ question: "Which colour?", options: [{ label: "Blue" }] }, { sessionId: "s9", toolCallId: "c9" } as never);
    ok("the answer comes back as the tool result", result === "The person answered: Blue", String(result));
    const timeoutsAfter = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    ok("and its ten-minute deadline is cleared, not left holding a finished build open", timeoutsAfter <= timeoutsBefore, `${timeoutsBefore} → ${timeoutsAfter}`);
  } finally {
    restore();
  }
}

// ── 6. the window's cards ───────────────────────────────────────────────────
console.log("── the window ──");
const renderer = readFileSync("desktop/renderer.js", "utf8")
  .split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
ok("the window's renderer survived comment stripping", renderer.length > 10_000 && renderer.includes("function askQuestion"), `${renderer.length}`);
ok("no option is ever stringified whole (that is what read [object Object])", !/String\(option\)/.test(renderer));
ok("an option's answer is its label", /answer: option\.label/.test(renderer));
ok("an irreversible action is marked as such on its card", /data\.tier === "strong-approval"/.test(renderer) && /may not be undoable/.test(renderer));

console.log(failures === 0 ? "\nAll ask-user surface checks passed" : `\n${failures} ask-user surface check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
