import { formatApiContract } from "../../verify/api-findings.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * The contract this app actually has, from the traffic it actually made.
 *
 * The gap this fills is the one all three existing gates are structurally
 * blind to. check_page sees that a page appeared. check_types never crosses
 * from the backend's types into the frontend's, because they are separate
 * programs. run_tests passes because a test imports its module DIRECTLY and
 * never goes over HTTP — wiring.ts's own doc says so. A frontend reading
 * `res.data.items` from a backend answering `{ results: [...] }` is green on
 * all three and broken for the user.
 *
 * No OpenAPI document is involved, deliberately. A spec the model writes is
 * one more thing that can be wrong, and when a spec and the code disagree
 * nothing tells you which is at fault. Observed traffic has no such problem:
 * it is what the app did.
 *
 * It reports no bodies, only shapes. That keeps the result small enough to be
 * worth reading and means a response full of a user's email addresses cannot
 * travel into the conversation, the chat and build_messages at once.
 */
export const checkApiHandler: ToolHandler = async (
  _args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => {
  // The accumulator, not the last render: the three browser runs see different
  // traffic and a contract needs all of it. Reading only the latest render
  // would make a contract forget every mutation the moment a page is checked
  // again.
  const exchanges = ctx.apiTraffic?.value ?? [];
  if (exchanges.length === 0 && ctx.lastRender?.report === undefined) {
    return (
      "No pages have been checked yet, so no traffic has been recorded. Call check_page first — " +
      "the requests are captured while it loads the pages, so this costs nothing extra."
    );
  }
  if (exchanges.length === 0) {
    return (
      "The pages were checked and the app made NO requests of its own backend while they loaded.\n" +
      "That is a fact, not a pass. Either this app genuinely has no backend calls, or the pages " +
      "that make them were never opened, or every call is behind an interaction nothing performed. " +
      "If it is supposed to load data, nothing here confirms that it does — check which route " +
      "shows the data and make sure check_page visited it, or drive the flow yourself with " +
      "browser_interact, which records what it triggers."
    );
  }
  return formatApiContract(exchanges);
};
