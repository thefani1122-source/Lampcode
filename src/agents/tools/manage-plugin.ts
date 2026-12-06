import { normalizeUserPluginRecordId } from "../user-plugins.js";
import { isPluginAction, managePluginRecord } from "../plugin-ops.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * The agent's handle on the plugin library.
 *
 * The operations themselves live in `plugin-ops.ts`, shared with the HTTP
 * routes the Tools page calls, so there is one implementation of rollback and
 * one set of ownership checks. This file is the model's half: argument
 * validation and a sentence back.
 */
export const managePluginHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<string> => {
  const id = normalizeUserPluginRecordId(args["plugin_id"]);
  const action = args["action"];
  if (!ctx.userId || !id) {
    return "Error: valid installed plugin id (plugin:<uuid> or <uuid>) and authenticated user context are required.";
  }
  if (!isPluginAction(action)) return "Error: action must be enable, disable, uninstall or rollback.";

  const result = await managePluginRecord(ctx.userId, id, action);
  if (!result.ok) return "Error: " + result.message;
  switch (result.action) {
    case "uninstall":
      return "Uninstalled " + result.name + ". Its capabilities will disappear from future builds.";
    case "enable":
    case "disable":
      return (result.enabled ? "Enabled " : "Disabled ") + result.name + ".";
    case "rollback":
      return "Rolled back " + result.name + " to " + result.version + " (revision " + result.revision + ").";
  }
};
