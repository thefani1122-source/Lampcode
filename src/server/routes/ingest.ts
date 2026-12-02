import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/client.js";
import { projects } from "../../db/schema.js";
import { requireAuth } from "../../auth/middleware.js";
import { AppError } from "../middleware/error-handler.js";
import { logger } from "../logger.js";
import { ingestUpload } from "../../preview/e2b-service.js";

/**
 * Upload an existing project as an archive, for code that is not on GitHub.
 *
 * The third of three ways a repository reaches the analysers. The other two —
 * a connected GitHub account and a public GitHub URL — are fetched by the
 * server from a host-locked parser and need no route at all; this one exists
 * because a user whose code lives on GitLab, on Bitbucket or only on their own
 * machine has no URL to give.
 *
 * It only places the files. Loading them into a turn's analysis is the
 * `ingest_repo` tool called with no repository named, because an HTTP request
 * has no agent turn to put files into.
 */

/**
 * Most bytes accepted, checked from Content-Length BEFORE the body is read.
 *
 * `parseBody` buffers the whole request, and this container's memory limit is
 * 1 GB (measured), so an unbounded upload is an out-of-memory kill rather than
 * a slow request. 64 MB is far above what a source archive needs — the
 * analysable budget is 10 MB, and a compressed repository of that size is a
 * few megabytes — while leaving room for one carrying its assets.
 *
 * A request that lies about its length is still read by the runtime before
 * this can see the real size, so this is a guard against the ordinary case and
 * not a hard bound. Said plainly rather than implied.
 */
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

async function requireProjectAccess(projectId: string, userId: string): Promise<void> {
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);
  if (rows.length === 0) throw new AppError(403, "Not authorized", "FORBIDDEN");
}

export const ingestRouter = new Hono();
ingestRouter.use("/*", requireAuth);

// POST /api/projects/:id/ingest
ingestRouter.post("/", async (c) => {
  const projectId = c.req.param("id");
  if (!projectId) throw new AppError(400, "A project id is required", "VALIDATION_ERROR");
  // `authUser`, which is what requireAuth sets — not `userId`. A first version
  // of this line read the wrong key through an `as never` cast, so it compiled
  // and would have answered 401 to every upload. The cast is gone with it.
  const authUser = c.get("authUser");
  if (!authUser) throw new AppError(401, "Not authenticated", "UNAUTHORIZED");
  await requireProjectAccess(projectId, authUser.id);

  const declared = Number(c.req.header("content-length") ?? "");
  if (!Number.isFinite(declared) || declared <= 0) {
    throw new AppError(411, "A Content-Length is required for an upload", "VALIDATION_ERROR");
  }
  if (declared > MAX_UPLOAD_BYTES) {
    throw new AppError(
      413,
      `That archive is ${Math.round(declared / 1024 / 1024)} MB; the limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`,
      "PAYLOAD_TOO_LARGE",
    );
  }

  const body = await c.req.parseBody().catch(() => {
    throw new AppError(400, "The upload could not be read as a form body", "VALIDATION_ERROR");
  });
  const file = body["file"];
  if (!(file instanceof File)) {
    throw new AppError(400, "Attach the archive as a form field named `file`", "VALIDATION_ERROR");
  }
  if (file.size === 0) throw new AppError(400, "That archive is empty", "VALIDATION_ERROR");
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new AppError(413, `That archive is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`, "PAYLOAD_TOO_LARGE");
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const result = await ingestUpload(projectId, bytes);

  if (!result.ok) {
    logger.warn({ projectId, reason: result.reason }, "[ingest] upload could not be extracted");
    // 422 and not 500: the archive is the thing that was wrong, in every case
    // this path reports — unsafe members, no files, or an unreadable format.
    throw new AppError(422, result.reason ?? "The archive could not be extracted", "UNPROCESSABLE");
  }

  logger.info(
    { projectId, written: result.report?.written, refused: result.report?.refusedCount },
    "[ingest] upload extracted",
  );
  return c.json({
    ok: true,
    written: result.report?.written ?? 0,
    refusedCount: result.report?.refusedCount ?? 0,
    // Named, not just counted: a member refused for escaping the destination is
    // something the uploader should see rather than a number to wonder about.
    refused: result.report?.refused ?? [],
    next: "Ask the assistant to look at the project — it loads what was extracted.",
  });
});
