/**
 * THE OUTPUT SEAM IS REAL, NOT DECORATION. Run by `npm test`.
 *
 * WHY THIS EXISTS. `src/websocket/build-reporter.ts` claims three things, and
 * all three are the kind that pass a reading and fail in production:
 *
 *   1. that the build pipeline's output is 14 operations wide and a second
 *      implementation can be plugged in;
 *   2. that the contract can be imported WITHOUT dragging socket.io, Redis and
 *      config in behind it (bite #9);
 *   3. that the HTTP server registers itself, so nothing has to remember to.
 *
 * The third is the one worth a case. A registration that lives in a boot step
 * somewhere else is the half-implementation this codebase keeps paying for:
 * everything type-checks, the server starts, and a build's events silently go
 * nowhere — the quietest failure this product can have, because a build with no
 * commentary looks exactly like a build that has not started.
 *
 * The fact that THIS FILE can `import` the module at all is itself evidence for
 * (2) — the same proof-by-existence `sandbox-driver.test.ts` relies on.
 */
import { readFileSync } from "node:fs";
import {
  buildReporter,
  setBuildReporter,
  type BuildReporter,
} from "../src/websocket/build-reporter.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

// ── comment stripping, LINE BY LINE (bite #27) ──────────────────────────────
// A block-comment regex destroys any file holding `/*` inside a string literal,
// and this repo has one (`build.ts`, 361k chars → 118k). Line-by-line, then
// assert the result is still roughly the original size, so the guard cannot go
// quiet the day the stripping breaks.
function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

const reporterSrc = readFileSync("src/websocket/build-reporter.ts", "utf8");
const serverSrc = readFileSync("src/websocket/server.ts", "utf8");
const buildSrc = readFileSync("src/build/run-fast-build.ts", "utf8");
const streamSrc = readFileSync("src/agents/stream-handler.ts", "utf8");

const reporterCode = stripComments(reporterSrc);
const serverCode = stripComments(serverSrc);
const buildCode = stripComments(buildSrc);
const streamCode = stripComments(streamSrc);

ok(
  "comment stripping keeps the code (not a regex that eats the file)",
  reporterCode.length > reporterSrc.length * 0.25 &&
    serverCode.length > serverSrc.length * 0.5 &&
    buildCode.length > buildSrc.length * 0.6,
  `reporter ${reporterSrc.length}→${reporterCode.length}, server ${serverSrc.length}→${serverCode.length}, build ${buildSrc.length}→${buildCode.length}`,
);
ok(
  "comment stripping actually removes comments",
  !reporterCode.includes("NULLABLE ON PURPOSE") && reporterSrc.includes("NULLABLE ON PURPOSE"),
);

// ── 1. a fake reporter can exist, be injected, and actually serve ───────────
// Written without importing server.ts — which is the whole point. If a second
// surface needed socket.io to satisfy the interface, there would be no second
// surface.
const seen: string[] = [];
const fake: BuildReporter = {
  emitToRoom(room, event) { seen.push(`emitToRoom:${room}:${event}`); },
  thinking(sessionId, data) { seen.push(`thinking:${sessionId}:${data.text}`); },
  fileWrite(sessionId, data) { seen.push(`fileWrite:${sessionId}:${data.path}`); },
  fileUpdate(sessionId) { seen.push(`fileUpdate:${sessionId}`); },
  agentStart(sessionId) { seen.push(`agentStart:${sessionId}`); },
  progress(sessionId) { seen.push(`progress:${sessionId}`); },
  phaseComplete(sessionId) { seen.push(`phaseComplete:${sessionId}`); },
  backendReady(sessionId) { seen.push(`backendReady:${sessionId}`); },
  buildComplete(sessionId) { seen.push(`buildComplete:${sessionId}`); },
  buildFailed(sessionId) { seen.push(`buildFailed:${sessionId}`); },
  buildCancelled(sessionId) { seen.push(`buildCancelled:${sessionId}`); },
  emitPreviewLoading(sessionId) { seen.push(`emitPreviewLoading:${sessionId}`); },
  emitPreviewUrl(sessionId) { seen.push(`emitPreviewUrl:${sessionId}`); },
  emitPreviewError(sessionId) { seen.push(`emitPreviewError:${sessionId}`); },
};

ok("nothing is registered by default", buildReporter() === null);

const restore = setBuildReporter(fake);
ok("an injected reporter is what buildReporter() returns", buildReporter() === fake);

buildReporter()?.thinking("s1", { text: "hello", sessionId: "s1" });
buildReporter()?.emitToRoom("s1", "build_progress", { pct: 10 });
buildReporter()?.buildFailed("s1", { sessionId: "s1", error: "boom" } as never);
ok(
  "calls through the registry reach the injected reporter",
  seen.join("|") === "thinking:s1:hello|emitToRoom:s1:build_progress|buildFailed:s1",
  seen.join("|"),
);

restore();
ok("the restore function puts back what was there before", buildReporter() === null);

// A second restore must not resurrect the fake — a restore that is not
// idempotent turns a `finally` block running twice into a live reporter
// pointing at a test double.
restore();
ok("restoring twice leaves it unregistered", buildReporter() === null);

// ── 2. the interface is 14 members wide, and every one is named ─────────────
// The list was MEASURED from build.ts's call sites, not designed. If a member
// is dropped here the compiler will not complain — `WebSocketServer` has 39
// methods and satisfies any subset — so the count is pinned explicitly.
const EXPECTED_MEMBERS = [
  "emitToRoom", "thinking", "fileWrite", "fileUpdate", "agentStart", "progress",
  "phaseComplete", "backendReady", "buildComplete", "buildFailed",
  "buildCancelled", "emitPreviewLoading", "emitPreviewUrl", "emitPreviewError",
];
const ifaceBody = reporterCode.slice(
  reporterCode.indexOf("export interface BuildReporter {"),
  reporterCode.indexOf("let activeReporter"),
);
for (const m of EXPECTED_MEMBERS) {
  ok(`BuildReporter declares ${m}()`, new RegExp(`\\n\\s*${m}\\(`).test(ifaceBody));
}
const declaredCount = (ifaceBody.match(/\n\s{2}[a-zA-Z]+\(/g) ?? []).length;
ok(
  "BuildReporter has exactly 14 members — no more, no fewer",
  declaredCount === 14,
  `found ${declaredCount}`,
);
// The runtime object above must satisfy the same count, or the fake has gone
// stale against a widened contract and stopped testing it.
ok(
  "the fake implements all 14 (the compiler required this edit)",
  Object.keys(fake).length === 14,
  `fake has ${Object.keys(fake).length}`,
);

// ── 3. the socket server DECLARES that it implements the contract ──────────
// `implements` is not decoration here: without it, TypeScript's structural
// typing means a drifting signature is only caught at the one assignment site,
// with an error pointing at the registration rather than at the method.
ok(
  "WebSocketServer declares `implements BuildReporter`",
  /export class WebSocketServer\s+implements\s+BuildReporter\s*\{/.test(serverCode),
);

// ── 4. registration happens AT the assignment, not somewhere else ──────────
// This is the case the module's own docstring points at. Adjacency is the
// property: a `setBuildReporter` call anywhere in the file would satisfy a
// naive grep while sitting behind an early return.
const createBody = serverCode.slice(
  serverCode.indexOf("export function createWebSocketServer"),
  serverCode.indexOf("getWebSocketServer()` lived here") > -1
    ? serverCode.length
    : serverCode.length,
);
// The constructor's arguments are not the property — the assignment is
// (2026-12-25 it gained an options argument for the desktop engine).
const assignIdx = createBody.search(/_wsServer = new WebSocketServer\(httpServer[^)]*\);/);
const registerIdx = createBody.indexOf("setBuildReporter(_wsServer);");
ok("createWebSocketServer assigns the singleton", assignIdx > -1);
ok("createWebSocketServer registers it as the reporter", registerIdx > -1);
ok(
  "the registration is the statement right after the assignment",
  assignIdx > -1 && registerIdx > assignIdx &&
    createBody.slice(assignIdx, registerIdx).split("\n").filter((l) => l.trim().length > 0).length === 1,
  `assign@${assignIdx} register@${registerIdx}`,
);
ok(
  "and it happens before the function returns",
  registerIdx > -1 && registerIdx < createBody.indexOf("return _wsServer;", registerIdx) + 1,
);

// ── 5. import safety: the contract pulls in nothing at runtime ─────────────
// Bite #9's hazard, in its new location. A single value import here would make
// every CLI-side consumer of the contract load socket.io and Redis.
const reporterImports = [...reporterCode.matchAll(/^import\s+(type\s+)?/gm)];
ok(
  "build-reporter.ts has at least one import (so the next check is not vacuous)",
  reporterImports.length > 0,
);
ok(
  "every import in build-reporter.ts is `import type`",
  reporterImports.every((m) => m[1] !== undefined),
  reporterCode.split("\n").filter((l) => l.startsWith("import")).join(" ; "),
);
// `types.ts` is the only thing it imports, and that module must stay type-only
// too, or the erasure above buys nothing.
const typesSrc = readFileSync("src/websocket/types.ts", "utf8");
const typeImports = [...stripComments(typesSrc).matchAll(/^import\s+(type\s+)?/gm)];
ok(
  "websocket/types.ts is itself import-safe (every import is type-only)",
  typeImports.length > 0 && typeImports.every((m) => m[1] !== undefined),
);

// ── 6. the build loop reads the registry, and its 92 calls are untouched ───
ok(
  "build.ts's ws() helper returns buildReporter()",
  /function ws\(\): BuildReporter \| null \{\s*return buildReporter\(\);\s*\}/.test(buildCode),
);
ok(
  // The MODULE, not the relative depth. `../../websocket/...` became
  // `../websocket/...` the day the loop moved out of `src/server/routes/`, and
  // a case pinned to the prefix went red on a change that kept every property
  // it protects — bite 35, which this project has now paid for a dozen times.
  "the loop imports the registry, not the socket server",
  /from "[^"]*websocket\/build-reporter\.js"/.test(buildCode) &&
    !/from "[^"]*websocket\/server\.js"/.test(buildCode),
);
const optionalCalls = (buildCode.match(/server\?\./g) ?? []).length;
ok(
  "build.ts still reaches its reporter optionally at every site (≥90)",
  optionalCalls >= 90,
  `found ${optionalCalls}`,
);

// ── 7. the tool layer no longer THROWS when no surface is attached ────────
// The real robustness fix in this change. `getWebSocketServer()` threw, and
// these twelve sites called it with no try/catch — so on a surface that is not
// the HTTP server, reporting progress killed the build being reported on.
//
// Asserted POSITIVELY, by counting the converted sites. The negative form
// ("nothing calls getWebSocketServer().emitToRoom") went vacuous the moment the
// accessor was deleted, and a check that cannot fail is worse than a red one
// because a red gets looked at (bite #37).
//
// REWRITTEN 2026-12-17. It used to pin each file's count of
// `buildReporter()?.emitToRoom` exactly — 3, 1, 2, 2 and twelve in total — and
// went red on a change that kept every property it was protecting: four of
// those sites moved to `requireReporter(...)` because they ASK rather than
// report (case 11). That is a case pinning HOW instead of WHAT, for the
// umpteenth time in this repo. The property is that each site reaches the
// SEAM, in whichever of its two forms its purpose calls for, and that none
// reaches a throwing global accessor. The ask/report split is case 11's job,
// and the total is pinned as a floor so a site cannot quietly disappear.
const CONVERTED: Array<[string, number]> = [
  ["src/agents/dispatcher.ts", 4],
  ["src/agents/tools.ts", 3],
  ["src/agents/tools/ask-user.ts", 1],
  ["src/agents/tools/self-tools.ts", 2],
  ["src/agents/tools/shell.ts", 2],
];
let convertedTotal = 0;
for (const [file, expected] of CONVERTED) {
  const src = stripComments(readFileSync(file, "utf8"));
  const optional = (src.match(/buildReporter\(\)\?\.emitToRoom\(/g) ?? []).length;
  const asking = (src.match(/requireReporter\((?:"[^"]*")?\)\.emitToRoom\(/g) ?? []).length;
  const n = optional + asking;
  convertedTotal += n;
  ok(
    `${file} emits every one of its ${expected} events through the seam`,
    n === expected,
    `found ${n} (${optional} reporting, ${asking} asking)`,
  );
  ok(
    `${file} does not reach for a throwing accessor`,
    !/getWebSocketServer\s*\(\)/.test(src),
  );
}
ok("all twelve throwing emit sites are converted", convertedTotal === 12, `found ${convertedTotal}`);

// ── 8. the throwing accessor is GONE, not merely unused ───────────────────
// Keeping it would mean the next caller reintroduces the bug by reaching for
// the obvious-looking name (bite #23: guard every caller, not the obvious one).
ok(
  "server.ts no longer exports getWebSocketServer",
  !/export function getWebSocketServer/.test(serverCode),
);
ok(
  "and no file anywhere calls it",
  ["src/build/run-fast-build.ts", "src/agents/dispatcher.ts", "src/agents/mcp-action-agent.ts",
   "src/agents/stream-handler.ts", "src/websocket/server.ts"]
    .every((f) => !/getWebSocketServer\s*\(\)/.test(stripComments(readFileSync(f, "utf8")))),
);

// ── 9. stream-handler asks for the narrow thing ──────────────────────────
// It uses exactly one member. Asking for the whole socket server tied a pure
// output path to socket.io for no benefit.
ok(
  "stream-handler takes a BuildReporter, not a WebSocketServer",
  /wsServer:\s*BuildReporter \| null/.test(streamCode) &&
    !/wsServer:\s*WebSocketServer/.test(streamCode),
);
ok(
  "stream-handler reaches it optionally (a null reporter must not crash a stream)",
  /wsServer\?\.emitToRoom\(/.test(streamCode) && !/\bwsServer\.emitToRoom\(/.test(streamCode),
);
ok(
  "stream-handler imports the contract type-only",
  /^import type \{ BuildReporter \}/m.test(streamCode),
);

// ── 10. mcp-action-agent's null branch still SAYS so ─────────────────────
// The try/catch it needed is gone; the warn is not. "No surface attached" is a
// fact worth one log line — dropping it would make a silent event stream look
// like a working one (bite #25: an absence has to say why it is there).
const mcpCode = stripComments(readFileSync("src/agents/mcp-action-agent.ts", "utf8"));
ok(
  "mcp-action-agent reads the registry",
  /const ws = buildReporter\(\);/.test(mcpCode),
);
ok(
  "mcp-action-agent still logs when nothing is listening",
  /if \(!ws\) \{[\s\S]{0,200}logger\.warn\(/.test(mcpCode),
);

// ── 11. ASKING is not REPORTING, and a no-op is a lie for one of them ────
// Bite #37. Reporting may vanish when no surface is attached — a build with
// nobody watching still builds. Four events do not report: they put a question
// to a person and then WAIT for the answer. Written through the optional form,
// those no-op when no reporter is registered, `asked` is set anyway, and the
// tool waits the full APPROVAL_TIMEOUT_MS for a reply nobody was asked for
// before refusing. Fail-closed, so not an authorization hole — a dishonest
// stall. These cases exist because a fifth ask site is where it comes back.
const ASK_EVENTS = ["build:write_action_approval_required", "build:question_asked"] as const;
const ASK_SITES = [
  "src/agents/tools.ts",
  "src/agents/tools/shell.ts",
  "src/agents/tools/self-tools.ts",
  "src/agents/tools/ask-user.ts",
];

{
  const { requireReporter, setBuildReporter, NoReporterError } =
    await import("../src/websocket/build-reporter.js");

  const restore = setBuildReporter(null);
  let threw: unknown;
  try {
    requireReporter("build:question_asked");
  } catch (err) {
    threw = err;
  }
  restore();
  ok(
    "requireReporter THROWS when nothing is listening, where the optional form no-ops",
    threw instanceof NoReporterError,
    `got ${String(threw)}`,
  );
  ok(
    "and the message names the event, so the log says which question reached nobody",
    String((threw as Error | undefined)?.message ?? "").includes("build:question_asked"),
    String((threw as Error | undefined)?.message),
  );

  const stub = { emitToRoom: () => undefined } as unknown as Parameters<typeof setBuildReporter>[0];
  const undo = setBuildReporter(stub);
  const got = requireReporter("build:question_asked");
  undo();
  ok("and returns the reporter when one IS registered", got === stub);
}

// Every ask site, in source: the asking emit must not be the optional form.
for (const file of ASK_SITES) {
  const code = stripComments(readFileSync(file, "utf8"));
  for (const event of ASK_EVENTS) {
    if (!code.includes(event)) continue;
    ok(
      `${file} does not ASK through the optional form (${event})`,
      !new RegExp(`buildReporter\\(\\)\\?\\.emitToRoom\\([^)]*?${event}`, "s").test(code),
      "an asking event emitted with ?. no-ops and then waits for an answer nobody was asked for",
    );
    ok(
      `${file} asks through requireReporter (${event})`,
      new RegExp(`requireReporter\\("${event}"\\)`).test(code),
    );
  }
}

// And no NEW ask site may appear elsewhere using the optional form.
{
  const { execSync } = await import("node:child_process");
  // Comment-stripped, and the seam itself excluded: build-reporter.ts quotes
  // both the optional form and the event names in the doc comment that states
  // this very rule, and prose must not be able to trip the check OR satisfy
  // it (bite #27, in both directions).
  const SEAM = "src/websocket/build-reporter.ts";
  const candidates = execSync("grep -rl 'emitToRoom' src/ --include=*.ts", { encoding: "utf8" })
    .trim().split("\n").filter((f) => f.length > 0 && f !== SEAM && !ASK_SITES.includes(f));
  const stray = candidates.filter((f) => {
    const code = stripComments(readFileSync(f, "utf8"));
    return ASK_EVENTS.some((e) =>
      new RegExp(`buildReporter\\(\\)\\?\\.emitToRoom\\([^)]*?${e}`, "s").test(code),
    );
  });
  ok(
    "no file outside the four known ask sites mixes an asking event with the optional form",
    stray.length === 0,
    stray.join(", "),
  );
}

// ── 12. BEHAVIOURAL: the ask refuses AT ONCE, it does not stall ──────────
// The source cases above can only see the shape. This one measures the stall
// the bug actually caused. ask_user is the one ask site that is import-safe
// (pending-answers plus this seam, no e2b-service — bite #9), so it is the one
// that can be driven here. ANSWER_TIMEOUT_MS is the budget it must NOT spend.
{
  const { askUserHandler } = await import("../src/agents/tools/ask-user.js");
  const { ANSWER_TIMEOUT_MS } = await import("../src/agents/pending-answers.js");
  const { setBuildReporter } = await import("../src/websocket/build-reporter.js");

  // BOUNDED, because the bug's symptom is a 10-minute wait and the suites are
  // &&-joined: an unbounded await here does not fail the case, it hangs the
  // whole `npm test` run with no output, which is strictly worse than a red
  // (CLAUDE.md, "a suite that never exits"). The canary that reverted this ask
  // site to the optional form did exactly that before this race existed.
  const STALL_BUDGET_MS = 3_000;
  const restore = setBuildReporter(null);
  const startedAt = Date.now();
  const stalled = Symbol("stalled");
  const answer = await Promise.race([
    askUserHandler(
      { question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] },
      { sessionId: "s-no-reporter", toolCallId: "t-no-reporter" } as never,
    ),
    new Promise<typeof stalled>((r) => setTimeout(() => r(stalled), STALL_BUDGET_MS).unref()),
  ]);
  const elapsed = Date.now() - startedAt;
  restore();

  ok(
    "with no reporter the question is refused at once, not after the answer timeout",
    answer !== stalled && elapsed < 1_000,
    answer === stalled
      ? `still waiting after ${STALL_BUDGET_MS}ms — the emit no-opped and the tool is now ` +
        `waiting out its ${ANSWER_TIMEOUT_MS}ms budget for a reply nobody was asked for`
      : `refused after ${elapsed}ms`,
  );
  ok(
    "and the model is told it could not be asked, not that nobody replied",
    answer !== stalled && String(answer).includes("Could not ask"),
    String(answer === stalled ? "(stalled)" : answer),
  );
  ok(
    "and the timeout budget is big enough for that to be a real distinction",
    ANSWER_TIMEOUT_MS >= 10_000,
    `${ANSWER_TIMEOUT_MS}ms — if this were tiny the case above could pass by accident`,
  );
}

console.log(failures === 0 ? "\nAll build-reporter cases passed" : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
