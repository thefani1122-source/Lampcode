/** Plugin operations' vocabulary — kept free of the database so pure modules can import it. */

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
