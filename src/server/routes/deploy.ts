import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/client.js";
import { projects, type LastDeploy, type ProjectSettings } from "../../db/schema.js";
import { requireAuth } from "../../auth/middleware.js";
import { AppError } from "../middleware/error-handler.js";
import { logger } from "../logger.js";
import { downloadProjectFiles } from "../../storage/project-files.js";
import { formatDeployForUser } from "../../deploy/vercel.js";
import {
  DEPLOY_REFUSED_STATUS,
  refusalCode,
  refusalSentences,
  runProjectDeploy,
} from "../../deploy/run-deploy.js";
import { getUserVercelDeployToken, getUserVercelTeamId } from "./integrations.js";

/**
 * Deploy, as something a user can reach without asking the model.
 *
 * Deploy itself is not new — `src/deploy/vercel.ts` has done the real work for
 * a while and the agent has had a `deploy_app` tool. What was missing was a
 * door: the ONLY way to deploy was to say the right thing in chat, which is
 * not a feature a user can find. This route is that door, and it runs the same
 * `run-deploy.ts` sequence the tool runs, so neither can gain a gate the other
 * lacks.
 *
 * No waitlist gate here, unlike `/api/build/fast`: a deploy spends the USER's
 * Vercel quota with the USER's own token and costs LampCode nothing, so the
 * reason that gate exists does not apply.
 */
export const deployRouter = new Hono();
deployRouter.use("/*", requireAuth);

/**
 * One deploy per project at a time.
 *
 * Two deploys of the same project racing would have both write `lastDeploy`
 * and the loser's URL would be the one stored — so the second caller is told
 * to wait rather than quietly winning. In-process only: this guard holds for
 * ONE server instance, which is what runs today. If LampCode is ever scaled
 * to several instances this becomes advisory and the real lock has to be the
 * database. Written down here rather than discovered later.
 */
const deploying = new Set<string>();

async function requireProjectOwner(projectId: string, userId: string) {
  const rows = await db
    .select({
      id: projects.id,
      name: projects.name,
      slug: projects.slug,
      settings: projects.settings,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);
  if (!rows[0]) throw new AppError(403, "Not authorized", "FORBIDDEN");
  return rows[0];
}

function lastDeployOf(settings: ProjectSettings | null): LastDeploy | null {
  return (settings ?? {}).lastDeploy ?? null;
}

// GET /api/projects/:id/deploy — what the button should say BEFORE it is pressed
deployRouter.get("/", async (c) => {
  const authUser = c.get("authUser");
  const projectId = c.req.param("id") ?? "";
  const project = await requireProjectOwner(projectId, authUser.id);

  // Counted, not guessed: "Deploy" on a project with no files is a button that
  // can only fail, and the UI can say why instead.
  const files = await downloadProjectFiles(projectId).catch((error: unknown) => {
    logger.warn({ projectId, error: String(error) }, "Deploy readiness could not read project files");
    return null;
  });
  const token = await getUserVercelDeployToken(authUser.id).catch(() => null);

  return c.json({
    projectId,
    projectName: project.name,
    // null — NOT 0 — when storage could not be read. Zero is a claim that the
    // project is empty; null says we do not know, and the UI must not turn an
    // unreadable bucket into "build the app first".
    fileCount: files === null ? null : Object.keys(files).length,
    vercelConnected: Boolean(token),
    deployInProgress: deploying.has(projectId),
    lastDeploy: lastDeployOf(project.settings),
  });
});

// POST /api/projects/:id/deploy — run it
deployRouter.post("/", async (c) => {
  const authUser = c.get("authUser");
  const projectId = c.req.param("id") ?? "";
  const project = await requireProjectOwner(projectId, authUser.id);

  if (deploying.has(projectId)) {
    throw new AppError(
      DEPLOY_REFUSED_STATUS,
      "A deploy for this project is already running. Wait for it to finish.",
      "DEPLOY_IN_PROGRESS",
    );
  }
  deploying.add(projectId);
  try {
    const files = await downloadProjectFiles(projectId);
    const token = await getUserVercelDeployToken(authUser.id).catch(() => null);
    // A team-scoped Vercel token 403s every call that omits teamId, so it is
    // resolved here once rather than guessed inside the deploy.
    const teamId = token ? await getUserVercelTeamId(token).catch(() => undefined) : undefined;

    const run = await runProjectDeploy({
      files,
      projectId,
      vercelToken: token,
      ...(teamId === undefined ? {} : { teamId }),
      projectName: project.name,
    });

    if (!run.ran) {
      // Nothing reached Vercel, so nothing is recorded: `lastDeploy` keeps
      // describing the last deploy that actually happened. Overwriting it with
      // a refusal would erase a live URL from the UI.
      throw new AppError(
        DEPLOY_REFUSED_STATUS,
        refusalSentences(run.refusal).join("\n"),
        refusalCode(run.refusal),
      );
    }

    const { outcome } = run;
    const record: LastDeploy = {
      ok: outcome.ok,
      ...(outcome.url === undefined ? {} : { url: outcome.url }),
      ...(outcome.state === undefined ? {} : { state: outcome.state }),
      shape: outcome.shape,
      ...(outcome.smoke === undefined ? {} : { smokeOk: outcome.smoke.ok }),
      at: new Date().toISOString(),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    };
    // Merged, never replaced — `settings` also holds the user's build command,
    // env vars and memory rules.
    const settings: ProjectSettings = {
      ...((project.settings ?? {}) as ProjectSettings),
      lastDeploy: record,
    };
    await db
      .update(projects)
      .set({ settings, updatedAt: new Date() })
      .where(eq(projects.id, projectId));

    logger.info(
      { projectId, ok: outcome.ok, state: outcome.state, shape: outcome.shape },
      "Deploy finished",
    );

    // 200 even when `ok` is false: the deploy RAN, and its result is something
    // to read rather than an HTTP error. `ok` is the only thing that says
    // whether the app is serving.
    return c.json({
      projectId,
      ok: outcome.ok,
      url: outcome.url ?? null,
      state: outcome.state ?? null,
      shape: outcome.shape,
      smoke: outcome.smoke ?? null,
      error: outcome.error ?? null,
      lines: formatDeployForUser(outcome),
      lastDeploy: record,
    });
  } finally {
    deploying.delete(projectId);
  }
});
