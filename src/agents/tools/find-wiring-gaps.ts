
import { analysisFiles } from "../analysis-files.js";
import { findWiringGaps, formatWiringGaps } from "../../verify/wiring.js";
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
      return formatWiringGaps(findWiringGaps(files));
    
};

