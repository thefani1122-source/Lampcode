import { verifyBrowserRender } from "../../preview/e2b-service.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";
import { pageGateApplies, runPageSweep } from "./shared.js";
export const checkPageHandler: ToolHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
  const projectId = ctx.projectId!;

  // Nothing to open. A task that declared it produces no renderable app AND
  // wrote no renderable surface has no page to verify, so the sweep is not
  // run at all — rather than run, fail, and leave a page failure on the record
  // of a task that was never meant to produce a page. Measured 2026-12-05:
  // "is app mein dead code aur unused files dhoondo" recorded
  // `checkPage: "fail"` after writing one file.
  //
  // BOTH conditions are required. The label is checked first only because it
  // is cheaper; it is `wroteRenderableSurface` that makes the label unable to
  // launder a real app build. See its comment in shared.ts.
  if (!pageGateApplies(ctx)) {
    if (ctx.gateResults) {
      ctx.gateResults.checkPage = "not-applicable";
      ctx.gateResults.writesAfterCheckPage = 0;
    }
    return (
      "There is no page to check: this task was classified as inspecting or reporting on the " +
      "project rather than producing a renderable app, and this build has written no page, " +
      "route or component. The page check was NOT run, and this is recorded as not-applicable " +
      "rather than as a pass — nothing about any rendered page has been verified.\n" +
      "If you are in fact changing the app's UI, write the file first and call check_page " +
      "again: once a page, route or component is written, this check runs normally."
    );
  }

      try {
        // Every route the project declares, not just `/`. The old check opened
        // one URL, so every other page in a multi-page app was unobserved by
        // construction — which is the owner's standing complaint about pages
        // that do nothing, and it was true: nothing ever looked at them.
        const swept = await runPageSweep(ctx, projectId, "asked");
        if (swept !== null) return swept;

        // Keep the proven single-route check as diagnostic fallback, but it
        // cannot inspect visible first-run empty states or every declared page.
        // Therefore a clean legacy result is NOT a pass for the stronger page
        // contract; report it as unverified instead of hiding the missing sweep.
        const { ok, issues, unavailable, reason } = await verifyBrowserRender(projectId);
        // Report "couldn't check" as itself. Saying the page rendered fine when
        // the browser never opened it is how an agent ships a blank app while
        // believing it verified one.
        if (unavailable) {
          if (ctx.gateResults) ctx.gateResults.checkPage = "unavailable", ctx.gateResults.writesAfterCheckPage = 0;
          // The cause, not just the fact. A bare "could not run" sent a real
          // model into a blind fix that broke compilation and had to be
          // reverted — it said so itself: "still needs its actual error
          // output to diagnose."
          return (
            "The page check could not run, so NOTHING about the rendered page was verified — " +
            "do not treat this as a pass.\nWhy: " + (reason ?? "no reason was reported") +
            "\nThis is infrastructure, not your code: do not rewrite working files to chase it. " +
            "Call check_page again, and if it stays unavailable, say so in your report rather " +
            "than claiming the page renders."
          );
        }
        if (ok || issues.length === 0) {
          if (ctx.gateResults) ctx.gateResults.checkPage = "unavailable", ctx.gateResults.writesAfterCheckPage = 0;
          return (
            "The legacy single-route check saw no load error, but the full page-content sweep " +
            "could not run. Empty first-run states and other declared routes remain unverified; " +
            "do not treat this as a page-quality pass."
          );
        }
        if (ctx.gateResults) ctx.gateResults.checkPage = "fail", ctx.gateResults.writesAfterCheckPage = 0;
        return (
          `The page has problems:\n${issues.map((i) => `- ${i.source}: ${i.message}`).join("\n")}\n` +
          `Call read_logs if you need the dev server's own account of what happened.`
        );
      } catch (err) {
        return `Error checking the page: ${err instanceof Error ? err.message : String(err)}`;
      }
    
};

