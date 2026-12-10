
import { loadAnalysisSource } from "../analysis-source.js";
import { findDeadCode, tallyDeadCode, formatDeadCode } from "../../verify/dead-code.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";
export const findDeadCodeHandler: ToolHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
      // The file set comes off the sandbox's real filesystem now, not from this
      // build's own record of what it wrote. `loadAnalysisSource` explains why
      // at length; the short version is that "no dead code" used to mean "none
      // in the part I happened to hold" and said the first thing.
      const src = await loadAnalysisSource(ctx);
      const files = src.files;
      if (Object.keys(files).length === 0) {
        return `Nothing was analysed. ${src.scope}`;
      }
      const findings = findDeadCode(files);
      if (ctx.deadCode) {
        const t = tallyDeadCode(findings);
        ctx.deadCode.unusedImports = t.unusedImports;
        ctx.deadCode.unreferencedExports = t.unreferencedExports;
        ctx.deadCode.neverRendered = t.neverRendered;
        ctx.deadCode.called = true;
      }
      // The scope line is printed whatever the outcome, and it matters MOST
      // when there are no findings: a clean answer with no denominator is the
      // one a model is likeliest to take as proof (bite 25).
      return `Analysed: ${src.scope}\n\n${formatDeadCode(findings)}`;
    
};

