import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { eq, and, gt, inArray } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { db } from "../../db/client.js";
import { mcpOAuthTransactions, userIntegrations, userMcpConnections } from "../../db/schema.js";
import { requireAuth } from "../../auth/middleware.js";
import { AppError } from "../middleware/error-handler.js";
import { encrypt, decrypt } from "../env-crypto.js";
import { logger } from "../logger.js";
import { listSupabaseMcpTools, fetchSupabaseProjectCreds, resolveSupabaseProjectRef, projectRefProblem, supabaseCredentialExpired } from "../../mcp/supabase-mcp.js";
import { getProvider } from "../../mcp/providers/index.js";
import { getMcpProvider, resolveServerUrl } from "../../mcp/registry.js";
import { resolveCustomMcpAuth, resolveMcpAuth, safeRemoteUrl } from "../../mcp/connection.js";
import { secureMcpFetch } from "../../mcp/secure-fetch.js";
import { createMcpOAuthProvider, hashOAuthState, type McpOAuthSession, type StaticOAuthClient } from "../../mcp/oauth-client.js";
import { checkMcpServer, safeMcpFailureCategory } from "../../mcp/health.js";
import { classifyMcpServers } from "../../agents/mcp-tool-classifier.js";
import { config } from "../config.js";

export const integrationsRouter = new Hono();
integrationsRouter.use("/*", requireAuth);

// This narrowly scoped callback is authenticated by its one-use, expiring
// OAuth state rather than a browser session. It is mounted before the private
// integrations router in index.ts.
export const mcpOAuthCallbackRouter = new Hono();
const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;

/**
 * SEP-991 Client ID Metadata Document, served publicly: CIMD authorization
 * servers (Vercel) fetch this URL and read the client metadata from it. The
 * URL configured in MCP_CLIENT_METADATA_URL must be this exact endpoint.
 */
mcpOAuthCallbackRouter.get("/mcp/oauth/client-metadata.json", (c) => {
  const clientIdUrl = config.MCP_CLIENT_METADATA_URL;
  if (!clientIdUrl) return c.json({ error: "MCP_CLIENT_METADATA_URL is not configured" }, 404);
  return c.json({
    client_id: clientIdUrl,
    client_name: "Lampcode",
    redirect_uris: [oauthCallbackUrl()],
    response_types: ["code"],
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "none",
    client_uri: config.FRONTEND_URL ?? undefined,
  });
});

function encryptOAuthSession(session: McpOAuthSession) {
  return encrypt(JSON.stringify(session));
}

function decryptOAuthSession(row: { encryptedData: string; encryptedDataIv: string; encryptedDataTag: string }): McpOAuthSession {
  return JSON.parse(decrypt({ encrypted: row.encryptedData, iv: row.encryptedDataIv, tag: row.encryptedDataTag })) as McpOAuthSession;
}

function oauthCallbackUrl(): string {
  const value = config.MCP_OAUTH_REDIRECT_URL;
  if (!value) throw new AppError(503, "MCP OAuth callback is not configured", "OAUTH_UNAVAILABLE");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.pathname !== "/api/integrations/mcp/oauth/callback") {
    throw new AppError(503, "MCP OAuth callback URL must be the configured HTTPS callback endpoint", "OAUTH_UNAVAILABLE");
  }
  return url.toString();
}

/**
 * GitHub's MCP server authorizes with OAuth but offers no dynamic client
 * registration, so the flow needs a pre-registered GitHub OAuth App whose
 * client id and secret live in env. Every other OAuth provider in the
 * registry registers itself dynamically and needs nothing here.
 */
function staticMcpOAuthClient(slug: string): StaticOAuthClient | undefined {
  if (slug !== "github") return undefined;
  const clientId = config.GITHUB_MCP_CLIENT_ID;
  const clientSecret = config.GITHUB_MCP_CLIENT_SECRET;
  if (!clientId || !clientSecret) return undefined;
  return { clientId, clientSecret, tokenEndpointAuthMethod: "client_secret_post" };
}

/**
 * SEP-991 Client ID Metadata Document: servers such as Vercel advertise
 * `client_id_metadata_document_supported` and use an HTTPS URL we host as the
 * OAuth client_id instead of dynamic registration. The document is served
 * publicly at /mcp/oauth/client-metadata.json below.
 */
function cimdClientMetadataUrl(slug: string): string | undefined {
  // Vercel and MongoDB advertise client_id_metadata_document_supported and
  // offer no dynamic registration, so the hosted metadata document is the
  // OAuth client_id for both.
  if (slug !== "vercel" && slug !== "mongodb") return undefined;
  return config.MCP_CLIENT_METADATA_URL;
}

// ── Schemas ───────────────────────────────────────────────────────────────────

const connectSupabaseSchema = z.object({
  supabaseUrl: z.string().url("Must be a valid URL, e.g. https://xxx.supabase.co"),
  serviceRoleKey: z.string().min(20, "Service role key looks too short"),
});

const connectSupabaseMcpSchema = z.object({
  // Supabase Personal Access Token from https://supabase.com/dashboard/account/tokens
  accessToken: z.string().min(20, "Access token looks too short"),
  projectRef: z.string().min(10, "project ref looks too short").optional(),
});

// ── Helpers ───────────────────────────────────────────────────────────────────

async function testSupabaseConnection(
  supabaseUrl: string,
  serviceRoleKey: string,
): Promise<{ ok: boolean; projectRef: string | null; error: string | null }> {
  const url = supabaseUrl.replace(/\/$/, "");
  const projectRef = url.match(/https:\/\/([^.]+)\.supabase\.co/)?.[1] ?? null;

  try {
    // Verify credentials by calling the Supabase REST API health endpoint
    const res = await fetch(`${url}/rest/v1/`, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      signal: AbortSignal.timeout(8_000),
    });

    if (res.ok || res.status === 200) {
      return { ok: true, projectRef, error: null };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, projectRef, error: "Invalid service role key" };
    }
    return { ok: false, projectRef, error: `Supabase responded with HTTP ${res.status}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, projectRef, error: `Connection failed: ${msg}` };
  }
}

// ── GET /api/integrations ─────────────────────────────────────────────────────

integrationsRouter.get("/", async (c) => {
  const { id: userId } = c.get("authUser");

  const rows = await db
    .select({
      id: userIntegrations.id,
      provider: userIntegrations.provider,
      status: userIntegrations.status,
      lastTestedAt: userIntegrations.lastTestedAt,
      lastError: userIntegrations.lastError,
      createdAt: userIntegrations.createdAt,
      // expose non-secret config fields only
      supabaseUrl: userIntegrations.config,
    })
    .from(userIntegrations)
    .where(eq(userIntegrations.userId, userId));

  const integrations = rows.map((r) => {
    const cfg = r.supabaseUrl as Record<string, unknown>;
    return {
      id: r.id,
      provider: r.provider,
      status: r.status,
      lastTestedAt: r.lastTestedAt,
      lastError: r.lastError,
      createdAt: r.createdAt,
      // only expose safe public fields — never return encrypted key material
      meta: {
        supabaseUrl: cfg["supabaseUrl"] ?? null,
        projectRef: cfg["projectRef"] ?? null,
        ...((cfg["meta"] as Record<string, string> | undefined) ?? {}),
      },
    };
  });

  return c.json({ integrations });
});

// ── POST /api/integrations/supabase ──────────────────────────────────────────

integrationsRouter.post("/supabase", async (c) => {
  const { id: userId } = c.get("authUser");

  const body = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });
  const parsed = connectSupabaseSchema.safeParse(body);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => i.message).join("; ");
    throw new AppError(400, msg, "VALIDATION_ERROR");
  }

  const { supabaseUrl, serviceRoleKey } = parsed.data;
  const cleanUrl = supabaseUrl.replace(/\/$/, "");

  // Test the credentials before storing
  const test = await testSupabaseConnection(cleanUrl, serviceRoleKey);
  if (!test.ok) {
    throw new AppError(422, test.error ?? "Could not verify Supabase credentials", "INTEGRATION_TEST_FAILED");
  }

  // Encrypt the service role key at rest
  const enc = encrypt(serviceRoleKey);

  const now = new Date();
  const id = randomUUID();

  await db
    .insert(userIntegrations)
    .values({
      id,
      userId,
      provider: "supabase",
      status: "connected",
      config: {
        supabaseUrl: cleanUrl,
        projectRef: test.projectRef ?? undefined,
        encryptedServiceKey: enc.encrypted,
        encryptedServiceKeyIv: enc.iv,
        encryptedServiceKeyTag: enc.tag,
      },
      lastTestedAt: now,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [userIntegrations.userId, userIntegrations.provider],
      set: {
        status: "connected",
        config: {
          supabaseUrl: cleanUrl,
          projectRef: test.projectRef ?? undefined,
          encryptedServiceKey: enc.encrypted,
          encryptedServiceKeyIv: enc.iv,
          encryptedServiceKeyTag: enc.tag,
        },
        lastTestedAt: now,
        lastError: null,
        updatedAt: now,
      },
    });

  logger.info({ userId, provider: "supabase", projectRef: test.projectRef }, "Integration connected");

  return c.json({
    id,
    provider: "supabase",
    status: "connected",
    projectRef: test.projectRef,
    supabaseUrl: cleanUrl,
  }, 201);
});

// ── POST /api/integrations/supabase/mcp ──────────────────────────────────────
// Connect the user's OWN Supabase via the hosted MCP server using a Personal
// Access Token. We verify the PAT by listing tools, then (best-effort) fetch the
// project's public URL + anon key so the preview can target the user's project.
// The PAT + service key never leave the backend; only the anon key (public,
// RLS-safe) is ever injected into a preview.

integrationsRouter.post("/supabase/mcp", async (c) => {
  const { id: userId } = c.get("authUser");

  const body = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });
  const parsed = connectSupabaseMcpSchema.safeParse(body);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => i.message).join("; ");
    throw new AppError(400, msg, "VALIDATION_ERROR");
  }
  const { accessToken, projectRef } = parsed.data;

  // Verify the PAT against the public MCP server (this is the "does it work
  // publicly" check) by opening a session and listing tools.
  let toolCount = 0;
  try {
    const tools = await listSupabaseMcpTools({ accessToken, projectRef });
    toolCount = tools.length;
  } catch (err) {
    const category = safeMcpFailureCategory(err);
    logger.warn({ provider: "supabase", stage: "list_tools", category }, "Supabase MCP validation failed");
    throw new AppError(422, `Could not connect to Supabase MCP (${category})`, "MCP_CONNECT_FAILED");
  }
  if (toolCount === 0) {
    throw new AppError(422, "Connected but the MCP server returned no tools — check the token's scope", "MCP_NO_TOOLS");
  }

  // The project's public URL + anon key. NOT best-effort any more.
  //
  // MEASURED 2026-10-18. A row existed with provider=supabase, status=connected
  // and a config holding NO supabaseUrl and NO anon key — because `projectRef`
  // was absent, so this block never ran, and the row was written as "connected"
  // regardless. The result was the worst shape available: the UI showed the
  // integration as connected, `getUserSupabasePreviewCreds` correctly returned
  // null, and every build logged `ownSupabase=false` and told the person to
  // connect a database they had already connected. Nobody could see why.
  //
  // A Supabase connection that cannot give a preview its URL and anon key does
  // not do the job it was connected for, so it no longer claims to.
  let creds: { url: string | null; anonKey: string | null; error?: string } = { url: null, anonKey: null };
  let credsError: string | null = null;
  if (projectRef) {
    creds = await fetchSupabaseProjectCreds({ accessToken, projectRef }).catch((err: unknown) => {
      credsError = err instanceof Error ? err.message : String(err);
      return creds;
    });
  }
  if (creds.error) credsError = creds.error;
  if (!creds.url || !creds.anonKey) {
    // The token itself is fine — it just listed tools. What is missing is the
    // project, so the message says exactly that and exactly what to do, rather
    // than "connection failed", which would send someone to regenerate a token
    // that was never the problem.
    const why = !projectRef
      ? "no project was selected"
      : credsError
        ? `the project's API settings could not be read (${credsError})`
        : "the project returned no URL or anon key";
    logger.warn({ userId, projectRef, why }, "Supabase MCP connect refused: no preview credentials");
    throw new AppError(
      422,
      `Your token works, but ${why}, so previews cannot use this project yet. ` +
        `Pick the Supabase project you want your apps to use and connect again.`,
      "MCP_NO_PROJECT_CREDS",
    );
  }

  const anonEnc = creds.anonKey ? encrypt(creds.anonKey) : null;
  const now = new Date();
  const id = randomUUID();
  const mcpEnc = encrypt(JSON.stringify({ accessToken, projectRef }));

  const config = {
    projectRef: projectRef ?? undefined,
    supabaseUrl: creds.url ?? undefined,
    // anon key (public) — encrypted at rest too; injected into previews.
    encryptedAnonKey: anonEnc?.encrypted,
    encryptedAnonKeyIv: anonEnc?.iv,
    encryptedAnonKeyTag: anonEnc?.tag,
  };

  await db.transaction(async (tx) => {
    await tx.insert(userMcpConnections).values({
      id: randomUUID(), userId, providerSlug: "supabase",
      encryptedCreds: mcpEnc.encrypted, encryptedCredsIv: mcpEnc.iv, encryptedCredsTag: mcpEnc.tag,
      meta: { projectRef: projectRef ?? "", url: new URL(creds.url!).host }, connectedAt: now,
    }).onConflictDoUpdate({
      target: [userMcpConnections.userId, userMcpConnections.providerSlug],
      set: { encryptedCreds: mcpEnc.encrypted, encryptedCredsIv: mcpEnc.iv, encryptedCredsTag: mcpEnc.tag, meta: { projectRef: projectRef ?? "", url: new URL(creds.url!).host }, connectedAt: now },
    });
    await tx.insert(userIntegrations)
      .values({ id, userId, provider: "supabase", status: "connected", config, lastTestedAt: now, lastError: null, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [userIntegrations.userId, userIntegrations.provider],
        set: { status: "connected", config, lastTestedAt: now, lastError: null, updatedAt: now },
      });
  });

  logger.info({ userId, projectRef, toolCount, hasAnonKey: Boolean(creds.anonKey) }, "Supabase MCP connected");

  return c.json({
    provider: "supabase",
    status: "connected",
    toolCount,
    projectRef: projectRef ?? null,
    supabaseUrl: creds.url,
    anonKeyResolved: Boolean(creds.anonKey),
  }, 201);
});

// ── POST /api/integrations/:id/test ──────────────────────────────────────────

integrationsRouter.post("/:id/test", async (c) => {
  const { id: userId } = c.get("authUser");
  const { id } = c.req.param();

  const rows = await db
    .select()
    .from(userIntegrations)
    .where(and(eq(userIntegrations.id, id), eq(userIntegrations.userId, userId)))
    .limit(1);
  const row = rows[0];
  if (!row) throw new AppError(404, "Integration not found", "NOT_FOUND");

  if (row.provider !== "supabase") {
    throw new AppError(400, "Test not yet supported for this provider", "NOT_SUPPORTED");
  }

  const cfg = row.config;
  if (!cfg.supabaseUrl || !cfg.encryptedServiceKey || !cfg.encryptedServiceKeyIv || !cfg.encryptedServiceKeyTag) {
    throw new AppError(422, "Integration credentials are incomplete — reconnect", "INCOMPLETE_CREDENTIALS");
  }

  const serviceRoleKey = decrypt({
    encrypted: cfg.encryptedServiceKey,
    iv: cfg.encryptedServiceKeyIv,
    tag: cfg.encryptedServiceKeyTag,
  });

  const test = await testSupabaseConnection(cfg.supabaseUrl, serviceRoleKey);
  const now = new Date();

  await db
    .update(userIntegrations)
    .set({
      status: test.ok ? "connected" : "error",
      lastTestedAt: now,
      lastError: test.error,
      updatedAt: now,
    })
    .where(eq(userIntegrations.id, id));

  return c.json({ ok: test.ok, error: test.error });
});

// ── DELETE /api/integrations/:id ─────────────────────────────────────────────

integrationsRouter.delete("/:id", async (c) => {
  const { id: userId } = c.get("authUser");
  const { id } = c.req.param();

  const rows = await db
    .select({ id: userIntegrations.id, provider: userIntegrations.provider })
    .from(userIntegrations)
    .where(and(eq(userIntegrations.id, id), eq(userIntegrations.userId, userId)))
    .limit(1);
  if (!rows[0]) throw new AppError(404, "Integration not found", "NOT_FOUND");

  await db.transaction(async (tx) => {
    await tx.delete(userIntegrations).where(eq(userIntegrations.id, id));
    if (rows[0]?.provider === "supabase") {
      await tx.delete(userMcpConnections).where(and(eq(userMcpConnections.userId, userId), eq(userMcpConnections.providerSlug, "supabase")));
    }
  });

  logger.info({ userId, integrationId: id }, "Integration disconnected");
  return c.json({ success: true });
});

/**
 * Providers that fit user_integrations' fixed Postgres enum. Anything else a
 * user connects through /provider/:id is stored in user_mcp_connections
 * instead — see the insert below.
 */
const LEGACY_ENUM_PROVIDERS = ["supabase", "vercel", "github", "railway", "wordpress", "shopify", "make", "n8n", "zapier"];

// ── POST /api/integrations/provider/:id ──────────────────────────────────────
// Generic connect for registry providers (wordpress, shopify, make, n8n,
// zapier). Validates with the provider's Zod schema, runs testConnection, then
// stores the full creds object ENCRYPTED (one blob) + a few non-secret fields
// for display. Credentials never leave the backend.

integrationsRouter.post("/provider/:id", async (c) => {
  const { id: userId } = c.get("authUser");
  const providerId = c.req.param("id");

  const provider = getProvider(providerId);
  if (!provider) throw new AppError(404, `Unknown provider: ${providerId}`, "UNKNOWN_PROVIDER");

  const body = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });
  const parsed = provider.schema.safeParse(body);
  if (!parsed.success) {
    const zerr = parsed as { error: { issues: { message: string }[] } };
    throw new AppError(400, zerr.error.issues.map((i) => i.message).join("; "), "VALIDATION_ERROR");
  }
  const params = parsed.data as Record<string, unknown>;

  const test = await provider.testConnection(params);
  if (!test.ok) throw new AppError(422, test.error ?? "Could not verify credentials", "INTEGRATION_TEST_FAILED");

  // Encrypt the whole creds object as one blob.
  const enc = encrypt(JSON.stringify(params));

  // Non-secret display fields (skip passwords; show host for URLs).
  const meta: Record<string, string> = {};
  for (const f of provider.fields) {
    if (f.type === "password") continue;
    const v = params[f.key];
    if (typeof v !== "string" || !v) continue;
    if (f.type === "url") {
      try { meta[f.key] = new URL(v).host; } catch { /* skip malformed */ }
    } else {
      meta[f.key] = v;
    }
  }

  const now = new Date();
  const id = randomUUID();
  const config = {
    encryptedCreds: enc.encrypted,
    encryptedCredsIv: enc.iv,
    encryptedCredsTag: enc.tag,
    meta,
  };

  // user_integrations.provider is a fixed Postgres enum that predates the
  // registry: it has no rows for twilio, sendgrid, mailchimp, or framer, so an
  // insert there would fail on the enum check at runtime, not at compile time.
  // Registry providers outside that enum go to user_mcp_connections (text
  // slug) instead — the same table every hosted-MCP connection uses.
  if (!LEGACY_ENUM_PROVIDERS.includes(providerId)) {
    await db
      .insert(userMcpConnections)
      .values({
        id, userId,
        providerSlug: providerId,
        encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag,
        meta,
      })
      .onConflictDoUpdate({
        target: [userMcpConnections.userId, userMcpConnections.providerSlug],
        set: { encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag, meta, connectedAt: now },
      });
    logger.info({ userId, provider: providerId, table: "user_mcp_connections" }, "Provider integration connected");
    return c.json({ provider: providerId, status: "connected", meta }, 201);
  }

  await db
    .insert(userIntegrations)
    .values({
      id, userId,
      provider: providerId as typeof userIntegrations.$inferInsert.provider,
      status: "connected", config, lastTestedAt: now, lastError: null, createdAt: now, updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [userIntegrations.userId, userIntegrations.provider],
      set: { status: "connected", config, lastTestedAt: now, lastError: null, updatedAt: now },
    });

  logger.info({ userId, provider: providerId }, "Provider integration connected");
  return c.json({ provider: providerId, status: "connected", meta }, 201);
});

// ── Helpers for the build/preview flow ────────────────────────────────────────

async function loadSupabaseIntegration(userId: string) {
  const rows = await db
    .select()
    .from(userIntegrations)
    .where(and(eq(userIntegrations.userId, userId), eq(userIntegrations.provider, "supabase")))
    .limit(1);
  const row = rows[0];
  if (!row || row.status !== "connected") return null;
  return row;
}

/**
 * Check whether the user has connected a Supabase database, via either
 * an integration row (service key or PAT) or an active MCP connection.
 */
export async function isUserSupabaseConnected(userId: string): Promise<boolean> {
  const [integ, mcpAuth] = await Promise.all([
    loadSupabaseIntegration(userId).catch(() => null),
    getUserSupabaseMcpAuth(userId).catch(() => null),
  ]);
  return integ !== null || mcpAuth !== null;
}

/**
 * The user's own Supabase project URL + anon key (decrypted) for injecting into
 * a preview, when they've connected via MCP or integration. Null if not
 * connected or cannot be resolved.
 */
export async function getUserSupabasePreviewCreds(
  userId: string,
): Promise<{ url: string; anonKey: string; serviceKey?: string } | null> {
  const row = await loadSupabaseIntegration(userId);
  if (row) {
    const cfg = row.config;
    let serviceKey: string | undefined;
    if (cfg.encryptedServiceKey && cfg.encryptedServiceKeyIv && cfg.encryptedServiceKeyTag) {
      try {
        serviceKey = decrypt({
          encrypted: cfg.encryptedServiceKey,
          iv: cfg.encryptedServiceKeyIv,
          tag: cfg.encryptedServiceKeyTag,
        });
      } catch { /* ignore */ }
    }

    if (cfg.supabaseUrl && cfg.encryptedAnonKey && cfg.encryptedAnonKeyIv && cfg.encryptedAnonKeyTag) {
      try {
        const anonKey = decrypt({
          encrypted: cfg.encryptedAnonKey,
          iv: cfg.encryptedAnonKeyIv,
          tag: cfg.encryptedAnonKeyTag,
        });
        return { url: cfg.supabaseUrl, anonKey, ...(serviceKey ? { serviceKey } : {}) };
      } catch (err) {
        logger.warn({ userId, err }, "Failed to decrypt user Supabase anon key");
      }
    }

    // Direct service-role key fallback if anon key is not stored
    if (cfg.supabaseUrl && serviceKey) {
      return { url: cfg.supabaseUrl, anonKey: serviceKey, serviceKey };
    }
  }

  // Also check MCP connection
  const mcpAuth = await getUserSupabaseMcpAuth(userId).catch(() => null);
  if (mcpAuth) {
    try {
      const creds = await fetchSupabaseProjectCreds(mcpAuth).catch(() => null);
      if (creds?.url && creds?.anonKey) {
        return { url: creds.url, anonKey: creds.anonKey };
      }
      if (mcpAuth.projectRef && creds?.anonKey) {
        return { url: `https://${mcpAuth.projectRef}.supabase.co`, anonKey: creds.anonKey };
      }
      if (mcpAuth.projectRef) {
        // This used to return the URL with `anonKey: ""`. A non-null result
        // means "connected with credentials" everywhere upstream — it is what
        // sets `databaseSetupState` to "user-connected" and
        // `build_outcome.fullstack.databaseConnected` to true — while
        // `writePreviewEnv` tests `if (url && anon)` and so wrote NOTHING,
        // silently. The model was then told the database was connected, wrote
        // code that reads the env, and the preview rendered a "connect
        // Supabase" setup state. A credential that cannot authenticate is not
        // a credential; say so and let the caller report it.
        logger.warn(
          { userId, projectRef: mcpAuth.projectRef },
          "Supabase project is known but no anon key could be read, so the preview gets no credentials",
        );
        return null;
      }
    } catch (err) {
      logger.warn({ userId, err }, "Failed to resolve Supabase project creds from MCP auth");
    }
  }

  return null;
}

/**
 * The user's Supabase MCP auth (PAT + projectRef), decrypted, for running their
 * generated schema against their own project. Backend-only — never exposed.
 */
/**
 * The Vercel token `deploy_app` needs, read straight from the stored
 * credential.
 *
 * MEASURED 2026-10-21. Vercel's registry entry became `authType: "oauth"` with
 * no credential fields (its MCP server does not accept a static token), and
 * `ActiveMcpServer.authToken` is now null on every path. build.ts built the
 * deploy context from that field, so `deploy_app` could never receive a token
 * again — the tool stayed in the model's list and would have failed for lack of
 * one. The owner's Vercel connection from 16 Oct holds a perfectly good REST
 * token.
 *
 * This is deliberately NOT the MCP auth path: `deployToVercel` talks to
 * Vercel's REST API, where an account token is exactly right, while the MCP
 * server wants OAuth. Two different credentials for two different endpoints —
 * conflating them is what broke this.
 */
export async function getUserGitHubToken(userId: string): Promise<string | null> {
  const read = (row: { encryptedCreds: string; encryptedCredsIv: string; encryptedCredsTag: string }): string | null => {
    try {
      const creds = JSON.parse(decrypt({
        encrypted: row.encryptedCreds, iv: row.encryptedCredsIv, tag: row.encryptedCredsTag,
      })) as Record<string, unknown>;
      const inner = unwrapCreds(creds);
      for (const key of ["github_token", "token", "accessToken", "oauth_access_token", "pat"]) {
        const value = inner[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    } catch {
      logger.warn({ userId, stage: "github_token_decrypt" }, "Stored GitHub credential could not be read");
    }
    return null;
  };

  const rows = await db.select().from(userMcpConnections).where(and(
    eq(userMcpConnections.userId, userId), eq(userMcpConnections.providerSlug, "github"),
  )).limit(1);
  const row = rows[0];
  if (row) {
    const token = read(row);
    if (token) return token;
  }

  const legacy = await db.select().from(userIntegrations).where(and(
    eq(userIntegrations.userId, userId), eq(userIntegrations.provider, "github"),
  )).limit(1);
  const cfg = legacy[0]?.config;
  if (cfg?.encryptedCreds && cfg.encryptedCredsIv && cfg.encryptedCredsTag) {
    return read({ encryptedCreds: cfg.encryptedCreds, encryptedCredsIv: cfg.encryptedCredsIv, encryptedCredsTag: cfg.encryptedCredsTag });
  }
  return null;
}

/**
 * Decrypted credentials for the REST-only providers (shopify, wordpress,
 * twilio, sendgrid, mailchimp), keyed by provider slug. Their agent-side
 * `*_query` tools read from this map; a provider the user has not connected
 * is simply absent. Reads the MCP connections table first and falls back to
 * the legacy user_integrations store, the same order getUserGitHubToken
 * uses.
 */
export async function getRestProviderCredentials(userId: string): Promise<Record<string, Record<string, string>>> {
  const REST_SLUGS = ["shopify", "wordpress", "twilio", "sendgrid", "mailchimp", "netlify", "supabase"] as const;
  const out: Record<string, Record<string, string>> = {};

  const readRow = (slug: string, row: { encryptedCreds: string; encryptedCredsIv: string; encryptedCredsTag: string }): boolean => {
    try {
      const creds = JSON.parse(decrypt({
        encrypted: row.encryptedCreds, iv: row.encryptedCredsIv, tag: row.encryptedCredsTag,
      })) as Record<string, unknown>;
      const inner = unwrapCreds(creds);
      const flat: Record<string, string> = {};
      for (const [key, value] of Object.entries(inner)) {
        if (typeof value === "string" && value.trim()) flat[key] = value.trim();
      }
      if (Object.keys(flat).length > 0) {
        out[slug] = flat;
        return true;
      }
    } catch {
      logger.warn({ userId, slug, stage: "rest_credential_decrypt" }, "Stored REST credential could not be read");
    }
    return false;
  };

  const rows = await db.select().from(userMcpConnections).where(and(
    eq(userMcpConnections.userId, userId), inArray(userMcpConnections.providerSlug, [...REST_SLUGS]),
  ));
  for (const row of rows) readRow(row.providerSlug, row);

  const resolvedSlugs = new Set(Object.keys(out));
  const legacyRows = await db.select().from(userIntegrations).where(eq(userIntegrations.userId, userId));
  for (const row of legacyRows) {
    if (row.status !== "connected" || !(REST_SLUGS as readonly string[]).includes(row.provider) || resolvedSlugs.has(row.provider)) continue;
    const cfg = row.config;
    if (cfg?.encryptedCreds && cfg.encryptedCredsIv && cfg.encryptedCredsTag) {
      readRow(row.provider, { encryptedCreds: cfg.encryptedCreds, encryptedCredsIv: cfg.encryptedCredsIv, encryptedCredsTag: cfg.encryptedCredsTag });
    }
  }
  return out;
}

/**
 * Vercel OAuth tokens are team-scoped: the REST API answers 403 to any
 * request that omits `teamId` when the token belongs to a team — the exact
 * signature of the 2026-11-05 "authorized but still not connected" report.
 * The token itself was valid; the calls just never named a team. This reads
 * the token's first team so every Vercel call can carry it. A personal-only
 * token gets no teams and returns undefined, which keeps the old behavior.
 */
export async function getUserVercelTeamId(token: string): Promise<string | undefined> {
  try {
    const res = await fetch("https://api.vercel.com/v2/teams?limit=1", {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    if (!res.ok) {
      logger.warn({ stage: "vercel_team_lookup", status: res.status }, "Vercel teams lookup failed");
      return undefined;
    }
    const data = (await res.json()) as { teams?: Array<{ id?: string }> };
    const id = data.teams?.[0]?.id;
    return typeof id === "string" && id ? id : undefined;
  } catch (error) {
    logger.warn({ stage: "vercel_team_lookup", error: String(error) }, "Vercel teams lookup threw");
    return undefined;
  }
}

export async function getUserVercelDeployToken(userId: string): Promise<string | null> {
  const read = (row: { encryptedCreds: string; encryptedCredsIv: string; encryptedCredsTag: string }): string | null => {
    try {
      const creds = JSON.parse(decrypt({
        encrypted: row.encryptedCreds, iv: row.encryptedCredsIv, tag: row.encryptedCredsTag,
      })) as Record<string, unknown>;
      const inner = unwrapCreds(creds);
      // Vercel's OAuth access tokens are ordinary Bearer credentials for
      // api.vercel.com — Vercel's own docs have the integration flow exchange
      // a code for exactly such a token and then call the REST API with it.
      // The MCP session stores it as oauth_access_token / tokens.access_token,
      // so it is read as a fallback AFTER explicit account tokens. If a token
      // turns out to be MCP-scoped anyway, the query tool surfaces the 401 and
      // asks the user to reconnect — the caller never crashes on it.
      for (const key of ["vercel_token", "token", "accessToken", "oauth_access_token"]) {
        const value = inner[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
      const nested = creds["tokens"];
      if (nested !== null && typeof nested === "object") {
        const access = (nested as Record<string, unknown>)["access_token"];
        if (typeof access === "string" && access.trim()) return access.trim();
      }
    } catch {
      logger.warn({ userId, stage: "vercel_token_decrypt" }, "Stored Vercel credential could not be read");
    }
    return null;
  };

  const rows = await db.select().from(userMcpConnections).where(and(
    eq(userMcpConnections.userId, userId), eq(userMcpConnections.providerSlug, "vercel"),
  )).limit(1);
  const row = rows[0];
  if (row) {
    const token = read(row);
    if (token) return token;
    // Diagnostic only — key NAMES, never values, so a support round-trip can
    // tell a stored-but-unreadable credential apart from a missing row.
    try {
      const creds = JSON.parse(decrypt({
        encrypted: row.encryptedCreds, iv: row.encryptedCredsIv, tag: row.encryptedCredsTag,
      })) as Record<string, unknown>;
      logger.warn(
        { userId, stage: "vercel_token_keys", keys: Object.keys(creds), nested: creds["tokens"] ? Object.keys(creds["tokens"] as object) : [] },
        "Vercel connection row exists but no usable REST token was found",
      );
    } catch { /* decrypt already warned in read() */ }
  } else {
    logger.warn({ userId, stage: "vercel_token_row" }, "No Vercel connection row exists for this user");
  }

  // Older releases stored it in user_integrations. Same reason the MCP server
  // list still reads those: a connection someone made months ago must not stop
  // working because the storage moved.
  const legacy = await db.select().from(userIntegrations).where(and(
    eq(userIntegrations.userId, userId), eq(userIntegrations.provider, "vercel"),
  )).limit(1);
  const cfg = legacy[0]?.config;
  if (cfg?.encryptedCreds && cfg.encryptedCredsIv && cfg.encryptedCredsTag) {
    return read({ encryptedCreds: cfg.encryptedCreds, encryptedCredsIv: cfg.encryptedCredsIv, encryptedCredsTag: cfg.encryptedCredsTag });
  }
  return null;
}

/**
 * One row per connected service, resolved for the AGENT rather than for the
 * browser: which providers have a connection stored, how each authenticates,
 * and (Vercel only) whether a REST account token could be resolved. Feeds the
 * `integrations_status` tool so "what's connected" answers from the database
 * instead of model guesswork — the failure that produced fabricated status
 * tables listing only GitHub while Vercel, Linear, Notion and the rest sat
 * connected in user_mcp_connections.
 *
 * Deliberately decrypt-free except the Vercel token check: the auth type comes
 * from the provider registry, not from the stored credential, so this costs one
 * read per table and no per-row decryption. A row whose credential cannot
 * decrypt still reports as connected here — the "connection exists but is
 * broken" signal comes from getConnectedMcpServers' warning, and the tool says
 * so rather than hiding the row.
 */
export interface ConnectedServiceSummary {
  slug: string;
  name: string;
  source: "mcp" | "legacy";
  authType: string;
  connectedAt: string | null;
  /** Vercel only: an account token the query/deploy paths could resolve. */
  restToken?: boolean;
}

export async function getConnectedServicesSummary(userId: string): Promise<ConnectedServiceSummary[]> {
  const out: ConnectedServiceSummary[] = [];

  const rows = await db
    .select()
    .from(userMcpConnections)
    .where(eq(userMcpConnections.userId, userId));
  for (const row of rows) {
    const provider = getMcpProvider(row.providerSlug);
    const customName = row.isCustom && row.meta && typeof row.meta["name"] === "string" ? row.meta["name"] : undefined;
    out.push({
      slug: row.providerSlug,
      name: row.isCustom ? (customName ?? row.providerSlug) : (provider?.name ?? row.providerSlug),
      source: "mcp",
      authType: row.isCustom ? "custom" : (provider?.authType ?? "unknown"),
      connectedAt: row.connectedAt ? row.connectedAt.toISOString() : null,
    });
  }

  const vercelToken = await getUserVercelDeployToken(userId).catch(() => null);
  const vercel = out.find((s) => s.slug === "vercel");
  if (vercel) vercel.restToken = Boolean(vercelToken);

  // Connections made before the MCP table existed still count as connected —
  // the same rule getConnectedMcpServers applies.
  const seen = new Set(out.map((s) => s.slug));
  const legacyRows = await db.select().from(userIntegrations).where(eq(userIntegrations.userId, userId));
  for (const row of legacyRows) {
    if (row.status !== "connected") continue;
    if (seen.has(row.provider)) continue;
    const provider = getProvider(row.provider);
    out.push({
      slug: row.provider,
      name: provider?.name ?? row.provider,
      source: "legacy",
      authType: "unknown",
      connectedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
    });
  }

  return out;
}

/**
 * `problem` is the sentence `projectRefProblem` produced, returned rather than
 * only logged.
 *
 * BITE 25, found again 2026-12-15 on build 320fe9cc. This function computed the
 * right sentence — "your Supabase authorisation has expired, reconnecting is
 * the only thing that fixes it" — and handed it to `logger.warn` and to nobody
 * else, so the product knew the cause and the user did not. On a 401 it then
 * returned a TRUTHY auth with no projectRef, the caller went ahead and applied
 * a schema, and the refusal the user finally saw blamed the project selection
 * instead of the dead token. If you write a reason to a log, ask what reads the
 * log: nothing did.
 *
 * Optional, so every existing caller is unaffected; a caller that wants to say
 * something to the user reads it.
 */
export async function getUserSupabaseMcpAuth(
  userId: string,
): Promise<{ accessToken: string; projectRef?: string; problem?: string } | null> {
  const mcpRows = await db.select().from(userMcpConnections).where(and(
    eq(userMcpConnections.userId, userId), eq(userMcpConnections.providerSlug, "supabase"),
  )).limit(1);
  const mcpRow = mcpRows[0];
  if (mcpRow) {
    try {
      const creds = JSON.parse(decrypt({
        encrypted: mcpRow.encryptedCreds,
        iv: mcpRow.encryptedCredsIv,
        tag: mcpRow.encryptedCredsTag,
      })) as Record<string, unknown>;
      const pat = typeof creds["accessToken"] === "string" ? creds["accessToken"].trim() : "";
      const oauthToken = typeof creds["oauth_access_token"] === "string" ? creds["oauth_access_token"].trim() : "";
      const token = pat || oauthToken || undefined;
      if (token) {
        const projectRef = typeof creds["projectRef"] === "string" ? creds["projectRef"].trim() : "";
        if (projectRef) return { accessToken: token, projectRef };

        // No project on the row. Five of the six insert sites into this table
        // take a generic provider slug and none of them asks Supabase which
        // project the token can see, so an OAuth-door connection arrives
        // unscoped — and everything downstream then fails in a way that reads
        // like a token problem (bite 33). Ask, once, and WRITE IT BACK, so the
        // next build and every other door read it off the row instead of
        // paying for the lookup again. Resolved here, at the read every door
        // already goes through, rather than at one point of use: the lesson
        // from bite 33 was that a guard on one door is no guard at all.
        const resolved = await resolveSupabaseProjectRef({ accessToken: token }).catch(() => null);
        if (resolved?.kind === "resolved") {
          const nextCreds = { ...creds, projectRef: resolved.projectRef };
          try {
            const enc = encrypt(JSON.stringify(nextCreds));
            await db.update(userMcpConnections).set({
              encryptedCreds: enc.encrypted,
              encryptedCredsIv: enc.iv,
              encryptedCredsTag: enc.tag,
              // Mirrored into meta as well, unencrypted, because it is not a
              // secret and a connection nobody can diagnose without the
              // decryption key is the reason this took a month to find.
              meta: { ...(mcpRow.meta ?? {}), projectRef: resolved.projectRef },
            }).where(eq(userMcpConnections.id, mcpRow.id));
          } catch (err) {
            // Non-fatal: the ref is right either way, it just has to be asked
            // for again next time. Never fail the connection over a cache.
            logger.warn({ userId, err }, "[mcp] could not store the resolved Supabase project ref");
          }
          logger.info({ userId, projectRef: resolved.projectRef }, "[mcp] resolved the Supabase project ref from the token");
          return { accessToken: token, projectRef: resolved.projectRef };
        }
        if (resolved) {
          // Said out loud, with what to do about it. The alternative is the
          // raw ZodError that reached a user's build receipt.
          const problem = projectRefProblem(resolved);
          logger.warn(
            { userId, kind: resolved.kind, expired: supabaseCredentialExpired(resolved), problem },
            "[mcp] Supabase is connected but no project could be settled on",
          );
          // Returned, not just logged — see this function's docstring.
          if (problem) return { accessToken: token, problem };
        }
        return { accessToken: token };
      }
    } catch {
      logger.warn({ userId, provider: "supabase", stage: "credential_decrypt" }, "Supabase MCP credential could not be read");
      return null;
    }
  }

  // Legacy Supabase PATs remain readable until their next successful reconnect.
  const row = await loadSupabaseIntegration(userId);
  if (!row) return null;
  const cfg = row.config;
  if (!cfg.encryptedToken || !cfg.encryptedTokenIv || !cfg.encryptedTokenTag) return null;
  try {
    const accessToken = decrypt({
      encrypted: cfg.encryptedToken,
      iv: cfg.encryptedTokenIv,
      tag: cfg.encryptedTokenTag,
    });
    return { accessToken, ...(cfg.projectRef ? { projectRef: cfg.projectRef } : {}) };
  } catch {
    logger.warn({ userId, provider: "supabase", stage: "legacy_credential_decrypt" }, "Failed to decrypt legacy Supabase PAT");
    return null;
  }
}

// ── Custom MCP routes (must be before /mcp/:slug to avoid route collision) ────

const customConnectSchema = z.object({
  name: z.string().min(1, "Name is required"),
  slug: z.string().min(1),
  description: z.string().default(""),
  mcpServerUrl: z.string().min(1).refine(u => u.startsWith("https://"), "URL must start with https://"),
  authType: z.enum(["bearer_token", "api_key", "none"]),
  authHeader: z.string().min(1).max(100).optional(),
  creds: z.object({ token: z.string().optional() }).default({}),
});

const customOAuthStartSchema = z.object({
  name: z.string().min(1, "Name is required"),
  slug: z.string().min(1),
  description: z.string().default(""),
  mcpServerUrl: z.string().min(1).refine(u => u.startsWith("https://"), "URL must start with https://"),
});

// POST /api/integrations/mcp/custom/connect
integrationsRouter.post("/mcp/custom/connect", async (c) => {
  const { id: userId } = c.get("authUser");
  const raw = await c.req.json().catch(() => { throw new AppError(400, "Invalid JSON", "VALIDATION_ERROR"); });
  const parsed = customConnectSchema.safeParse(raw);
  if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? "Validation failed", "VALIDATION_ERROR");

  const { name, slug, description, mcpServerUrl, authType, authHeader, creds } = parsed.data;

  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(slug)) throw new AppError(400, "Custom MCP name is invalid", "VALIDATION_ERROR");
  const resolved = resolveCustomMcpAuth({ url: mcpServerUrl, authType, token: creds.token, headerName: authHeader });
  if (!resolved) throw new AppError(400, "Custom MCP URL or authentication is invalid", "VALIDATION_ERROR");
  const health = await checkMcpServer(resolved);
  if (!health.ok) {
    logger.warn({ provider: "custom", stage: health.stage, category: health.category }, "Custom MCP validation failed");
    throw new AppError(422, `MCP connection failed during ${health.stage} (${health.category})`, "MCP_CONNECT_FAILED");
  }

  const credsBlob = { token: creds.token ?? "", mcpServerUrl: resolved.url, authType, authHeader, name, description };
  const enc = encrypt(JSON.stringify(credsBlob));

  let urlHost = "";
  try { urlHost = new URL(mcpServerUrl).host; } catch { urlHost = mcpServerUrl; }

  const id = randomUUID();
  const now = new Date();
  await db.insert(userMcpConnections).values({
    id,
    userId,
    providerSlug: slug,
    encryptedCreds: enc.encrypted,
    encryptedCredsIv: enc.iv,
    encryptedCredsTag: enc.tag,
    meta: { name, url: urlHost },
    isCustom: true,
    connectedAt: now,
  }).onConflictDoUpdate({
    target: [userMcpConnections.userId, userMcpConnections.providerSlug],
    set: {
      encryptedCreds: enc.encrypted,
      encryptedCredsIv: enc.iv,
      encryptedCredsTag: enc.tag,
      meta: { name, url: urlHost },
      connectedAt: now,
    },
  });

  logger.info({ userId, slug }, "Custom MCP connected");
  return c.json({ slug, status: "connected" }, 201);
});

// GET /api/integrations/mcp/custom — list user's custom MCPs
integrationsRouter.get("/mcp/custom", async (c) => {
  const { id: userId } = c.get("authUser");
  const rows = await db
    .select({
      providerSlug: userMcpConnections.providerSlug,
      meta: userMcpConnections.meta,
      connectedAt: userMcpConnections.connectedAt,
    })
    .from(userMcpConnections)
    .where(and(eq(userMcpConnections.userId, userId), eq(userMcpConnections.isCustom, true)));
  return c.json({ custom: rows.map(r => ({ slug: r.providerSlug, meta: r.meta ?? {}, connectedAt: r.connectedAt })) });
});

// POST /api/integrations/mcp/custom/oauth/start
// Lovable-style "Add custom MCP" with browser OAuth: the user supplies the
// server URL, the flow runs dynamic client registration against that server
// and opens its authorization page. The callback stores the finished row in
// the custom connections bucket.
integrationsRouter.post("/mcp/custom/oauth/start", async (c) => {
  const { id: userId } = c.get("authUser");
  const raw = await c.req.json().catch(() => { throw new AppError(400, "Invalid JSON", "VALIDATION_ERROR"); });
  const parsed = customOAuthStartSchema.safeParse(raw);
  if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? "Validation failed", "VALIDATION_ERROR");
  const { name, slug, description, mcpServerUrl } = parsed.data;

  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(slug)) throw new AppError(400, "Custom MCP name is invalid", "VALIDATION_ERROR");
  if (getMcpProvider(slug)) {
    throw new AppError(400, "This slug is reserved by a built-in provider — pick a different name", "VALIDATION_ERROR");
  }
  const safe = safeRemoteUrl(mcpServerUrl);
  if (!safe) throw new AppError(400, "Custom MCP URL is invalid (public HTTPS URL required)", "VALIDATION_ERROR");

  const result = await runMcpOAuthHandshake({
    userId,
    providerSlug: `custom:${slug}`,
    serverUrl: safe.toString(),
    initialSession: { customName: name.trim(), customDescription: description.trim() },
  });
  if (result.outcome === "authorization_required" && result.authorizationUrl) {
    return c.json({ slug, status: "authorization_required", authorizationUrl: result.authorizationUrl }, 200);
  }
  if (result.outcome !== "connected" || !result.session) {
    throw new AppError(422, "The MCP server could not start OAuth authorization. It must support OAuth 2.1 with dynamic client registration — for token-based servers use the Bearer/API key options.", "OAUTH_START_FAILED");
  }
  const enc = encrypt(JSON.stringify({
    ...result.session,
    oauth_access_token: result.session.tokens?.access_token,
    mcpServerUrl: safe.toString(),
    authType: "oauth",
    name: name.trim(),
    description: description.trim(),
  }));
  let urlHost = "";
  try { urlHost = new URL(mcpServerUrl).host; } catch { urlHost = mcpServerUrl; }
  await db.insert(userMcpConnections).values({
    id: randomUUID(), userId, providerSlug: slug,
    encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag,
    meta: { name: name.trim(), auth: "OAuth", url: urlHost }, isCustom: true, connectedAt: new Date(),
  }).onConflictDoUpdate({
    target: [userMcpConnections.userId, userMcpConnections.providerSlug],
    set: {
      encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag,
      meta: { name: name.trim(), auth: "OAuth", url: urlHost }, isCustom: true, connectedAt: new Date(),
    },
  });
  return c.json({ slug, status: "connected", toolCount: result.toolCount }, 201);
});

// DELETE /api/integrations/mcp/custom/:slug
integrationsRouter.delete("/mcp/custom/:slug", async (c) => {
  const { id: userId } = c.get("authUser");
  const slug = c.req.param("slug");
  await db
    .delete(userMcpConnections)
    .where(and(eq(userMcpConnections.userId, userId), eq(userMcpConnections.providerSlug, slug), eq(userMcpConnections.isCustom, true)));
  return c.json({ success: true });
});

// ── MCP Provider routes ────────────────────────────────────────────────────────

interface McpOAuthHandshakeOutcome {
  outcome: "connected" | "authorization_required" | "failed";
  authorizationUrl?: string;
  toolCount?: number;
  session?: McpOAuthSession;
}

/**
 * Shared MCP OAuth handshake used by registry providers (Linear, Vercel, …)
 * and by user-added custom OAuth MCP servers. Creates the encrypted pending
 * transaction, runs discovery + dynamic client registration + PKCE through
 * the MCP SDK, and reports whether the flow completed without a browser
 * round-trip or needs the user at the authorization URL.
 */
async function runMcpOAuthHandshake(opts: {
  userId: string;
  providerSlug: string;
  serverUrl: string;
  staticClient?: StaticOAuthClient | undefined;
  cimdUrl?: string | undefined;
  initialSession?: McpOAuthSession | undefined;
}): Promise<McpOAuthHandshakeOutcome> {
  const redirectUrl = oauthCallbackUrl();
  const transactionId = randomUUID();
  const initial = encryptOAuthSession(opts.initialSession ?? {});
  await db.insert(mcpOAuthTransactions).values({
    id: transactionId,
    userId: opts.userId,
    providerSlug: opts.providerSlug,
    serverUrl: opts.serverUrl,
    stateHash: hashOAuthState(randomUUID()),
    encryptedData: initial.encrypted,
    encryptedDataIv: initial.iv,
    encryptedDataTag: initial.tag,
    expiresAt: new Date(Date.now() + OAUTH_PENDING_TTL_MS),
  });

  const session: McpOAuthSession = { ...(opts.initialSession ?? {}) };
  const saveSession = async (value: McpOAuthSession) => {
    const enc = encryptOAuthSession(value);
    await db.update(mcpOAuthTransactions).set({
      encryptedData: enc.encrypted,
      encryptedDataIv: enc.iv,
      encryptedDataTag: enc.tag,
    }).where(eq(mcpOAuthTransactions.id, transactionId));
  };
  const oauth = createMcpOAuthProvider({
    serverUrl: opts.serverUrl,
    redirectUrl,
    session,
    persist: saveSession,
    staticClient: opts.staticClient,
    clientMetadataUrl: opts.cimdUrl,
    saveStateHash: async (stateHash) => {
      await db.update(mcpOAuthTransactions).set({ stateHash }).where(eq(mcpOAuthTransactions.id, transactionId));
    },
  });
  const client = new Client({ name: "lampcode-oauth-connect", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(opts.serverUrl), { authProvider: oauth.provider, fetch: secureMcpFetch, redirectPolicy: "same-origin" });
  try {
    // The MCP SDK performs protected-resource discovery, client registration,
    // state and PKCE generation. Redirect interception returns control to the UI.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await client.connect(transport as any);
    const { tools } = await client.listTools();
    if (tools.length === 0) throw new Error("empty_tool_list");
    await db.delete(mcpOAuthTransactions).where(eq(mcpOAuthTransactions.id, transactionId));
    return { outcome: "connected", toolCount: tools.length, session };
  } catch {
    const authorizationUrl = oauth.authorizationUrl();
    if (authorizationUrl) return { outcome: "authorization_required", authorizationUrl: authorizationUrl.toString(), session };
    await db.delete(mcpOAuthTransactions).where(eq(mcpOAuthTransactions.id, transactionId));
    logger.warn({ provider: opts.providerSlug, category: "oauth_start_failed" }, "MCP OAuth start failed");
    return { outcome: "failed" };
  } finally {
    await client.close().catch(() => undefined);
  }
}

interface McpOAuthCallbackOutcome {
  ok: boolean;
  toolCount?: number;
  session?: McpOAuthSession;
}

/**
 * Second half of the shared handshake: exchange the authorization code,
 * reconnect, and list tools. Persists nothing — the caller writes the row in
 * the shape its connection type needs (registry vs custom).
 */
async function completeMcpOAuthCallback(opts: {
  providerSlug: string;
  serverUrl: string;
  session: McpOAuthSession;
  staticClient?: StaticOAuthClient | undefined;
  cimdUrl?: string | undefined;
  code: string;
}): Promise<McpOAuthCallbackOutcome> {
  const redirectUrl = oauthCallbackUrl();
  const oauth = createMcpOAuthProvider({
    serverUrl: opts.serverUrl,
    redirectUrl,
    session: opts.session,
    persist: async () => undefined,
    staticClient: opts.staticClient,
    clientMetadataUrl: opts.cimdUrl,
    saveStateHash: async () => undefined,
  });
  const client = new Client({ name: "lampcode-oauth-callback", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(opts.serverUrl), { authProvider: oauth.provider, fetch: secureMcpFetch, redirectPolicy: "same-origin" });
  try {
    await transport.finishAuth(opts.code);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await client.connect(transport as any);
    const { tools } = await client.listTools();
    if (tools.length === 0 || !opts.session.tokens?.access_token) {
      return { ok: false };
    }
    return { ok: true, toolCount: tools.length, session: opts.session };
  } catch {
    logger.warn({ provider: opts.providerSlug, category: "oauth_callback_failed" }, "MCP OAuth callback failed");
    return { ok: false };
  } finally {
    await client.close().catch(() => undefined);
  }
}

integrationsRouter.post("/mcp/:slug/oauth/start", async (c) => {
  const { id: userId } = c.get("authUser");
  const slug = c.req.param("slug");
  const provider = getMcpProvider(slug);
  if (!provider || !provider.supportsRealMCP) throw new AppError(404, "Unknown MCP provider", "UNKNOWN_PROVIDER");
  if (provider.authType !== "oauth") throw new AppError(400, "This provider does not use OAuth", "AUTH_METHOD_MISMATCH");
  const staticClient = staticMcpOAuthClient(slug);
  if (provider.slug === "github" && !staticClient) {
    throw new AppError(
      422,
      "GitHub MCP OAuth needs a pre-registered GitHub OAuth App — set GITHUB_MCP_CLIENT_ID and GITHUB_MCP_CLIENT_SECRET on the server (callback URL: MCP_OAUTH_REDIRECT_URL)",
      "OAUTH_CLIENT_NOT_CONFIGURED",
    );
  }
  const serverUrl = resolveServerUrl(provider, {});
  if (!serverUrl) throw new AppError(422, "Provider MCP URL is not configured", "INVALID_MCP_URL");

  const result = await runMcpOAuthHandshake({
    userId,
    providerSlug: slug,
    serverUrl,
    staticClient,
    cimdUrl: cimdClientMetadataUrl(slug),
  });
  if (result.outcome === "authorization_required" && result.authorizationUrl) {
    return c.json({ slug, status: "authorization_required", authorizationUrl: result.authorizationUrl }, 200);
  }
  if (result.outcome !== "connected" || !result.session) {
    throw new AppError(422, "The provider could not start MCP authorization", "OAUTH_START_FAILED");
  }
  const enc = encrypt(JSON.stringify({ ...result.session, oauth_access_token: result.session.tokens?.access_token }));
  await db.insert(userMcpConnections).values({
    id: randomUUID(), userId, providerSlug: slug,
    encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag,
    meta: { auth: "OAuth", url: new URL(serverUrl).host }, connectedAt: new Date(),
  }).onConflictDoUpdate({
    target: [userMcpConnections.userId, userMcpConnections.providerSlug],
    set: { encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag, meta: { auth: "OAuth", url: new URL(serverUrl).host }, connectedAt: new Date() },
  });
  return c.json({ slug, status: "connected", toolCount: result.toolCount }, 201);
});

function mcpOAuthReturnUrl(status: "connected" | "error", provider?: string, reason?: string): string {
  const target = new URL("/mcp", config.FRONTEND_URL ?? config.FRONTEND_ORIGIN);
  target.searchParams.set("mcp_oauth", status);
  if (provider) target.searchParams.set("provider", provider);
  if (reason) target.searchParams.set("reason", reason);
  return target.toString();
}

mcpOAuthCallbackRouter.get("/mcp/oauth/callback", async (c) => {
  const state = c.req.query("state");
  const code = c.req.query("code");
  if (!state) return c.redirect(mcpOAuthReturnUrl("error", undefined, "invalid_state"), 302);
  const now = new Date();
  const rows = await db.delete(mcpOAuthTransactions).where(and(
    eq(mcpOAuthTransactions.stateHash, hashOAuthState(state)),
    gt(mcpOAuthTransactions.expiresAt, now),
  )).returning();
  const pending = rows[0];
  if (!pending) return c.redirect(mcpOAuthReturnUrl("error", undefined, "invalid_state"), 302);
  if (c.req.query("error") || !code) return c.redirect(mcpOAuthReturnUrl("error", undefined, "cancelled"), 302);
  const session = decryptOAuthSession(pending);

  // Custom MCP servers ride the same transaction table under a
  // "custom:<slug>" provider key — their provider is built from the stored
  // server URL, and the finished row lands in the custom connections bucket.
  if (pending.providerSlug.startsWith("custom:")) {
    const slug = pending.providerSlug.slice("custom:".length);
    if (!session.tokens) return c.redirect(mcpOAuthReturnUrl("error", undefined, "authorization_failed"), 302);
    const result = await completeMcpOAuthCallback({
      providerSlug: pending.providerSlug,
      serverUrl: pending.serverUrl,
      session,
      code,
    });
    if (!result.ok || !result.session) {
      return c.redirect(mcpOAuthReturnUrl("error", undefined, "authorization_failed"), 302);
    }
    const name = result.session.customName ?? slug;
    const enc = encrypt(JSON.stringify({
      ...result.session,
      oauth_access_token: result.session.tokens?.access_token,
      mcpServerUrl: pending.serverUrl,
      authType: "oauth",
      name,
      description: result.session.customDescription ?? "",
    }));
    let urlHost = "";
    try { urlHost = new URL(pending.serverUrl).host; } catch { urlHost = pending.serverUrl; }
    await db.insert(userMcpConnections).values({
      id: randomUUID(), userId: pending.userId, providerSlug: slug,
      encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag,
      meta: { name, auth: "OAuth", url: urlHost }, isCustom: true, connectedAt: new Date(),
    }).onConflictDoUpdate({
      target: [userMcpConnections.userId, userMcpConnections.providerSlug],
      set: {
        encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag,
        meta: { name, auth: "OAuth", url: urlHost }, isCustom: true, connectedAt: new Date(),
      },
    });
    return c.redirect(mcpOAuthReturnUrl("connected", "custom"), 302);
  }

  const provider = getMcpProvider(pending.providerSlug);
  if (!provider || provider.authType !== "oauth") return c.redirect(mcpOAuthReturnUrl("error", pending.providerSlug, "provider_unavailable"), 302);
  const staticClient = staticMcpOAuthClient(pending.providerSlug);
  if (provider.slug === "github" && !staticClient) {
    return c.redirect(mcpOAuthReturnUrl("error", pending.providerSlug, "oauth_client_not_configured"), 302);
  }
  const result = await completeMcpOAuthCallback({
    providerSlug: pending.providerSlug,
    serverUrl: pending.serverUrl,
    session,
    staticClient,
    cimdUrl: cimdClientMetadataUrl(pending.providerSlug),
    code,
  });
  if (!result.ok || !result.session) {
    return c.redirect(mcpOAuthReturnUrl("error", pending.providerSlug, "no_tools"), 302);
  }
  const enc = encrypt(JSON.stringify({ ...result.session, oauth_access_token: result.session.tokens!.access_token }));
  await db.insert(userMcpConnections).values({
    id: randomUUID(), userId: pending.userId, providerSlug: pending.providerSlug,
    encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag,
    meta: { auth: "OAuth", url: new URL(pending.serverUrl).host }, connectedAt: new Date(),
  }).onConflictDoUpdate({
    target: [userMcpConnections.userId, userMcpConnections.providerSlug],
    set: { encryptedCreds: enc.encrypted, encryptedCredsIv: enc.iv, encryptedCredsTag: enc.tag, meta: { auth: "OAuth", url: new URL(pending.serverUrl).host }, connectedAt: new Date() },
  });
  return c.redirect(mcpOAuthReturnUrl("connected", pending.providerSlug), 302);
});

// POST /api/integrations/mcp/:slug/connect
integrationsRouter.post("/mcp/:slug/connect", async (c) => {
  const { id: userId } = c.get("authUser");
  const slug = c.req.param("slug");
  const provider = getMcpProvider(slug);
  if (!provider) throw new AppError(404, `Unknown provider: ${slug}`, "UNKNOWN_PROVIDER");

  const body = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON", "VALIDATION_ERROR");
  }) as Record<string, unknown>;

  // Normalise before storing so new rows never carry the envelope that made
  // the owner's GitHub connection invisible to every build.
  const creds = unwrapCreds(body);

  if (provider.authType === "oauth" && !provider.allowsApiKeyFallback) {
    throw new AppError(400, "Start the provider's OAuth flow instead", "OAUTH_REQUIRED");
  }

  const resolved = resolveMcpAuth(provider, creds);
  if (!resolved) throw new AppError(422, "Provider credentials or MCP endpoint are incomplete", "MCP_CREDENTIALS_INCOMPLETE");
  const health = await checkMcpServer(resolved);
  if (!health.ok) {
    logger.warn({ provider: slug, stage: health.stage, category: health.category }, "MCP provider validation failed");
    throw new AppError(422, `MCP connection failed during ${health.stage} (${health.category})`, "MCP_CONNECT_FAILED");
  }

  // Encrypt all creds as one blob
  const enc = encrypt(JSON.stringify(creds));

  // Extract non-secret display fields
  const meta: Record<string, string> = {};
  for (const field of provider.credentialFields) {
    if (field.type === "password") continue;
    const v = creds[field.key];
    if (typeof v === "string" && v) {
      if (field.type === "url") {
        try {
          meta[field.key] = new URL(v).host;
        } catch {
          meta[field.key] = v;
        }
      } else {
        meta[field.key] = v;
      }
    }
  }

  const id = randomUUID();
  const now = new Date();
  await db.insert(userMcpConnections).values({
    id,
    userId,
    providerSlug: slug,
    encryptedCreds: enc.encrypted,
    encryptedCredsIv: enc.iv,
    encryptedCredsTag: enc.tag,
    meta,
    connectedAt: now,
  }).onConflictDoUpdate({
    target: [userMcpConnections.userId, userMcpConnections.providerSlug],
    set: {
      encryptedCreds: enc.encrypted,
      encryptedCredsIv: enc.iv,
      encryptedCredsTag: enc.tag,
      meta,
      connectedAt: now,
    },
  });

  logger.info({ userId, slug }, "MCP provider connected");
  return c.json({ slug, status: "connected", toolCount: health.toolCount, meta }, 201);
});

// DELETE /api/integrations/mcp/:slug
integrationsRouter.delete("/mcp/:slug", async (c) => {
  const { id: userId } = c.get("authUser");
  const slug = c.req.param("slug");
  await db
    .delete(userMcpConnections)
    .where(and(eq(userMcpConnections.userId, userId), eq(userMcpConnections.providerSlug, slug)));
  return c.json({ success: true });
});

// GET /api/integrations/mcp/diagnose — the runtime truth behind "agent ko tools
// kyun nahi mil rahay". Read-only: stored connection rows, each resolved server
// with its discovery result (what the model would receive on a prompt that
// names the service), discovery failures, and the summary integrations_status
// reports. No secrets — only key-shape facts (hasOAuthSession, header count).
// A user-facing answer comes from this one URL instead of a log-archaeology
// session: an empty storedRows list means connects never persisted; a row with
// toolsDiscovered=0 plus a failures entry means discovery/auth is failing; a
// healthy list means the model is receiving the tools and the problem is
// elsewhere (routing or prompt).
integrationsRouter.get("/mcp/diagnose", async (c) => {
  const { id: userId } = c.get("authUser");
  const rows = await db
    .select()
    .from(userMcpConnections)
    .where(eq(userMcpConnections.userId, userId));
  const servers = await getConnectedMcpServers(userId);
  const { report, failures } = await classifyMcpServers(servers);
  const resolvedServers = servers.map((s) => {
    const tools = report.filter((r) => r.serverSlug === s.slug);
    return {
      slug: s.slug,
      url: s.url,
      hasOAuthSession: Boolean(s.oauthSession),
      authHeaderCount: Object.keys(s.authHeaders ?? {}).length,
      toolsDiscovered: tools.length,
      readOffered: tools.filter((t) => t.allowed).length,
      writeGated: tools.filter((t) => !t.allowed).length,
      readToolNames: tools.filter((t) => t.allowed).map((t) => t.toolName).slice(0, 20),
    };
  });
  const summary = await getConnectedServicesSummary(userId).catch(() => []);
  return c.json({
    storedRows: rows.map((r) => ({
      slug: r.providerSlug,
      isCustom: r.isCustom,
      meta: r.meta ?? null,
      connectedAt: r.connectedAt ? r.connectedAt.toISOString() : null,
    })),
    resolvedServers,
    discoveryFailures: failures,
    connectedServicesSummary: summary,
  });
});

// GET /api/integrations/mcp — list connected providers
integrationsRouter.get("/mcp", async (c) => {
  const { id: userId } = c.get("authUser");
  const rows = await db
    .select({
      providerSlug: userMcpConnections.providerSlug,
      meta: userMcpConnections.meta,
      connectedAt: userMcpConnections.connectedAt,
    })
    .from(userMcpConnections)
    .where(eq(userMcpConnections.userId, userId));
  return c.json({ connected: rows });
});

// ── Helper: get connected MCP servers ready for Anthropic beta ────────────────

export interface ActiveMcpServer {
  slug: string;
  name: string;
  url: string;
  /** null for mcp_url authType — the token is already embedded in the URL */
  authToken: string | null;
  /** Fully resolved auth headers shared by discovery and local execution. */
  authHeaders?: Record<string, string> | undefined;
  oauthSession?: McpOAuthSession | undefined;
  persistOAuthSession?: ((session: McpOAuthSession) => Promise<void>) | undefined;
  oauthRedirectUrl?: string | undefined;
  /** A server on the user's own machine (local-hub.ts): an already-connected
   *  client, shared for the life of the process and NEVER closed by a caller.
   *  When present it replaces the URL entirely — a stdio server has none. */
  localClient?: (() => Promise<import("@modelcontextprotocol/sdk/client/index.js").Client>) | undefined;
  /** Values to scrub from anything this server returns: a local server's
   *  credentials live in its env, which none of the fields above carry. */
  redact?: readonly string[] | undefined;
}

/**
 * Returns all connected MCP providers for a user with decrypted creds,
 * ready to pass directly to Anthropic's beta mcp_servers param.
 * Only returns providers that supportsRealMCP = true AND have a resolvable URL.
 *
 * For mcp_url authType the token is embedded in the URL — authToken is null.
 */
/**
 * Unwrap a `{ creds: { ... } }` envelope.
 *
 * The connect handler encrypts the request body verbatim, and a client that
 * posts `{ creds: { github_token: "..." } }` instead of `{ github_token: "..." }`
 * therefore stores the envelope. Measured on 2026-10-04: the owner's GitHub
 * connection had `storedKeys: ["creds"]` while the registry expected
 * `github_token`, so every lookup missed and the server silently never reached
 * a build — connected in the UI, absent from every dispatch.
 *
 * Unwrapping on READ fixes rows already stored, which matters because the
 * alternative is asking every affected user to reconnect. No provider declares
 * a credential field named `creds`, so a lone `creds` key holding an object is
 * unambiguously the envelope and never a real credential.
 */
function unwrapCreds(parsed: Record<string, unknown>): Record<string, string> {
  const keys = Object.keys(parsed);
  const inner = parsed["creds"];
  if (keys.length === 1 && keys[0] === "creds" && inner !== null && typeof inner === "object") {
    return inner as Record<string, string>;
  }
  return parsed as Record<string, string>;
}

export async function getConnectedMcpServers(userId: string): Promise<ActiveMcpServer[]> {
  const rows = await db
    .select()
    .from(userMcpConnections)
    .where(eq(userMcpConnections.userId, userId));

  const servers: ActiveMcpServer[] = [];

  for (const row of rows) {
    try {
      const creds = unwrapCreds(
        JSON.parse(
          decrypt({
            encrypted: row.encryptedCreds,
            iv: row.encryptedCredsIv,
            tag: row.encryptedCredsTag,
          }),
        ) as Record<string, unknown>,
      );

      // Custom MCPs: metadata is stored in encrypted creds
      if (row.isCustom) {
        const url = creds["mcpServerUrl"];
        if (!url) continue;
        // Custom OAuth rows carry a full OAuth session (tokens, client
        // registration, PKCE verifier) saved by the /mcp/custom/oauth flow.
        // They refresh through the same oauthSession path as registry
        // providers; token-based custom rows fall through to static headers.
        if (creds["authType"] === "oauth" && typeof creds["oauth_access_token"] === "string" && creds["oauth_access_token"]) {
          const safe = safeRemoteUrl(url);
          if (!safe) continue;
          servers.push({
            slug: row.providerSlug,
            name: creds["name"] ?? row.providerSlug,
            url: safe.toString(),
            authToken: null,
            authHeaders: {},
            oauthSession: creds as unknown as McpOAuthSession,
            oauthRedirectUrl: config.MCP_OAUTH_REDIRECT_URL,
            persistOAuthSession: async (session: McpOAuthSession) => {
              const enc = encrypt(JSON.stringify({ ...session, oauth_access_token: session.tokens?.access_token }));
              await db.update(userMcpConnections).set({
                encryptedCreds: enc.encrypted,
                encryptedCredsIv: enc.iv,
                encryptedCredsTag: enc.tag,
              }).where(eq(userMcpConnections.id, row.id));
            },
          });
          continue;
        }
        const resolved = resolveCustomMcpAuth({
          url,
          authType: creds["authType"],
          token: creds["token"],
          headerName: creds["authHeader"],
        });
        if (!resolved) continue;
        servers.push({
          slug: row.providerSlug,
          name: creds["name"] ?? row.providerSlug,
          url: resolved.url,
          authToken: null,
          authHeaders: resolved.headers,
        });
        continue;
      }

      const provider = getMcpProvider(row.providerSlug);
      if (!provider) {
        logger.warn({ userId, slug: row.providerSlug }, "[mcp] connected provider is not in the registry — skipped");
        continue;
      }
      if (!provider.supportsRealMCP) {
        logger.info({ userId, slug: row.providerSlug }, "[mcp] provider is REST-only, not an MCP server — skipped");
        continue;
      }

      const resolved = resolveMcpAuth(provider, creds);
      if (!resolved) {
        logger.warn({ userId, slug: row.providerSlug }, "[mcp] could not resolve a server URL — skipped");
        continue;
      }
      // GitHub rows connected before the OAuth flip hold a PAT, not an OAuth
      // session. They keep running as bearer connections until reconnect, so
      // the registry change never breaks a working connection.
      const legacyGithubPat = provider.slug === "github"
        && typeof creds["github_token"] === "string"
        && Boolean(creds["github_token"].trim());
      // Supabase rows from the dedicated PAT route hold { accessToken } and no
      // OAuth session; mcp.supabase.com accepts the PAT as a bearer header, so
      // they run as static-bearer connections until their owner reconnects.
      const legacySupabasePat = provider.slug === "supabase"
        && typeof creds["accessToken"] === "string"
        && Boolean(creds["accessToken"].trim())
        && !creds["oauth_access_token"];
      const isOAuth = provider.authType === "oauth" && !legacyGithubPat && !legacySupabasePat;
      servers.push({
        slug: row.providerSlug,
        name: provider.name,
        url: resolved.url,
        authToken: null,
        authHeaders: isOAuth
          ? {}
          : legacyGithubPat
            ? { Authorization: `Bearer ${(creds["github_token"] as string).trim()}` }
            : resolved.headers,
        ...(isOAuth ? {
          oauthSession: creds as McpOAuthSession,
          oauthRedirectUrl: config.MCP_OAUTH_REDIRECT_URL,
          persistOAuthSession: async (session: McpOAuthSession) => {
            const enc = encrypt(JSON.stringify({ ...session, oauth_access_token: session.tokens?.access_token }));
            await db.update(userMcpConnections).set({
              encryptedCreds: enc.encrypted,
              encryptedCredsIv: enc.iv,
              encryptedCredsTag: enc.tag,
            }).where(eq(userMcpConnections.id, row.id));
          },
        } : {}),
      });
    } catch (err) {
      logger.warn({ userId, slug: row.providerSlug, err }, "Failed to decrypt MCP creds");
    }
  }

  // Older releases stored some provider credentials in user_integrations.
  // Keep those connections usable, while the MCP table wins when both exist.
  const resolvedSlugs = new Set(servers.map((server) => server.slug));
  const legacyRows = await db.select().from(userIntegrations).where(eq(userIntegrations.userId, userId));
  for (const row of legacyRows) {
    if (row.status !== "connected" || resolvedSlugs.has(row.provider)) continue;
    const provider = getMcpProvider(row.provider);
    const cfg = row.config;
    if (!provider?.supportsRealMCP || !cfg.encryptedCreds || !cfg.encryptedCredsIv || !cfg.encryptedCredsTag) continue;
    try {
      const creds = JSON.parse(decrypt({ encrypted: cfg.encryptedCreds, iv: cfg.encryptedCredsIv, tag: cfg.encryptedCredsTag })) as Record<string, string>;
      const resolved = resolveMcpAuth(provider, creds);
      if (!resolved) continue;
      servers.push({ slug: row.provider, name: provider.name, url: resolved.url, authToken: null, authHeaders: resolved.headers });
      resolvedSlugs.add(row.provider);
    } catch {
      logger.warn({ userId, provider: row.provider, stage: "legacy_credential_decrypt" }, "Legacy MCP credential could not be read");
    }
  }

  logger.info(
    { userId, resolved: servers.map((s) => s.slug), rows: rows.length },
    "[mcp] connected servers resolved for this request",
  );
  return servers;
}

