/**
 * The terminal remembers a turn — fix 6 of phase 1, 2026-12-20.
 *
 * Before it, the conversation recorder wrote straight to Postgres and was
 * fed only by the socket server. On the terminal and in the window nothing
 * fed it, and the writes it would have made had no database to land in, so a
 * follow-up turn there was always a first turn.
 *
 * Four things are proved here, in the order a failure would be found:
 *
 *   1. `withRecording` hands the recorder exactly what the socket server
 *      hands it — the expected names are READ from `server.ts`, not copied,
 *      so the two cannot drift apart in silence.
 *   2. The whole chain, behaviourally: recorder → local store on a real temp
 *      directory → `loadProjectConversation` for the next turn.
 *   3. `settleRecorder` really waits, so a process that exits after a build
 *      does not lose the summary row.
 *   4. The CLI installs the wrapper and settles at every place a build ends.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withRecording } from "../src/cli/recording-reporter.js";
import { isolateHome, openTempRecords } from "./support/temp-records.js";
import { startTurnRow } from "../src/cli/project-records.js";
import { buildStore } from "../src/server/build-store.js";
import { setBuildStore, type BuildStore, type StoredMessage } from "../src/server/build-store.js";
import {
  loadProjectConversation,
  recordEvent,
  recordUserPrompt,
  settleRecorder,
} from "../src/websocket/message-recorder.js";
import type { BuildReporter } from "../src/websocket/build-reporter.js";

let failures = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

/** Line-by-line comment stripping (bite 27): a block-comment regex eats
 *  string literals that contain glob patterns. */
function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

/** A reporter that writes down every call it receives, by method name. */
function recordingInner(): { reporter: BuildReporter; calls: string[] } {
  const calls: string[] = [];
  const handler: ProxyHandler<object> = {
    get: (_t, prop) => (..._args: unknown[]) => {
      calls.push(String(prop));
    },
  };
  return { reporter: new Proxy({}, handler) as BuildReporter, calls };
}

const METHODS = [
  "emitToRoom", "thinking", "fileWrite", "fileUpdate", "agentStart", "progress",
  "phaseComplete", "backendReady", "buildComplete", "buildFailed", "buildCancelled",
  "emitPreviewLoading", "emitPreviewUrl", "emitPreviewError",
] as const;

/** Calls one method with arguments of the right shape. */
function drive(r: BuildReporter, m: (typeof METHODS)[number]): void {
  const sid = "s";
  const anyR = r as unknown as Record<string, (...a: unknown[]) => void>;
  switch (m) {
    case "emitToRoom": anyR[m]!(sid, "build:tool_call", { sessionId: sid, tool: "grep" }); return;
    case "buildFailed": anyR[m]!(sid, { sessionId: sid, reason: "it broke" }); return;
    case "buildCancelled": anyR[m]!(sid); return;
    default: anyR[m]!(sid, { sessionId: sid, text: "x", summary: "y" }); return;
  }
}

async function main(): Promise<void> {
  // ── 1. the mapping is the socket server's ───────────────────────────────
  {
    const serverSrc = stripComments(readFileSync("src/websocket/server.ts", "utf8"));
    // For each typed method, what the socket server records through
    // `emitToRoom` — the only route into `recordEvent` on the web.
    const expected = new Map<string, string | null>();
    for (const m of METHODS) {
      if (m === "emitToRoom") continue;
      const start = serverSrc.search(new RegExp(`\\n  ${m}\\(`));
      if (start === -1) {
        expected.set(m, "<method not found in server.ts>");
        continue;
      }
      const next = serverSrc.slice(start + 1).search(/\n  [a-zA-Z]+\(/);
      const body = serverSrc.slice(start, next === -1 ? undefined : start + 1 + next);
      const hit = /this\.emitToRoom\(sessionId, "([^"]+)"/.exec(body);
      expected.set(m, hit ? hit[1]! : null);
    }
    ok("the socket server's typed methods were all found (so the comparison is not vacuous)",
      [...expected.values()].every((v) => v !== "<method not found in server.ts>"),
      JSON.stringify([...expected]));
    ok("and some of them do record (the parse found emitToRoom calls)",
      [...expected.values()].filter((v) => v !== null).length >= 8,
      JSON.stringify([...expected]));

    for (const m of METHODS) {
      const inner = recordingInner();
      const seen: Array<{ sid: string; event: string; data: Record<string, unknown> }> = [];
      const wrapped = withRecording(inner.reporter, (sid, event, data) => seen.push({ sid, event, data }));
      drive(wrapped, m);
      ok(`${m}: the inner reporter is still called`, inner.calls.join() === m, inner.calls.join());
      if (m === "emitToRoom") {
        ok("emitToRoom: recorded under the event it was given",
          seen.length === 1 && seen[0]!.event === "build:tool_call" && seen[0]!.sid === "s");
        continue;
      }
      const want = expected.get(m) ?? null;
      const got = seen[0]?.event ?? null;
      ok(`${m}: records ${want ?? "nothing"}, as the socket server does`,
        seen.length === (want === null ? 0 : 1) && got === want, `got ${got}`);
    }

    {
      const seen: Array<Record<string, unknown>> = [];
      const wrapped = withRecording(recordingInner().reporter, (_s, _e, data) => seen.push(data));
      wrapped.buildFailed("s", { sessionId: "s", reason: "out of money" } as never);
      ok("a failure is recorded with its reason as the message, as the socket pairs it",
        seen[0]?.["message"] === "out of money", JSON.stringify(seen[0]));
    }
    {
      const inner = recordingInner();
      const wrapped = withRecording(inner.reporter, () => {
        throw new Error("disk full");
      });
      let threw = false;
      try {
        wrapped.buildComplete("s", { sessionId: "s", summary: "done" } as never);
      } catch {
        threw = true;
      }
      ok("a recorder that throws does not break the build or the display",
        !threw && inner.calls.join() === "buildComplete");
    }
  }

  // ── 2. the whole chain, on the real database the terminal and window share ─
  isolateHome();
  const root = await mkdtemp(join(tmpdir(), "lampcode-history-"));
  const records = await openTempRecords(root);
  const proj = records.identity.projectId;
  try {
    {
      const wrapped = withRecording(recordingInner().reporter, recordEvent);

      // Turn one: a question, some reasoning, a tool that found something,
      // and an answer.
      await startTurnRow(records.identity, "turn-1", "what routes does this app have");
      await buildStore().markBuildStarted(proj, "turn-1", "what routes does this app have");
      recordUserPrompt("turn-1", "what routes does this app have");
      wrapped.thinking("turn-1", { sessionId: "turn-1", text: "Let me look." });
      wrapped.emitToRoom("turn-1", "build:tool_call", { sessionId: "turn-1", tool: "grep", toolCallId: "t1" });
      wrapped.emitToRoom("turn-1", "build:tool_result", {
        sessionId: "turn-1", tool: "grep", toolCallId: "t1", result: "ok", resultText: "app/api/todos/route.ts",
      });
      wrapped.buildComplete("turn-1", {
        sessionId: "turn-1", files: {}, backendFiles: {}, backendFileCount: 0, previewUrl: null,
        totalFiles: 0, summary: "It has one route: /api/todos.",
      });
      await settleRecorder();

      const sources = await buildStore().conversationSources(proj, 10);
      const flat = JSON.stringify(sources);
      ok("the turn's rows reached the folder's database", flat.includes("/api/todos"), flat.slice(0, 400));
      ok("and are found through the folder's project", sources.length > 0);

      // Turn two asks a follow-up. What it reads back is what the model sees.
      await startTurnRow(records.identity, "turn-2", "ok add a delete route to that");
      await buildStore().markBuildStarted(proj, "turn-2", "ok add a delete route to that");
      const history = await loadProjectConversation(proj, { excludeSessionId: "turn-2" });
      const text = history.map((t) => `${t.role}: ${t.content}`).join("\n");
      ok("the next turn sees the previous QUESTION",
        history.some((t) => t.role === "user" && t.content.includes("what routes does this app have")), text);
      ok("the next turn sees the previous ANSWER",
        history.some((t) => t.role === "assistant" && t.content.includes("/api/todos")), text);
      ok("and what the previous turn's tool found",
        text.includes("app/api/todos/route.ts"), text);
      ok("but not itself",
        !text.includes("ok add a delete route"), text);
      ok("oldest first, as the model reads it",
        history[0]?.role === "user", text);
    }
  } finally {
    await records.close();
    await rm(root, { recursive: true, force: true });
  }

  // ── 3. settleRecorder really waits ──────────────────────────────────────
  {
    let landed = false;
    const slow: BuildStore = new Proxy({} as BuildStore, {
      get: (_t, prop) => {
        if (prop === "sessionProjectId") return async () => "p";
        if (prop === "appendMessage") {
          return () => new Promise<void>((resolve) => setTimeout(() => {
            landed = true;
            resolve();
          }, 150));
        }
        return async () => null;
      },
    });
    const restore = setBuildStore(slow);
    try {
      recordUserPrompt("slow-session", "hello");
      ok("a write is in flight before settling (so the next check is not vacuous)", !landed);
      await settleRecorder();
      ok("settleRecorder resolves only after the write has landed", landed);
    } finally {
      restore();
    }
  }

  // ── 4. the CLI installs the wrapper and settles where builds end ────────
  {
    const mainSrc = stripComments(readFileSync("src/cli/main.ts", "utf8"));
    ok("the comment stripper kept main.ts roughly whole",
      mainSrc.includes("async function installPieces") && mainSrc.length > 5_000);
    ok("the seam is given the reporter WRAPPED with the real recorder",
      /setBuildReporter\(withRecording\(reporter, recordEvent\)\)/.test(mainSrc));
    ok("and the caller keeps the bare reporter, whose flush and outcomeFor it needs",
      /return \{\s*reporter,\s*restore:/.test(mainSrc));
    const settles = (mainSrc.match(/await settleHistory\(\);/g) ?? []).length;
    // The window's turns run through `lampcode serve`'s route, which records
    // its own messages, as the web does.
    ok("history is settled at both places a terminal build ends: build and session",
      settles === 2, `${settles} sites`);
    ok("the session settles BEFORE the next prompt can be typed",
      /pieces\.reporter\.flush\(\);\s*await settleHistory\(\);\s*const code = exitCodeForBuild\(pieces\.reporter, turn\.sessionId[^}]*\n\s*return code;/.test(mainSrc));
    ok("the settle is bounded, so a stuck write cannot hold the terminal",
      /Promise\.race\(\[\s*settleRecorder\(\)/.test(mainSrc));
  }

  // ── 5. the recorder no longer reaches Postgres for the conversation ─────
  {
    const rec = stripComments(readFileSync("src/websocket/message-recorder.ts", "utf8"));
    ok("the recorder writes through the store", /buildStore\(\)\.appendMessage\(/.test(rec));
    ok("resolves the project through the store", /buildStore\(\)\.sessionProjectId\(/.test(rec));
    ok("and reads the conversation through the store", /buildStore\(\)\.conversationSources\(/.test(rec));
    ok("there is no direct insert left", !/db\.insert\(/.test(rec));
    ok("and no direct read of build_sessions", !/from\(buildSessions\)/.test(rec));
  }
}

main()
  .catch((err) => {
    failures += 1;
    console.log(`✘ the suite threw: ${err instanceof Error ? err.stack : String(err)}`);
  })
  .finally(() => {
    console.log(failures === 0 ? "\nAll CLI history cases passed" : `\n${failures} CLI history case(s) failed.`);
    process.exit(failures === 0 ? 0 : 1);
  });
