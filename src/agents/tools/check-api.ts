import {
  compareDeclaredObserved,
  formatApiContract,
  formatContractMismatches,
  formatCoverage,
  neverExercised,
} from "../../verify/api-findings.js";
import { buildContract } from "../../verify/http-shape.js";
import { checkPersistence, formatPersistenceReport } from "../../verify/persistence.js";
import { declaredApiShapes } from "../../verify/declared-shape.js";
import { backendEndpoints } from "../../verify/wiring.js";
import { analysisFiles } from "../analysis-files.js";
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
      "No pages have been opened yet, so no traffic has been recorded. Write a file (which opens " +
      "the app) or drive it with browser_interact first — " +
      "the requests are captured while it loads the pages, so this costs nothing extra."
    );
  }
  if (exchanges.length === 0) {
    return (
      "The pages were checked and the app made NO requests of its own backend while they loaded.\n" +
      "That is a fact, not a pass. Either this app genuinely has no backend calls, or the pages " +
      "that make them were never opened, or every call is behind an interaction nothing performed. " +
      "If it is supposed to load data, nothing here confirms that it does — check which route " +
      "shows the data and make sure the page sweep reached it, or drive the flow yourself with " +
      "browser_interact, which records what it triggers."
    );
  }
  const parts = [formatApiContract(exchanges)];
  // Called, whatever the comparison below manages to do. A tool that ran and
  // found nothing is a different fact from a tool nobody ran, and the card is
  // only honest if it can tell them apart.
  if (ctx.verification) ctx.verification.api.called = true;

  // ── did what it saved come back? ───────────────────────────────────────
  // The loop every founder interviewed about agentic coding named: Save
  // returns 200 and the row is not there. A 400 on Save was already caught by
  // the contract above; a 200 that persisted nothing looked identical to one
  // that worked. This needs no database and no extra run — it compares a
  // recorded write against the reads that followed it.
  //
  // Outside the TypeScript walk below on purpose: it reads traffic only, and
  // must still run on a project whose source cannot be parsed.
  try {
    const persistence = checkPersistence(exchanges);
    if (ctx.verification) {
      ctx.verification.persistence.called = true;
      ctx.verification.persistence.findings = persistence.findings.length;
      ctx.verification.persistence.neverReadBack = persistence.neverReadBack.length;
      ctx.verification.persistence.confirmed = persistence.confirmed;
      ctx.verification.persistence.truncated = persistence.recordingTruncated;
    }
    parts.push(formatPersistenceReport(persistence));
  } catch {
    parts.push(
      "SAVED DATA READ BACK: could not be worked out this time, so NOTHING here says whether what " +
      "the app saved comes back when it reads it again.",
    );
  }

  // ── and what the CLIENT believed it would get ──────────────────────────
  // The comparison that actually catches the bug, and a correction of the
  // obvious one: the backend's declared shape against the observed shape is
  // nearly worthless, because the observed shape IS the result of running the
  // declared code. The disagreement that breaks apps is between what the
  // client expects and what the server sends.
  //
  // Read from the client's own return types, which the prompt already insists
  // on (`export async function getRiders(): Promise<Rider[]>`), so no
  // inference is needed — the expectation is written down.
  //
  // Wrapped: this walks a TypeScript program, and check_api must report the
  // traffic it has even if that walk fails.
  try {
    const files = analysisFiles(ctx);
    if (Object.keys(files).length > 0) {
      // ── COVERAGE: the endpoints no recorded call ever reached ───────────
      // Everything above is built from traffic that happened, so it is silent
      // about every endpoint that did not — and a silence reads as approval.
      // "The API checks passed" gets heard as "the API is fine" when three of
      // eight routes were never called once. Printed either way, because the
      // count is the message.
      //
      // A different question from wiring.ts's `orphan-endpoint`, which asks
      // whether any frontend CODE calls the route. This asks whether any
      // REQUEST reached it while the checks ran.
      const declared: string[] = [];
      for (const [path, content] of Object.entries(files)) {
        if (!/\.(?:[cm]?tsx?|[cm]?jsx?)$/i.test(path)) continue;
        for (const endpoint of backendEndpoints(content)) {
          if (!declared.includes(endpoint)) declared.push(endpoint);
        }
      }
      const coverage = formatCoverage(declared, exchanges);
      if (coverage !== "") parts.push(coverage);
      if (ctx.verification) {
        ctx.verification.api.called = true;
        ctx.verification.api.endpointsMissed = neverExercised(declared, exchanges).length;
      }

      const mismatches = compareDeclaredObserved(
        declaredApiShapes(files, ctx.projectId),
        buildContract(exchanges),
      );
      const formatted = formatContractMismatches(mismatches);
      if (ctx.verification) ctx.verification.api.mismatches = mismatches.length;
      // Mismatches FIRST: they are the actionable part, and a report whose
      // findings sit under thirty endpoints of correct schema is read to the
      // end by nobody, least of all a model with a bounded context.
      if (formatted !== "") parts.unshift(formatted);
    }
  } catch {
    parts.push(
      "The client's own expectations could not be read from its source this time, so only the " +
      "observed traffic above is reported — not a comparison against what the code expects.",
    );
  }

  return parts.join("\n\n");
};
