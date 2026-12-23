/**
 * HOW OFTEN MCP TOOL DISCOVERY ACTUALLY HANDSHAKES. Run by `npm test`.
 *
 * WHY THIS EXISTS. "Cache MCP tool discovery" was opened on the assumption
 * that the handshake repeats. This file is the measurement that was taken
 * before building anything, and it is kept because the measurement is what
 * decided NOT to build it — so the decision is only as good as the arithmetic
 * staying true.
 *
 * WHAT IS MEASURED, against a real HTTP server speaking real MCP through the
 * real SDK rather than a stub: one classification pass performs exactly one
 * `initialize` and one `tools/list` PER SERVER, two servers are contacted in
 * parallel, and a second pass does it again because nothing is cached.
 *
 * THE CASE THAT GUARDS THE DECISION is the last one: `build.ts` passes
 * `mcpServers` to exactly ONE of its dispatches. If a second starts carrying
 * them, a build's handshake count doubles, the arithmetic in the classifier's
 * header is wrong, and the question is worth asking again. That case is the
 * reason this file is not just a comment.
 *
 * WHY NOTHING IS CACHED, in one line, because a future reader will be tempted:
 * `allowed: true` is what lets the model run an MCP tool WITHOUT approval, so a
 * stale read-only verdict for a tool the server has since made destructive is a
 * silent authorisation bug.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";

import { logger } from "../src/server/logger.js";
import { classifyMcpServers } from "../src/agents/mcp-tool-classifier.js";
import type { ActiveMcpServer } from "../src/server/routes/integrations.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const TOKEN = "discovery-test-token";
/**
 * Delay applied to every `tools/list` reply, switched on only for the
 * parallelism case. Without it that case cannot fail: the pass duration is
 * measured INSIDE classifyMcpServers and compared against the wall clock of
 * the same call, so a serial pass is trivially <= its own elapsed time. A
 * canary that made discovery serial produced zero reds until this existed
 * (bite 27 — when a case will not go red, suspect the case).
 */
let listDelayMs = 0;
/** Every JSON-RPC method each server was asked for, in order. */
const seen = new Map<string, string[]>();

function send(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, {
    connection: "close",
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

function makeServer(slug: string, tools: Array<Record<string, unknown>>) {
  seen.set(slug, []);
  return createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) { send(res, 401, { error: "unauthorized" }); return; }
      if (req.method !== "POST") { send(res, 405); return; }
      let raw = "";
      for await (const chunk of req) raw += chunk.toString();
      const msg = JSON.parse(raw) as { id?: number; method: string; params?: Record<string, unknown> };
      seen.get(slug)!.push(msg.method);
      if (msg.id === undefined) { send(res, 202); return; }
      const result =
        msg.method === "initialize"
          ? {
              protocolVersion: msg.params?.["protocolVersion"],
              capabilities: { tools: {} },
              serverInfo: { name: slug, version: "1" },
            }
          : msg.method === "tools/list"
            ? await new Promise<{ tools: typeof tools }>((r) =>
                setTimeout(() => r({ tools }), listDelayMs),
              )
            : null;
      send(res, 200, { jsonrpc: "2.0", id: msg.id, result });
    })().catch(() => send(res, 500));
  });
}

async function listen(server: ReturnType<typeof makeServer>): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind");
  return `http://127.0.0.1:${address.port}/mcp`;
}

/** Only the methods that cost a round trip; notifications are not handshakes. */
function handshakes(slug: string): { initialize: number; list: number } {
  const methods = seen.get(slug) ?? [];
  return {
    initialize: methods.filter((m) => m === "initialize").length,
    list: methods.filter((m) => m === "tools/list").length,
  };
}

async function main(): Promise<void> {
  const alpha = makeServer("alpha", [
    { name: "get_file_contents", description: "read", inputSchema: { type: "object" } },
    { name: "push_files", description: "write", inputSchema: { type: "object" } },
  ]);
  const beta = makeServer("beta", [
    { name: "list_items", description: "read", inputSchema: { type: "object" } },
  ]);

  const alphaUrl = await listen(alpha);
  const betaUrl = await listen(beta);

  try {
    const one = [{ slug: "alpha", url: alphaUrl, authToken: TOKEN, authHeaders: {} }] as unknown as ActiveMcpServer[];

    // ── 1. one pass, one server ──────────────────────────────────────────
    const first = await classifyMcpServers(one, fetch);
    ok("one classification pass performs exactly one initialize",
      handshakes("alpha").initialize === 1, JSON.stringify(seen.get("alpha")));
    ok("and exactly one tools/list",
      handshakes("alpha").list === 1, JSON.stringify(seen.get("alpha")));
    ok("and it discovered the server's tools",
      first.report.length === 2, JSON.stringify(first.report.map((r) => r.toolName)));

    // ── 2. the summary reports what the server actually saw ──────────────
    ok("the discovery summary counts the servers contacted",
      first.discovery.servers === 1, JSON.stringify(first.discovery));
    ok("and the tools discovered", first.discovery.tools === 2, JSON.stringify(first.discovery));
    ok("and how many may run without approval",
      first.discovery.allowed === first.report.filter((r) => r.allowed).length
        && first.discovery.allowed === 1,
      JSON.stringify(first.discovery));
    ok("and no failures against a server that answered",
      first.discovery.failed === 0, JSON.stringify(first.discovery));
    ok("and it measured a duration",
      Number.isFinite(first.discovery.durationMs) && first.discovery.durationMs >= 0,
      JSON.stringify(first.discovery));

    // ── 3. NOTHING IS CACHED, and that is deliberate ─────────────────────
    const second = await classifyMcpServers(one, fetch);
    ok("a second pass handshakes again — discovery is deliberately not cached",
      handshakes("alpha").initialize === 2 && handshakes("alpha").list === 2,
      `${JSON.stringify(seen.get("alpha"))} — a cached read-only verdict for a tool the server has since made destructive is a silent authorisation bug`);
    ok("and it reaches the same verdicts",
      JSON.stringify(second.report.map((r) => [r.toolName, r.allowed]))
        === JSON.stringify(first.report.map((r) => [r.toolName, r.allowed])),
      JSON.stringify(second.report.map((r) => r.toolName)));

    // ── 4. two servers cost two handshakes, in parallel ──────────────────
    const two = [
      { slug: "alpha", url: alphaUrl, authToken: TOKEN, authHeaders: {} },
      { slug: "beta", url: betaUrl, authToken: TOKEN, authHeaders: {} },
    ] as unknown as ActiveMcpServer[];
    const before = { ...handshakes("alpha") };
    // Each server now holds its tools/list for a known time, so a serial pass
    // costs twice what a parallel one does and the next case can tell them
    // apart. 300ms is well clear of scheduling noise either way.
    listDelayMs = 300;
    const both = await classifyMcpServers(two, fetch);
    listDelayMs = 0;
    ok("each server is handshaken once per pass, not once per tool",
      handshakes("alpha").initialize === before.initialize + 1
        && handshakes("beta").initialize === 1,
      `alpha ${JSON.stringify(handshakes("alpha"))}, beta ${JSON.stringify(handshakes("beta"))}`);
    ok("the summary counts both servers and all their tools",
      both.discovery.servers === 2 && both.discovery.tools === 3,
      JSON.stringify(both.discovery));
    ok("the delay was really served, so the next case is measuring something",
      both.discovery.durationMs >= 250,
      `${both.discovery.durationMs}ms — under one server's 300ms hold, so the mock did not wait`);
    ok("two servers cost ONE hold, not two — the pass is parallel",
      both.discovery.durationMs < 550,
      `${both.discovery.durationMs}ms against two 300ms holds: a serial pass costs ~600ms, a parallel one ~300ms`);

    // ── 4b. THE SUMMARY IS ACTUALLY EMITTED ──────────────────────────────
    // The whole "a cache saves nothing" argument rests on the cost being
    // observable in production instead of argued from here. That is one
    // logger.info call, and nothing asserted it existed — deleting it would
    // have been silent. Intercepted rather than source-matched, because a
    // logging line is exactly the kind a comment can satisfy (bite 27).
    const logged: Array<{ obj: unknown; msg: unknown }> = [];
    const realInfo = logger.info.bind(logger);
    (logger as unknown as { info: unknown }).info = (obj: unknown, msg?: unknown) => {
      logged.push({ obj, msg });
      return undefined;
    };
    let emitted: Record<string, unknown> | undefined;
    try {
      await classifyMcpServers(one, fetch);
    } finally {
      (logger as unknown as { info: unknown }).info = realInfo;
    }
    const pass = logged.find((l) => String(l.msg).includes("discovery pass"));
    emitted = pass?.obj as Record<string, unknown> | undefined;
    ok("the pass is logged, so the cost is observable in production",
      pass !== undefined,
      `${logged.length} info line(s), none naming the discovery pass`);
    ok("and the log carries the counts, not just a message",
      typeof emitted?.["tools"] === "number" && typeof emitted?.["allowed"] === "number"
        && typeof emitted?.["durationMs"] === "number",
      JSON.stringify(emitted));
    ok("and names which servers the pass covered",
      Array.isArray(emitted?.["servers"]) && (emitted?.["servers"] as string[]).includes("alpha"),
      `${JSON.stringify(emitted?.["servers"])} — a count alone cannot be traced to a server`);

    // ── 5. a server that cannot be reached is counted, not hidden ────────
    const broken = [
      { slug: "alpha", url: alphaUrl, authToken: TOKEN, authHeaders: {} },
      { slug: "gone", url: "http://127.0.0.1:1/mcp", authToken: TOKEN, authHeaders: {} },
    ] as unknown as ActiveMcpServer[];
    const partial = await classifyMcpServers(broken, fetch);
    ok("an unreachable server is reported as a failure", partial.discovery.failed === 1,
      JSON.stringify(partial.discovery));
    ok("and the reachable one's tools still come back",
      partial.discovery.tools === 2, JSON.stringify(partial.discovery));
    ok("and the failure carries the server and a message",
      partial.failures.length === 1 && partial.failures[0]!.serverSlug === "gone"
        && (partial.failures[0]!.message ?? "").length > 0,
      JSON.stringify(partial.failures));
    ok("servers contacted still counts the one that failed",
      partial.discovery.servers === 2,
      "a pass that reached one of two servers is not a pass over one server");
  } finally {
    alpha.close();
    beta.close();
  }

  // ── 6. THE ARITHMETIC THE DECISION RESTS ON ────────────────────────────
  const stripped = (src: string): string =>
    src.split("\n").filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    }).join("\n");

  const buildSrc = stripped(await readFile("src/build/run-fast-build.ts", "utf8"));
  ok("the run-fast-build.ts comment stripper kept the file roughly intact",
    buildSrc.includes("export async function runFastBuild") && buildSrc.length > 200_000,
    `${buildSrc.length} chars — the usual block-comment regex eats this file (bite 27)`);

  const dispatchCalls = (buildSrc.match(/dispatcher\.dispatch\(|getDispatcher\(\)\.dispatch\(/g) ?? []).length;
  const carrying = (buildSrc.match(/^\s+mcpServers,?$|^\s+mcpServers: \w+,$/gm) ?? []).length;
  // A floor, not a count: it exists so the "exactly two carry mcpServers" case
  // below is measured against many dispatches. 14 since 2026-12-23, when the
  // dead-code cut stopped being one.
  ok("build.ts makes many dispatches", dispatchCalls >= 10, `${dispatchCalls} dispatches`);
  ok("but passes mcpServers to exactly TWO of them — the build and the query turn",
    carrying === 2,
    `${carrying} dispatch(es) carry mcpServers. If this grew, a build's handshake count grew with it ` +
      `and the "not cached" decision in mcp-tool-classifier.ts should be revisited.`);

  const dispatcherSrc = stripped(await readFile("src/agents/dispatcher.ts", "utf8"));
  ok("the dispatcher classifies once per dispatch, not once per round",
    (dispatcherSrc.match(/await classifyMcpServers\(/g) ?? []).length === 1,
    "two call sites in one dispatcher would be two handshakes per dispatch");

  // Every classify call site in the product, counted so a third is noticed.
  const { execSync } = await import("node:child_process");
  const sites = execSync(
    "grep -rn 'classifyMcpServers(' src/ --include=*.ts | grep -v 'export async function' | grep -v 'import'",
    { encoding: "utf8" },
  ).trim().split("\n").filter((l) => l.length > 0);
  ok("there are exactly two classify call sites in the product",
    sites.length === 2, sites.join("\n"));
  ok("one of them is the dispatcher and one is the integrations route",
    sites.some((l) => l.startsWith("src/agents/dispatcher.ts"))
      && sites.some((l) => l.startsWith("src/server/routes/integrations.ts")),
    sites.join("\n"));

  // ── 7. the decision is written down where the code is ──────────────────
  const classifier = await readFile("src/agents/mcp-tool-classifier.ts", "utf8");
  // Anchored to the section HEADER, not to the phrase anywhere in the file:
  // a doc comment elsewhere says `See "Why discovery is NOT cached" above`, and
  // a loose match let that cross-reference stand in for the block after a canary
  // deleted it. A pointer to a block that is gone is not a recorded decision.
  ok("the classifier records WHY discovery is not cached",
    /^\/\/ ── Why discovery is NOT cached/m.test(classifier),
    "the section header is gone — a cross-reference to it is not the decision");
  ok("and names the measurement rather than asserting a conclusion",
    /exactly ONE of them/.test(classifier) && /not once per round/.test(classifier));
  ok("and names the authorisation risk a cache would create",
    /silent authorisation bug/.test(classifier));
  ok("and there is in fact no cache keyed by server in it",
    !/const\s+\w*[Cc]ache\w*\s*=\s*new Map/.test(stripped(classifier)),
    "a cache added without revisiting the header would contradict it");
}

main().then(() => {
  console.log(failures === 0
    ? "\nAll MCP discovery cases passed."
    : `\n${failures} MCP discovery case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("MCP discovery test crashed:", err);
  process.exit(1);
});
