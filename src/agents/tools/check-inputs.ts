import { fuzzInputs } from "../../preview/e2b-service.js";
import { formatFuzzReport } from "../../verify/input-fuzz.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * What this app does when the input is wrong.
 *
 * Every other check here looks at traffic the app itself produced, with values
 * the app itself chose. The interesting inputs are the ones nobody sent: a
 * non-numeric id, a negative page size, an id with twenty digits. A handler
 * that throws on those answers 500 — usually with a stack trace in the body —
 * and a handler that accepts them is working with whatever it was given.
 *
 * READ-ONLY, deliberately. No POST, PUT, PATCH or DELETE is ever replayed,
 * because in a generated app that could fire an email, call a webhook or start
 * a payment. The report says so rather than implying those were checked.
 */
export const checkInputsHandler: ToolHandler = async (
  _args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => {
  const projectId = ctx.projectId;
  if (!projectId) return "Error: no project sandbox is attached to this build.";

  const exchanges = ctx.apiTraffic?.value ?? [];
  if (exchanges.length === 0) {
    return (
      "No API traffic has been recorded, so there is nothing to mutate and nothing was checked.\n" +
      "This probe works from the ids and query parameters the app actually sent: run check_page " +
      "first, and drive the flows that load data with browser_interact if they are behind a login " +
      "or a button."
    );
  }
  const report = await fuzzInputs(projectId, exchanges);
  if (ctx.verification) {
    ctx.verification.inputs.called = true;
    ctx.verification.inputs.findings = report?.findings.length ?? 0;
    ctx.verification.inputs.probed = report?.probed ?? 0;
  }
  return formatFuzzReport(report);
};
