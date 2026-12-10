import { probeAuthorization } from "../../preview/e2b-service.js";
import { formatAuthzReport } from "../../verify/authz-probe.js";
import { findTenantLeaks, formatTenantLeaks } from "../../verify/tenant-isolation.js";
import { analysisFiles } from "../analysis-files.js";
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
 *
 * It then answers the second half of the question from data already in hand.
 * The replay says whether an endpoint is open to anyone; it cannot say whether
 * one logged-in user is being shown another's rows, because with one account a
 * row that comes back may be that account's own. But a LISTING that answered
 * this user with rows carrying more than one owner id has already proved it —
 * no second account, no extra request, the response itself states it. That is
 * `tenant-isolation.ts`, and it is the most common multi-tenant bug a
 * generated app arrives at by omission.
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
      "The probe works from calls the app actually made: open the app first (any write does that), and if the reads " +
      "that matter are behind a login or a button, drive that flow with browser_interact so they " +
      "are recorded. An unprobed app is not a safe one."
    );
  }
  const report = await probeAuthorization(projectId, exchanges);
  if (ctx.verification) {
    ctx.verification.authz.called = true;
    ctx.verification.authz.openEndpoints = report?.findings.length ?? 0;
    ctx.verification.authz.probed = report?.probed ?? 0;
  }
  const parts = [formatAuthzReport(report)];

  // The tenancy half. Wrapped because it walks response bodies and reads the
  // project's source, and check_authz must still report the replay even if
  // that walk fails — a missing second opinion is not a reason to lose the
  // first.
  try {
    const leaks = findTenantLeaks(exchanges, analysisFiles(ctx));
    if (ctx.verification) {
      ctx.verification.tenancy.called = true;
      ctx.verification.tenancy.findings = leaks.length;
    }
    parts.push(formatTenantLeaks(leaks));
  } catch {
    parts.push(
      "TENANT ISOLATION: could not be read this time, so NOTHING here says whether one user can " +
      "see another's rows.",
    );
  }
  return parts.join("\n\n");
};
