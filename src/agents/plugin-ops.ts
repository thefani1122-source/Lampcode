/**
 * Enable, disable, uninstall and roll back an installed plugin.
 *
 * WHY THIS IS NOT INSIDE THE AGENT TOOL. These four operations are now reached
 * two ways — the agent's `manage_plugin` tool and the Tools page's HTTP routes —
 * and the rollback in particular is not obvious code: it restores the last
 * snapshot, drops it from the history, bumps the revision, and does it all
 * under an optimistic check on the revision it read, so two rollbacks racing
 * cannot both apply. Written twice, the second copy drifts. That is the single
 * most frequent bug class in this repository (CLAUDE.md bite #4), so the
 * operation lives once and both callers format its result.
 *
 * The result is a value, not a sentence: the tool turns it into text for a
 * model and the route turns it into JSON for a page, and neither has to parse
 * the other's prose.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { logger } from "../server/logger.js";
import { userPlugins } from "../db/schema.js";
import { USER_PLUGIN_MAX_HISTORY, type PluginCapabilityDescriptor } from "./user-plugins.js";

export type PluginAction = "enable" | "disable" | "uninstall" | "rollback";

export const PLUGIN_ACTIONS: readonly PluginAction[] = ["enable", "disable", "uninstall", "rollback"];

export function isPluginAction(value: unknown): value is PluginAction {
  return typeof value === "string" && (PLUGIN_ACTIONS as readonly string[]).includes(value);
}

export type PluginOpResult =
  | { ok: true; action: "enable" | "disable"; name: string; enabled: boolean }
  | { ok: true; action: "uninstall"; name: string }
  | { ok: true; action: "rollback"; name: string; version: string; revision: number }
  | { ok: false; code: "not-found" | "no-snapshot" | "conflict" | "failed"; message: string };

interface PreviousSnapshot extends Record<string, unknown> {
  name: string; description: string; publisher: string; license: string; repository: string;
  version: string; sourceCommit: string; manifest: Record<string, unknown>;
  files: Record<string, string>; capabilities: PluginCapabilityDescriptor[]; contentHash: string;
  enabled?: boolean;
}

export async function managePluginRecord(
  userId: string,
  pluginId: string,
  action: PluginAction,
): Promise<PluginOpResult> {
  const rows = await db.select({
    id: userPlugins.id, name: userPlugins.name, revision: userPlugins.revision,
    updatedAt: userPlugins.updatedAt, previousVersions: userPlugins.previousVersions,
  }).from(userPlugins).where(and(eq(userPlugins.id, pluginId), eq(userPlugins.userId, userId))).limit(1);
  const row = rows[0];
  if (!row) return { ok: false, code: "not-found", message: "That plugin is not installed in this library." };

  if (action === "uninstall") {
    const removed = await db.delete(userPlugins)
      .where(and(eq(userPlugins.id, pluginId), eq(userPlugins.userId, userId)))
      .returning({ id: userPlugins.id });
    if (!removed[0]) return { ok: false, code: "failed", message: "The plugin could not be uninstalled." };
    logger.info({ userId, pluginId, action }, "Plugin package uninstalled");
    return { ok: true, action: "uninstall", name: row.name };
  }

  if (action === "enable" || action === "disable") {
    const enabled = action === "enable";
    const updated = await db.update(userPlugins)
      .set({ enabled, updatedAt: new Date() })
      .where(and(eq(userPlugins.id, pluginId), eq(userPlugins.userId, userId)))
      .returning({ name: userPlugins.name, enabled: userPlugins.enabled });
    if (!updated[0]) return { ok: false, code: "failed", message: "The plugin state could not be changed." };
    logger.info({ userId, pluginId, action, enabled }, "Plugin package state changed");
    return { ok: true, action, name: updated[0].name, enabled: updated[0].enabled };
  }

  const history = (Array.isArray(row.previousVersions) ? row.previousVersions : []) as PreviousSnapshot[];
  const previous = history.at(-1);
  if (!previous) {
    return { ok: false, code: "no-snapshot", message: "No previous version of this plugin is stored, so there is nothing to roll back to." };
  }
  const updated = await db.update(userPlugins).set({
    name: previous.name, description: previous.description, publisher: previous.publisher,
    license: previous.license, repository: previous.repository, version: previous.version,
    revision: sql`${userPlugins.revision} + 1`, sourceCommit: previous.sourceCommit,
    manifest: previous.manifest, files: previous.files,
    capabilities: previous.capabilities as PluginCapabilityDescriptor[],
    contentHash: previous.contentHash,
    previousVersions: history.slice(0, -1).slice(-USER_PLUGIN_MAX_HISTORY),
    enabled: previous.enabled ?? true, updatedAt: new Date(),
  }).where(and(
    eq(userPlugins.id, pluginId),
    eq(userPlugins.userId, userId),
    // The revision this decision was made on. Without it, two rollbacks
    // racing would both apply and the second would restore a snapshot the
    // first had already consumed.
    eq(userPlugins.revision, row.revision),
  )).returning({ name: userPlugins.name, version: userPlugins.version, revision: userPlugins.revision });
  if (!updated[0]) {
    return { ok: false, code: "conflict", message: "The plugin changed while the rollback was being applied. Refresh and try again." };
  }
  logger.info({ userId, pluginId, action, restoredVersion: updated[0].version, revision: updated[0].revision }, "Plugin package rolled back");
  return { ok: true, action: "rollback", name: updated[0].name, version: updated[0].version, revision: updated[0].revision };
}
