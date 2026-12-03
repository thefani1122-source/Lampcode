import { probeAuthorization } from "../../preview/e2b-service.js";
import { formatAuthzReport } from "../../verify/authz-probe.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * Does this app check WHO is asking?
 *
 * The question nothing else here can answer. Broken Object-Level
 * Authorization has been OWASP API #1 since 2019, and it is invisible to every
 * other check for a structural reason: the malicious request is byte-for-byte
 * identical to a legitimate one. The page renders, the types compile, the
 * tests pass, the traffic looks clean, and anyone with the URL can read the
 * data.
 *
 * It replays GETs the app itself made WITH credentials, WITHOUT them. An
 * endpoint that still answers with data has no authentication at all; one that
 * then also answers for neighbouring ids is the exact shape of the largest API
 * breaches on record.
 *
 * It never replays a POST, PUT or DELETE: a probe that changes the data it is
 * measuring is not a probe.
 */
export const checkAuthzHandler: ToolHandler = async (
  _args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => {
  const projectId = ctx.projectId;
  if (!projectId) return "Error: no project sandbox is attached to this build.";

  const exchanges = ctx.apiTraffic?.value ?? [];
  if (exchanges.length === 0) {
    return (
      "No API traffic has been recorded, so there is nothing to replay and NOTHING was checked " +
      "about who can read this app's data.\n" +
      "The probe works from calls the app actually made: run check_page first, and if the reads " +
      "that matter are behind a login or a button, drive that flow with browser_interact so they " +
      "are recorded. An unprobed app is not a safe one."
    );
  }
  return formatAuthzReport(await probeAuthorization(projectId, exchanges));
};
