import { currentProjectFiles } from "../file-deletion.js";
import { formatDeployForUser } from "../../deploy/vercel.js";
import { refusalSentences, runProjectDeploy } from "../../deploy/run-deploy.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * The agent's door to deploy. The gates, their order and their wording live in
 * `run-deploy.ts` so this tool and `POST /api/projects/:id/deploy` cannot
 * drift — see that module's header.
 *
 * What is added HERE, and belongs nowhere else, is the last line: the one fact
 * the MODEL needs and the user does not, namely whether it is allowed to call
 * this done. Without it a model reads "it deployed to <url>, but it isn't
 * answering properly yet" and tells the user their app is live.
 */
export const deployAppHandler: ToolHandler = async (
  _args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => {
  const files = currentProjectFiles(ctx.projectFiles, ctx.generatedFiles, ctx.deletedFiles);
  const run = await runProjectDeploy({
    files,
    projectId: ctx.projectId ?? "deployment",
    vercelToken: ctx.deploy?.vercelToken,
    ...(ctx.deploy?.teamId === undefined ? {} : { teamId: ctx.deploy.teamId }),
    projectName: ctx.deploy?.projectName ?? "app",
  });

  if (!run.ran) {
    const lines = refusalSentences(run.refusal).join("\n");
    // A refusal is terminal for this turn. Retrying cannot change a missing
    // credential or a security finding, and a model that keeps trying burns
    // rounds the build needs.
    return `${lines}\nDo not try again in this turn — report this to the user as it stands.`;
  }

  const { outcome } = run;
  ctx.onLog?.(
    outcome.ok
      ? `Deployed: ${outcome.url ?? "(no url)"}`
      : `Deploy not successful: ${outcome.error ?? outcome.state ?? "unknown"}`,
  );
  return (
    `${formatDeployForUser(outcome).join("\n")}\n\n` +
    (outcome.ok
      ? "This deploy is verified — the URL was checked and answered. You may tell the user it is live."
      : "Do NOT describe this as deployed and working. Report exactly what is above.")
  );
};
