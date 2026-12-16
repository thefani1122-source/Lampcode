import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { logger } from "../server/logger.js";
import { safeMcpFailureCategory, sanitizeMcpError } from "./health.js";

// ── Supabase hosted MCP server ───────────────────────────────────────────────
// Official remote MCP: https://supabase.com/docs/guides/getting-started/mcp
// Auth (programmatic): a Supabase Personal Access Token (PAT) sent as
//   Authorization: Bearer <token>
// Scope to one project with ?project_ref=<ref>. We default to read-only=false
// only where we actually need to write (schema apply); reads use read_only.
const SUPABASE_MCP_URL = "https://mcp.supabase.com/mcp";
const SUPABASE_MCP_TIMEOUT_MS = 12_000;

export interface SupabaseMcpAuth {
  accessToken: string; // Supabase Personal Access Token (PAT) - NEVER logged / sent to client/LLM/sandbox
  projectRef?: string | undefined;
}

export function buildSupabaseMcpUrl(projectRef?: string, readOnly = false): URL {
  const url = new URL(SUPABASE_MCP_URL);
  if (projectRef) url.searchParams.set("project_ref", projectRef);
  if (readOnly) url.searchParams.set("read_only", "true");
  return url;
}

/** Project-scoped credential tools receive project_id through the MCP URL scope. */
export function buildSupabaseProjectCredentialArgs(): Record<string, never> {
  return {};
}

/** Migration operations inherit project scope from the MCP URL. */
export function buildSupabaseMigrationArgs(name: string, query: string): { name: string; query: string } {
  return { name, query };
}

/**
 * Opens an MCP session to the Supabase server, runs `fn`, and always closes the
 * transport afterwards. The PAT is passed only as a request header - it never
 * touches logs, the client, the model context, or the sandbox.
 */
async function withSupabaseMcp<T>(
  auth: SupabaseMcpAuth,
  readOnly: boolean,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const transport = new StreamableHTTPClientTransport(buildSupabaseMcpUrl(auth.projectRef, readOnly), {
    requestInit: {
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      signal: AbortSignal.timeout(SUPABASE_MCP_TIMEOUT_MS),
    },
  });
  const client = new Client({ name: "lampcode", version: "1.0.0" }, { capabilities: {} });
  try {
    // Cast: the SDK's Transport interface trips exactOptionalPropertyTypes; the
    // concrete StreamableHTTPClientTransport is a valid Transport at runtime.
    await client.connect(transport as Parameters<typeof client.connect>[0]);
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

/** Extracts the concatenated text content from an MCP tool result. */
function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n")
    .trim();
}

/**
 * Connects and lists the available tools. Used by the "test connection"
 * endpoint so a user can verify their PAT works against the public MCP server.
 */
export async function listSupabaseMcpTools(
  auth: SupabaseMcpAuth,
): Promise<{ name: string; description: string }[]> {
  return withSupabaseMcp(auth, true, async (client) => {
    const { tools } = await client.listTools();
    return tools.map((t) => ({ name: t.name, description: t.description ?? "" }));
  });
}

/**
 * Calls one Supabase MCP tool and returns its text/data payload. Read-side
 * helper for the supabase_query agent tool: the server enforces the scope,
 * the URL carries read_only, and the PAT only travels as a request header.
 */
export async function callSupabaseMcpTool(
  auth: SupabaseMcpAuth,
  toolName: string,
  args: Record<string, unknown> = {},
  readOnly = true,
): Promise<{ text: string; data: unknown }> {
  return withSupabaseMcp(auth, readOnly, async (client) => {
    const r = await client.callTool({ name: toolName, arguments: args });
    assertNotError(r, toolName);
    return payloadOf(r);
  });
}

/**
 * Fetches the project's public API URL + anon (publishable) key via MCP, so the
 * preview can point a generated app at the USER'S own Supabase project. The anon
 * key is public/RLS-safe; the service key and PAT never leave the backend.
 */
export async function fetchSupabaseProjectCreds(
  auth: SupabaseMcpAuth,
): Promise<{ url: string | null; anonKey: string | null; error?: string }> {
  return withSupabaseMcp(auth, true, async (client) => {
    const args = buildSupabaseProjectCredentialArgs();

    // Carried out to the caller, because the person connecting needs to read
    // what Supabase actually said. A reason that only reaches a log line is a
    // silent failure wearing a different hat - which is the bug this whole
    // function has had twice.
    let failure: string | undefined;
    let lastUrlResult: unknown = null;
    let lastKeysResult: unknown = null;

    let url: string | null = null;
    try {
      const r = await client.callTool({ name: "get_project_url", arguments: args });
      lastUrlResult = r;
      assertNotError(r, "get_project_url");
      url = extractProjectUrl(payloadOf(r));
    } catch (err) {
      failure = `get_project_url: ${sanitizeMcpError(err instanceof Error ? err.message : String(err))}`;
      logger.warn({ stage: "get_project_url", category: safeMcpFailureCategory(err) }, "[mcp] Supabase project URL lookup failed");
    }

    let anonKey: string | null = null;
    try {
      const r = await client.callTool({ name: "get_publishable_keys", arguments: args });
      lastKeysResult = r;
      assertNotError(r, "get_publishable_keys");
      anonKey = extractAnonKey(payloadOf(r));
    } catch (err) {
      failure ??= `get_publishable_keys: ${sanitizeMcpError(err instanceof Error ? err.message : String(err))}`;
      logger.warn({ stage: "get_publishable_keys", category: safeMcpFailureCategory(err) }, "[mcp] Supabase key lookup failed");
    }

    if (!url || !anonKey) {
      // The SHAPE, never the values - and enough of it that a third failure
      // does not cost another guess. Two deployments were spent asking "is it
      // in content, or in structuredContent?" when the result itself could
      // have said so the first time. Key names and types only: a Supabase PAT
      // and an anon key must never reach a log line.
      logger.warn(
        {
          hasUrl: Boolean(url),
          hasAnonKey: Boolean(anonKey),
          urlShape: describeShape(lastUrlResult),
          keysShape: describeShape(lastKeysResult),
        },
        "[mcp] project creds incomplete",
      );
    }
    return { url, anonKey, ...(failure ? { error: failure } : {}) };
  });
}

/**
 * The payload of an MCP tool result, from wherever this server put it.
 *
 * MEASURED 2026-10-18. Connecting a Supabase project failed with "the project
 * returned no URL or anon key" while BOTH tool calls succeeded and nothing was
 * logged - because the extractor read only `content[].text`, and the server
 * answers these two tools in `structuredContent`. A tool that returns nothing
 * and a tool that returns somewhere else look identical from one field.
 *
 * So both are read, and the caller gets the parsed object AND the raw text: a
 * server that returns a bare string and one that returns JSON both work, and a
 * third shape later degrades to the regex rather than to silence.
 */
function payloadOf(result: unknown): { text: string; data: unknown } {
  const r = result as {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: unknown;
  };
  const text = textOf({ content: r.content ?? [] });
  let data: unknown = r.structuredContent ?? null;
  if (data === null && text) {
    try {
      data = JSON.parse(text);
    } catch {
      /* a plain string is a valid answer too */
    }
  }
  // The whole result, serialised. Read `raw` for why this is here.
  let raw = "";
  try {
    raw = JSON.stringify(result) ?? "";
  } catch {
    /* circular or otherwise unserialisable - the fields above still apply */
  }
  return { text: text || raw, data };
}

/**
 * Everything above is the tidy path: named fields, in the places a server is
 * expected to put them. `payloadOf` falls back to the ENTIRE serialised result
 * as its text, and that is deliberate.
 *
 * MEASURED 2026-10-18, twice. First `content[].text` was read and the answer
 * was not there. Then `structuredContent` was added - and the answer was not
 * there either: four more attempts, `hasUrl=false hasAnonKey=false`, and still
 * not one error, because the calls kept succeeding. Two guesses at a schema,
 * two deployments, two rounds of the owner retrying by hand.
 *
 * So the third attempt stops guessing where. The three values this function
 * needs have shapes nothing else has - `https://<ref>.supabase.co`, a JWT
 * beginning `eyJ`, and `sb_publishable_.` - and a value that distinctive can
 * be found by what it IS rather than by where it sits. Knowing the schema is
 * nicer; working whatever the schema turns out to be is worth more here, and
 * the structured path is still tried first so a well-formed answer is read
 * properly rather than scraped.
 */


/**
 * A result's structure, with every value removed.
 *
 * A Supabase PAT and an anon key must never reach a log line, and "log the
 * response so we can see it" is how they do. This prints key names, types and
 * array lengths - enough to find where an answer lives, and nothing that is
 * worth stealing.
 */
/**
 * Turn a tool result that FAILED into a thrown error.
 *
 * MEASURED 2026-10-18, after two wrong guesses. `client.callTool()` rejects
 * only on protocol failures. A tool that ran and failed comes back as an
 * ordinary resolved result with `isError: true` and the reason in its text -
 * so every `try/catch` here caught nothing, every warning stayed silent, and
 * two deployments were spent asking whether the answer lived in
 * `content[].text` or in `structuredContent`. There was no answer to find. The
 * shape log is what finally said so: `isError:boolean`, and both calls
 * returning the identical 219-character text.
 *
 * The message is a server-side error string, not a credential, so it IS
 * logged - that is the whole point. Without it this is a silent failure with a
 * different name.
 */
export function assertNotError(result: unknown, toolName: string): void {
  const r = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  if (r?.isError !== true) return;
  const reason = sanitizeMcpError(textOf({ content: r.content ?? [] })) || "(no message)";
  throw new Error(`${toolName} failed: ${reason}`);
}

function describeShape(v: unknown, depth = 0): string {
  if (v === null || v === undefined) return String(v);
  if (Array.isArray(v)) {
    return depth >= 3 ? `array(${v.length})` : `[${v.length}: ${describeShape(v[0], depth + 1)}]`;
  }
  if (typeof v === "object") {
    if (depth >= 3) return "object";
    const keys = Object.keys(v as object).slice(0, 12);
    return `{${keys.map((k) => `${k}:${describeShape((v as Record<string, unknown>)[k], depth + 1)}`).join(",")}}`;
  }
  return typeof v === "string" ? `string(${v.length})` : typeof v;
}

function extractProjectUrl({ text, data }: { text: string; data: unknown }): string | null {
  if (data && typeof data === "object") {
    const u = (data as Record<string, unknown>)["url"] ?? (data as Record<string, unknown>)["project_url"];
    if (typeof u === "string" && u.startsWith("http")) return u;
  }
  // A bare URL, or one embedded in prose.
  const m = text.match(/https:\/\/[a-z0-9-]+\.supabase\.co/i);
  return m ? m[0] : null;
}

/**
 * The key a generated app should initialise its Supabase client with.
 *
 * The server answers `get_publishable_keys` with a LIST - measured shape:
 * `{ keys: [ { api_key, name, type, disabled, id }, . ] }`, carrying both the
 * legacy JWT anon key and a modern `sb_publishable_.` one.
 *
 * The legacy anon key is preferred, and that is a decision rather than
 * nostalgia: everything the prompt teaches about `auth.uid()` and the JWT the
 * backend forwards is built on it, and it is what a model has seen a million
 * times. The publishable key is the fallback, so a project that has retired the
 * legacy key still connects.
 *
 * Disabled keys are skipped. Handing out a key that will be refused is the same
 * class of bug as this whole function had: a confident answer that does not work.
 */
export function extractAnonKey({ text, data }: { text: string; data: unknown }): string | null {
  const rows: Array<Record<string, unknown>> = [];
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    const list = Array.isArray(d["keys"]) ? (d["keys"] as unknown[]) : Array.isArray(data) ? (data as unknown[]) : [];
    for (const k of list) if (k && typeof k === "object") rows.push(k as Record<string, unknown>);

    // Single-object shapes, kept from the previous implementation.
    const direct = d["anon_key"] ?? d["anonKey"] ?? d["publishable_key"] ?? d["key"];
    if (typeof direct === "string" && direct.length > 0) return direct;
  }

  const usable = rows.filter((k) => k["disabled"] !== true && typeof k["api_key"] === "string");
  const legacy = usable.find((k) => String(k["api_key"]).startsWith("eyJ"));
  if (legacy) return String(legacy["api_key"]);
  const publishable = usable.find((k) => String(k["api_key"]).startsWith("sb_publishable_"));
  if (publishable) return String(publishable["api_key"]);
  if (usable[0]) return String(usable[0]["api_key"]);

  // Last resort: the key sitting in prose, which is how this used to work.
  const jwt = text.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
  if (jwt) return jwt[0];
  const pub = text.match(/sb_publishable_[A-Za-z0-9_-]+/);
  return pub ? pub[0] : null;
}

/**
 * Runs the generated schema SQL against the user's project as a named migration.
 * This is how "add login / a tasks table" actually provisions the user's DB.
 */
/**
 * What a project lookup found. Four states, not a nullable string, because
 * "the token cannot list projects", "this account has no project" and "this
 * account has several and nobody has said which" need different sentences in
 * front of a person — and an absence that cannot say why it is there is the
 * discard disease this codebase keeps paying for (bite 25).
 */
export type SupabaseProjectRefResolution =
  | { kind: "resolved"; projectRef: string; name: string | null }
  | { kind: "ambiguous"; projects: { ref: string; name: string }[] }
  | { kind: "none" }
  /**
   * `category` is kept BESIDE the prose because the prose cannot be branched on.
   * `safeMcpFailureCategory` already distinguishes `http_401` from a timeout or
   * a transport error, and folding that into one sentence is what made an
   * expired token indistinguishable from a network blip — see
   * `supabaseCredentialExpired` below.
   */
  | { kind: "unavailable"; reason: string; category: string };

/**
 * The projects in a `list_projects` answer.
 *
 * Pure, and exported, so its cases run without a network: the shape of this
 * answer is exactly the thing that cost two deployments in
 * `fetchSupabaseProjectCreds` ("is it in content, or in structuredContent?").
 * Tolerant about the envelope (a bare array, `{ projects: [...] }`, or
 * `{ data: [...] }`) and about the ref's key (`id`, `ref`, `project_ref`),
 * because the remote server is not ours and has changed before. A project
 * missing a usable ref is DROPPED rather than guessed at.
 */
export function extractProjectList({ text, data }: { text: string; data: unknown }): { ref: string; name: string }[] {
  const candidates: unknown[] = [];
  const push = (v: unknown): void => {
    if (Array.isArray(v)) candidates.push(...v);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      for (const key of ["projects", "data", "result", "items"]) {
        if (Array.isArray(o[key])) candidates.push(...(o[key] as unknown[]));
      }
    }
  };
  push(data);
  if (candidates.length === 0 && text) {
    try { push(JSON.parse(text)); } catch { /* a plain string is not a project list */ }
  }

  const out: { ref: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const entry of candidates) {
    if (!entry || typeof entry !== "object") continue;
    const o = entry as Record<string, unknown>;
    let ref = "";
    for (const key of ["id", "ref", "project_ref", "projectRef"]) {
      const v = o[key];
      // A Supabase project ref is a 20-character lowercase identifier. Checked
      // rather than trusted, because `id` on some shapes is a numeric row id
      // and sending that as project_ref would fail in a way that reads like a
      // permission problem.
      if (typeof v === "string" && /^[a-z]{20}$/.test(v.trim())) { ref = v.trim(); break; }
    }
    if (!ref) continue;
    if (seen.has(ref)) continue;
    seen.add(ref);
    const name = typeof o["name"] === "string" && o["name"].trim() ? o["name"].trim() : ref;
    out.push({ ref, name });
  }
  return out;
}

/**
 * Ask the token which projects it can see, so a connection made through a door
 * that never recorded one can still be scoped.
 *
 * This is the other half of bite 33. The guard in `applySupabaseSchema` tells
 * the user to reconnect and choose a project — and on 2026-12-10 the owner did
 * reconnect, twice, and the row still came back with `meta` of exactly
 * `{url, auth}` and no ref, because five of the six insert sites take a
 * generic provider slug and none of them asks Supabase anything. A remedy the
 * product cannot carry out is not a remedy. The unscoped session CAN list
 * projects, so the ref is discoverable — and when there is exactly one, there
 * is nothing to ask anybody.
 *
 * Several projects are NOT guessed between. Picking one would silently point
 * somebody's app at the wrong database, which is worse than saying so.
 */
export async function resolveSupabaseProjectRef(
  auth: SupabaseMcpAuth,
): Promise<SupabaseProjectRefResolution> {
  if (auth.projectRef) return { kind: "resolved", projectRef: auth.projectRef, name: null };
  try {
    // Deliberately unscoped: a project_ref is what we are trying to find, and
    // read-only, because listing is a read.
    return await withSupabaseMcp({ accessToken: auth.accessToken }, true, async (client) => {
      const r = await client.callTool({ name: "list_projects", arguments: {} });
      assertNotError(r, "list_projects");
      const projects = extractProjectList(payloadOf(r));
      if (projects.length === 1) {
        const only = projects[0]!;
        return { kind: "resolved", projectRef: only.ref, name: only.name };
      }
      if (projects.length > 1) return { kind: "ambiguous", projects };
      return { kind: "none" };
    });
  } catch (err) {
    const category = safeMcpFailureCategory(err);
    logger.warn({ stage: "list_projects", category }, "[mcp] Supabase project list failed");
    return {
      kind: "unavailable",
      category,
      reason: `${category}: ${sanitizeMcpError(err instanceof Error ? err.message : String(err))}`,
    };
  }
}

/**
 * Whether the connection failed because the CREDENTIAL is no longer good,
 * rather than because something was slow or unreachable.
 *
 * MEASURED 2026-12-15, build 320fe9cc: `[mcp] Supabase project list failed
 * stage=list_projects category=http_401`, twice, nine seconds into the build,
 * with `{"message":"Invalid access token"}` from the remote server. The owner
 * had reconnected Supabase before this build — the token had simply expired,
 * and nothing in this product refreshes it or notices that it is dead.
 *
 * It matters because the remedy differs. Every other `unavailable` cause is
 * answered by "reconnect and choose a project"; this one is answered by
 * reconnecting ALONE, and telling somebody who has already chosen a project to
 * choose it again sends them round a loop that cannot fix anything. 403 counts
 * too: a revoked or scope-reduced token is the same situation from here.
 */
export function supabaseCredentialExpired(resolution: SupabaseProjectRefResolution): boolean {
  return resolution.kind === "unavailable"
    && (resolution.category === "http_401" || resolution.category === "http_403");
}

/**
 * The sentence a person gets when no project could be settled on.
 *
 * One function so the build receipt, the preview log and any later door say
 * the same thing, and so each state says what to DO rather than that something
 * went wrong.
 */
export function projectRefProblem(resolution: SupabaseProjectRefResolution): string | null {
  switch (resolution.kind) {
    case "resolved":
      return null;
    case "ambiguous":
      return (
        "Your Supabase account has more than one project and this connection does not say which one to use, " +
        `so nothing was applied to any of them. Projects found: ${resolution.projects.map((p) => p.name).join(", ")}. ` +
        "Reconnect Supabase from Integrations and choose the project your apps should use."
      );
    case "none":
      return (
        "The Supabase connection works, but the account has no project to use yet. " +
        "Create a project in Supabase, then reconnect it from Integrations."
      );
    case "unavailable":
      if (supabaseCredentialExpired(resolution)) {
        return (
          "Your Supabase authorisation has expired, so nothing was applied. This is not about which " +
          "project is selected — reconnecting is the only thing that fixes it. Open Integrations, " +
          "disconnect Supabase and connect it again."
        );
      }
      return (
        "Supabase is connected but could not be asked which project to use, so nothing was applied. " +
        `The reason it gave: ${resolution.reason}. Reconnect Supabase from Integrations and choose a project.`
      );
  }
}

export async function applySupabaseSchema(
  auth: SupabaseMcpAuth,
  name: string,
  sql: string,
): Promise<{ ok: boolean; error: string | null }> {
  if (!sql.trim()) return { ok: true, error: null };

  // Refuse before the call, and say which thing is missing.
  //
  // `apply_migration` takes `project_id` from the MCP session's SCOPE, which
  // `buildSupabaseMcpUrl` sets as `project_ref` and only when we hold one.
  // Without it the remote server is unscoped, asks for `project_id` in the
  // arguments, and answers with a raw ZodError — which reached the user as
  // `{"error":{"name":"ZodError", … "path":["project_id"] …}}` on their build
  // receipt, under the heading "the reason it gave". That is not a reason
  // anyone can act on, and nothing about it says the remedy is to pick a
  // project.
  //
  // `connectSupabaseMcp` already refuses a connection with no project, for
  // this reason, recorded there since 2026-10-18. But `user_mcp_connections`
  // has SIX insert sites and the other five take a generic provider slug, so
  // a Supabase connection made through the OAuth door carries no projectRef
  // and sails past that guard. Bite 23: guard every caller, not the obvious
  // one. The guard belongs here, at the single point of use, where no new
  // door can route around it.
  if (!auth.projectRef) {
    return {
      ok: false,
      error:
        "No Supabase project is selected for this connection, so the migration was not run and no tables were created. " +
        "The access token is fine — what is missing is the project it should apply to. " +
        "Reconnect Supabase from Integrations and choose the project your apps should use.",
    };
  }

  try {
    return await withSupabaseMcp(auth, false, async (client) => {
      const r = await client.callTool({
        name: "apply_migration",
        arguments: buildSupabaseMigrationArgs(name, sql),
      });
      const res = r as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      if (res.isError) return { ok: false, error: sanitizeMcpError(textOf(res)) || "Supabase MCP returned an error during apply_migration" };
      return { ok: true, error: null };
    });
  } catch (err) {
    const category = safeMcpFailureCategory(err);
    logger.warn({ stage: "apply_migration", category }, "[mcp] Supabase migration failed");
    return { ok: false, error: `Supabase MCP failed during apply_migration (${category}): ${sanitizeMcpError(err instanceof Error ? err.message : String(err))}` };
  }
}

