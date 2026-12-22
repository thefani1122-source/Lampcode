/**
 * MCP servers on the user's own machine — what is configured, and whether it
 * may run (P2, 2026-12-22).
 *
 * The web product's connections live in Postgres (`user_mcp_connections`) and
 * reach remote servers over HTTP with OAuth tokens that the server refreshes —
 * and that EXPIRE when nobody is there to refresh them. On the terminal there
 * is no database and no account, so servers come from files, the way Claude
 * Code reads them, in the SAME format so a user's existing file works:
 *
 *   <project>/.mcp.json          project scope — usually committed with the repo
 *   ~/.lampcode/mcp.json         user scope — this machine's own
 *
 *   { "mcpServers": {
 *       "files":  { "command": "npx", "args": ["-y", "@scope/server"], "env": { "TOKEN": "${MY_TOKEN}" } },
 *       "remote": { "type": "http", "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${API_KEY}" } } } }
 *
 * Four rules, each one a way this goes wrong:
 *
 *  - **A project file is code someone else wrote.** A stdio server is a
 *    command, so `.mcp.json` in a cloned repository is a program that would
 *    run the moment Lampcode starts. A project server therefore runs only once
 *    THIS person has approved THAT exact definition (`lampcode mcp approve`);
 *    a changed definition needs approving again. `--yes` does not reach it:
 *    that flag answers the model's commands, and nobody asked the model.
 *  - **Secrets are referenced, not written.** `${VAR}` and `${VAR:-default}`
 *    expand from the environment Lampcode was started in. A variable that is
 *    absent and has no default makes the server REFUSED with the variable's
 *    name — never an empty string, which yields a credential that is present
 *    and does not authenticate (bite 36).
 *  - **Nothing is dropped silently.** A malformed entry, a bad name, an
 *    unexpandable variable, an unapproved server, a project server shadowed by
 *    a user one: each is a `problem` with a sentence, reported where the
 *    person can see it (bite 25).
 *  - **Credentials leave only over TLS.** A remote URL must be https unless it
 *    is this machine's loopback.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type McpScope = "project" | "user";

export type LocalMcpServer =
  | {
      readonly kind: "stdio";
      readonly name: string;
      readonly scope: McpScope;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
      readonly cwd: string | null;
      /** The values to scrub from what it returns — see `isSecretEntry`. */
      readonly secrets: readonly string[];
      /** Of the definition as WRITTEN, before expansion — so a secret's value
       *  never enters it, and rotating a secret needs no re-approval. */
      readonly fingerprint: string;
    }
  | {
      readonly kind: "http" | "sse";
      readonly name: string;
      readonly scope: McpScope;
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly secrets: readonly string[];
      readonly fingerprint: string;
    };

export interface McpConfigProblem {
  readonly server: string | null;
  readonly scope: McpScope;
  readonly reason: string;
}

export interface LocalMcpConfig {
  readonly servers: readonly LocalMcpServer[];
  readonly problems: readonly McpConfigProblem[];
  /** The files that were read, and which were absent. */
  readonly files: ReadonlyArray<{ readonly scope: McpScope; readonly path: string; readonly state: "read" | "absent" | "damaged" }>;
}

/** The name becomes the `<name>__<tool>` prefix the model calls, so it must
 *  not contain the separator and must be short enough to leave room. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export function projectMcpPath(projectDir: string): string {
  return join(projectDir, ".mcp.json");
}
export function userMcpPath(home: string = homedir()): string {
  return join(home, ".lampcode", "mcp.json");
}

/** `${VAR}` and `${VAR:-default}`. Returns the missing names rather than
 *  substituting nothing for them. */
export function expandVars(
  text: string,
  env: Readonly<Record<string, string | undefined>>,
): { value: string; missing: string[] } {
  const missing: string[] = [];
  const value = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback: string | undefined) => {
    const v = env[name];
    if (v !== undefined && v.trim() !== "") return v;
    if (fallback !== undefined) return fallback;
    missing.push(name);
    return "";
  });
  return { value, missing };
}

function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function stringRecord(v: unknown): Record<string, string> | null {
  if (v === undefined) return {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val !== "string") return null;
    out[k] = val;
  }
  return out;
}

function fingerprintOf(raw: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
        : v;
  return createHash("sha256").update(JSON.stringify(canonical(raw))).digest("hex").slice(0, 32);
}

/**
 * Parses one file's text. Pure: every input is an argument, so each rule is
 * tested without a disk.
 */
export function parseMcpFile(
  text: string,
  scope: McpScope,
  env: Readonly<Record<string, string | undefined>>,
  projectDir: string,
): { servers: LocalMcpServer[]; problems: McpConfigProblem[] } {
  const servers: LocalMcpServer[] = [];
  const problems: McpConfigProblem[] = [];
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    problems.push({ server: null, scope, reason: `the file is not valid JSON (${err instanceof Error ? err.message : String(err)}), so none of its servers were read` });
    return { servers, problems };
  }
  const table = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as Record<string, unknown>)["mcpServers"] : undefined;
  if (table === undefined) {
    problems.push({ server: null, scope, reason: 'the file has no "mcpServers" object, so it configures nothing' });
    return { servers, problems };
  }
  if (!table || typeof table !== "object" || Array.isArray(table)) {
    problems.push({ server: null, scope, reason: '"mcpServers" is not an object' });
    return { servers, problems };
  }

  for (const [name, raw] of Object.entries(table as Record<string, unknown>)) {
    const refuse = (reason: string): void => {
      problems.push({ server: name, scope, reason });
    };
    if (!NAME.test(name) || name.includes("__")) {
      refuse("its name must be 1–40 letters, digits, - or _, start with a letter or digit, and not contain __ (it becomes the prefix of every tool the model calls)");
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      refuse("its definition is not an object");
      continue;
    }
    if ((raw as Record<string, unknown>)["disabled"] === true) continue;
    const r = raw as Record<string, unknown>;
    const fingerprint = fingerprintOf(r);
    const missing = new Set<string>();
    const x = (s: string): string => {
      const e = expandVars(s, env);
      for (const m of e.missing) missing.add(m);
      return e.value;
    };
    const declared = typeof r["type"] === "string" ? r["type"] : undefined;

    if (typeof r["command"] === "string" && (declared === undefined || declared === "stdio")) {
      const args = r["args"] ?? [];
      if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
        refuse('"args" must be a list of strings');
        continue;
      }
      const envRaw = stringRecord(r["env"]);
      if (envRaw === null) {
        refuse('"env" must map names to strings');
        continue;
      }
      const command = x(r["command"]).trim();
      const expandedArgs = (args as string[]).map(x);
      const expandedEnv = Object.fromEntries(Object.entries(envRaw).map(([k, v]) => [k, x(v)]));
      const cwd = typeof r["cwd"] === "string" ? x(r["cwd"]) : null;
      if (missing.size > 0) {
        refuse(`it needs ${[...missing].map((m) => `$${m}`).join(", ")}, which ${missing.size === 1 ? "is" : "are"} not set in the environment Lampcode was started from`);
        continue;
      }
      if (command === "") {
        refuse('"command" is empty');
        continue;
      }
      const secrets = Object.entries(envRaw).filter(([k, v]) => isSecretEntry(k, v)).map(([k]) => expandedEnv[k]!);
      servers.push({ kind: "stdio", name, scope, command, args: expandedArgs, env: expandedEnv, cwd: cwd ?? projectDir, secrets, fingerprint });
      continue;
    }

    if (typeof r["url"] === "string" && (declared === undefined || declared === "http" || declared === "sse" || declared === "streamable-http")) {
      const headersRaw = stringRecord(r["headers"]);
      if (headersRaw === null) {
        refuse('"headers" must map names to strings');
        continue;
      }
      const url = x(r["url"]);
      const headers = Object.fromEntries(Object.entries(headersRaw).map(([k, v]) => [k, x(v)]));
      if (missing.size > 0) {
        refuse(`it needs ${[...missing].map((m) => `$${m}`).join(", ")}, which ${missing.size === 1 ? "is" : "are"} not set in the environment Lampcode was started from`);
        continue;
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        refuse(`its url is not a URL`);
        continue;
      }
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback(parsed.hostname))) {
        refuse("its url must be https (plain http is accepted only for this machine's own localhost), because headers can carry a credential");
        continue;
      }
      const secrets = [
        ...Object.entries(headersRaw).filter(([k, v]) => isSecretEntry(k, v)).map(([k]) => headers[k]!),
        ...[...parsed.searchParams.values()],
      ];
      servers.push({ kind: declared === "sse" ? "sse" : "http", name, scope, url, headers, secrets, fingerprint });
      continue;
    }

    refuse(
      declared !== undefined && !["stdio", "http", "sse", "streamable-http"].includes(declared)
        ? `its type "${declared}" is not one Lampcode runs (stdio, http or sse)`
        : 'it has neither a "command" (a program to run) nor a "url" (a server to reach)',
    );
  }
  return { servers, problems };
}

/** Reads both files and merges them. A user-scope server wins a name clash:
 *  it is the one this person wrote, and the clash is reported. */
export async function loadLocalMcpConfig(
  projectDir: string,
  options: { readonly home?: string; readonly env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<LocalMcpConfig> {
  const env = options.env ?? process.env;
  const files: Array<{ scope: McpScope; path: string; state: "read" | "absent" | "damaged" }> = [];
  const problems: McpConfigProblem[] = [];
  const byScope: Record<McpScope, LocalMcpServer[]> = { project: [], user: [] };
  for (const [scope, path] of [
    ["user", userMcpPath(options.home)],
    ["project", projectMcpPath(projectDir)],
  ] as const) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      files.push({ scope, path, state: code === "ENOENT" ? "absent" : "damaged" });
      if (code !== "ENOENT") problems.push({ server: null, scope, reason: `${path} exists but could not be read (${code ?? "error"})` });
      continue;
    }
    const parsed = parseMcpFile(text, scope, env, projectDir);
    files.push({ scope, path, state: parsed.problems.some((p) => p.server === null) && parsed.servers.length === 0 ? "damaged" : "read" });
    byScope[scope].push(...parsed.servers);
    problems.push(...parsed.problems.map((p) => ({ ...p, reason: p.server === null ? `${path}: ${p.reason}` : p.reason })));
  }
  const userNames = new Set(byScope.user.map((s) => s.name));
  const servers = [...byScope.user];
  for (const s of byScope.project) {
    if (userNames.has(s.name)) {
      problems.push({ server: s.name, scope: "project", reason: `a server of the same name in ${userMcpPath(options.home)} is used instead` });
    } else {
      servers.push(s);
    }
  }
  return { servers, problems, files };
}

/**
 * Whether an env or header entry holds a credential. Two signs, either one
 * enough: its value was written as a `${VAR}` reference — which is how this
 * format asks for a secret to be kept out of the file — or its NAME says so.
 * Not every value: scrubbing a log path or an error message from a server's
 * output hides the very thing that says why it failed (measured, 2026-12-22:
 * "refusing to start (no database)" came out as "refusing to start ([redacted])").
 */
export function isSecretEntry(name: string, rawValue: string): boolean {
  return /\$\{[A-Za-z_]/.test(rawValue) || /key|token|secret|passw|auth|credential|cookie|session|bearer/i.test(name);
}

/** The values to scrub from anything this server returns. Short values are
 *  left alone: scrubbing "1" would garble every number in the output. */
export function serverSecretValues(s: LocalMcpServer): string[] {
  return s.secrets.filter((v) => v.length >= 6);
}
