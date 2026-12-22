/**
 * Which project-scope MCP servers this person has approved — P2, 2026-12-22.
 *
 * A project's `.mcp.json` can name any program, and it arrives with a cloned
 * repository. So a project server runs only after THIS person approved THAT
 * definition in THAT folder: the record is keyed by the folder and the server
 * name and holds the definition's fingerprint (local-config.ts), so an edit to
 * the file — a different command, an added argument — is a definition nobody
 * approved. User-scope servers need no approval: the person wrote that file.
 *
 * The record lives in `~/.lampcode/mcp-trust.json`, OUTSIDE the project, so a
 * repository cannot ship its own approval. Written atomically; a file that
 * cannot be parsed approves nothing and is reported, never overwritten.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { LocalMcpServer } from "./local-config.js";

type TrustRecord = Record<string, Record<string, string>>;

export function trustPath(home: string = homedir()): string {
  return join(home, ".lampcode", "mcp-trust.json");
}

export async function readTrust(home?: string): Promise<{ record: TrustRecord; damaged: string | null }> {
  try {
    const parsed = JSON.parse(await readFile(trustPath(home), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { record: {}, damaged: "it is not a JSON object" };
    }
    return { record: parsed as TrustRecord, damaged: null };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { record: {}, damaged: null };
    return { record: {}, damaged: err instanceof Error ? err.message : String(err) };
  }
}

/** True only for a user-scope server, or a project one approved exactly as written. */
export function isTrusted(server: LocalMcpServer, projectDir: string, record: TrustRecord): boolean {
  if (server.scope === "user") return true;
  return record[resolve(projectDir)]?.[server.name] === server.fingerprint;
}

let seq = 0;
/** Approves the given project servers as they are written now. */
export async function approveServers(
  servers: readonly LocalMcpServer[],
  projectDir: string,
  home?: string,
): Promise<void> {
  const { record, damaged } = await readTrust(home);
  if (damaged !== null) {
    throw new Error(`${trustPath(home)} is damaged (${damaged}); nothing was approved and the file was not overwritten. Fix or delete it first.`);
  }
  const key = resolve(projectDir);
  const entry = { ...(record[key] ?? {}) };
  for (const s of servers) if (s.scope === "project") entry[s.name] = s.fingerprint;
  record[key] = entry;
  const path = trustPath(home);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.${seq++}.tmp`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}
