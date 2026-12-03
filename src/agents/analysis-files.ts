import { currentProjectFiles } from "./file-deletion.js";
import type { ToolExecutionContext } from "./tools.js";

/**
 * The files a READ-ONLY analysis should look at.
 *
 * When a repository has been ingested the question is about the user's code, so
 * that is what every analyser reads. Otherwise it is the generated app, exactly
 * as before.
 *
 * Only ever called from read paths. A write must not be redirected: an
 * `edit_file` aimed at the preview would otherwise land on a clone of someone
 * else's repository, and `write_files` would record a generated file into an
 * ingested project's map. Those tools keep calling `currentProjectFiles`
 * directly, and `scripts/repo-mode.test.ts` asserts the split stays that way.
 */
export function analysisFiles(ctx: ToolExecutionContext): Record<string, string> {
  const repo = ctx.repoFiles;
  if (repo && Object.keys(repo).length > 0) return repo;
  return currentProjectFiles(ctx.projectFiles, ctx.generatedFiles, ctx.deletedFiles);
}

/** True when this turn is working on an ingested repository rather than a build. */
export function inRepoMode(ctx: ToolExecutionContext): boolean {
  return ctx.repoFiles !== undefined && Object.keys(ctx.repoFiles).length > 0;
}
