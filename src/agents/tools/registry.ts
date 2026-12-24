import type { ToolExecutionContext } from "../tools.js";

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => Promise<string> | string;

/**
 * A handler's module, imported on FIRST USE rather than at startup.
 *
 * WHY THIS IS A LOADER AND NOT THE HANDLER. The eager form of this map —
 * 48 `import { xHandler } from "./x.js"` lines at the top of the file — cost
 * **~1,150 ms** of the ~1,540 ms it takes to import the build route, measured
 * 2026-12-18 module by module under `tsx`. Every server boot paid it, every
 * `lampcode build` paid it, and the window's engine paid it before it could
 * print a `ready` frame. The heaviest handlers are the ones a given build may
 * never call: `write-files` 1,102 ms, `review-code` 1,036 ms, `find-dead-code`
 * 1,011 ms, `impact-analysis` 648 ms, `code-intel` 591 ms — four of those five
 * pull the TypeScript compiler.
 *
 * TypeScript still checks the export name: `(await import("./glob.js")).globHandler`
 * is a property access on the module's type, so a renamed or missing export is
 * a compile error here exactly as it was with a named import. What it does NOT
 * check is that the value is a function at RUNTIME — a circular import can
 * leave it `undefined` — so `loadToolHandler` checks and says which tool and
 * which module, rather than letting `handler is not a function` surface from
 * somewhere else.
 */
export type ToolHandlerLoader = () => Promise<ToolHandler>;

/**
 * Runtime MCP tools are intentionally dispatched outside this static map:
 * executeTool owns the approved write-proxy and read-only MCP paths.
 */
export const DEFERRED_STATIC_HANDLERS = new Set(["ask_user"]);

/**
 * The static tool map: name → loader.
 *
 * The `new Map([["name", loader], …])` literal shape is load-bearing beyond
 * this file. `scripts/mcp-tools.test.ts` parses this initializer with the
 * TypeScript AST and reads `elements[0]` of each entry to cross-check every
 * tool NAME against `TOOL_DEFINITIONS`, `AGENTIC_BUILD_TOOLS` and
 * `SELF_AUTHORED_TOOLS`; four other suites call `REGISTRY.has(name)`. Both
 * survive a value that is a loader instead of a handler. Building this map
 * some other way — a loop, a spread, an object — would silence that
 * cross-check without failing anything.
 */
export const REGISTRY: Map<string, ToolHandlerLoader> = new Map([
  ["install_skill_from_github", async () => (await import("./install-skill-from-github.js")).installSkillFromGitHubHandler],
  ["search_tools", async () => (await import("./self-tools.js")).searchToolsHandler],
  ["author_tool", async () => (await import("./self-tools.js")).authorToolHandler],
  ["run_tool", async () => (await import("./self-tools.js")).runToolHandler],
  ["start_process", async () => (await import("./processes.js")).startProcessHandler],
  ["process_output", async () => (await import("./processes.js")).processOutputHandler],
  ["stop_process", async () => (await import("./processes.js")).stopProcessHandler],
  ["update_plan", async () => (await import("./plan.js")).updatePlanHandler],
  ["research", async () => (await import("./research.js")).researchHandler],
  ["view_image", async () => (await import("./view-image.js")).viewImageHandler],
  ["install_plugin_from_github", async () => (await import("./install-plugin-from-github.js")).installPluginFromGitHubHandler],
  ["list_plugins", async () => (await import("./list-plugins.js")).listPluginsHandler],
  ["load_plugin_capability", async () => (await import("./load-plugin-capability.js")).loadPluginCapabilityHandler],
  ["manage_plugin", async () => (await import("./manage-plugin.js")).managePluginHandler],
  ["load_skill", async () => (await import("./load-skill.js")).loadSkillHandler],
  ["search_engineering_decisions", async () => (await import("./engineering-memory.js")).searchEngineeringDecisionsHandler],
  ["get_engineering_decision", async () => (await import("./engineering-memory.js")).getEngineeringDecisionHandler],
  ["get_symbol_history", async () => (await import("./engineering-memory.js")).getSymbolHistoryHandler],
  ["list_skills", async () => (await import("./list-skills.js")).listUserSkillsHandler],
  ["read_project_file", async () => (await import("./read-project-file.js")).readProjectFileHandler],
  ["request_write_action", async () => (await import("./request-write-action.js")).requestWriteActionHandler],
  ["checkpoint", async () => (await import("./checkpoint.js")).checkpointHandler],
  ["revert", async () => (await import("./revert.js")).revertHandler],
  ["diff_since", async () => (await import("./diff-since.js")).diffSinceHandler],
  ["ask_user", async () => (await import("./ask-user.js")).askUserHandler],
  ["write_files", async () => (await import("./write-files.js")).writeFilesHandler],
  ["delete_file", async () => (await import("./delete-file.js")).deleteFileHandler],
  ["edit_file", async () => (await import("./edit-file.js")).editFileHandler],
  ["find_dead_code", async () => (await import("./find-dead-code.js")).findDeadCodeHandler],
  ["find_wiring_gaps", async () => (await import("./find-wiring-gaps.js")).findWiringGapsHandler],
  ["deploy_app", async () => (await import("./deploy-app.js")).deployAppHandler],
  ["review_code", async () => (await import("./review-code.js")).reviewCodeHandler],
  // The three gate tools that used to sit here (check_page, check_types,
  // run_tests) are gone, and so are list_files and search_code. See the long
  // note in tools.ts where their definitions were: the gates still run
  // server-side for the build receipt, and the model now gets evidence —
  // glob, grep, shell, read_logs, look_at_page — instead of verdicts.
  ["glob", async () => (await import("./glob.js")).globHandler],
  ["grep", async () => (await import("./grep.js")).grepHandler],
  ["web_fetch", async () => (await import("./web-fetch.js")).webFetchHandler],
  ["code_intel", async () => (await import("./code-intel.js")).codeIntelHandler],
  ["ingest_repo", async () => (await import("./ingest-repo.js")).ingestRepoHandler],
  ["check_api", async () => (await import("./check-api.js")).checkApiHandler],
  ["check_authz", async () => (await import("./check-authz.js")).checkAuthzHandler],
  ["check_inputs", async () => (await import("./check-inputs.js")).checkInputsHandler],
  ["impact_analysis", async () => (await import("./impact-analysis.js")).impactAnalysisHandler],
  ["read_file", async () => (await import("./read-file.js")).readFileHandler],
  ["fetch_reference", async () => (await import("./fetch-reference.js")).fetchReferenceHandler],
  ["read_logs", async () => (await import("./read-logs.js")).readLogsHandler],
  ["note_finding", async () => (await import("./note-finding.js")).noteFindingHandler],
  ["web_search", async () => (await import("./web-search.js")).webSearchHandler],
  ["look_at_page", async () => (await import("./look-at-page.js")).lookAtPageHandler],
  ["shell", async () => (await import("./shell.js")).shellHandler],
  ["browser_interact", async () => (await import("./browser-interact.js")).browserInteractHandler],
  ["integrations_status", async () => (await import("./integrations-status.js")).integrationsStatusHandler],
  ["github_query", async () => (await import("./github-query.js")).githubQueryHandler],
  ["vercel_query", async () => (await import("./vercel-query.js")).vercelQueryHandler],
  ["shopify_query", async () => (await import("./rest-queries.js")).shopifyQueryHandler],
  ["wordpress_query", async () => (await import("./rest-queries.js")).wordpressQueryHandler],
  ["twilio_query", async () => (await import("./rest-queries.js")).twilioQueryHandler],
  ["sendgrid_query", async () => (await import("./rest-queries.js")).sendgridQueryHandler],
  ["mailchimp_query", async () => (await import("./rest-queries.js")).mailchimpQueryHandler],
  ["netlify_query", async () => (await import("./rest-queries.js")).netlifyQueryHandler],
  ["supabase_query", async () => (await import("./supabase-query.js")).supabaseQueryHandler],]);

/** Handlers already imported, so a second call to the same tool pays nothing. */
const resolved = new Map<string, ToolHandler>();

/**
 * Import a static tool's handler, or report honestly that there is none.
 *
 * Returns `undefined` for a name this map does not hold — `executeTool` falls
 * through to the MCP paths on that. A name it DOES hold whose module does not
 * export a function THROWS, naming the tool: that is a wiring mistake in this
 * file, and a build that silently reported "unknown tool" for it would send
 * the model looking for the fault in its own arguments.
 */
export async function loadToolHandler(name: string): Promise<ToolHandler | undefined> {
  const already = resolved.get(name);
  if (already) return already;
  const load = REGISTRY.get(name);
  if (!load) return undefined;
  const handler = await load();
  if (typeof handler !== "function") {
    throw new Error(
      `Tool "${name}" is registered but its module did not export a handler function. ` +
        `This is a wiring fault in src/agents/tools/registry.ts, not a bad tool call.`,
    );
  }
  resolved.set(name, handler);
  return handler;
}
