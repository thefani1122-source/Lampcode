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
const buildSrc = readFileSync("src/server/routes/build.ts", "utf8");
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
const assignIdx = createBody.indexOf("_wsServer = new WebSocketServer(httpServer);");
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
  "build.ts imports the registry, not the socket server",
  buildCode.includes('from "../../websocket/build-reporter.js"') &&
    !buildCode.includes('from "../../websocket/server.js"'),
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
  const n = (src.match(/buildReporter\(\)\?\.emitToRoom\(/g) ?? []).length;
  convertedTotal += n;
  ok(`${file} emits through buildReporter()?.emitToRoom (${expected})`, n === expected, `found ${n}`);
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
  ["src/server/routes/build.ts", "src/agents/dispatcher.ts", "src/agents/mcp-action-agent.ts",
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

console.log(failures === 0 ? "\nAll build-reporter cases passed" : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
