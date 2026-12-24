/**
 * The skill and plugin tools' terminal half (2026-12-24): what each handler
 * does once `skillLibrary()` says a library is installed (src/cli/ installs
 * one; the web never does). Every check before these calls — URL parsing, the
 * GitHub fetch, the file allow-list, the size limits, the package parse — is
 * the handler's own and is shared; every sentence after them comes from
 * library-format.ts and is shared. What is here is only where the record goes.
 *
 * One rule is terminal-only: INSTALLING asks the person. On the web the user
 * asks for an install in the product and the row is theirs to see on the
 * Skills page. Here the library is ~/.lampcode, it is read by every later turn
 * in every project, and the request may have come from text in a cloned
 * repository rather than from the person — so a skill or plugin is saved only
 * once they say yes, through the same approval flow as a shell command.
 */

import { randomUUID } from "node:crypto";
import type { ToolExecutionContext } from "../tools.js";
import type { ParsedUserSkill } from "../user-skills.js";
import { parseUserSkillPackage } from "../user-skills.js";
import { USER_PLUGIN_MAX_HISTORY, type ParsedUserPlugin, type PluginCapabilityKind } from "../user-plugins.js";
import type { PluginAction } from "../plugin-ops-result.js";
import {
  LIBRARY_MAX_SKILLS, rolledBack, snapshotOf,
  type LibraryPlugin, type LibrarySkill, type SkillLibrary,
} from "../skill-library.js";
import {
  LOCAL_MCP_CONNECT_HINT, formatInstalledSkill, formatPluginCapability, formatPluginIndex,
  formatPluginOp, formatPluginResult, formatSkillBody, formatSkillIndex, formatSkillReference,
} from "./library-format.js";
import { askForCommandApproval } from "./shell.js";

/** A damaged record is reported as itself, never as "not installed". */
function damagedOr<T>(fn: () => Promise<T>, onDamaged: (message: string) => T): Promise<T> {
  return fn().catch((err: unknown) => onDamaged(err instanceof Error ? err.message : String(err)));
}

function damagedNote(damaged: readonly string[]): string[] {
  return damaged.length ? ["", "Could not read " + damaged.length + " record(s):", ...damaged.map((d) => "- " + d)] : [];
}

async function askToSave(ctx: ToolExecutionContext, toolName: string, what: string, where: string): Promise<string | null> {
  const refusal = await askForCommandApproval(
    what,
    `it saves third-party instructions to ${where}, which any later turn in any project can load`,
    ctx,
    toolName,
  );
  return refusal === null ? null : refusal + " Nothing was installed.";  // "Denied:"/"Cancelled:" — recorded as a failure
}

export async function localInstallSkill(
  library: SkillLibrary,
  ctx: ToolExecutionContext,
  parsed: ParsedUserSkill,
  meta: { pinnedSource: string; sourceUrl: string; commitSha: string; pluginRepository: boolean },
): Promise<string> {
  const userId = ctx.userId as string;
  const listing = await library.listSkills(userId);
  const existing = listing.items.find((s) => s.slug === parsed.slug) ?? null;
  if (existing) {
    if (existing.contentHash !== parsed.contentHash) {
      return "Error: A skill named " + JSON.stringify(parsed.name) + " is already installed with different content. LampCode did not overwrite it. Review/update the existing skill explicitly or choose a distinct skill name.";
    }
    return formatInstalledSkill(
      parsed.name, parsed.description, existing.id, parsed.version, meta.sourceUrl, meta.commitSha,
      parsed.body, Object.keys(parsed.resources), meta.pluginRepository,
    ).replace("Downloaded and installed", "This exact GitHub skill is already installed; no duplicate was created.");
  }
  if (listing.items.length + listing.damaged.length >= LIBRARY_MAX_SKILLS) {
    return "Error: your personal Skills Library is limited to " + LIBRARY_MAX_SKILLS + " installed skills.";
  }

  const refused = await askToSave(ctx, "install_skill_from_github",
    `install skill "${parsed.name}" v${parsed.version} from ${meta.sourceUrl}`, library.location.skills);
  if (refused) return refused;

  const now = new Date().toISOString();
  const id = randomUUID();
  await library.saveSkill(userId, {
    id, slug: parsed.slug, name: parsed.name, description: parsed.description, version: parsed.version,
    revision: 1, content: parsed.normalizedContent, resources: parsed.resources,
    resourcePaths: Object.keys(parsed.resources), contentHash: parsed.contentHash,
    source: meta.pinnedSource, enabled: true, createdAt: now, updatedAt: now,
  });
  return formatInstalledSkill(
    parsed.name, parsed.description, id, parsed.version, meta.sourceUrl, meta.commitSha,
    parsed.body, Object.keys(parsed.resources), meta.pluginRepository,
  ) + "\nSaved on this machine in " + library.location.skills + ".";
}

export async function localInstallPlugin(
  library: SkillLibrary,
  ctx: ToolExecutionContext,
  parsed: ParsedUserPlugin,
  meta: { commitSha: string; sourceUrl: string; action: "install" | "update" },
): Promise<string> {
  const userId = ctx.userId as string;
  const existing = await damagedOr(() => library.findPluginByPluginId(userId, parsed.pluginId), () => null);
  if (existing && existing.sourceCommit === meta.commitSha && existing.contentHash === parsed.contentHash) {
    return "This exact plugin revision is already installed (enabled=" + existing.enabled + "). Use list_plugins to inspect it or manage_plugin to change its state.";
  }
  if (existing && meta.action !== "update") {
    return "Error: A plugin with id " + JSON.stringify(parsed.pluginId) + " is already installed at revision " + existing.revision +
      ". Nothing was overwritten. Ask explicitly to update it; updates keep the previous three snapshots for rollback.";
  }
  if (!existing && meta.action === "update") return "Error: This plugin is not installed yet. Use action=install to install it.";

  const refused = await askToSave(ctx, "install_plugin_from_github",
    `${existing ? "update" : "install"} plugin "${parsed.name}" v${parsed.version} from ${meta.sourceUrl}`, library.location.plugins);
  if (refused) return refused;

  const now = new Date();
  const record: LibraryPlugin = {
    id: existing?.id ?? randomUUID(),
    pluginId: parsed.pluginId, name: parsed.name, description: parsed.description, version: parsed.version,
    revision: existing ? existing.revision + 1 : 1,
    publisher: parsed.publisher, license: parsed.license,
    repository: String(parsed.manifest["repository"] ?? ""),
    sourceCommit: meta.commitSha, manifest: parsed.manifest, files: parsed.files,
    capabilities: parsed.capabilities,
    previousVersions: existing ? [...existing.previousVersions, snapshotOf(existing, now)].slice(-USER_PLUGIN_MAX_HISTORY) : [],
    contentHash: parsed.contentHash,
    enabled: existing ? existing.enabled : true,
    installedAt: existing?.installedAt ?? now.toISOString(),
    updatedAt: now.toISOString(),
  };
  await library.savePlugin(userId, record);
  return formatPluginResult(record, parsed.capabilities, meta.sourceUrl, meta.commitSha, existing !== null, LOCAL_MCP_CONNECT_HINT) +
    "\nSaved on this machine in " + library.location.plugins + ".";
}

const byUpdated = <T extends { updatedAt: string }>(a: T, b: T): number => b.updatedAt.localeCompare(a.updatedAt);

export async function localListSkills(library: SkillLibrary, userId: string): Promise<string> {
  const { items, damaged } = await library.listSkills(userId);
  const enabled = items.filter((s) => s.enabled).sort(byUpdated).slice(0, LIBRARY_MAX_SKILLS);
  return [formatSkillIndex(enabled), ...damagedNote(damaged)].join("\n");
}

export async function localListPlugins(library: SkillLibrary, userId: string, requestedPluginId: string | null): Promise<string> {
  if (requestedPluginId) {
    return damagedOr(async () => {
      const one = await library.getPlugin(userId, requestedPluginId);
      return formatPluginIndex(one ? [one] : [], requestedPluginId);
    }, (message) => "Error: " + message);
  }
  const { items, damaged } = await library.listPlugins(userId);
  return [formatPluginIndex(items.sort(byUpdated).slice(0, 21), null), ...damagedNote(damaged)].join("\n");
}

export async function localLoadSkill(
  library: SkillLibrary, userId: string, id: string, skillName: string, resourcePath: string,
): Promise<string> {
  let skill: LibrarySkill | null;
  try {
    skill = await library.getSkill(userId, id);
  } catch (err) {
    return "Error: installed skill \"" + skillName + "\" could not be loaded: " + (err as Error).message;
  }
  if (!skill || !skill.enabled) return 'Error: installed skill "' + skillName + '" is unavailable or disabled.';
  if (resourcePath) {
    const resource = Object.prototype.hasOwnProperty.call(skill.resources, resourcePath) ? skill.resources[resourcePath] : undefined;
    if (resource === undefined) return 'Error: reference "' + resourcePath + '" is not part of this installed skill.';
    return formatSkillReference(skill.name, resourcePath, resource);
  }
  try {
    return formatSkillBody(skill.name, parseUserSkillPackage(skill.content, {}).body, skill.resourcePaths);
  } catch {
    return 'Error: installed skill "' + skillName + '" contains invalid content. Re-import a valid SKILL.md.';
  }
}

export async function localLoadPluginCapability(
  library: SkillLibrary, userId: string, id: string, kind: PluginCapabilityKind,
  capabilityId: string, path: string, resourcePath: string, requestedFilePath: string,
): Promise<string> {
  let plugin: LibraryPlugin | null;
  try {
    plugin = await library.getPlugin(userId, id);
  } catch (err) {
    return "Error: this plugin could not be loaded: " + (err as Error).message;
  }
  if (!plugin || !plugin.enabled) return "Error: this plugin is not installed, is disabled, or does not belong to this user.";
  const cap = plugin.capabilities.find((item) => item.kind === kind && item.path === path && item.id === capabilityId);
  if (!cap) return "Error: the requested capability is not declared by this plugin.";
  if (resourcePath && !(Array.isArray(cap.resourcePaths) && cap.resourcePaths.includes(resourcePath))) {
    return "Error: this reference path is not declared by the selected skill.";
  }
  const content = Object.prototype.hasOwnProperty.call(plugin.files, requestedFilePath) ? plugin.files[requestedFilePath] : undefined;
  if (content === undefined) return "Error: capability file is missing from this immutable plugin snapshot.";
  return formatPluginCapability(kind, cap, plugin.name, content, resourcePath, LOCAL_MCP_CONNECT_HINT);
}

export async function localManagePlugin(
  library: SkillLibrary, ctx: ToolExecutionContext, id: string, action: PluginAction,
): Promise<string> {
  const userId = ctx.userId as string;
  let plugin: LibraryPlugin | null;
  try {
    plugin = await library.getPlugin(userId, id);
  } catch (err) {
    // A damaged record can still be removed — that is the remedy its own message names.
    if (action === "uninstall" && (await library.removePlugin(userId, id).catch(() => false))) {
      return "Uninstalled the damaged plugin record. Its capabilities will disappear from future builds.";
    }
    return "Error: " + (err as Error).message;
  }
  if (!plugin) return formatPluginOp({ ok: false, code: "not-found", message: "That plugin is not installed in this library." });
  if (action === "uninstall") {
    const removed = await library.removePlugin(userId, id);
    return formatPluginOp(removed
      ? { ok: true, action: "uninstall", name: plugin.name }
      : { ok: false, code: "failed", message: "The plugin could not be uninstalled." });
  }
  if (action === "enable" || action === "disable") {
    const enabled = action === "enable";
    await library.savePlugin(userId, { ...plugin, enabled, updatedAt: new Date().toISOString() });
    return formatPluginOp({ ok: true, action, name: plugin.name, enabled });
  }
  const next = rolledBack(plugin, new Date());
  if (!next.ok) return formatPluginOp({ ok: false, code: "no-snapshot", message: next.message });
  await library.savePlugin(userId, next.plugin);
  return formatPluginOp({ ok: true, action: "rollback", name: next.plugin.name, version: next.plugin.version, revision: next.plugin.revision });
}
