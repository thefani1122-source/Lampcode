/**
 * What the desktop window can ask the engine about a folder beyond undo and
 * memory (2026-12-25): the conversation so far, and the MCP servers it may
 * run. Kept out of `host.ts` so it runs under `npm test` with a temp folder and
 * a temp HOME, and imports nothing that reaches a database or a network.
 *
 * Two rules decide the shape:
 *
 * - **Listing never starts a server.** `lampcode mcp` CONNECTS each one,
 *   because it answers "why does the agent not have my tools". A window
 *   listing them to offer an approve button must not run programs someone
 *   else wrote just to draw the list — least of all the unapproved ones.
 * - **An approval names what it approves.** The window sends back the
 *   fingerprint of the definition it showed, and an edited `.mcp.json`
 *   between the list and the click is REFUSED, not approved as it now reads.
 *   Same doctrine as `approved` having to be a boolean: what nobody saw,
 *   nobody decided.
 */
import type { ConversationSource } from "../server/build-store.js";
import type { HistoryTurn, McpServerRow } from "./event-protocol.js";

/** At most this many earlier turns are restored, newest kept. */
export const HISTORY_MAX_TURNS = 20;
/** And at most this much of each side of a turn. */
export const HISTORY_TURN_CHARS = 4_000;

function clip(text: string): string {
  const t = text.trim();
  if (t.length <= HISTORY_TURN_CHARS) return t;
  return `${t.slice(0, HISTORY_TURN_CHARS)}\n… ${t.length - HISTORY_TURN_CHARS} more characters not shown`;
}

/** Newest-first store rows in, oldest-first turns out. A turn with no prompt is dropped. */
export function historyTurns(sources: readonly ConversationSource[]): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  for (const s of sources.slice(0, HISTORY_MAX_TURNS)) {
    const prompt = s.prompt.trim();
    if (prompt === "") continue;
    out.push({ prompt: clip(prompt), reply: clip(s.assistant) });
  }
  return out.reverse();
}

/** The servers in this folder's and this machine's MCP files, and the lines describing them. */
export async function mcpServerList(
  projectDir: string,
  home?: string,
): Promise<{ lines: string[]; servers: McpServerRow[] }> {
  const { loadLocalMcpConfig } = await import("../mcp/local-config.js");
  const { isTrusted, readTrust, trustPath } = await import("../mcp/local-trust.js");
  const config = await loadLocalMcpConfig(projectDir, home === undefined ? {} : { home });
  const { record, damaged } = await readTrust(home);

  const servers: McpServerRow[] = config.servers.map((s) => {
    let runs = s.kind === "stdio" ? [s.command, ...s.args].join(" ") : s.url;
    for (const secret of s.secrets) if (secret.length > 0) runs = runs.split(secret).join("***");
    return {
      name: s.name,
      scope: s.scope,
      // A damaged trust record approves nothing: unknown is not yes.
      approved: s.scope === "user" || (damaged === null && isTrusted(s, projectDir, record)),
      runs,
      fingerprint: s.fingerprint,
    };
  });

  const lines: string[] = [];
  for (const f of config.files) if (f.state !== "absent") lines.push(`${f.state === "read" ? "·" : "✗"} ${f.scope}: ${f.path} (${f.state})`);
  for (const p of config.problems) lines.push(`✗ ${p.server ?? p.scope}: ${p.reason}`);
  if (damaged !== null) lines.push(`✗ ${trustPath(home)} is damaged (${damaged}); no project server is treated as approved.`);
  if (servers.length === 0 && config.problems.length === 0) {
    lines.push("No MCP servers are configured. Add one to .mcp.json (this folder) or ~/.lampcode/mcp.json (this machine).");
  }
  for (const s of servers) {
    const state = s.scope === "user" ? "this machine's, needs no approval" : s.approved ? "approved" : "NOT approved — it will not run";
    lines.push(`${s.approved ? "·" : "!"} ${s.name} (${state}): ${s.runs}`);
  }
  return { lines, servers };
}

/**
 * Approves ONE project server, exactly as the window showed it. Refused —
 * nothing written — when the name is not a project server, or when its
 * definition is no longer the one the fingerprint names.
 */
export async function approveShownServer(
  projectDir: string,
  name: string,
  fingerprint: string,
  home?: string,
): Promise<{ ok: boolean; lines: string[] }> {
  const { loadLocalMcpConfig } = await import("../mcp/local-config.js");
  const { approveServers, trustPath } = await import("../mcp/local-trust.js");
  const config = await loadLocalMcpConfig(projectDir, home === undefined ? {} : { home });
  const server = config.servers.find((s) => s.name === name);
  if (!server) return { ok: false, lines: [`"${name}" is not a server in this folder's .mcp.json any more. Nothing was approved.`] };
  if (server.scope !== "project") {
    return { ok: false, lines: [`"${name}" is in ~/.lampcode/mcp.json, which needs no approval. Nothing was changed.`] };
  }
  if (server.fingerprint !== fingerprint) {
    return {
      ok: false,
      lines: [`"${name}" in .mcp.json changed after the window listed it, so it was NOT approved. List the servers again and look at what it runs now.`],
    };
  }
  try {
    await approveServers([server], projectDir, home);
  } catch (err) {
    return { ok: false, lines: [err instanceof Error ? err.message : String(err)] };
  }
  return { ok: true, lines: [`✓ approved ${name}. Recorded in ${trustPath(home)}; a change to its definition needs approving again.`] };
}
