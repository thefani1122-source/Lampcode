
import { analysisFiles } from "../analysis-files.js";
import { findWiringGaps, formatWiringGaps } from "../../verify/wiring.js";
import { findFrameworkGaps, formatFrameworkGaps } from "../../verify/framework-rules.js";
import { findPaymentGaps, formatPaymentGaps } from "../../verify/payment-rules.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";
export const findWiringGapsHandler: ToolHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
      const files = analysisFiles(ctx);
      if (Object.keys(files).length === 0) {
        return (
          "There are no files to analyse yet. Call this once the pages and controls exist, " +
          "not before."
        );
      }
      // Three questions, one answer, because they are the same question asked
      // at three depths and splitting them across three tools would mean the
      // model asks one and believes it has asked all of them.
      //
      //   wiring    — what RENDERS but does nothing. A button with no handler.
      //   framework — what is wrong only BECAUSE of the framework. The same
      //               `process.env` read that is correct in a Route Handler and
      //               a broken feature in a "use client" file.
      //   payments  — what costs money when it is wrong, and is silent until
      //               it does. These are reported whenever a payment path
      //               exists at all; the packs find nothing in an app without
      //               one, so the cost of asking is zero.
      //
      // Both packs are free: no model call, no sandbox, no network.
      const framework = findFrameworkGaps(files);
      const payments = findPaymentGaps(files);
      const sections = [formatWiringGaps(findWiringGaps(files))];
      if (framework.length > 0) sections.push(formatFrameworkGaps(framework));
      if (payments.length > 0) sections.push(formatPaymentGaps(payments));
      return sections.join("\n\n");
    
};
