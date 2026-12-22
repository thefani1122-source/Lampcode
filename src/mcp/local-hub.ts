/**
 * The terminal's MCP connections — one per configured server, opened once and
 * shared for the life of the process (P2, 2026-12-22).
 *
 * The web path connects, lists, calls and CLOSES on every single tool call,
 * which is right for a remote HTTP server and wrong here: a stdio server is a
 * process, and starting `npx -y some-server` per call costs seconds and a
 * download. So each server is connected once, the client is handed to the
 * existing discovery and call code through `ActiveMcpServer.localClient`, and
 * those callers never close it.
 *
 * Nothing about SAFETY is new here, and that is the point: the hub only
 * produces `ActiveMcpServer`s. Which tools are read-only, which need the
 * approval gate and which stay blocked is decided by the same classifier
 * (`mcp-tool-classifier.ts`) and the same gate (`executeTool`) as on the web.
 *
 * Every server ends in one of five states, and each has a sentence:
 * connected (with its tool count), failed (with the reason and the end of what
 * the server printed), unapproved (with the command that approves it),
 * refused (a config problem), shadowed (by a user server of the same name).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ActiveMcpServer } from "../server/routes/integrations.js";
import { connectMcpClient } from "./client.js";
import { secureMcpFetch } from "./secure-fetch.js";
import { loadLocalMcpConfig, serverSecretValues, type LocalMcpServer, type McpConfigProblem } from "./local-config.js";
import { isTrusted, readTrust } from "./local-trust.js";

export const LOCAL_CONNECT_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 2_000;

/** Resolves true once `pid` no longer exists, false at the deadline. */
async function gone(pid: number, withinMs: number): Promise<boolean> {
  const until = Date.now() + withinMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      // EPERM means it exists and belongs to someone else — not ours to call gone.
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}
const STDERR_KEEP = 2_000;

export type ServerState =
  | { readonly name: string; readonly scope: string; readonly state: "connected"; readonly tools: number; readonly detail: string }
  | { readonly name: string; readonly scope: string; readonly state: "failed" | "unapproved" | "refused"; readonly reason: string };

/** How a stdio server is launched. On Windows a bare `npx` is `npx.cmd`,
 *  which spawn without a shell cannot find, so the command goes through
 *  cmd.exe — the same remedy Claude Code documents. */
export function stdioLaunch(
  platform: NodeJS.Platform,
  command: string,
  args: readonly string[],
): { command: string; args: string[] } {
  if (platform === "win32" && !/\.exe$/i.test(command)) {
    return { command: "cmd.exe", args: ["/d", "/s", "/c", command, ...args] };
  }
  return { command, args: [...args] };
}

function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "::1" || /^127\./.test(h);
  } catch {
    return false;
  }
}

function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[redacted]");
  return out;
}

interface Live {
  readonly server: LocalMcpServer;
  readonly client: Client;
  readonly tools: number;
  readonly pid: number | null;
}

/** Every stdio pid any hub started — killed synchronously if Lampcode exits
 *  without closing, so a server cannot outlive the terminal that started it. */
const LIVE_PIDS = new Set<number>();
let exitHook = false;
function trackPid(pid: number | null): void {
  if (pid === null) return;
  LIVE_PIDS.add(pid);
  if (!exitHook) {
    exitHook = true;
    process.once("exit", () => {
      for (const p of LIVE_PIDS) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });
  }
}

export interface HubOptions {
  readonly home?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly connectTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
}

export class LocalMcpHub {
  private started: Promise<readonly ServerState[]> | null = null;
  private live: Live[] = [];

  constructor(
    private readonly projectDir: string,
    private readonly options: HubOptions = {},
  ) {}

  /** Connects every trusted server, once. Later calls return the same answer. */
  start(): Promise<readonly ServerState[]> {
    if (this.started === null) this.started = this.connectAll();
    return this.started;
  }

  private async connectAll(): Promise<readonly ServerState[]> {
    const config = await loadLocalMcpConfig(this.projectDir, {
      ...(this.options.home !== undefined ? { home: this.options.home } : {}),
      ...(this.options.env !== undefined ? { env: this.options.env } : {}),
    });
    const trust = await readTrust(this.options.home);
    const states: ServerState[] = config.problems.map((p: McpConfigProblem) => ({
      name: p.server ?? "(file)",
      scope: p.scope,
      state: "refused" as const,
      reason: p.reason,
    }));
    if (trust.damaged !== null && config.servers.some((s) => s.scope === "project")) {
      states.push({
        name: "(approvals)",
        scope: "user",
        state: "refused",
        reason: `~/.lampcode/mcp-trust.json could not be read (${trust.damaged}), so no project server is treated as approved`,
      });
    }
    const pending: Array<Promise<ServerState>> = [];
    for (const server of config.servers) {
      if (!isTrusted(server, this.projectDir, trust.record)) {
        states.push({
          name: server.name,
          scope: server.scope,
          state: "unapproved",
          reason:
            "it comes from this project's .mcp.json and nobody has approved this definition on this machine. " +
            `Read it, then run \`lampcode mcp approve ${server.name}\``,
        });
        continue;
      }
      pending.push(this.connectOne(server));
    }
    states.push(...(await Promise.all(pending)));
    return states;
  }

  private async connectOne(server: LocalMcpServer): Promise<ServerState> {
    const timeoutMs = this.options.connectTimeoutMs ?? LOCAL_CONNECT_TIMEOUT_MS;
    const secrets = serverSecretValues(server);
    if (server.kind === "stdio") {
      const launch = stdioLaunch(this.options.platform ?? process.platform, server.command, server.args);
      // The SDK's default environment is PATH, HOME, USER and a few more —
      // never Lampcode's own model key. Only what the definition names is added.
      const transport = new StdioClientTransport({
        command: launch.command,
        args: launch.args,
        env: { ...server.env },
        ...(server.cwd !== null ? { cwd: server.cwd } : {}),
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (c: Buffer) => {
        stderr = (stderr + c.toString()).slice(-STDERR_KEEP);
      });
      const client = new Client({ name: "lampcode-local", version: "1.0.0" });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const tools = await Promise.race([
          (async () => {
            await client.connect(transport);
            trackPid(transport.pid);
            return (await client.listTools()).tools.length;
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`it did not answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
          }),
        ]);
        this.live.push({ server, client, tools, pid: transport.pid });
        return { name: server.name, scope: server.scope, state: "connected", tools, detail: `${server.command} ${server.args.join(" ")}`.trim() };
      } catch (err) {
        await client.close().catch(() => undefined);
        if (transport.pid !== null) LIVE_PIDS.delete(transport.pid);
        const said = stderr.trim() === "" ? "" : ` It printed: ${scrub(stderr.trim().split("\n").slice(-4).join(" | "), secrets)}`;
        const msg = err instanceof Error ? err.message : String(err);
        const why = /ENOENT/.test(msg) ? `\`${server.command}\` was not found on PATH` : scrub(msg, secrets);
        return { name: server.name, scope: server.scope, state: "failed", reason: `${why}.${said}` };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    try {
      const connected = await connectMcpClient(
        {
          url: server.url,
          clientName: "lampcode-local",
          headers: { ...server.headers },
          // This machine's own localhost is the user's to reach; anything else
          // goes through the same address checks as the web product.
          fetch: isLoopbackUrl(server.url) ? fetch : secureMcpFetch,
          timeoutMs,
        },
        async (c) => (await c.listTools()).tools.length,
      );
      this.live.push({ server, client: connected.client, tools: connected.validation, pid: null });
      return { name: server.name, scope: server.scope, state: "connected", tools: connected.validation, detail: server.url };
    } catch (err) {
      const msg = scrub(err instanceof Error ? err.message : String(err), secrets);
      const auth = /\b401\b|unauthori[sz]ed|invalid_token/i.test(msg);
      return {
        name: server.name,
        scope: server.scope,
        state: "failed",
        reason: auth
          ? `the server refused the credential (${msg}). Lampcode's terminal does not run a browser sign-in for MCP yet: put a token in "headers" with \${VAR}`
          : msg,
      };
    }
  }

  /** The connected servers, in the shape the dispatcher already takes. */
  activeServers(): ActiveMcpServer[] {
    return this.live.map((l) => ({
      slug: l.server.name,
      name: l.server.name,
      url: l.server.kind === "stdio" ? `stdio://${l.server.name}` : l.server.url,
      authToken: null,
      localClient: async () => l.client,
      redact: serverSecretValues(l.server),
    }));
  }

  /**
   * Stops every server and WAITS for each process to be gone. The SDK's close
   * ends the server's stdin and returns before the process has exited, so
   * without the wait a one-shot `lampcode build` exited with its server still
   * alive (measured in the e2e run, 2026-12-22). A server that ignores the
   * closed pipe is killed at the deadline.
   */
  async close(): Promise<void> {
    const live = this.live;
    this.live = [];
    await Promise.all(
      live.map(async (l) => {
        await l.client.close().catch(() => undefined);
        if (l.pid === null) return;
        if (!(await gone(l.pid, CLOSE_GRACE_MS))) {
          try {
            process.kill(l.pid, "SIGKILL");
          } catch {
            // Gone between the check and the kill.
          }
          await gone(l.pid, 1_000);
        }
        LIVE_PIDS.delete(l.pid);
      }),
    );
  }
}

// ── the seam ──────────────────────────────────────────────────────────────
// Same shape as the other seams: only the terminal installs one, so the web
// product, which reads its connections from the database, never sees it.
let current: LocalMcpHub | null = null;
export function setLocalMcpHub(hub: LocalMcpHub | null): () => void {
  const previous = current;
  current = hub;
  return () => {
    current = previous;
  };
}
export function localMcpHub(): LocalMcpHub | null {
  return current;
}

/** One line per server, for the terminal. */
export function describeServerStates(states: readonly ServerState[]): string[] {
  return states.map((s) =>
    s.state === "connected"
      ? `✓ ${s.name} (${s.scope}) — ${s.tools} tool${s.tools === 1 ? "" : "s"}`
      : `${s.state === "unapproved" ? "?" : "✗"} ${s.name} (${s.scope}) — ${s.state}: ${s.reason}`,
  );
}
