import { runTypeCheck } from "../../preview/e2b-service.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";
export const checkTypesHandler: ToolHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
  const projectId = ctx.projectId!;
try {
      const { ok, issues, unavailable, reason } = await runTypeCheck(projectId);
      if (unavailable) {
        if (ctx.gateResults) ctx.gateResults.checkTypes = "unavailable", ctx.gateResults.writesAfterCheckTypes = 0;
        // Same lesson as check_page: the fact without the cause sends the
        // model rewriting working code to chase infrastructure trouble.
        return (
          "The type check could not run, so NOTHING was verified — do not treat this as a pass.\n" +
          "Why: " + (reason ?? "no reason was reported") + "\n" +
          "This is infrastructure, not your code. Call check_types again, and if it stays " +
          "unavailable, say so in your report rather than claiming the types are clean."
        );
      }
      if (ok || issues.length === 0) {
        if (ctx.gateResults) ctx.gateResults.checkTypes = "pass", ctx.gateResults.writesAfterCheckTypes = 0;
        return "No type errors.";
      }
      if (ctx.gateResults) ctx.gateResults.checkTypes = "fail", ctx.gateResults.writesAfterCheckTypes = 0;
      return `Type errors:\n${issues.map((i) => `- ${i.source}: ${i.message}`).join("\n")}`;
    } catch (err) {
      return `Error running the type check: ${err instanceof Error ? err.message : String(err)}`;
    }
};

