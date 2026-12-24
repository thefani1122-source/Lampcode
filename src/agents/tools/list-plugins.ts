import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client.js";
import { userPlugins } from "../../db/schema.js";
import { normalizeUserPluginRecordId, type PluginCapabilityDescriptor } from "../user-plugins.js";
import type { ToolHandler } from "./registry.js";
import { skillLibrary } from "../skill-library.js";
import { formatPluginIndex } from "./library-format.js";
import { localListPlugins } from "./library-local.js";
import type { ToolExecutionContext } from "../tools.js";

export const listPluginsHandler: ToolHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<string> => {
  if (!ctx.userId) return "Installed plugins are unavailable because this dispatch has no authenticated user context.";

  const requestedPluginId = args["plugin_id"] === undefined || args["plugin_id"] === ""
    ? null
    : normalizeUserPluginRecordId(args["plugin_id"]);
  if (args["plugin_id"] !== undefined && args["plugin_id"] !== "" && !requestedPluginId) {
    return "Error: plugin_id must be the displayed plugin:<uuid> identifier or its raw UUID.";
  }

  const library = skillLibrary();
  if (library) return localListPlugins(library, ctx.userId, requestedPluginId);
  const rows = await db.select({
    id: userPlugins.id, name: userPlugins.name, description: userPlugins.description,
    version: userPlugins.version, revision: userPlugins.revision, sourceCommit: userPlugins.sourceCommit,
    capabilities: userPlugins.capabilities,
    enabled: userPlugins.enabled,
  }).from(userPlugins).where(requestedPluginId
    ? and(eq(userPlugins.userId, ctx.userId), eq(userPlugins.id, requestedPluginId))
    : eq(userPlugins.userId, ctx.userId))
    .orderBy(desc(userPlugins.updatedAt)).limit(requestedPluginId ? 1 : 21).catch(() => null);

  if (!rows) return "The plugin library could not be queried. The server may need the user_plugins database migration.";
  return formatPluginIndex(rows.map((row) => ({
    ...row,
    capabilities: (Array.isArray(row.capabilities) ? row.capabilities : []) as PluginCapabilityDescriptor[],
  })), requestedPluginId);
};
