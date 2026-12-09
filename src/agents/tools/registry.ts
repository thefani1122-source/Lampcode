import { loadSkillHandler } from "./load-skill.js";
import { installSkillFromGitHubHandler } from "./install-skill-from-github.js";
import { listUserSkillsHandler } from "./list-skills.js";
import { installPluginFromGitHubHandler } from "./install-plugin-from-github.js";
import { listPluginsHandler } from "./list-plugins.js";
import { loadPluginCapabilityHandler } from "./load-plugin-capability.js";
import { managePluginHandler } from "./manage-plugin.js";
import { readProjectFileHandler } from "./read-project-file.js";
import { requestWriteActionHandler } from "./request-write-action.js";
import {
  searchEngineeringDecisionsHandler,
  getEngineeringDecisionHandler,
  getSymbolHistoryHandler,
} from "./engineering-memory.js";
import { checkpointHandler } from "./checkpoint.js";
import { revertHandler } from "./revert.js";
import { diffSinceHandler } from "./diff-since.js";
import { askUserHandler } from "./ask-user.js";
import { writeFilesHandler } from "./write-files.js";
import { deleteFileHandler } from "./delete-file.js";
import { editFileHandler } from "./edit-file.js";
import { findDeadCodeHandler } from "./find-dead-code.js";
import { findWiringGapsHandler } from "./find-wiring-gaps.js";
import { deployAppHandler } from "./deploy-app.js";
import { reviewCodeHandler } from "./review-code.js";
import { globHandler } from "./glob.js";
import { grepHandler } from "./grep.js";
import { webFetchHandler } from "./web-fetch.js";
import { codeIntelHandler } from "./code-intel.js";
import { ingestRepoHandler } from "./ingest-repo.js";
import { checkApiHandler } from "./check-api.js";
import { checkAuthzHandler } from "./check-authz.js";
import { checkInputsHandler } from "./check-inputs.js";
import { impactAnalysisHandler } from "./impact-analysis.js";
import { readFileHandler } from "./read-file.js";
import { fetchReferenceHandler } from "./fetch-reference.js";
import { readLogsHandler } from "./read-logs.js";
import { noteFindingHandler } from "./note-finding.js";
import { webSearchHandler } from "./web-search.js";
import { lookAtPageHandler } from "./look-at-page.js";
import { shellHandler } from "./shell.js";
import { authorToolHandler, runToolHandler, searchToolsHandler } from "./self-tools.js";
import { browserInteractHandler } from "./browser-interact.js";
import { githubQueryHandler } from "./github-query.js";
import { vercelQueryHandler } from "./vercel-query.js";
import { shopifyQueryHandler, wordpressQueryHandler, twilioQueryHandler, sendgridQueryHandler, mailchimpQueryHandler, netlifyQueryHandler } from "./rest-queries.js";
import { supabaseQueryHandler } from "./supabase-query.js";
import { integrationsStatusHandler } from "./integrations-status.js";

import type { ToolExecutionContext } from "../tools.js";

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => Promise<string> | string;

/**
 * Runtime MCP tools are intentionally dispatched outside this static map:
 * executeTool owns the approved write-proxy and read-only MCP paths.
 */
export const DEFERRED_STATIC_HANDLERS = new Set(["ask_user"]);

export const REGISTRY: Map<string, ToolHandler> = new Map([
  ["install_skill_from_github", installSkillFromGitHubHandler],
  ["search_tools", searchToolsHandler],
  ["author_tool", authorToolHandler],
  ["run_tool", runToolHandler],
  ["install_plugin_from_github", installPluginFromGitHubHandler],
  ["list_plugins", listPluginsHandler],
  ["load_plugin_capability", loadPluginCapabilityHandler],
  ["manage_plugin", managePluginHandler],
  ["load_skill", loadSkillHandler],
  ["search_engineering_decisions", searchEngineeringDecisionsHandler],
  ["get_engineering_decision", getEngineeringDecisionHandler],
  ["get_symbol_history", getSymbolHistoryHandler],
  ["list_skills", listUserSkillsHandler],
  ["read_project_file", readProjectFileHandler],
  ["request_write_action", requestWriteActionHandler],
  ["checkpoint", checkpointHandler],
  ["revert", revertHandler],
  ["diff_since", diffSinceHandler],
  ["ask_user", askUserHandler],
  ["write_files", writeFilesHandler],
  ["delete_file", deleteFileHandler],
  ["edit_file", editFileHandler],
  ["find_dead_code", findDeadCodeHandler],
  ["find_wiring_gaps", findWiringGapsHandler],
  ["deploy_app", deployAppHandler],
  ["review_code", reviewCodeHandler],
  // The three gate tools that used to sit here (check_page, check_types,
  // run_tests) are gone, and so are list_files and search_code. See the long
  // note in tools.ts where their definitions were: the gates still run
  // server-side for the build receipt, and the model now gets evidence —
  // glob, grep, shell, read_logs, look_at_page — instead of verdicts.
  ["glob", globHandler],
  ["grep", grepHandler],
  ["web_fetch", webFetchHandler],
  ["code_intel", codeIntelHandler],
  ["ingest_repo", ingestRepoHandler],
  ["check_api", checkApiHandler],
  ["check_authz", checkAuthzHandler],
  ["check_inputs", checkInputsHandler],
  ["impact_analysis", impactAnalysisHandler],
  ["read_file", readFileHandler],
  ["fetch_reference", fetchReferenceHandler],
  ["read_logs", readLogsHandler],
  ["note_finding", noteFindingHandler],
  ["web_search", webSearchHandler],
  ["look_at_page", lookAtPageHandler],
  ["shell", shellHandler],
  ["browser_interact", browserInteractHandler],
  ["integrations_status", integrationsStatusHandler],
  ["github_query", githubQueryHandler],
  ["vercel_query", vercelQueryHandler],
  ["shopify_query", shopifyQueryHandler],
  ["wordpress_query", wordpressQueryHandler],
  ["twilio_query", twilioQueryHandler],
  ["sendgrid_query", sendgridQueryHandler],
  ["mailchimp_query", mailchimpQueryHandler],
  ["netlify_query", netlifyQueryHandler],
  ["supabase_query", supabaseQueryHandler],
]);
