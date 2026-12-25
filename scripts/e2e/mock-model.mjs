/**
 * A fake OpenAI-compatible model for the terminal's end-to-end run. Free,
 * offline, deterministic. It speaks `/v1/chat/completions` (streamed and not),
 * answers the three closed questions a build asks before the loop starts, and
 * inside the loop writes one file and then says it is done.
 *
 * A prompt containing QUESTION is answered without a write — on the web's
 * build loop it is also classified as a query; the terminal's local agent has
 * no classifier and simply answers. Either way the second turn is the one that
 * reads the conversation back.
 *
 * Every request is kept in `requests`, so the run can assert on what the
 * model was actually SENT, which is the only place "the second turn remembers
 * the first" can be observed.
 */
import http from "node:http";

export const BUILD_REPLY = "I wrote app/page.tsx with a counter. Done.";
export const QUERY_REPLY = "Last time I built a counter page.";
export const INSTALL_REPLY = "I could not install left-pad, so I left it out.";
export const INSTALL_COMMAND = "npm install left-pad";
// 2026-12-25: a turn that asks the person a question with ask_user, then runs
// a command that needs approval, then says what came back from both — so the
// window's cards and the terminal's prompts are driven by a real turn.
export const ASK_PROMPT = "ASK-FIRST: add a theme";
export const ASK_QUESTION = "Which colour should the theme use?";
export const ASK_OPTIONS = [
  { label: "Blue", description: "calm, the usual choice", recommended: true },
  { label: "Green", description: "brighter" },
];
export const askReply = (answer, installed) => `Answer: ${answer}. Install: ${installed}.`;

// Phase 2, M4: a turn whose first change fails the project's own check, so
// Lampcode hands the failure back, and whose second change makes it pass.
export const CHECKED_REPLY = "I added the feature and the project's check passes.";
export const CHECK_FAILURE_TEXT = "fixed.txt is missing";
// Phase 2, M6: a finding written in one turn and handed back on the next.
export const NOTE_PROMPT = "NOTE-THIS: where does the config come from?";
export const RECALL_PROMPT = "RECALL-THIS: what do you know already?";
// P2: a tool from the user's own MCP server. The mock calls it when it is
// offered and quotes what came back, so the run sees the server's own words.
export const MCP_PROMPT = "MCP-READ: what does note 5 say?";
export const MCP_REPLY = "The notes server said:";
export const MCP_ABSENT_REPLY = "No notes tool was offered to me.";
// P3: a tool the model writes, tests and keeps, then finds again next turn.
export const TOOL_PROMPT = "SELF-TOOL: write a tool that counts lines in src, then run it.";
export const TOOL_AGAIN_PROMPT = "SELF-TOOL-AGAIN: count the lines in src again.";
export const TOOL_REPLY = "The counting tool said:";
export const TOOL_ABSENT_REPLY = "No tool-writing tool was offered to me.";
// A request too big for one turn: the first turn plans and keeps writing until
// its round limit stops it; "continue" must arrive with the plan restored.
export const BIG_PROMPT = "BIG-BUILD: build the whole level editor.";
export const BIG_DONE_REPLY = "The level editor is finished: all three steps are done.";
export const BIG_NOT_RESUMED_REPLY = "I was not told about any unfinished work.";
// 2026-12-24: a skill the repository keeps in .lampcode/skills. The mock loads it
// only when the task's index lists it, and quotes what load_skill returned.
export const SKILL_PROMPT = "SKILL-USE: follow this repository's house style.";
export const SKILL_REPLY = "The house-style skill said:";
export const SKILL_NOT_INDEXED_REPLY = "No skill index was in my task.";
const COUNT_MANIFEST = {
  slug: "count-lines",
  name: "Count lines",
  description: "count the non-empty lines of the js files in a folder",
  runtime: "node",
  inputs: { dir: "path" },
  outputs: { summary: "string" },
  capabilities: { network: [], secrets: [], writes: "scratch" },
};
const COUNT_RUN = [
  'import { readFileSync, readdirSync } from "node:fs";',
  'import { join } from "node:path";',
  "export function count(dir: string): number {",
  "  let n = 0;",
  '  for (const f of readdirSync(dir)) if (f.endsWith(".js")) n += readFileSync(join(dir, f), "utf8").split("\\n").filter((l) => l !== "").length;',
  "  return n;",
  "}",
  'if (process.argv[1]?.endsWith("run.ts")) {',
  '  const { dir } = JSON.parse(readFileSync("scratch/input.json", "utf8")) as { dir: string };',
  '  console.log("lines=" + count(dir));',
  "}",
].join("\n");
const COUNT_TEST = [
  'import { mkdirSync, writeFileSync } from "node:fs";',
  'import { count } from "./run.ts";',
  'mkdirSync("scratch/fx", { recursive: true });',
  'writeFileSync("scratch/fx/a.js", "1\\n2\\n3\\n");',
  "if (count(\"scratch/fx\") !== 3) process.exit(1);",
  'console.log("self-test ok");',
].join("\n");
export const FINDING_TEXT = "The config loader lives in src/config.js and reads PORT from the environment.";
export const NOTE_REPLY = "The config comes from src/config.js.";
export const RECALL_REPLY = "I already knew where the config lives.";

const FILES = [
  {
    path: "app/page.tsx",
    content: "export default function Page() {\n  return <main><h1>Counter</h1><button>+1</button></main>;\n}\n",
  },
];

function reply(j, requests) {
  const msgs = Array.isArray(j.messages) ? j.messages : [];
  const text = (m) => (typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? ""));
  const all = msgs.map(text).join("\n");
  const lastUser = text([...msgs].reverse().find((m) => m.role === "user"));
  const toolNames = Array.isArray(j.tools) ? j.tools.map((t) => t?.function?.name) : [];
  const toolResults = msgs.filter((m) => m.role === "tool").length;
  // What each offered tool SAYS, so a check can read the description a model was given.
  const toolText = Array.isArray(j.tools) ? j.tools.map((t) => `${t?.function?.name}: ${t?.function?.description ?? ""} ${JSON.stringify(t?.function?.parameters ?? {})}`).join("\n") : "";
  requests.push({ tools: toolNames.length, toolNames, toolResults, body: all, toolText });

  if (lastUser.includes("intent classifier") || all.includes("You are an intent classifier")) {
    const query = all.includes("QUESTION");
    return {
      content: JSON.stringify(
        query
          ? { intent: "query", category: "code_question", producesApp: false, reason: "mock decision for test" }
          : { intent: "build", category: "build", producesApp: true, reason: "mock decision for test" },
      ),
    };
  }
  if (all.includes("LAMPCode_BUILD_INTENT_DECISION_V1")) {
    return {
      content: JSON.stringify({
        buildType: "frontend", framework: "nextjs", backendRuntime: "none", database: "none",
        persistence: "none", needsAuth: false, requiredTools: ["filesystem"], reason: "mock decision for test",
      }),
    };
  }
  // Keyed on THIS turn's message, which ends the first user message: a later
  // turn carries earlier prompts in its history, so a body-wide match would
  // send every turn after this one down the same branch.
  const firstUser = text(msgs.find((m) => m.role === "user"));
  if (toolNames.includes("note_finding") && firstUser.includes(`USER MESSAGE:\n${NOTE_PROMPT}`)) {
    if (toolResults === 0) {
      return {
        tool_calls: [{
          index: 0, id: "call_note", type: "function",
          function: { name: "note_finding", arguments: JSON.stringify({ finding: FINDING_TEXT, tag: "config" }) },
        }],
        finish: "tool_calls",
      };
    }
    return { content: NOTE_REPLY };
  }
  if (toolNames.length > 0 && firstUser.includes(`USER MESSAGE:\n${RECALL_PROMPT}`)) return { content: RECALL_REPLY };
  if (toolNames.includes("update_plan") && firstUser.includes(`USER MESSAGE:\n${BIG_PROMPT}`)) {
    // Never finishes on its own: plan, then one file per round, until the cap.
    const call = (name, args) => ({
      tool_calls: [{ index: 0, id: `call_big_${toolResults}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
      finish: "tool_calls",
    });
    if (toolResults === 0) {
      return call("update_plan", { steps: [
        { step: "grid model", status: "in_progress" },
        { step: "tile palette", status: "pending" },
        { step: "save and load", status: "pending" },
      ] });
    }
    return call("write_files", { files: [{ path: `editor/part-${toolResults}.js`, content: `export const part = ${toolResults};\n` }] });
  }
  if (toolNames.includes("update_plan") && firstUser.includes("USER MESSAGE:\ncontinue")) {
    if (!firstUser.includes("UNFINISHED WORK") || !firstUser.includes("[>] grid model")) return { content: BIG_NOT_RESUMED_REPLY };
    if (toolResults === 0) {
      return {
        tool_calls: [{ index: 0, id: "call_big_done", type: "function", function: { name: "update_plan", arguments: JSON.stringify({ steps: [
          { step: "grid model", status: "done" },
          { step: "tile palette", status: "done" },
          { step: "save and load", status: "done" },
        ] }) } }],
        finish: "tool_calls",
      };
    }
    return { content: BIG_DONE_REPLY };
  }
  if (toolNames.length > 0 && firstUser.includes(`USER MESSAGE:\n${MCP_PROMPT}`)) {
    if (!toolNames.includes("notes__get_note")) return { content: MCP_ABSENT_REPLY };
    if (toolResults === 0) {
      return {
        tool_calls: [{
          index: 0, id: "call_mcp", type: "function",
          function: { name: "notes__get_note", arguments: JSON.stringify({ id: "5" }) },
        }],
        finish: "tool_calls",
      };
    }
    const last = [...msgs].reverse().find((m) => m.role === "tool");
    return { content: `${MCP_REPLY} ${text(last)}` };
  }
  if (toolNames.length > 0 && firstUser.includes(`USER MESSAGE:\n${SKILL_PROMPT}`)) {
    if (!toolNames.includes("load_skill") || !/## Skills you can load[\s\S]*- project:house-style — /.test(firstUser)) {
      return { content: SKILL_NOT_INDEXED_REPLY };
    }
    if (toolResults === 0) {
      return {
        tool_calls: [{ index: 0, id: "call_skill", type: "function", function: { name: "load_skill", arguments: JSON.stringify({ name: "project:house-style" }) } }],
        finish: "tool_calls",
      };
    }
    const last = [...msgs].reverse().find((m) => m.role === "tool");
    return { content: `${SKILL_REPLY} ${text(last)}` };
  }
  for (const [prompt, again] of [[TOOL_PROMPT, false], [TOOL_AGAIN_PROMPT, true]]) {
    if (toolNames.length === 0 || !firstUser.includes(`USER MESSAGE:\n${prompt}`)) continue;
    if (!toolNames.includes("author_tool")) return { content: TOOL_ABSENT_REPLY };
    const call = (name, args) => ({
      tool_calls: [{ index: 0, id: `call_${name}_${toolResults}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
      finish: "tool_calls",
    });
    if (toolResults === 0) {
      return again
        ? call("search_tools", { query: "count lines" })
        : call("author_tool", { manifest: JSON.stringify(COUNT_MANIFEST), code: COUNT_RUN, test: COUNT_TEST });
    }
    if (toolResults === 1) return call("run_tool", { slug: "count-lines", args: { dir: "src" } });
    const results = msgs.filter((m) => m.role === "tool").map(text).join("\n---\n");
    return { content: `${TOOL_REPLY}\n${results}` };
  }
  if (toolNames.includes("write_files") && all.includes("CHECKED")) {
    // Only straight after the nudge: once the fix's tool result is back, the
    // last message is that result, not the nudge, and the model answers.
    if (msgs[msgs.length - 1]?.role === "user" && lastUser.includes("do not agree")) {
      return {
        tool_calls: [{
          index: 0, id: "call_fix", type: "function",
          function: { name: "write_files", arguments: JSON.stringify({ files: [{ path: "fixed.txt", content: "ok\n" }] }) },
        }],
        finish: "tool_calls",
      };
    }
    if (toolResults === 0) {
      return {
        tool_calls: [{
          index: 0, id: "call_feature", type: "function",
          function: { name: "write_files", arguments: JSON.stringify({ files: [{ path: "src/feature.js", content: "module.exports = 1;\n" }] }) },
        }],
        finish: "tool_calls",
      };
    }
    return { content: CHECKED_REPLY };
  }
  if (toolNames.length > 0 && firstUser.includes(`USER MESSAGE:\n${ASK_PROMPT}`)) {
    if (!toolNames.includes("ask_user")) return { content: askReply("ask_user was not offered", "not tried") };
    const results = msgs.filter((m) => m.role === "tool").map(text);
    if (results.length === 0) {
      return {
        tool_calls: [{
          index: 0, id: "call_ask", type: "function",
          function: { name: "ask_user", arguments: JSON.stringify({ question: ASK_QUESTION, options: ASK_OPTIONS }) },
        }],
        finish: "tool_calls",
      };
    }
    if (results.length === 1) {
      return {
        tool_calls: [{
          index: 0, id: "call_ask_install", type: "function",
          function: { name: "shell", arguments: JSON.stringify({ command: INSTALL_COMMAND }) },
        }],
        finish: "tool_calls",
      };
    }
    const answered = /The person answered: (.+)/.exec(results[0]);
    const answer = answered ? answered[1].trim() : "none";
    // A shell run that was not allowed says so; one that ran carries npm's
    // own output or its failure, which is not "declined".
    const installed = /declined|denied|not approved|not allowed|did not approve/i.test(results[1]) ? "declined" : "ran";
    return { content: askReply(answer, installed) };
  }
  // Checked before QUESTION: a later turn carries the earlier prompts in its
  // history, so "QUESTION" is in the body of every turn after the second.
  if (toolNames.includes("shell") && lastUser.includes("INSTALL") && toolResults === 0) {
    return {
      tool_calls: [{
        index: 0, id: "call_install", type: "function",
        function: { name: "shell", arguments: JSON.stringify({ command: INSTALL_COMMAND }) },
      }],
      finish: "tool_calls",
    };
  }
  if (toolNames.length > 0 && lastUser.includes("INSTALL")) return { content: INSTALL_REPLY };
  if (toolNames.length > 0 && all.includes("QUESTION")) return { content: QUERY_REPLY };
  if (toolNames.includes("write_files") && toolResults === 0) {
    return {
      tool_calls: [{
        index: 0, id: "call_1", type: "function",
        function: { name: "write_files", arguments: JSON.stringify({ files: FILES }) },
      }],
      finish: "tool_calls",
    };
  }
  if (toolNames.length > 0) return { content: BUILD_REPLY };
  return { content: "{}" };
}

/** Starts the mock on a free loopback port. */
export function startMockModel() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      let j = {};
      try { j = JSON.parse(body); } catch { /* an unparsable request still gets an answer */ }
      const { finish = "stop", ...delta } = reply(j, requests);
      const usage = { prompt_tokens: 1000, completion_tokens: 100 };
      if (j.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", ...delta }, finish_reason: finish }], usage }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of [
        { choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
        { choices: [], usage },
      ]) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}/openai`, requests, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
