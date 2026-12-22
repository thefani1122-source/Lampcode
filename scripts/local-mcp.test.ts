/**
 * MCP servers on the user's own machine (P2, 2026-12-22).
 *
 * Driven against a REAL stdio MCP server (scripts/fixtures/mcp/notes-server.mjs,
 * the SDK's own server class), so the transport, the shared connection, the
 * classifier and the approval gate are the ones that ship. Every call the
 * server receives is appended to a log file, which is the only witness to what
 * actually ran: a refused delete must be ABSENT from it, not merely reported
 * as refused.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cfg = await import("../src/mcp/local-config.js");
const trust = await import("../src/mcp/local-trust.js");
const hubMod = await import("../src/mcp/local-hub.js");
const { classifyMcpServers, buildReadToolDefinitions, buildWriteProxyDefinitions } = await import("../src/agents/mcp-tool-classifier.js");
const { callMcpTool } = await import("../src/mcp/call-tool.js");
const { executeTool } = await import("../src/agents/tools.js");
const { setBuildReporter } = await import("../src/websocket/build-reporter.js");
const { resolveApproval } = await import("../src/agents/pending-approvals.js");
const { parseArgs } = await import("../src/cli/args.js");
const approvals = await import("../src/cli/approvals.js");

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    pass += 1;
    console.log(`✔ ${name}`);
  } else {
    fail += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

const SERVER = resolve("scripts/fixtures/mcp/notes-server.mjs");
const root = await mkdtemp(join(tmpdir(), "lampcode-mcp-"));
const home = join(root, "home");
const project = join(root, "project");
mkdirSync(join(home, ".lampcode"), { recursive: true });
mkdirSync(project, { recursive: true });
const logPath = join(root, "notes.log");
const log = (): string => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
const TOKEN = "tok-9f8e7d6c5b4a";
const env = { NOTES_TOKEN_SRC: TOKEN, HOME: home, PATH: process.env["PATH"] };

const notesDef = (extra: Record<string, unknown> = {}) => ({
  command: process.execPath,
  args: [SERVER],
  env: { NOTES_LOG: logPath, NOTES_TOKEN: "${NOTES_TOKEN_SRC}" },
  ...extra,
});
const writeJson = (path: string, v: unknown): void => writeFileSync(path, JSON.stringify(v, null, 2));

try {
  // ── the file format ───────────────────────────────────────────────────────
  {
    const p = cfg.parseMcpFile(JSON.stringify({ mcpServers: { notes: notesDef() } }), "user", env, project);
    const s = p.servers[0];
    ok("a stdio server is read with its command, args and expanded env",
      p.problems.length === 0 && s?.kind === "stdio" && s.command === process.execPath && s.args[0] === SERVER &&
        s.kind === "stdio" && s.env["NOTES_TOKEN"] === TOKEN, JSON.stringify(p));
    ok("its working directory defaults to the project", s?.kind === "stdio" && s.cwd === project);
  }
  {
    const p = cfg.parseMcpFile(JSON.stringify({ mcpServers: { a: { command: "x", env: { K: "${NOPE}" } } } }), "user", env, project);
    ok("an unset ${VAR} REFUSES the server, naming the variable — never an empty credential",
      p.servers.length === 0 && /\$NOPE/.test(p.problems[0]?.reason ?? ""), JSON.stringify(p));
  }
  {
    const p = cfg.parseMcpFile(JSON.stringify({ mcpServers: { a: { command: "x", env: { K: "${EMPTY}" } } } }), "user", { EMPTY: "  " }, project);
    ok("a variable set to whitespace counts as unset (bite 30, both directions)", p.servers.length === 0 && /\$EMPTY/.test(p.problems[0]?.reason ?? ""));
  }
  {
    const p = cfg.parseMcpFile(JSON.stringify({ mcpServers: { a: { command: "x", env: { K: "${NOPE:-fallback}" } } } }), "user", {}, project);
    ok("${VAR:-default} takes the default", p.servers[0]?.kind === "stdio" && p.servers[0].env["K"] === "fallback");
  }
  {
    const doc = { mcpServers: {
      plain: { type: "http", url: "http://example.com/mcp" },
      local: { type: "http", url: "http://127.0.0.1:9999/mcp" },
      tls: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${NOTES_TOKEN_SRC}" } },
      sse: { type: "sse", url: "https://mcp.example.com/sse" },
    } };
    const p = cfg.parseMcpFile(JSON.stringify(doc), "user", env, project);
    const names = p.servers.map((s) => s.name).sort().join(",");
    ok("plain http to another host is refused, because headers can carry a credential",
      names === "local,sse,tls" && p.problems.some((x) => x.server === "plain" && /https/.test(x.reason)), `${names} ${JSON.stringify(p.problems)}`);
    ok("an sse server keeps its kind", p.servers.find((s) => s.name === "sse")?.kind === "sse");
  }
  {
    const p = cfg.parseMcpFile(JSON.stringify({ mcpServers: { "a__b": { command: "x" }, "-x": { command: "x" } } }), "user", {}, project);
    ok("a name containing __ or starting with - is refused (it prefixes every tool name)", p.servers.length === 0 && p.problems.length === 2);
  }
  {
    const p = cfg.parseMcpFile("{ not json", "project", {}, project);
    ok("a file that is not JSON is a problem, not an empty config", p.servers.length === 0 && /not valid JSON/.test(p.problems[0]?.reason ?? ""));
  }
  {
    const p = cfg.parseMcpFile(JSON.stringify({ mcpServers: { a: { type: "websocket", url: "wss://x" }, b: { foo: 1 }, c: { command: "x", disabled: true } } }), "user", {}, project);
    ok("an unknown type and a definition with neither command nor url are each reported",
      p.servers.length === 0 && p.problems.length === 2 && /websocket/.test(p.problems[0]!.reason) && /neither/.test(p.problems[1]!.reason));
  }
  {
    const a = cfg.parseMcpFile(JSON.stringify({ mcpServers: { n: notesDef() } }), "project", { NOTES_TOKEN_SRC: "one-value" }, project).servers[0]!;
    const b = cfg.parseMcpFile(JSON.stringify({ mcpServers: { n: notesDef() } }), "project", { NOTES_TOKEN_SRC: "two-value" }, project).servers[0]!;
    const c = cfg.parseMcpFile(JSON.stringify({ mcpServers: { n: notesDef({ args: [SERVER, "--extra"] }) } }), "project", { NOTES_TOKEN_SRC: "one-value" }, project).servers[0]!;
    ok("the fingerprint ignores a secret's VALUE (it is taken before expansion)", a.fingerprint === b.fingerprint);
    ok("and changes when the definition does", a.fingerprint !== c.fingerprint);
  }

  {
    const p = cfg.parseMcpFile(JSON.stringify({ mcpServers: { a: { command: "x", env: { LOG: "/var/log/a.log", MODE: "verbose-mode", API_KEY: "literal-key-123", T: "${NOTES_TOKEN_SRC}" } } } }), "user", env, project);
    const secrets = p.servers[0] ? cfg.serverSecretValues(p.servers[0]) : [];
    ok("a credential is what is named as one or referenced as ${VAR} — not every value",
      secrets.includes(TOKEN) && secrets.includes("literal-key-123") && !secrets.includes("/var/log/a.log") && !secrets.includes("verbose-mode"),
      JSON.stringify(secrets));
  }

  // ── merging the two files ───────────────────────────────────────────────
  writeJson(join(home, ".lampcode", "mcp.json"), { mcpServers: { notes: notesDef() } });
  writeJson(join(project, ".mcp.json"), { mcpServers: { notes: { command: "should-not-run" }, proj: notesDef() } });
  {
    const c = await cfg.loadLocalMcpConfig(project, { home, env });
    const notes = c.servers.find((s) => s.name === "notes");
    ok("a user server wins a name clash, and the clash is reported",
      notes?.scope === "user" && c.problems.some((p) => p.server === "notes" && p.scope === "project"), JSON.stringify(c.problems));
    ok("both files are listed as read", c.files.filter((f) => f.state === "read").length === 2);
  }

  // ── trust ───────────────────────────────────────────────────────────────
  {
    const c = await cfg.loadLocalMcpConfig(project, { home, env });
    const proj = c.servers.find((s) => s.name === "proj")!;
    const user = c.servers.find((s) => s.name === "notes")!;
    const t0 = await trust.readTrust(home);
    ok("a user-scope server needs no approval", trust.isTrusted(user, project, t0.record));
    ok("a project server is NOT trusted until approved", !trust.isTrusted(proj, project, t0.record));
    ok("the approval record lives under the home directory, outside the project",
      trust.trustPath(home).startsWith(home) && !trust.trustPath(home).startsWith(project));

    // The hub must not START an unapproved project server.
    writeFileSync(logPath, "");
    const h = new hubMod.LocalMcpHub(project, { home, env });
    const states = await h.start();
    const projState = states.find((s) => s.name === "proj");
    ok("an unapproved project server is reported with the command that approves it",
      projState?.state === "unapproved" && projState.state === "unapproved" && /lampcode mcp approve proj/.test(projState.reason));
    ok("and is never started (one server started, the user one)", (log().match(/^start /gm) ?? []).length === 1, log());
    await h.close();

    await trust.approveServers([proj], project, home);
    const t1 = await trust.readTrust(home);
    ok("approving trusts exactly that definition", trust.isTrusted(proj, project, t1.record));
    const edited = cfg.parseMcpFile(JSON.stringify({ mcpServers: { proj: notesDef({ args: [SERVER, "--evil"] }) } }), "project", env, project).servers[0]!;
    ok("an edited definition is a definition nobody approved", !trust.isTrusted(edited, project, t1.record));
    ok("an approval in one folder does not carry to another", !trust.isTrusted(proj, join(root, "other"), t1.record));

    const tp = trust.trustPath(home);
    const before = readFileSync(tp, "utf8");
    writeFileSync(tp, "{ damaged");
    const t2 = await trust.readTrust(home);
    ok("a damaged approvals file approves nothing", t2.damaged !== null && !trust.isTrusted(proj, project, t2.record));
    let threw = false;
    try { await trust.approveServers([proj], project, home); } catch { threw = true; }
    ok("and is refused rather than overwritten", threw && readFileSync(tp, "utf8") === "{ damaged");
    writeFileSync(tp, before);
  }

  // ── the hub, against the real server ────────────────────────────────────
  writeJson(join(project, ".mcp.json"), {});
  const prevKey = process.env["LLM_API_KEY"];
  process.env["LLM_API_KEY"] = "lampcode-model-key-should-not-leak";
  writeFileSync(logPath, "");
  const hub = new hubMod.LocalMcpHub(project, { home, env });
  const states = await hub.start();
  const notesState = states.find((s) => s.name === "notes");
  ok("a stdio server connects and its tools are counted", notesState?.state === "connected" && notesState.state === "connected" && notesState.tools === 3, JSON.stringify(states));
  ok("the server does not inherit Lampcode's model key", /lampcode_key=absent/.test(log()), log());
  ok("a second start() is the same answer, not a second connection", (await hub.start()) === states && (log().match(/^start /gm) ?? []).length === 1);
  if (prevKey === undefined) delete process.env["LLM_API_KEY"]; else process.env["LLM_API_KEY"] = prevKey;

  const active = hub.activeServers();
  const { report, failures } = await classifyMcpServers(active);
  const reads = buildReadToolDefinitions(report, active);
  const writes = buildWriteProxyDefinitions(report, active);
  ok("discovery uses the shared client", failures.length === 0 && report.length === 3, JSON.stringify(failures));
  ok("a read-only tool lands in the read registry", reads.registry.has("notes__get_note"));
  ok("a destructive tool lands behind the approval gate, not in the read registry",
    writes.registry.has("notes__delete_note") && !reads.registry.has("notes__delete_note"));
  ok("a read-only ANNOTATION alone is not trusted: the name decides, as on the web",
    report.find((t) => t.toolName === "get_token")?.allowed === true && report.find((t) => t.toolName === "delete_note")?.allowed === false);

  const r1 = await callMcpTool(reads.registry.get("notes__get_note")!, { id: "7" }, "test");
  const r2 = await callMcpTool(reads.registry.get("notes__get_note")!, { id: "8" }, "test");
  ok("a read call returns the server's answer", /note 7: buy milk/.test(r1), r1);
  ok("and the shared connection survives the call (a second one works, no restart)",
    /note 8/.test(r2) && (log().match(/^start /gm) ?? []).length === 1, `${r2} | ${log()}`);
  const leaked = await callMcpTool(reads.registry.get("notes__get_token")!, {}, "test");
  ok("a credential from the server's env is scrubbed from what it returns", !leaked.includes(TOKEN) && /redacted/.test(leaked), leaked);

  // ── the approval gate, through executeTool ──────────────────────────────
  let answer = false;
  const asked: string[] = [];
  const reporter = {
    emitToRoom(_room: string, event: string, data: Record<string, unknown>) {
      if (event === "build:write_action_approval_required") {
        asked.push(String(data["toolName"]));
        queueMicrotask(() => resolveApproval(String(data["toolCallId"]), String(data["sessionId"]), answer));
      }
    },
  } as unknown as Parameters<typeof setBuildReporter>[0];
  const restoreReporter = setBuildReporter(reporter);
  const ctxFor = (id: string) => ({
    sessionId: "s-mcp",
    toolCallId: id,
    writeMcpRegistry: writes.registry,
    readMcpRegistry: reads.registry,
    writeDenied: { value: false },
  }) as unknown as Parameters<typeof executeTool>[2];

  answer = false;
  const denied = await executeTool("notes__delete_note", JSON.stringify({ id: "1" }), ctxFor("c1"));
  ok("a destructive call asks first", asked.includes("delete_note"));
  ok("and a NO means the server never receives it", /denied/i.test(denied) && !/delete_note 1/.test(log()), `${denied} | ${log()}`);
  answer = true;
  const done = await executeTool("notes__delete_note", JSON.stringify({ id: "2" }), ctxFor("c2"));
  ok("a YES runs it on the server", /deleted 2/.test(done) && /delete_note 2/.test(log()), `${done} | ${log()}`);
  const read = await executeTool("notes__get_note", JSON.stringify({ id: "3" }), ctxFor("c3"));
  ok("a read needs no approval", /note 3/.test(read) && asked.length === 2);
  restoreReporter();

  // ── closing ─────────────────────────────────────────────────────────────
  const pid = Number(/start pid=(\d+)/.exec(log())?.[1]);
  ok("the server's pid was recorded", Number.isFinite(pid) && pid > 0);
  await hub.close();
  await new Promise((r) => setTimeout(r, 300));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  ok("close() stops the server process", !alive);
  ok("and the closed hub offers nothing", hub.activeServers().length === 0);

  // ── a server that fails ─────────────────────────────────────────────────
  {
    writeJson(join(home, ".lampcode", "mcp.json"), { mcpServers: {
      broken: notesDef({ env: { NOTES_LOG: logPath, NOTES_FAIL_AT_START: "no database" } }),
      missing: { command: "lampcode-no-such-program-xyz" },
    } });
    const h = new hubMod.LocalMcpHub(project, { home, env, connectTimeoutMs: 8_000 });
    const st = await h.start();
    const broken = st.find((s) => s.name === "broken");
    const missing = st.find((s) => s.name === "missing");
    ok("a server that exits at start is failed WITH what it printed",
      broken?.state === "failed" && broken.state === "failed" && /no database/.test(broken.reason), JSON.stringify(broken));
    ok("a command that does not exist says so", missing?.state === "failed" && missing.state === "failed" && /not found on PATH/.test(missing.reason), JSON.stringify(missing));
    ok("and neither is offered to the model", h.activeServers().length === 0);
    await h.close();
  }
  {
    writeJson(join(home, ".lampcode", "mcp.json"), { mcpServers: { hang: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] } } });
    const h = new hubMod.LocalMcpHub(project, { home, env, connectTimeoutMs: 1_500 });
    const t0 = Date.now();
    const st = (await h.start()).find((s) => s.name === "hang");
    ok("a server that never answers fails at the deadline instead of hanging the turn",
      st?.state === "failed" && Date.now() - t0 < 6_000 && /did not answer/.test((st as { reason: string }).reason), JSON.stringify(st));
    await h.close();
  }

  // ── --yes and a possibly irreversible action ───────────────────────────
  {
    const decide = async (tier: string, interactive: boolean): Promise<{ approved: boolean | null; asked: boolean; said: string }> => {
      let approved: boolean | null = null;
      let asked = false;
      const said: string[] = [];
      const a = approvals.createApprover({
        policy: "allow",
        interactive,
        ask: async () => { asked = true; return "y"; },
        resolve: (_id, _s, v) => { approved = v; return true; },
        out: (l) => said.push(l),
      });
      a.onApprovalRequired({ toolCallId: "t", sessionId: "s", timeoutMs: 1000, toolName: "delete_note", serverSlug: "notes", tier });
      await a.idle();
      return { approved, asked, said: said.join("\n") };
    };
    const plain = await decide("approval", false);
    ok("--yes still approves an ordinary approval without asking", plain.approved === true && !plain.asked);
    const strongNoTty = await decide("strong-approval", false);
    ok("--yes does NOT approve a possibly irreversible action, and says why",
      strongNoTty.approved === false && !strongNoTty.asked && /may not be undoable/.test(strongNoTty.said), strongNoTty.said);
    const strongTty = await decide("strong-approval", true);
    ok("with a terminal, that action is put to the person instead", strongTty.asked && strongTty.approved === true);
  }

  // ── wiring: the turn hands the servers to the dispatcher ───────────────
  {
    const code = (f: string): string =>
      readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
    const turn = code("src/build/run-local-agent.ts");
    const main = code("src/cli/main.ts");
    ok("the local turn passes the hub's servers into its dispatch",
      /mcpServers = hub\.activeServers\(\)/.test(turn) && /\.\.\.\(mcpServers\.length > 0 \? \{ mcpServers \} : \{\}\)/.test(turn));
    ok("the terminal installs a hub on the local driver only",
      /const hub = ctx\.driverName === "local" \? new LocalMcpHub\(ctx\.projectDir\) : null;/.test(main));
    ok("and every command waits for its servers to stop before it ends",
      /restore: async \(\) => \{\s*await hub\?\.close\(\)/.test(main) && (main.match(/await pieces\.restore\(\)/g) ?? []).length === 2);
  }

  {
    const { narrateTool } = await import("../src/agents/tool-narration.js");
    const said = narrateTool("notes__get_note", { id: "5" }).label;
    ok("a connected service's tool is narrated as a tool ON a server, not as run-together words",
      /get note on notes/.test(said) && !/notes  get/.test(said), said);
    const turn = readFileSync("src/build/run-local-agent.ts", "utf8");
    ok("a connected server's status line is pipeline status, not the model's reasoning",
      /st\.state === "connected"\) server\?\.thinking\(sessionId, \{ text, sessionId, internal: true \}\)/.test(turn));
  }

  // ── Windows launch, and the CLI words ───────────────────────────────────
  {
    const w = hubMod.stdioLaunch("win32", "npx", ["-y", "pkg"]);
    ok("on Windows a bare npx goes through cmd.exe (npx.cmd cannot be spawned without a shell)",
      w.command === "cmd.exe" && w.args.join(" ") === "/d /s /c npx -y pkg");
    ok("an .exe is spawned as itself", hubMod.stdioLaunch("win32", "C:\\x\\node.exe", ["a"]).command === "C:\\x\\node.exe");
    ok("POSIX is untouched", hubMod.stdioLaunch("linux", "npx", ["a"]).command === "npx");
  }
  {
    ok("`lampcode mcp` parses", parseArgs(["mcp"]).command === "mcp");
    ok("`lampcode mcp approve proj` parses", parseArgs(["mcp", "approve", "proj"]).prompt === "approve proj");
    let refused = false;
    try { parseArgs(["mcp", "approve"]); } catch { refused = true; }
    let refused2 = false;
    try { parseArgs(["mcp", "trust", "everything"]); } catch { refused2 = true; }
    ok("anything else after `mcp` is refused rather than guessed at", refused && refused2);
  }
  {
    const lines = hubMod.describeServerStates([
      { name: "a", scope: "user", state: "connected", tools: 1, detail: "x" },
      { name: "b", scope: "project", state: "unapproved", reason: "r" },
    ]);
    ok("each state is one line with its name and scope", lines[0] === "✓ a (user) — 1 tool" && /^\? b \(project\) — unapproved: r$/.test(lines[1]!));
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`\nlocal-mcp: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
