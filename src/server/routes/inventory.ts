/**
 * What this user HAS: the tools the agent wrote for them, and the plugins they
 * installed.
 *
 * Why it is one router and not two. A user asking "what do I have?" is asking
 * one question, and the answer has two halves that are stored differently —
 * self-authored tools in `user_skills` (source `self-authored`), plugin
 * packages in `user_plugins`. Serving both from `/api/inventory` keeps the
 * page one request, and keeps the two halves' shapes decided in one file.
 *
 * Nothing here runs a tool or loads a capability. It reads, and it lets the
 * user turn things off, remove them, or put a plugin back to its previous
 * version — the same four plugin operations the agent has, through the same
 * implementation (`plugin-ops.ts`), so the page and the agent cannot disagree.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { db } from "../../db/client.js";
import { userPlugins, userSkills } from "../../db/schema.js";
import { MANIFEST_FILE, SELF_TOOL_SOURCE } from "../../agents/tool-manifest.js";
import { toToolInventoryItem } from "../../agents/user-tools.js";
import { toPluginInventoryItem } from "../../agents/user-plugins.js";
import { isPluginAction, managePluginRecord, type PluginOpResult } from "../../agents/plugin-ops.js";
import { requireAuth } from "../../auth/middleware.js";
import { AppError } from "../middleware/error-handler.js";
import { readBoundedJson } from "./bounded-json.js";

export const inventoryRouter = new Hono();
inventoryRouter.use("/*", requireAuth);

const MAX_STATE_REQUEST_BYTES = 4 * 1024;
const enabledSchema = z.object({ enabled: z.boolean() });
const pluginActionSchema = z.object({ action: z.string() });

/** One page's worth. Beyond this the page needs paging, not a bigger number. */
const LIST_LIMIT = 200;

async function readState(c: Context): Promise<boolean> {
  const parsed = enabledSchema.safeParse(
    await readBoundedJson(c, MAX_STATE_REQUEST_BYTES, "Request body is too large.", "REQUEST_TOO_LARGE"),
  );
  if (!parsed.success) throw new AppError(400, "Send { enabled: true } or { enabled: false }.", "VALIDATION_ERROR");
  return parsed.data.enabled;
}

// GET /api/inventory — both halves, in one request.
inventoryRouter.get("/", async (c) => {
  const { id: userId } = c.get("authUser");

  const [toolRows, pluginRows] = await Promise.all([
    db.select({
      id: userSkills.id, slug: userSkills.slug, name: userSkills.name,
      description: userSkills.description, revision: userSkills.revision,
      enabled: userSkills.enabled, contentHash: userSkills.contentHash,
      // Only the MANIFEST is pulled, not the tool's code. A tool's entry and
      // test files are up to 24 KiB each, and the list needs none of it — but
      // the manifest is where the hosts and secret names come from, so it
      // cannot be left out either. `->>` extracts that one key in Postgres.
      manifest: sql<string | null>`${userSkills.resources} ->> ${MANIFEST_FILE}`,
      resourcePaths: userSkills.resourcePaths,
      createdAt: userSkills.createdAt, updatedAt: userSkills.updatedAt,
    })
      .from(userSkills)
      .where(and(eq(userSkills.userId, userId), eq(userSkills.source, SELF_TOOL_SOURCE)))
      .orderBy(desc(userSkills.updatedAt))
      .limit(LIST_LIMIT),
    db.select({
      id: userPlugins.id, pluginId: userPlugins.pluginId, name: userPlugins.name,
      description: userPlugins.description, version: userPlugins.version,
      revision: userPlugins.revision, publisher: userPlugins.publisher,
      license: userPlugins.license, repository: userPlugins.repository,
      sourceCommit: userPlugins.sourceCommit, capabilities: userPlugins.capabilities,
      previousVersions: userPlugins.previousVersions, enabled: userPlugins.enabled,
      installedAt: userPlugins.installedAt, updatedAt: userPlugins.updatedAt,
    })
      .from(userPlugins)
      .where(eq(userPlugins.userId, userId))
      .orderBy(desc(userPlugins.updatedAt))
      .limit(LIST_LIMIT),
  ]);

  return c.json({
    tools: toolRows.map((row) => ({
      ...toToolInventoryItem({
        ...row,
        resources: row.manifest === null ? {} : { [MANIFEST_FILE]: row.manifest },
      }),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    plugins: pluginRows.map((row) => ({
      ...toPluginInventoryItem(row),
      installedAt: row.installedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
  });
});

// GET /api/inventory/tools/:id — the tool's own files, for reading.
inventoryRouter.get("/tools/:id", async (c) => {
  const { id: userId } = c.get("authUser");
  const rows = await db.select({
    id: userSkills.id, slug: userSkills.slug, name: userSkills.name,
    description: userSkills.description, revision: userSkills.revision,
    enabled: userSkills.enabled, contentHash: userSkills.contentHash,
    resources: userSkills.resources, resourcePaths: userSkills.resourcePaths,
    updatedAt: userSkills.updatedAt,
  })
    .from(userSkills)
    .where(and(
      eq(userSkills.id, c.req.param("id")),
      eq(userSkills.userId, userId),
      // Scoped to tools here, as the skill routes are scoped away from them.
      eq(userSkills.source, SELF_TOOL_SOURCE),
    ))
    .limit(1);
  const row = rows[0];
  if (!row) throw new AppError(404, "Tool not found.", "NOT_FOUND");
  return c.json({
    tool: {
      ...toToolInventoryItem(row),
      files: row.resources ?? {},
      updatedAt: row.updatedAt.toISOString(),
    },
  });
});

// PATCH /api/inventory/tools/:id — turn one off without deleting it.
inventoryRouter.patch("/tools/:id", async (c) => {
  const { id: userId } = c.get("authUser");
  const enabled = await readState(c);
  const rows = await db.update(userSkills)
    .set({ enabled, updatedAt: new Date() })
    .where(and(
      eq(userSkills.id, c.req.param("id")),
      eq(userSkills.userId, userId),
      eq(userSkills.source, SELF_TOOL_SOURCE),
    ))
    .returning({ id: userSkills.id, slug: userSkills.slug, enabled: userSkills.enabled });
  if (!rows[0]) throw new AppError(404, "Tool not found.", "NOT_FOUND");
  return c.json({ tool: rows[0] });
});

// DELETE /api/inventory/tools/:id
inventoryRouter.delete("/tools/:id", async (c) => {
  const { id: userId } = c.get("authUser");
  const rows = await db.delete(userSkills)
    .where(and(
      eq(userSkills.id, c.req.param("id")),
      eq(userSkills.userId, userId),
      eq(userSkills.source, SELF_TOOL_SOURCE),
    ))
    .returning({ id: userSkills.id });
  if (!rows[0]) throw new AppError(404, "Tool not found.", "NOT_FOUND");
  return c.json({ success: true });
});

/** The HTTP status each plugin refusal deserves. */
function pluginFailureStatus(code: Extract<PluginOpResult, { ok: false }>["code"]): 404 | 409 | 500 {
  if (code === "not-found") return 404;
  if (code === "conflict" || code === "no-snapshot") return 409;
  return 500;
}

// POST /api/inventory/plugins/:id — enable, disable, uninstall or rollback.
inventoryRouter.post("/plugins/:id", async (c) => {
  const { id: userId } = c.get("authUser");
  const parsed = pluginActionSchema.safeParse(
    await readBoundedJson(c, MAX_STATE_REQUEST_BYTES, "Request body is too large.", "REQUEST_TOO_LARGE"),
  );
  if (!parsed.success || !isPluginAction(parsed.data.action)) {
    throw new AppError(400, "action must be enable, disable, uninstall or rollback.", "VALIDATION_ERROR");
  }
  const result = await managePluginRecord(userId, c.req.param("id"), parsed.data.action);
  if (!result.ok) throw new AppError(pluginFailureStatus(result.code), result.message, "PLUGIN_ACTION_FAILED");
  return c.json({ result });
});
