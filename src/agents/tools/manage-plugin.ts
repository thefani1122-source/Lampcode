import { normalizeUserPluginRecordId } from "../user-plugins.js";
import { isPluginAction, managePluginRecord } from "../plugin-ops.js";
import type { ToolHandler } from "./registry.js";
import { skillLibrary } from "../skill-library.js";
import { formatPluginOp } from "./library-format.js";
import { localManagePlugin } from "./library-local.js";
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

  const library = skillLibrary();
  if (library) return localManagePlugin(library, ctx, id, action);
  const result = await managePluginRecord(ctx.userId, id, action);
  return formatPluginOp(result);
};
