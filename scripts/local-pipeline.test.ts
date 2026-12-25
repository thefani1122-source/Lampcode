/**
 * The local build pipeline — P1 (2026-12-22).
 *
 * What a coding agent on the user's own machine needs beyond reading and
 * editing files, each proved against a REAL temp folder and REAL processes:
 *
 *   1. a command past its deadline is STOPPED and REPORTED as timed out — it
 *      used to run on for its whole length (a server: for ever) and then read
 *      as "exited with 1";
 *   2. a command that backgrounds a child (`sleep 60 &`) returns at once;
 *   3. shell's deadline is chosen per call, bounded, and NaN is the default;
 *   4. the shell policy runs a project's own code in any language, and asks
 *      for generators and installs with a reason that says what they are;
 *   5. start_process / process_output / stop_process: a real server is
 *      started, found by its URL, answers, is read, is stopped, and the same
 *      policy as shell applies to it;
 *   6. update_plan keeps a checklist with the rules that make it mean something;
 *   7. web_fetch reads a page on this machine without following a redirect
 *      into a private address;
 *   8. the local agent is offered all of it, and the terminal shows the plan.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";

delete process.env["E2B_API_KEY"];

const service = await import("../src/preview/e2b-service.js");
const { setSandboxDriver } = await import("../src/preview/sandbox-driver.js");
const { createLocalDriver } = await import("../src/preview/local-driver.js");
const { classifyShellCommand } = await import("../src/verify/shell-policy.js");
const { shellHandler, commandTimeoutMs, MAX_COMMAND_SECONDS } = await import("../src/agents/tools/shell.js");
const procs = await import("../src/agents/tools/processes.js");
const plan = await import("../src/agents/tools/plan.js");
const { htmlToText, fetchPageTextDirect } = await import("../src/agents/tools/web-fetch.js");
const { setBuildReporter } = await import("../src/websocket/build-reporter.js");
const { LOCAL_AGENT_TOOLS, LOCAL_TOOL_DESCRIPTIONS } = await import("../src/agents/local-agent-tools.js");
const { LOCAL_ONLY_TOOLS, TOOL_DEFINITIONS } = await import("../src/agents/tools.js");
const { TerminalReporter } = await import("../src/cli/terminal-reporter.js");
const { loadToolHandler } = await import("../src/agents/tools/registry.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type Ctx = any;
const call = async (h: unknown, args: Record<string, unknown>, ctx: Ctx): Promise<string> => {
  const out = await (h as (a: Record<string, unknown>, c: Ctx) => Promise<unknown>)(args, ctx);
  return typeof out === "string" ? out : JSON.stringify(out);
};

const dir = await mkdtemp(join(tmpdir(), "lampcode-p1-"));
const driver = createLocalDriver(dir);
const restoreDriver = setSandboxDriver(driver);
const projectId = "p1-project";
const ctx: Ctx = { projectId, sessionId: "p1-session", projectFiles: {}, generatedFiles: {}, deletedFiles: new Set(), writeCounter: { value: 0 } };
const events: Array<{ event: string; data: Record<string, unknown> }> = [];
let answer: boolean | null = null;
const restoreReporter = setBuildReporter({
  emitToRoom(_room: string, event: string, data: Record<string, unknown>) {
    events.push({ event, data });
    if (event === "build:write_action_approval_required" && answer !== null) {
      const a = answer;
      void import("../src/agents/pending-approvals.js").then((m) =>
        setTimeout(() => m.resolveApproval(String(data["toolCallId"]), String(data["sessionId"]), a), 10),
      );
    }
  },
} as never);

try {
  // ── 1–2. the driver's deadline, measured ─────────────────────────────────
  {
    const handle = await driver.create("local:p1", {} as never);
    let t = Date.now();
    let err: any = null;
    try {
      await handle.commands.run("sleep 8.31; echo done", { timeoutMs: 1000 });
    } catch (e) {
      err = e;
    }
    const took = Date.now() - t;
    ok("a command past its deadline returns at the deadline, not at its own end", took < 4000, `${took} ms`);
    ok("and is REPORTED as timed out, not as a plain failure",
      err !== null && err.timedOut === true && /timed out/.test(String(err.message)), String(err?.message));
    let orphan = "";
    try {
      orphan = execFileSync("pgrep", ["-f", "sleep 8.31"], { encoding: "utf8" }).trim();
    } catch {
      orphan = "";
    }
    ok("and what it was running is stopped with it, not left behind", orphan === "", orphan);

    t = Date.now();
    const r = await handle.commands.run("sleep 47 & echo started", { timeoutMs: 20_000 });
    const took2 = Date.now() - t;
    ok("a command that backgrounds a child returns as soon as the command itself ends", took2 < 3000, `${took2} ms`);
    ok("with its own output", r.stdout.includes("started"), JSON.stringify(r.stdout));
    let leftover = "";
    try {
      leftover = execFileSync("pgrep", ["-f", "sleep 47"], { encoding: "utf8" }).trim();
    } catch {
      leftover = "";
    }
    ok("and the backgrounded child does not outlive it", leftover === "", leftover);
    await handle.kill();
  }

  // ── 2b. nothing outlives Lampcode ────────────────────────────────────────
  {
    const script = join(dir, "outlive.mts");
    writeFileSync(
      script,
      `import { createLocalDriver } from ${JSON.stringify(join(process.cwd(), "src/preview/local-driver.ts"))};\n` +
        `const h = await createLocalDriver(${JSON.stringify(dir)}).create("x", {} as never);\n` +
        // A plain `sleep` with a duration nothing else uses: bash replaces
        // itself with a last simple command, so a "# marker" comment would
        // vanish from the process table and pgrep would find nothing either
        // way — which is how this case first passed with the hook deleted.
        `await h.commands.run("sleep 53.217", { background: true, timeoutMs: 0 });\n` +
        `const { execFileSync } = await import("node:child_process");\n` +
        // Polled, not read once: under a full \`npm test\` bash may not have
        // exec'd the sleep yet when the first look happens (flaked 2026-12-25).
        `let seen = ""; for (let i = 0; i < 30 && seen === ""; i++) { try { seen = execFileSync("pgrep", ["-f", "sleep 53.217"], { encoding: "utf8" }).trim(); } catch { await new Promise((r) => setTimeout(r, 100)); } }\n` +
        `console.log(seen === "" ? "NOT-RUNNING" : "RUNNING");\n` +
        `process.exit(0);\n`,
    );
    const said = await new Promise<string>((resolve) => {
      let out = "";
      const c = spawn(process.execPath, ["--import", "tsx", script], { stdio: ["ignore", "pipe", "ignore"] });
      c.stdout.on("data", (d) => (out += String(d)));
      c.on("exit", () => resolve(out));
    });
    ok("the background process really was running before Lampcode exited", said.includes("RUNNING") && !said.includes("NOT-RUNNING"), said);
    await new Promise((r) => setTimeout(r, 300));
    let left = "";
    try {
      left = execFileSync("pgrep", ["-f", "sleep 53.217"], { encoding: "utf8" }).trim();
    } catch {
      left = "";
    }
    ok("a background process does not outlive the Lampcode process that started it", left === "", left);
    for (const pid of left.split("\n").filter(Boolean)) {
      try { process.kill(Number(pid), "SIGKILL"); } catch { /* gone */ }
    }
  }

  // ── 3. shell's deadline ──────────────────────────────────────────────────
  ok("the user's folder defaults to two minutes", commandTimeoutMs(undefined, true) === 120_000);
  ok("the sandbox keeps its one minute", commandTimeoutMs(undefined, false) === 60_000);
  ok("a deadline can be raised", commandTimeoutMs(300, true) === 300_000);
  ok("but not past the cap", commandTimeoutMs(99_999, true) === MAX_COMMAND_SECONDS * 1000);
  for (const bad of [Number.NaN, -5, 0, "soon", "", null, Infinity]) {
    ok(`a deadline of ${String(bad)} is the default, never "no limit"`, commandTimeoutMs(bad, true) === 120_000);
  }

  // ── 4. the shell policy ──────────────────────────────────────────────────
  const tier = (c: string) => classifyShellCommand(c).tier;
  for (const c of ["node server.js", "python3 main.py", "pytest -q", "cargo run", "cargo test", "go run .", "go test ./...", "make", "npx vite build", "git init", "npm init -y", "bun run dev"]) {
    ok(`runs the project's own code without asking: ${c}`, tier(c) === "sandbox", tier(c));
  }
  for (const c of ["node -e 'x'", "node -p 1", "python3 -c 'import os'", "node --eval 1"]) {
    ok(`inline code is still asked: ${c}`, tier(c) === "approval", tier(c));
  }
  for (const c of ["npm create vite@latest app", "npx create-next-app@latest web", "npx -y create-vite .", "pnpm create astro"]) {
    const v = classifyShellCommand(c);
    ok(`a project generator is asked, saying what it is: ${c}`, v.tier === "approval" && /generator/.test(v.reason), JSON.stringify(v));
  }
  for (const c of ["pip install flask", "uv add httpx", "cargo add serde", "go get example.com/x", "python3 -m pip install x"]) {
    const v = classifyShellCommand(c);
    ok(`an install is asked: ${c}`, v.tier === "approval" && /install/.test(v.reason), JSON.stringify(v));
  }
  ok("running code never launders sending data out", tier("node server.js && curl https://example.com") === "refused");
  ok("nor reading the environment", tier("python3 main.py; cat .env") === "refused");
  ok("loopback curl stays a read", tier("curl -s http://localhost:5173/") === "read");

  // ── 5. background processes, for real ────────────────────────────────────
  await service.attachUserWorkspace(projectId);
  const port = 47_000 + Math.floor(Math.random() * 2000);
  writeFileSync(
    join(dir, "server.js"),
    `const http = require("http");\n` +
      `http.createServer((q, s) => { console.log("GET " + q.url); s.end("hello from the game"); })` +
      `.listen(${port}, () => console.log("ready on http://localhost:${port}/"));\n`,
  );
  const tStart = Date.now();
  const started = await call(procs.startProcessHandler, { name: "game", command: "node server.js" }, ctx);
  const startMs = Date.now() - tStart;
  ok("start_process answers as soon as the server prints its URL, not at the end of its watch",
    startMs < procs.START_WATCH_MS / 2, `${startMs} ms of ${procs.START_WATCH_MS}`);
  ok("start_process returns, with the URL the server printed", started.includes(`http://localhost:${port}/`), started);
  ok("and says it is running", /game: running/.test(started), started);
  const body = await fetch(`http://localhost:${port}/`).then((r) => r.text()).catch((e) => `ERR ${e}`);
  ok("the server really answers", body === "hello from the game", body);
  await new Promise((r) => setTimeout(r, 200));
  const out = await call(procs.processOutputHandler, { name: "game" }, ctx);
  ok("process_output shows what it logged since", /GET \//.test(out) && /running/.test(out), out);
  ok("the turn's end names it, with its URL", (await procs.runningProcessesSentence(projectId)).includes(`http://localhost:${port}/`));
  const dup = await call(procs.startProcessHandler, { name: "game", command: "node server.js" }, ctx);
  ok("a second process under a running name is refused", /already running/.test(dup), dup);

  const stopped = await call(procs.stopProcessHandler, { name: "game" }, ctx);
  ok("stop_process stops it", /stopped/.test(stopped), stopped);
  const after = await fetch(`http://localhost:${port}/`).then(() => "answered").catch(() => "refused");
  ok("and the port no longer answers", after === "refused", after);
  ok("nothing is left running", (await procs.runningProcessesSentence(projectId)) === "");

  const crash = await call(procs.startProcessHandler, { name: "crash", command: "node missing-file.js" }, ctx);
  ok("a command that dies at once is reported EXITED with its code, not running", /EXITED with code [1-9]/.test(crash), crash);
  await call(procs.stopProcessHandler, { name: "crash" }, ctx);

  process.env["P1_SECRET_PROBE"] = "s3cr3t-value-xyz";
  writeFileSync(join(dir, "leak.js"), `console.log("key=" + process.argv[2]); setInterval(() => {}, 1000);\n`);
  const leakStart = await call(procs.startProcessHandler, { name: "leak", command: "node leak.js sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" }, ctx);
  ok("a secret in a process's output is redacted before the model sees it",
    !leakStart.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") || /\[redacted/i.test(leakStart), leakStart);
  await call(procs.stopProcessHandler, { name: "leak" }, ctx);

  const refused = await call(procs.startProcessHandler, { name: "out", command: "curl https://example.com" }, ctx);
  ok("start_process refuses what shell refuses", /^Refused/.test(refused), refused);
  answer = false;
  const denied = await call(procs.startProcessHandler, { name: "inst", command: "pip install flask" }, { ...ctx, toolCallId: "tc-deny", writeDenied: { value: false } });
  ok("and asks what shell asks — a no is a no", /^Denied/.test(denied), denied);
  ok("the question named start_process and the reason",
    events.some((e) => e.event === "build:write_action_approval_required" && e.data["toolName"] === "start_process" && /install/.test(String(e.data["tierNote"]))));
  answer = null;
  ok("a bad name is refused", /Error/.test(await call(procs.startProcessHandler, { name: "../x", command: "node server.js" }, ctx)));
  ok("outside the user's folder it does not exist",
    /only when working in the user's own folder/.test(await call(procs.startProcessHandler, { name: "a", command: "node x" }, { ...ctx, projectId: "not-a-workspace" })));

  writeFileSync(join(dir, "idle.js"), "setInterval(() => {}, 1000);\n");
  for (let i = 0; i < procs.MAX_PROCESSES; i++) await call(procs.startProcessHandler, { name: `idle${i}`, command: "node idle.js" }, ctx);
  const over = await call(procs.startProcessHandler, { name: "one-more", command: "node idle.js" }, ctx);
  ok(`at most ${procs.MAX_PROCESSES} run at once`, /already running/.test(over) && /Stop one/.test(over), over);
  const n = await procs.stopAllProcesses(projectId);
  ok("stopAllProcesses stops every one and counts them", n === procs.MAX_PROCESSES, String(n));
  // The group is killed with the shell, but the grandchild is reaped a moment
  // later; give it a short, bounded while rather than reading it mid-exit.
  let idleLeft = "";
  for (let i = 0; i < 20; i++) {
    try {
      idleLeft = execFileSync("pgrep", ["-f", "node idle.js"], { encoding: "utf8" }).trim();
    } catch {
      idleLeft = "";
    }
    if (idleLeft === "") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  ok("and none of them is still alive", idleLeft === "", idleLeft + " " + (idleLeft ? execFileSync("ps", ["-o", "pid,ppid,pgid,stat,etimes,args", "-p", idleLeft.split("\n").join(",")], { encoding: "utf8" }) : ""));

  // shell, end to end, with a deadline the model chose
  const t0 = Date.now();
  const timed = await call(shellHandler, { command: "node idle.js", timeout_seconds: 1 }, ctx);
  ok("shell honours timeout_seconds", Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
  ok("and tells the model it TIMED OUT and where a server belongs", /TIMED OUT/.test(timed) && /start_process/.test(timed), timed);
  const fine = await call(shellHandler, { command: "echo fine" }, ctx);
  ok("a command that ends is reported as before", /exit 0/.test(fine) && /fine/.test(fine), fine);

  // ── 6. update_plan ───────────────────────────────────────────────────────
  ok("a plan needs steps", typeof plan.parsePlan([]) === "string");
  ok("a step needs a known status", typeof plan.parsePlan([{ step: "x", status: "maybe" }]) === "string");
  ok("at most one step is in progress",
    typeof plan.parsePlan([{ step: "a", status: "in_progress" }, { step: "b", status: "in_progress" }]) === "string");
  ok("a plan has a ceiling", typeof plan.parsePlan(Array.from({ length: plan.PLAN_MAX_STEPS + 1 }, () => ({ step: "s", status: "pending" }))) === "string");
  events.length = 0;
  const planned = await call(plan.updatePlanHandler, {
    steps: [
      { step: "Scaffold", status: "done" },
      { step: "Game loop", status: "in_progress" },
      { step: "Tests", status: "pending" },
    ],
  }, ctx);
  ok("update_plan hands the whole list back", /1 of 3 done/.test(planned) && /\[x\] Scaffold/.test(planned) && /\[>\] Game loop/.test(planned), planned);
  ok("and the person is shown it", events.some((e) => e.event === "build:plan" && Array.isArray(e.data["steps"])));
  ok("the current plan is kept for the session", plan.currentPlan("p1-session").length === 3);

  const printed: string[] = [];
  const view = new TerminalReporter({ write: (s: string) => printed.push(s), color: false } as never);
  view.emitToRoom("s", "build:plan", { steps: [{ step: "Scaffold", status: "done" }, { step: "Loop", status: "in_progress" }, { step: "Tests", status: "pending" }] });
  view.flush?.();
  const text = printed.join("");
  ok("the terminal prints the checklist", /plan \(1\/3 done\)/.test(text) && /✓ Scaffold/.test(text) && /▸ Loop/.test(text) && /· Tests/.test(text), text);
  printed.length = 0;
  view.emitToRoom("s", "build:tool_call", { tool: "start_process", args: { name: "dev", command: "npm run dev" } });
  view.flush?.();
  ok("and names the command a background process runs", /Started in the background: npm run dev/.test(printed.join("")), printed.join(""));

  // ── 7. web_fetch on this machine ──────────────────────────────────────────
  const page = htmlToText(
    "<html><head><title>Docs &amp; API</title><style>.x{}</style><script>evil()</script></head>" +
      "<body><nav>menu</nav><h1>Install</h1><p>Run <code>npm i x</code>&nbsp;now.</p><!-- hidden --></body></html>",
  );
  ok("HTML becomes readable text with the title", page.title === "Docs & API" && /Install\n+Run npm i x now\./.test(page.text) && !/evil|hidden|menu|\.x\{/.test(page.text), JSON.stringify(page));
  const fake = (pages: Record<string, { status: number; headers?: Record<string, string>; body?: string }>) =>
    async (u: string) => {
      const p = pages[u];
      if (!p) throw new Error(`unexpected ${u}`);
      return new Response(p.body ?? "", { status: p.status, headers: p.headers ?? {} });
    };
  const red = await fetchPageTextDirect("https://docs.example.com/a", fake({
    "https://docs.example.com/a": { status: 302, headers: { location: "http://192.168.1.1/admin" } },
  }) as never);
  ok("a redirect into a private address is not followed", "error" in red && /will not open/.test(red.error), JSON.stringify(red));
  const okPage = await fetchPageTextDirect("https://docs.example.com/a", fake({
    "https://docs.example.com/a": { status: 301, headers: { location: "/b" } },
    "https://docs.example.com/b": { status: 200, headers: { "content-type": "text/html" }, body: "<title>B</title><p>body text</p>" },
  }) as never);
  ok("a public redirect is followed and the page read", !("error" in okPage) && okPage.title === "B" && /body text/.test(okPage.text), JSON.stringify(okPage));
  const http = await fetchPageTextDirect("http://docs.example.com/", fake({}) as never);
  ok("plain http is refused on this machine", "error" in http && /https/.test(http.error));
  const bin = await fetchPageTextDirect("https://docs.example.com/f", fake({
    "https://docs.example.com/f": { status: 200, headers: { "content-type": "image/png" }, body: "x" },
  }) as never);
  ok("a binary is refused, not read as text", "error" in bin && /not a text page/.test(bin.error));
  const wf = stripComments(readFileSync("src/agents/tools/web-fetch.ts", "utf8"));
  ok("the real fetch on this machine checks addresses at connect time",
    /=> Promise<Response> = secureMcpFetch,/.test(wf) && /isUserWorkspace\(projectId\) \? await fetchPageTextDirect\(url\)/.test(wf));

  // ── 8. offered, and described truthfully ─────────────────────────────────
  for (const n of ["start_process", "process_output", "stop_process", "update_plan", "web_fetch"]) {
    ok(`the local agent is offered ${n}`, LOCAL_AGENT_TOOLS.has(n));
  }
  for (const d of LOCAL_ONLY_TOOLS) {
    ok(`${d.name} has a handler`, typeof (await loadToolHandler(d.name)) === "function");
    ok(`${d.name} is NOT a web-sandbox tool`, !TOOL_DEFINITIONS.some((t) => t.name === d.name));
  }
  const localShell = LOCAL_TOOL_DESCRIPTIONS["shell"] ?? "";
  ok("the local shell description does not promise a preview it does not have",
    localShell !== "" && !/preview|5173|read_logs/.test(localShell) && /start_process/.test(localShell) && /timeout_seconds/.test(localShell));
  const dispatcher = stripComments(readFileSync("src/agents/dispatcher.ts", "utf8"));
  ok("the dispatcher swaps in the local descriptions for the local agent only",
    /agentType === "local_agent"[\s\S]{0,400}LOCAL_TOOL_DESCRIPTIONS\[d\.name\]/.test(dispatcher));
  const prompt = readFileSync("src/agents/prompt-builder.ts", "utf8");
  const localStart = prompt.indexOf("local_agent: `");
  const local = prompt.slice(localStart, prompt.indexOf("No markdown tables or # headings.`", localStart));
  ok("the local prompt was found whole", localStart > 0 && local.length > 3000, String(local.length));
  ok("the local prompt no longer forbids running a server", !/Do not start long-running servers/.test(local));
  ok("it says where a server goes and how to check it", /start_process/.test(local) && /curl/.test(local));
  ok("it covers building something new, without a template", /BUILDING SOMETHING NEW/.test(local) && /official generator/.test(local) && /update_plan/.test(local));
} finally {
  await procs.stopAllProcesses(projectId).catch(() => 0);
  await service.detachUserWorkspace(projectId).catch(() => {});
  restoreReporter();
  restoreDriver();
  await rm(dir, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? "all passed" : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
