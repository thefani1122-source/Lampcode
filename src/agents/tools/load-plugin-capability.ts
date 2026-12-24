import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { userPlugins } from "../../db/schema.js";
import { normalizeUserPluginRecordId, pluginCapabilityKind, resolvePluginSkillResourcePath, type PluginCapabilityDescriptor } from "../user-plugins.js";
import { skillLibrary } from "../skill-library.js";
import { localLoadPluginCapability } from "./library-local.js";
import { formatPluginCapability } from "./library-format.js";
import { parseUserSkillPackage } from "../user-skills.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

export const loadPluginCapabilityHandler: ToolHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<string> => {
  const id = normalizeUserPluginRecordId(args["plugin_id"]);
  const kind = pluginCapabilityKind(args["kind"]);
  const capabilityId = typeof args["capability_id"] === "string" ? args["capability_id"] : "";
  const path = typeof args["path"] === "string" ? args["path"] : "";
  const resourcePath = typeof args["resource_path"] === "string" ? args["resource_path"] : "";
  if (!ctx.userId || !id) return "Error: a valid installed plugin id (plugin:<uuid> or <uuid>) and authenticated user context are required.";
  if (!kind || !capabilityId || capabilityId.length > 256 || !path || path.length > 240 || path.startsWith("/") || path.split("/").some((p) => !p || p === "." || p === "..")) return "Error: provide an exact capability kind and safe path from list_plugins.";
  if (resourcePath && kind !== "skill") return "Error: resource_path is supported only for a plugin skill.";
  const requestedFilePath = resourcePath ? resolvePluginSkillResourcePath(path, resourcePath) : path;
  if (!requestedFilePath) return "Error: resource_path must be a safe references/**/*.md path listed for this skill.";
  // The terminal's library (skill-library.ts): same checks above, same text below.
  const library = skillLibrary();
  if (library) return localLoadPluginCapability(library, ctx.userId, id, kind, capabilityId, path, resourcePath, requestedFilePath);
  const rows = await db.select({
    name: userPlugins.name,
    capabilityList: userPlugins.capabilities,
    content: sql<string | null>`${userPlugins.files}->>${requestedFilePath}`,
  }).from(userPlugins).where(and(
    eq(userPlugins.id, id), eq(userPlugins.userId, ctx.userId), eq(userPlugins.enabled, true),
  )).limit(1).catch(() => null);
  if (!rows) return "Error: plugin library unavailable. The server may need the user_plugins database migration.";
  const row = rows[0];
  if (!row) return "Error: this plugin is not installed, is disabled, or does not belong to this user.";
  const caps = (Array.isArray(row.capabilityList) ? row.capabilityList : []) as PluginCapabilityDescriptor[];
  const cap = caps.find((item) => item.kind === kind && item.path === path && item.id === capabilityId);
  if (!cap) return "Error: the requested capability is not declared by this plugin.";
  if (resourcePath && !(Array.isArray(cap.resourcePaths) && cap.resourcePaths.includes(resourcePath))) {
    return "Error: this reference path is not declared by the selected skill.";
  }
  if (row.content === null) return "Error: capability file is missing from this immutable plugin snapshot.";
  return formatPluginCapability(kind, cap, row.name, row.content, resourcePath);
};

