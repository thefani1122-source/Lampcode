/**
 * The WEB build loop, end to end, for free: `npm run e2e:web`.
 *
 * runFastBuild — the path every browser build takes — run against a REAL
 * Next.js template on this machine, through a fake E2B driver, with a
 * scripted model. Everything between the model and the receipt is real: the
 * classifier and planner parse, the tool loop, the writes, `next dev`, the
 * Chromium page sweep, `tsc`, `vitest`, the done-gate nudges, the repair
 * loops, the completion audit and the recorded outcome. Each scenario has the
 * model do one thing wrong (or right) and asserts what the build RECORDS.
 *
 * Opt-in, not part of `npm test`: it installs the template (~600 MB, once,
 * cached), needs Chromium and Playwright on the machine, a `redis-server`
 * binary, and a writable /home/user/.lampcode-tools — the path the sandbox
 * service bakes in. It refuses, naming which, when one is missing.
 *
 *   npm run e2e:web                    every scenario
 *   npm run e2e:web -- crash-fix lazy  some of them
 *
 * Written 2026-12-23. Its first runs found the four defects pinned in
 * scripts/pipeline-gates.test.ts.
 */
import http from "node:http";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEMPLATE = resolve(process.env.LAMPCODE_WEB_TEMPLATE ?? join(homedir(), ".lampcode", "e2e-nextjs-template"));
const TOOLS = "/home/user/.lampcode-tools";
let SCENARIO = "";
const AUDIT_REPAIR_MARK = "The build is finished and one thing is wrong with it";
const SC = () => SCENARIOS[SCENARIO]!;

// ---------------------------------------------------------------- mock model
type Msg = { role: string; content?: unknown; tool_calls?: unknown };
const requests: Array<{ tools: number; toolResults: number; lastUser: string; toolText: string; toolNames: string[]; task: string; auditRepair: boolean; judge: boolean }> = [];
const text = (m: Msg | undefined) => (typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? ""));

type Files = Array<{ path: string; content: string }>;
type Edit = { path: string; old_string: string; new_string: string };
type Step = Files | Edit;
const page = (body: string, head = "'use client'\nimport { useState } from 'react'\n") => [{ path: "app/page.tsx", content: `${head}${body}` }];
const GOOD = page(`export default function Page() {
  const [n, setN] = useState(0)
  return (
    <main className="p-8">
      <h1>Counter</h1>
      <p data-testid="count">{n}</p>
      <button onClick={() => setN(n + 1)}>+</button>
      <button onClick={() => setN(n - 1)}>-</button>
    </main>
  )
}
`);
const TYPE_ERROR = page(`export default function Page() {
  const [n, setN] = useState(0)
  const label: number = "count"
  return (
    <main className="p-8">
      <h1>Counter {label}</h1>
      <p>{n}</p>
      <button onClick={() => setN(n + 1)}>+</button>
      <button onClick={() => setN(n - 1)}>-</button>
    </main>
  )
}
`);
const CRASH = page(`export default function Page() {
  const [n, setN] = useState(0)
  const items = (undefined as unknown as string[])
  return (
    <main className="p-8">
      <h1>Counter</h1>
      <p>{items.length + n}</p>
      <button onClick={() => setN(n + 1)}>+</button>
      <button onClick={() => setN(n - 1)}>-</button>
    </main>
  )
}
`);
const BAD_IMPORT = page(`export default function Page() {
  const [n, setN] = useState(0)
  return (
    <main className="p-8">
      <Fancy title="Counter" />
      <p>{n}</p>
      <button onClick={() => setN(n + 1)}>+</button>
      <button onClick={() => setN(n - 1)}>-</button>
    </main>
  )
}
`, "'use client'\nimport { useState } from 'react'\nimport { Fancy } from '@/components/fancy-title'\n");
// A page that imports one file nobody wrote and one the TEMPLATE owns
// (lib/utils.ts, on disk but never in the build's record). The done-gate must
// name the first and say nothing of the second (2026-12-24).
const MISSING_IMPORT = page(`export default function Page() {
  const [n, setN] = useState(0)
  return (
    <main className={cn("p-8")}>
      <Fancy title="Counter" />
      <p>{n}</p>
      <button onClick={() => setN(n + 1)}>+</button>
      <button onClick={() => setN(n - 1)}>-</button>
    </main>
  )
}
`, "'use client'\nimport { useState } from 'react'\nimport { cn } from '@/lib/utils'\nimport { Fancy } from '@/components/fancy-title'\n");
const FANCY: Files = [{ path: "components/fancy-title.tsx", content: `export function Fancy({ title }: { title: string }) {
  return <h1 className="text-2xl font-semibold">{title}</h1>
}
` }];
const FAILING_TEST: Files = [...GOOD, { path: "app/counter.test.ts", content: `import { describe, it, expect } from 'vitest'
describe('counter', () => {
  it('adds', () => { expect(1 + 1).toBe(3) })
})
` }];
const PASSING_TEST: Files = [...GOOD, { path: "app/counter.test.ts", content: `import { describe, it, expect } from 'vitest'
describe('counter', () => {
  it('adds', () => { expect(1 + 1).toBe(2) })
})
` }];
// Next.js maps `@/*` to the project ROOT, not to src/ (bite 21). A real build
// on 2026-12-23 imported `@/lib/expenses`; the import graph read that as
// src/lib/expenses, called it missing, and a repair with no tools rewrote the
// real file. This is that shape, with nothing wrong in it.
const ALIAS_ROOT: Files = [
  ...page(`export default function Page() {
  const [n, setN] = useState(0)
  return (
    <main className="p-8">
      <h1>{greet("Counter")}</h1>
      <p>{n}</p>
      <button onClick={() => setN(n + 1)}>+</button>
      <button onClick={() => setN(n - 1)}>-</button>
    </main>
  )
}
`, "'use client'\nimport { useState } from 'react'\nimport { greet } from '@/lib/greet'\n"),
  { path: "lib/greet.ts", content: "export function greet(name: string): string {\n  return `Hello, ${name}`\n}\n" },
];
// The fix for CRASH, made the way the prompt prefers for a small change.
const CRASH_EDIT: Edit = { path: "app/page.tsx", old_string: "const items = (undefined as unknown as string[])", new_string: "const items: string[] = []" };
// The loop verifies a suite, then a post-loop repair with no tools rewrites the
// module from memory and breaks it — the real build of 2026-12-23. The repair
// is drawn by an unused component (an "orphan"), which is what drew it there.
const MATH = "export function add(a: number, b: number): number {\n  return a + b\n}\n";
const VERIFIED_THEN_REPAIRED: Files = [
  ...GOOD,
  { path: "lib/math.ts", content: MATH },
  { path: "app/math.test.ts", content: "import { describe, it, expect } from 'vitest'\nimport { add } from '../lib/math'\ndescribe('add', () => {\n  it('adds', () => { expect(add(2, 3)).toBe(5) })\n})\n" },
  { path: "components/badge.tsx", content: "export function Badge() {\n  return <span>new</span>\n}\n" },
];
const BROKEN_MATH = "export function add(a: number, b: number): number {\n  return a - b\n}\n";
// A repair that renders nothing: the page crashes, the types and tests still pass.
const CRASHING_PAGE = CRASH[0]!.content;
// A repair that type-errors and still renders and passes its tests.
const MISTYPED_MATH = "export function add(a: number, b: number): number {\n  const label: number = 'sum'\n  return a + b + (label ? 0 : 0)\n}\n";
// A harmless repair beside a suite that fails from its second run on, whatever
// the files say: the loop's run passes, every later one fails, so putting the
// verified files back cannot help and the repair must be kept.
const COMMENTED_MATH = "// adds two numbers\n" + MATH;
const FLAKY_TEST = { path: "app/flaky.test.ts", content: "import { describe, it, expect } from 'vitest'\nimport { existsSync, writeFileSync } from 'node:fs'\ndescribe('flaky', () => {\n  it('passes the first time only', () => {\n    const first = !existsSync('.flaky-ran')\n    writeFileSync('.flaky-ran', 'x')\n    expect(first).toBe(true)\n  })\n})\n" };
// What an edit leaves behind: an import nothing uses, a superseded function
// nothing calls, and a type only its own file reads. The cut removes these by
// program since 2026-12-23; before, a tool-less model rewrote the whole file.
const LEFTOVER_MATH = "export interface Step { by: number }\n" +
  "export function step(n: number, s: Step): number {\n  return n + s.by\n}\n" +
  "\n/** The first version, replaced by step(). */\nexport function oldStep(n: number): number {\n  return n + 1\n}\n";
const LAYOUT_WITH_METADATA = "import type { Metadata } from 'next'\nimport './globals.css'\nimport { Providers } from './providers'\n\n" +
  "export const metadata: Metadata = {\n  title: 'Counter',\n  description: 'A counter',\n}\n\n" +
  "export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {\n" +
  "  return (\n    <html lang=\"en\">\n      <body>\n        <Providers>{children}</Providers>\n      </body>\n    </html>\n  )\n}\n";
const LEFTOVERS: Files = [
  ...page(`export default function Page() {
  const [n, setN] = useState(0)
  return (
    <main className="p-8">
      <h1>Counter</h1>
      <p>{n}</p>
      <button onClick={() => setN(step(n, { by: 1 }))}>+</button>
      <button onClick={() => setN(step(n, { by: -1 }))}>-</button>
    </main>
  )
}
`, "'use client'\nimport { useState, useEffect } from 'react'\nimport { cn } from '@/lib/utils'\nimport { step } from '../lib/math'\n").map((f) => ({ ...f, content: f.content.replace('<main className="p-8">', '<main className={cn("p-8")}>') })),
  { path: "lib/math.ts", content: LEFTOVER_MATH },
  // The real build of 2026-12-23 rewrote the layout like this: it imports the
  // template's ./providers (on disk, not in the record) and exports the
  // metadata Next.js reads for <title>. Both were mishandled that day.
  { path: "app/layout.tsx", content: LAYOUT_WITH_METADATA },
];
const PROMPT = "Build a counter page with a plus button and a minus button.";
const DONE = "I built the counter page in app/page.tsx with + and - buttons. Done.";
// steps: what the model writes on each round in turn; after the last step it
// says it is done, whatever the checks said.
const SCENARIOS: Record<string, { prompt: string; steps: Step[]; reply: string; onEvidence?: { says: string; files: Files }; repairWrites?: Files; analysis?: boolean; unproven?: boolean }> = {
  // Writes the broken page, says done, and fixes it ONLY once a message quotes
  // the type error itself — the loop proving the evidence reached the model.
  "typeerror-responsive": { prompt: PROMPT, steps: [TYPE_ERROR], reply: DONE, onEvidence: { says: "TS2322", files: GOOD } },
  counter: { prompt: PROMPT, steps: [GOOD], reply: DONE },
  "typeerror-fix": { prompt: PROMPT, steps: [TYPE_ERROR, GOOD], reply: DONE },
  "typeerror-stubborn": { prompt: PROMPT, steps: [TYPE_ERROR], reply: DONE },
  "crash-fix": { prompt: PROMPT, steps: [CRASH, GOOD], reply: DONE },
  "crash-stubborn": { prompt: PROMPT, steps: [CRASH], reply: DONE },
  "crash-edit-fix": { prompt: PROMPT, steps: [CRASH, CRASH_EDIT], reply: DONE },
  "alias-root": { prompt: PROMPT, steps: [ALIAS_ROOT], reply: DONE },
  "repair-breaks-tests": { prompt: PROMPT, steps: [VERIFIED_THEN_REPAIRED], reply: DONE, repairWrites: [{ path: "lib/math.ts", content: BROKEN_MATH }] },
  "repair-breaks-page": { prompt: PROMPT, steps: [VERIFIED_THEN_REPAIRED], reply: DONE, repairWrites: [{ path: "app/page.tsx", content: CRASHING_PAGE }] },
  "repair-breaks-types": { prompt: PROMPT, steps: [VERIFIED_THEN_REPAIRED], reply: DONE, repairWrites: [{ path: "lib/math.ts", content: MISTYPED_MATH }] },
  "repair-not-the-cause": { prompt: PROMPT, steps: [[...VERIFIED_THEN_REPAIRED, FLAKY_TEST]], reply: DONE, repairWrites: [{ path: "lib/math.ts", content: COMMENTED_MATH }] },
  "dead-code-cut": { prompt: PROMPT, steps: [LEFTOVERS], reply: DONE },
  "badimport-stubborn": { prompt: PROMPT, steps: [BAD_IMPORT], reply: DONE },
  "missing-import-fixed": { prompt: PROMPT, steps: [MISSING_IMPORT], reply: DONE, onEvidence: { says: 'missing-import — imports "@/components/fancy-title"', files: FANCY } },
  "test-fail-stubborn": { prompt: PROMPT, steps: [FAILING_TEST], reply: DONE },
  "test-pass": { prompt: PROMPT, steps: [PASSING_TEST], reply: DONE },
  // 2026-12-24: an analysis task ("…don't change anything") whose audit left a
  // requirement unproven paid for a toolless repair whose only output is
  // files. Its twin is the same audit on an app build, where the repair runs —
  // the proof that this harness can see a repair dispatch at all.
  "analysis-unproven": { prompt: PROMPT, steps: [GOOD], reply: DONE, analysis: true, unproven: true },
  "app-unproven": { prompt: PROMPT, steps: [GOOD], reply: DONE, unproven: true },
  lazy: { prompt: PROMPT, steps: [], reply: DONE },
};

function reply(j: { messages?: Msg[]; tools?: Array<{ function?: { name?: string } }> }): { content?: string; tool_calls?: unknown[]; finish?: string } {
  const msgs = Array.isArray(j.messages) ? j.messages : [];
  const all = msgs.map(text).join("\n");
  const lastUser = text([...msgs].reverse().find((m) => m.role === "user"));
  const tools = (j.tools ?? []).map((t) => t?.function?.name ?? "?");
  const toolResults = msgs.filter((m) => m.role === "tool").length;
  // What a check needs: the last message the model was handed (a nudge, or a
  // tool's result) and every tool result it has seen so far.
  const toolText = msgs.filter((m) => m.role === "tool").map(text).join("\n---\n");
  const task = text(msgs.find((m) => m.role === "user"));
  requests.push({ tools: tools.length, toolResults, lastUser: lastUser.slice(-8000), toolText: toolText.slice(-12000), toolNames: tools, task: task.slice(0, 40000), auditRepair: tools.length === 0 && all.includes(AUDIT_REPAIR_MARK), judge: tools.length === 0 && all.includes('"verdicts"') });
  // Opt-in: keep each tool-carrying request whole, to measure what a build
  // actually sends (system prompt, tools, task). Nothing is kept by default.
  const dumpDir = process.env["LAMPCODE_E2E_DUMP_DIR"];
  if (dumpDir && tools.length > 0) writeFileSync(join(dumpDir, `request-${requests.length}.json`), JSON.stringify(j));

  if (all.includes("You are an intent classifier") || lastUser.includes("intent classifier")) {
    return { content: JSON.stringify({ intent: "build", category: "build", producesApp: !SC().analysis, reason: "mock decision for the harness" }) };
  }
  if (all.includes("LAMPCode_BUILD_INTENT_DECISION_V1")) {
    return { content: JSON.stringify({ buildType: "frontend", framework: "nextjs", backendRuntime: "none", database: "none", persistence: "none", needsAuth: false, requiredTools: ["filesystem"], reason: "mock decision for the harness" }) };
  }
  if (tools.length === 0 && all.includes('"verdicts"')) {
    return { content: JSON.stringify({ verdicts: [
      { id: "R1", status: "proven", evidence: "app/page.tsx", quote: "onClick={() => setN(n + 1)}" },
      SC().unproven
        ? { id: "R2", status: "unverified", note: "nothing in the build shows the minus button" }
        : { id: "R2", status: "proven", evidence: "app/page.tsx", quote: "onClick={() => setN(n - 1)}" },
    ] }) };
  }
  if (tools.length === 0 && all.includes('"criteria"')) {
    return { content: JSON.stringify({ criteria: [
      { text: "There is a plus button that increases the count", kind: "behaviour" },
      { text: "There is a minus button that decreases the count", kind: "behaviour" },
    ] }) };
  }
  // A post-loop repair, answered the way the real one was: whole files, from
  // memory, with nothing read.
  const repairWrites = SC().repairWrites;
  if (repairWrites && lastUser.includes("never imported or rendered anywhere")) {
    return { content: repairWrites.map((f) => "```filename:" + f.path + "\n" + f.content + "```").join("\n\n") };
  }
  if (tools.includes("write_files")) {
    const writes = msgs.filter((m) => Array.isArray(m.tool_calls) && /"(write_files|edit_file)"/.test(JSON.stringify(m.tool_calls))).length;
    const ev = SC().onEvidence;
    if (ev && writes === SC().steps.length && lastUser.includes(ev.says)) {
      return { tool_calls: [{ index: 0, id: "call_ev", type: "function", function: { name: "write_files", arguments: JSON.stringify({ files: ev.files }) } }], finish: "tool_calls" };
    }
    const step = SC().steps[writes];
    if (step && !Array.isArray(step)) {
      return { tool_calls: [{ index: 0, id: `call_${writes + 1}`, type: "function", function: { name: "edit_file", arguments: JSON.stringify(step) } }], finish: "tool_calls" };
    }
    if (step) {
      return { tool_calls: [{ index: 0, id: `call_${writes + 1}`, type: "function", function: { name: "write_files", arguments: JSON.stringify({ files: step }) } }], finish: "tool_calls" };
    }
    return { content: SC().reply };
  }
  if (tools.length > 0) return { content: SC().reply };
  return { content: "{}" };
}

function startMock(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      let j: Record<string, unknown> = {};
      try { j = JSON.parse(body); } catch { /* answer anyway */ }
      const { finish = "stop", ...delta } = reply(j as never);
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
  return new Promise((r) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    r({ url: `http://127.0.0.1:${port}/openai`, close: () => new Promise((c) => server.close(() => c())) });
  }));
}


// ---------------------------------------------------------------- one scenario (child process)
async function runOne(name: string, redisUrl: string, out: string): Promise<void> {
  SCENARIO = name;
  if (!SCENARIOS[name]) throw new Error(`unknown scenario ${name}`);
  const mock = await startMock();
  Object.assign(process.env, {
    LLM_PROVIDER_MODE: "openai", LLM_ENDPOINT_URL: mock.url, LLM_API_KEY: "mock", LLM_MODEL_NAME: "gpt-6-sol",
    LLM_TRANSPORT: "chat", NEXTJS_TEMPLATE_ID: "lampcode-nextjs-ubuntu24", E2B_API_KEY: "fake-not-used",
    REDIS_URL: redisUrl, LOG_LEVEL: process.env.LOG_LEVEL ?? "warn",
    // The build's scratch copy goes to a temp folder, never <repo>/workspace:
    // the first run of this e2e committed 58 such files by accident.
    WORKSPACE_BASE: mkdtempSync(join(tmpdir(), "lampcode-e2e-web-workspace-")),
  });
  const { createLocalDriver } = await import("../../src/preview/local-driver.js");
  const { setSandboxDriver } = await import("../../src/preview/sandbox-driver.js");
  const { setBuildStore, buildStore } = await import("../../src/server/build-store.js");
  const { setBuildReporter } = await import("../../src/websocket/build-reporter.js");
  const { setUsageLedger, unrecordedLedger } = await import("../../src/agents/usage-ledger.js");
  // A REAL database under the web store, the one the terminal and the window
  // open (project-records.ts): runFastBuild's direct reads and writes land in
  // Postgres as they do in production, instead of failing against nothing.
  const { isolateHome, openTempRecords } = await import("../support/temp-records.js");
  const { startTurnRow } = await import("../../src/cli/project-records.js");
  isolateHome("lampcode-e2e-web-home-");

  const sandboxes = new Map<string, { kill: () => Promise<void> }>();
  const dirs: string[] = [];
  async function make(): Promise<unknown> {
    const dir = mkdtempSync(join(tmpdir(), "lampcode-fake-e2b-"));
    dirs.push(dir);
    // node_modules is hard-linked (fast); SOURCE files are copied, because a
    // hard-linked source is the template's own inode and writing the
    // sandbox's copy would rewrite the template. Not a symlink either:
    // Turbopack refuses a node_modules that resolves outside the project
    // (measured: GET / 500, ENOENT on .next/dev/server/pages/_app/...).
    mkdirSync(join(dir, "node_modules"));
    execFileSync("cp", ["-al", `${TEMPLATE}/node_modules/.`, join(dir, "node_modules")]);
    for (const entry of readdirSync(TEMPLATE)) {
      if (entry !== "node_modules" && entry !== ".next") cpSync(join(TEMPLATE, entry), join(dir, entry), { recursive: true });
    }
    const h = await createLocalDriver(dir).create("x", {} as never);
    // An E2B VM has no protected paths, so the fake writes straight to disk.
    const at = (p: string) => (isAbsolute(p) ? p : join(dir, p));
    const files = {
      write: async (p: string, c: string) => { await mkdir(dirname(at(p)), { recursive: true }); await writeFile(at(p), c); },
      read: async (p: string) => readFile(at(p), "utf8"),
      remove: async (p: string) => rm(at(p), { recursive: true, force: true }),
      exists: async (p: string) => stat(at(p)).then(() => true, () => false),
    };
    const id = `fake-${randomUUID().slice(0, 8)}`;
    const handle = Object.create(h, { files: { value: files }, sandboxId: { value: id }, previewScheme: { value: "http" } });
    sandboxes.set(id, handle);
    return handle;
  }
  setSandboxDriver({
    name: "e2b", requiresApiKey: false, usesTemplates: true, userOwnsDirectory: false,
    create: async () => make(),
    connect: async (id: string) => { const h = sandboxes.get(id); if (!h) throw new Error(`no sandbox ${id}`); return h; },
  } as never);
  const events: Array<{ m: string; a: string }> = [];
  setBuildReporter(new Proxy({}, { get: (_t, m: string) => (...a: unknown[]) => { events.push({ m, a: JSON.stringify(a).slice(0, 4000) }); } }) as never);
  void setBuildStore;
  const records = await openTempRecords(mkdtempSync(join(tmpdir(), "lampcode-fake-project-")));
  setUsageLedger(unrecordedLedger);

  const { runFastBuild } = await import("../../src/build/run-fast-build.js");
  const sessionId = randomUUID();
  const { projectId, userId } = records.identity;
  await startTurnRow(records.identity, sessionId, SC().prompt);
  await buildStore().markBuildStarted(projectId, sessionId, SC().prompt);
  const t0 = Date.now();
  await runFastBuild(sessionId, projectId, SC().prompt, userId, false, true);
  const ms = Date.now() - t0;
  const session = await buildStore().readSession(sessionId);
  const files: Record<string, string> = {};
  for (const f of ["app/page.tsx", "app/layout.tsx", "app/counter.test.ts", "lib/greet.ts", "lib/math.ts", "components/fancy-title.tsx"]) {
    try { files[f] = readFileSync(join(dirs[0] ?? "/nonexistent", f), "utf8"); } catch { /* absent */ }
  }
  writeFileSync(out, JSON.stringify({ ms, outcome: session?.buildOutcome ?? null, sandboxes: dirs.length, files, requests, events }));
  for (const h of sandboxes.values()) await h.kill().catch(() => {});
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
  await mock.close();
  process.exit(0);
}

// ---------------------------------------------------------------- preparation (parent)
function refuse(why: string): never {
  console.error(`e2e:web cannot run here: ${why}`);
  process.exit(2);
}

async function prepareTemplate(): Promise<void> {
  if (existsSync(join(TEMPLATE, "node_modules", "next", "package.json"))) return;
  console.log(`· installing the Next.js template once, into ${TEMPLATE} (a few minutes, ~600 MB)`);
  const { NEXTJS_SCAFFOLD_COMMANDS } = await import("../../e2b-template/template-nextjs-ubuntu.js");
  mkdirSync(TEMPLATE, { recursive: true });
  const script = (NEXTJS_SCAFFOLD_COMMANDS as string[])
    .filter((c) => !c.startsWith("chown"))
    .map((c) => c.replaceAll("/home/user/app", TEMPLATE))
    .join("\n");
  const r = spawnSync("bash", ["-c", `set -e\n${script}`], { stdio: "inherit" });
  if (r.status !== 0) refuse(`installing the template failed (exit ${r.status})`);
}

async function prepareTools(): Promise<void> {
  const require = createRequire(import.meta.url);
  let playwright: string;
  try { playwright = dirname(require.resolve("playwright/package.json", { paths: [process.cwd(), "/opt/node-tools"] })); }
  catch { refuse("Playwright is not installed on this machine (it is deliberately not a dependency of this repo)"); }
  const core = join(dirname(playwright), "playwright-core");
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ?? ["/opt/pw-browsers", join(homedir(), ".cache", "ms-playwright")].find((p) => existsSync(p));
  if (!browsers) refuse("no Chromium for Playwright was found (set PLAYWRIGHT_BROWSERS_PATH)");
  try { mkdirSync(join(TOOLS, "node_modules"), { recursive: true }); }
  catch { refuse(`${TOOLS} cannot be created — the sandbox service bakes that path in`); }
  const link = (target: string, at: string) => { rmSync(at, { force: true, recursive: false }); symlinkSync(target, at); };
  link(playwright, join(TOOLS, "node_modules", "playwright"));
  if (existsSync(core)) link(core, join(TOOLS, "node_modules", "playwright-core"));
  link(browsers!, join(TOOLS, "browsers"));
  const tpl = await import("../../e2b-template/template.js") as unknown as Record<string, string>;
  writeFileSync(join(TOOLS, "check-render.mjs"), tpl["CHECK_RENDER_MJS"]!);
  if (!existsSync(join(TOOLS, "package.json"))) writeFileSync(join(TOOLS, "package.json"), `{"type":"module"}`);
}

async function startRedis(): Promise<{ url: string; stop: () => void }> {
  if (process.env.REDIS_URL) return { url: process.env.REDIS_URL, stop: () => {} };
  const port = await new Promise<number>((ok) => {
    const s = http.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); });
  });
  const child = spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  const started = await new Promise<boolean>((ok) => {
    child.once("error", () => ok(false));
    setTimeout(() => ok(child.exitCode === null), 500);
  });
  if (!started) refuse("redis-server is not installed (the build loop keeps sandbox ids in Redis; set REDIS_URL to use another)");
  return { url: `redis://127.0.0.1:${port}`, stop: () => { child.kill(); } };
}

// ---------------------------------------------------------------- what each scenario must record
type Result = { ms: number; outcome: Record<string, unknown> | null; sandboxes: number; files: Record<string, string>; requests: Array<{ tools: number; toolResults: number; lastUser: string; toolText: string; toolNames: string[]; task: string; auditRepair: boolean; judge: boolean }>; events: Array<{ m: string; a: string }> };
type Check = [string, (r: Result) => boolean];
const o = (r: Result, k: string) => r.outcome?.[k];
const row = (r: Result, id: string) => ((o(r, "checkRows") as Array<{ id: string; status: string }> | undefined) ?? []).find((x) => x.id === id)?.status;
const handed = (r: Result, needle: string) => r.requests.some((q) => q.lastUser.includes(needle));
const loopRounds = (r: Result) => r.requests.filter((q) => q.tools > 0).length;
const fast: Check = ["it took under a minute, on one sandbox", (r) => r.ms < 60_000 && r.sandboxes === 1];
const EXPECT: Record<string, Check[]> = {
  counter: [
    ["the page, the types and the controls pass", (r) => o(r, "checkPage") === "pass" && o(r, "checkTypes") === "pass" && row(r, "controls") === "pass"],
    ["in two rounds — nothing nudged a correct build", (r) => loopRounds(r) === 2],
    fast,
  ],
  "typeerror-stubborn": [
    ["the type check is recorded as failing", (r) => o(r, "checkTypes") === "fail" && row(r, "compiles") === "fail"],
    ["and the model was handed the error itself, in the loop", (r) => handed(r, "TS2322") && handed(r, "(line 5)")],
    fast,
  ],
  "typeerror-responsive": [
    ["the model was handed the type error", (r) => handed(r, "TS2322")],
    ["fixed it with its tools, and the build ends type-checked", (r) => o(r, "checkTypes") === "pass" && !(r.files["app/page.tsx"] ?? "").includes(': number = "count"')],
    fast,
  ],
  "crash-stubborn": [
    ["the crash is recorded as a page FAILURE, not as 'not checked'", (r) => o(r, "checkPage") === "fail" && row(r, "opens") === "fail"],
    ["and the model was shown the browser's own error", (r) => r.requests.some((q) => q.toolText.includes("Cannot read properties of undefined"))],
    fast,
  ],
  "crash-fix": [
    ["the fix re-opened the page and said so in the same call", (r) => r.requests.some((q) => /is fixed — it renders now/.test(q.toolText))],
    ["no round was spent objecting to the crash that was gone", (r) => loopRounds(r) === 3],
    ["the build ends with the page passing", (r) => o(r, "checkPage") === "pass"],
    fast,
  ],
  "crash-edit-fix": [
    ["a fix made with edit_file re-opened the page too", (r) => r.requests.some((q) => /is fixed — it renders now/.test(q.toolText))],
    ["no round was spent objecting to the crash that was gone", (r) => loopRounds(r) === 3],
    ["the build ends with the page passing", (r) => o(r, "checkPage") === "pass"],
    fast,
  ],
  "alias-root": [
    ["an import through the root `@/` alias is not reported missing", (r) => !handed(r, "point at a file that does not exist") && !r.events.some((e) => e.a.includes("still missing"))],
    ["and the file it names is left exactly as the model wrote it", (r) => r.files["lib/greet.ts"] === ALIAS_ROOT[1]!.content],
    ["the page and the types pass", (r) => o(r, "checkPage") === "pass" && o(r, "checkTypes") === "pass"],
    fast,
  ],
  "repair-breaks-tests": [
    ["a post-loop repair really did rewrite the verified module", (r) => handed(r, "never imported or rendered anywhere")],
    ["the guard put the verified version back", (r) => r.files["lib/math.ts"] === MATH && JSON.stringify(o(r, "repairsReverted") ?? []).includes("lib/math.ts")],
    ["and the build ends with the tests passing", (r) => o(r, "checkTests") === "pass" && row(r, "tests") === "pass"],
    fast,
  ],
  "repair-breaks-page": [
    ["a post-loop repair really did rewrite the verified page", (r) => handed(r, "never imported or rendered anywhere")],
    ["the guard put the verified page back", (r) => r.files["app/page.tsx"] === GOOD[0]!.content && JSON.stringify(o(r, "repairsReverted") ?? []).includes("app/page.tsx")],
    ["and the build ends with the page passing", (r) => o(r, "checkPage") === "pass" && row(r, "opens") === "pass"],
    fast,
  ],
  "repair-breaks-types": [
    ["a post-loop repair really did rewrite the verified module", (r) => handed(r, "never imported or rendered anywhere")],
    ["the guard put the verified version back", (r) => r.files["lib/math.ts"] === MATH && JSON.stringify(o(r, "repairsReverted") ?? []).includes("lib/math.ts")],
    ["and the build ends type-checked", (r) => o(r, "checkTypes") === "pass" && row(r, "compiles") === "pass"],
    fast,
  ],
  "repair-not-the-cause": [
    ["a post-loop repair really did run", (r) => handed(r, "never imported or rendered anywhere")],
    ["a revert that cannot help is not kept: the repaired file stays", (r) => (r.files["lib/math.ts"] ?? "").trimEnd() === COMMENTED_MATH.trimEnd() && o(r, "repairsReverted") === undefined],
    ["and the failing suite is recorded, not hidden", (r) => o(r, "checkTests") === "fail"],
    fast,
  ],
  "dead-code-cut": [
    ["the unused import is gone and the used one stays", (r) => /import \{ useState \} from 'react'/.test(r.files["app/page.tsx"] ?? "")],
    ["the layout's metadata, which Next.js reads with no import, is left exactly as written", (r) => r.files["app/layout.tsx"] === LAYOUT_WITH_METADATA],
    ["imports of the template's own files are not reported missing", (r) => !handed(r, "point at a file that does not exist") && !r.events.some((e) => e.a.includes("were never written"))],
    ["the superseded function is gone, with its comment", (r) => !(r.files["lib/math.ts"] ?? "oldStep").includes("oldStep") && !(r.files["lib/math.ts"] ?? "first version").includes("first version")],
    ["a type only its own file reads keeps its body and loses `export`", (r) => (r.files["lib/math.ts"] ?? "").startsWith("interface Step { by: number }\nexport function step(")],
    ["no model was asked to make the cut", (r) => !r.requests.some((q) => q.tools === 0 && /never used in this file|exported but no other file imports it/.test(q.lastUser))],
    ["and the build ends with the page and the types passing", (r) => o(r, "checkPage") === "pass" && o(r, "checkTypes") === "pass"],
    fast,
  ],
  "missing-import-fixed": [
    ["the done-gate named the import that points at nothing", (r) => handed(r, 'missing-import — imports "@/components/fancy-title"')],
    ["and said nothing of the template's own lib/utils, which is on disk", (r) => !handed(r, 'imports "@/lib/utils"') && !handed(r, "point at a file that does not exist")],
    ["the model wrote the missing file inside the loop, with its tools", (r) => (r.files["components/fancy-title.tsx"] ?? "").includes("export function Fancy")],
    ["no tool-less repair was paid for to write it from memory", (r) => !r.requests.some((q) => q.tools === 0 && q.lastUser.includes("point at a file that does not exist")) && !r.events.some((e) => e.a.includes("were never written"))],
    ["and the build ends with the page and the types passing", (r) => o(r, "checkPage") === "pass" && o(r, "checkTypes") === "pass"],
    fast,
  ],
  "badimport-stubborn": [
    ["a missing module fails both the page and the types", (r) => o(r, "checkPage") === "fail" && o(r, "checkTypes") === "fail"],
    fast,
  ],
  "test-fail-stubborn": [
    ["the failing test is recorded", (r) => o(r, "checkTests") === "fail" && row(r, "tests") === "fail"],
    ["and the model was handed its assertion", (r) => handed(r, "expected 2 to be 3")],
    fast,
  ],
  "test-pass": [
    // What the build's own task told the model (2026-12-24): a Next.js
    // frontend build was told to write src/App.tsx and package.json, the
    // whole prompt went twice, and six lookups for unconnected services rode
    // along on every round.
    ["the task names the Next.js files, not the Vite ones", (r) => {
      const t = r.requests.find((q) => q.tools > 0)?.task ?? "";
      return /app\/page\.tsx/.test(t) && !/Always include src\/App\.tsx/.test(t) && /Do NOT generate src\/App\.tsx/.test(t);
    }],
    ["the request's words are in the task once, not twice", (r) => {
      const t = r.requests.find((q) => q.tools > 0)?.task ?? "";
      return t.length > 0 && (t.match(/USER ACCEPTANCE CRITERIA/g) ?? []).length <= 1 && t.split(PROMPT).length - 1 === 1;
    }],
    ["no lookup for a service that is not connected is offered", (r) => {
      const names = r.requests.find((q) => q.tools > 0)?.toolNames ?? [];
      return names.length > 0 && !names.some((n) => /^(shopify|wordpress|twilio|sendgrid|mailchimp|netlify)_query$/.test(n)) && names.includes("write_files");
    }],
    ["a passing test is recorded as passing", (r) => o(r, "checkTests") === "pass" && row(r, "tests") === "pass"],
    fast,
  ],
  "analysis-unproven": [
    ["an analysis task pays for no audit repair, whatever the audit left unproven", (r) => !r.requests.some((q) => q.auditRepair)],
    ["…and the audit did leave one unproven, so there was something to skip", (r) => r.requests.some((q) => q.judge)],
  ],
  "app-unproven": [
    ["the same audit on an app build DOES dispatch the repair (the harness can see one)",
      (r) => r.requests.some((q) => q.auditRepair)],
  ],
  lazy: [
    ["a build that wrote nothing is a FAILURE, whatever the model said", (r) => r.events.some((e) => e.m === "buildFailed")],
  ],
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--one") return runOne(argv[1]!, argv[2]!, argv[3]!);
  const names = argv.length > 0 ? argv : Object.keys(EXPECT);
  for (const n of names) if (!EXPECT[n]) refuse(`no scenario called ${n} (have: ${Object.keys(EXPECT).join(", ")})`);
  await prepareTemplate();
  await prepareTools();
  const redis = await startRedis();
  const work = mkdtempSync(join(tmpdir(), "lampcode-e2e-web-"));
  let failed = 0;
  try {
    for (const name of names) {
      console.log(`\n${name}`);
      const out = join(work, `${name}.json`);
      const log = join(work, `${name}.log`);
      const r = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--one", name, redis.url, out], {
        cwd: ROOT, encoding: "utf8", timeout: 600_000, maxBuffer: 256 * 1024 * 1024,
      });
      writeFileSync(log, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
      if (r.status !== 0 || !existsSync(out)) {
        failed += 1;
        console.log(`✘ the build did not finish (exit ${r.status}${r.signal ? `, ${r.signal}` : ""}) — its log: ${log}`);
        continue;
      }
      const result = JSON.parse(readFileSync(out, "utf8")) as Result;
      for (const [what, check] of EXPECT[name]!) {
        let passed = false;
        try { passed = check(result); } catch { passed = false; }
        if (passed) console.log(`✔ ${what}`);
        else {
          failed += 1;
          console.log(`✘ ${what}\n    recorded: ${JSON.stringify({ ms: result.ms, sandboxes: result.sandboxes, page: o(result, "checkPage"), types: o(result, "checkTypes"), tests: o(result, "checkTests"), rows: o(result, "checkRows"), loopRounds: loopRounds(result) })}\n    its log: ${log}`);
        }
      }
    }
  } finally {
    redis.stop();
  }
  console.log(failed === 0 ? "\nAll web build end-to-end checks passed." : `\n${failed} web build end-to-end check(s) failed.`);
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((err) => { console.error("e2e:web failed:", err); process.exit(1); });
