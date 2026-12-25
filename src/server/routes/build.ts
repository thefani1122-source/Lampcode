/**
 * The build product's HTTP surface: request schemas, auth, and the routes.
 *
 * The LOOP is not here. It moved to `src/build/run-fast-build.ts` on
 * 2026-12-18, with the reasoning in that file's header; this file is what is
 * left once a 5,599-line function stops living inside a route. Anything below
 * that needs to run a build calls `runFastBuild`, exactly as the CLI and the
 * desktop engine do — one loop, three callers, no second copy.
 */
import { randomUUID } from "node:crypto";
import { WORKSPACE_BASE } from "../workspace-base.js";
import { Hono } from "hono";
import { z } from "zod";
import { and, eq, desc, inArray } from "drizzle-orm";
import { readFile, rm } from "fs/promises";
import { join } from "path";
import { db } from "../../db/client.js";
import { projects, buildSessions, agentTasks } from "../../db/schema.js";
import { requireAuth } from "../../auth/middleware.js";
import { AppError } from "../middleware/error-handler.js";
import { logger } from "../logger.js";
import { assertHasBudget } from "../../build/credits.js";
import { routeTurnRunner } from "../../build/turn-runner.js";
import { usageLedger } from "../../agents/usage-ledger.js";
import { isAdmin } from "../../auth/admin.js";
import { capturePreviewScreenshot, runJourney, killSandbox, type PreviewScreenshotViewport } from "../../preview/e2b-service.js";
import { config } from "../config.js";
import Anthropic from "@anthropic-ai/sdk";
import { downloadProjectFiles } from "../../storage/project-files.js";
import { parseJourney, MAX_JOURNEY_STEPS } from "../../verify/journey.js";
import { cancelledSessions, runningSessions } from "../../build/cancel-registry.js";
import { runFastBuild, ws, isAgentBuild, walkDirectory } from "../../build/run-fast-build.js";

const CLARIFY_SYSTEM = `You are a technical analyst. Analyze user prompts and determine if clarification is needed before building.

Only ask questions when the prompt is for:
- SaaS tools, platforms, marketplaces
- Apps with multiple user types or roles
- Apps that handle payments or subscriptions
- Apps with complex data relationships

DO NOT ask questions for:
- Simple UI components or pages
- Landing pages or portfolios
- Design clones ("make it look like X")
- Single-purpose utilities

Return ONLY valid JSON, no markdown, no explanation:
{
  "needsClarification": boolean,
  "questions": [
    {
      "id": "q1",
      "heading": "Short heading (3-5 words)",
      "reason": "One sentence: why you need this info and how it affects the build",
      "question": "The actual question (concise)",
      "options": ["Option 1", "Option 2", "Option 3"],
      "allowMultiple": false,
      "allowCustom": true
    }
  ]
}

Max 4 questions. Min 0 (needsClarification: false).
Options must be exactly 3 per question.
allowMultiple: true only for user-type questions.`;



/**
 * Fail every build this process is still running, and tell its client.
 *
 * Called on SIGTERM. Without it a redeploy or restart kills the container
 * mid-build and nothing says so: the row stays `running` forever, no
 * build:failed is emitted, and the user watches a spinner that will never
 * resolve. Observed live — a deploy landed eight seconds into an agency-site
 * build and the build simply vanished.
 *
 * Deliberately says the build was interrupted rather than that it failed,
 * because nothing was wrong with it.
 */
export async function failRunningBuildsOnShutdown(): Promise<void> {
  const sessions = [...runningSessions];
  if (sessions.length === 0) return;
  logger.warn({ sessions }, "Shutting down with builds in flight — failing them so clients don't hang");

  const server = ws();
  const reason = "The server restarted while this build was running. Nothing was saved — please run it again.";

  for (const sessionId of sessions) {
    server?.buildFailed(sessionId, {
      sessionId,
      phase: "BUILD",
      reason,
      logs: "",
      timestamp: new Date().toISOString(),
    });
  }

  await db
    .update(buildSessions)
    .set({ status: "failed", error: reason, completedAt: new Date() })
    .where(inArray(buildSessions.id, sessions))
    .catch((err: unknown) => {
      logger.error({ err }, "Could not mark in-flight builds as failed during shutdown");
    });
}

// ── Input schemas ─────────────────────────────────────────────────────────────

// 4,000 characters turned out to be roughly 3,100 for the person typing: the
// workspace composer appends SANDBOX_PREVIEW_CONSTRAINTS (~890 chars) and any
// clarifying answers to every prompt before it is sent, and the limit applies
// to the total. A detailed brief for an app — the thing this product is for —
// goes past that easily, and the only signal was a 400.
//
// 16,000 characters is about 4,000 tokens, which is nothing beside the build
// it starts, and spend is already bounded by the credit check and
// MAX_BUILD_COST_USD rather than by how much someone typed.
const MAX_PROMPT_CHARS = 16_000;

const clarifyBodySchema = z.object({
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
  projectId: z.string().min(1),
});

// Accept both camelCase and snake_case for projectId to handle frontend naming conventions
const fastBuildBodySchema = z.preprocess(
  (raw) => {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      if (obj["projectId"] === undefined && obj["project_id"] !== undefined) {
        return { ...obj, projectId: obj["project_id"] };
      }
    }
    return raw;
  },
  z.object({
    projectId: z.string().min(1),
    prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
    attachments: z.array(z.string()).max(10).optional(),
  }),
);

// ── Image attachment detection ────────────────────────────────────────────────

function hasImageAttachment(attachments?: string[]): boolean {
  if (!attachments || attachments.length === 0) return false;
  return attachments.some((a) => typeof a === "string" && /^data:image\//i.test(a));
}

function isAnimationBuild(prompt: string): boolean {
  // three.js/webgl/r3f are here because the block this gates carries the
  // full-bleed-canvas rule, and a prompt can ask for a WebGL scene without
  // using any of the motion words — "a landing page with a Three.js globe"
  // matched nothing, so the one build that most needs the stacking-context
  // warning was the one that never saw it.
  return /\b(animat(?:ed|ion)|3d.website|3d.character|3d.scene|parallax|scroll.reveal|scroll.animation|landing.page.with.animation|animated.portfolio|interactive.3d|motion.design|gsap|framer.motion|lottie|spline|particle|hero.animation|three\.?js|webgl|r3f|react.three)\b/i.test(prompt);
}


export const buildRouter = new Hono();
buildRouter.use("/*", requireAuth);

// POST /api/build/clarify
buildRouter.post("/clarify", async (c) => {
  const bodyRaw = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });

  const parsed = clarifyBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    throw new AppError(
      400,
      parsed.error.issues.map(i => i.message).join("; "),
      "VALIDATION_ERROR",
    );
  }
  const { prompt } = parsed.data;

  if (!config.ANTHROPIC_API_KEY) {
    return c.json({ needsClarification: false, questions: [] });
  }

  try {
    const anthropic = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY });
    const response = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 1000,
      system: CLARIFY_SYSTEM,
      messages: [
        {
          role: "user",
          content: `Analyze this prompt and generate clarification questions if needed:\n\n${prompt}`,
        },
      ],
    });

    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map(b => b.text)
      .join("");

    try {
      const result = JSON.parse(text) as unknown;
      return c.json(result);
    } catch {
      return c.json({ needsClarification: false, questions: [] });
    }
  } catch (err) {
    logger.warn({ err }, "Clarify endpoint error — skipping clarification");
    return c.json({ needsClarification: false, questions: [] });
  }
});

// POST /api/build/fast
buildRouter.post("/fast", async (c) => {
  const t0 = Date.now();
  const authUser = c.get("authUser");

  // Pre-launch waitlist. The frontend already replaces the product with a
  // thank-you page, but that's a UI decision and this endpoint is the one that
  // spends real money on every call — Anthropic tokens and an E2B sandbox. A
  // gate that only exists in the client is not a gate. Admins stay exempt so
  // the product can still be tested while the waitlist is up.
  // Both gates bound LAMPCODE'S spend; a ledger that does not bill (the
  // desktop engine, on the person's own key) is past neither.
  const billsLampcode = usageLedger().billsLampcode;
  if (billsLampcode && config.WAITLIST_MODE && !isAdmin(authUser.email)) {
    throw new AppError(
      403,
      "Lampcode is not open yet — you're on the waitlist and we'll email you when your access is ready.",
      "WAITLIST_ACTIVE",
    );
  }

  const bodyRaw = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });
  console.log(`[FAST t+${Date.now()-t0}ms] body parsed`);

  logger.info({
    route: "POST /api/build/fast",
    userId: authUser.id,
    bodyKeys: Object.keys(bodyRaw as object),
    projectId: (bodyRaw as Record<string, unknown>)["projectId"] ?? (bodyRaw as Record<string, unknown>)["project_id"],
    hasPrompt: !!(bodyRaw as Record<string, unknown>)["prompt"],
  }, "fast-build request received");

  const parsed = fastBuildBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
      .join("; ");
    logger.warn({ userId: authUser.id, validationError: msg, bodyKeys: Object.keys(bodyRaw as object) }, "fast-build validation failed");
    throw new AppError(400, msg, "VALIDATION_ERROR");
  }
  const { projectId, prompt, attachments } = parsed.data;

  // ── Verify project ownership ───────────────────────────────────────────────
  const projectRows = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, authUser.id)))
    .limit(1);
  const project = projectRows[0];
  console.log(`[FAST t+${Date.now()-t0}ms] project lookup done`);
  if (!project) throw new AppError(404, "Project not found", "NOT_FOUND");

  if (project.mode !== "fast") {
    throw new AppError(400, "Project is not in fast mode", "INVALID_MODE");
  }

  if (project.isArchived) {
    throw new AppError(400, "Project is archived", "PROJECT_ARCHIVED");
  }

  if (project.status === "building") {
    throw new AppError(409, "A build is already running for this project", "BUILD_IN_PROGRESS");
  }

  // ── Budget check (admins bypass entirely) ─────────────────────────────────
  // No flat pre-charge anymore — real usage is deducted per-dispatch as it's
  // actually incurred (see dispatcher.ts's deductUsage hook). This just
  // refuses to START a build with zero balance left.
  const adminBypass = isAdmin(authUser.email);
  if (adminBypass) {
    console.log("[CREDITS] Admin bypass for:", authUser.email);
  } else {
    if (billsLampcode) await assertHasBudget(authUser.id);
  }
  console.log(`[FAST t+${Date.now()-t0}ms] budget ${adminBypass ? "bypassed" : "checked"}`);

  const sessionId = randomUUID();
  try {
    // ── Create build session ────────────────────────────────────────────────
    await db.insert(buildSessions).values({
      id: sessionId,
      projectId,
      userId: authUser.id,
      prompt,
      mode: "fast",
      status: "running",
      phase: 0,
      attachments: attachments ?? null,
    });
    console.log(`[FAST t+${Date.now()-t0}ms] session created id=${sessionId}`);

    // ── Fire-and-forget build ───────────────────────────────────────────────
    const userId = authUser.id;
    const refImgFlag = hasImageAttachment(attachments);
    const agentFlag = isAgentBuild(prompt);
    const animationFlag = isAnimationBuild(prompt);

    // Fetch project memory + manifest before kicking off the build.
    // Defensive: if project_manifest column doesn't exist yet (migration pending),
    // catch the DB error and fall back to querying projectMemory only so the build
    // still completes. Manifest will be null until the migration runs.
    let memoryFlag: string | null = null;
    let manifestFlag: string | null = null;
    try {
      const projectRow = await db.query.projects.findFirst({
        where: eq(projects.id, projectId),
        columns: { projectMemory: true, projectManifest: true },
      });
      memoryFlag = projectRow?.projectMemory ?? null;
      manifestFlag = projectRow?.projectManifest ?? null;
    } catch {
      // Column project_manifest doesn't exist yet — run: drizzle-kit migrate
      const memRow = await db.query.projects.findFirst({
        where: eq(projects.id, projectId),
        columns: { projectMemory: true },
      });
      memoryFlag = memRow?.projectMemory ?? null;
      console.warn("[build] project_manifest column missing — run migration 0007_project_manifest.sql");
    }

    // The desktop window's engine installs its own runner (the local agent,
    // in the person's folder); the web installs none and runs the generator.
    const installedRunner = routeTurnRunner();
    setImmediate(() => {
      void (async () => {
        if (installedRunner !== null) {
          return installedRunner(sessionId, projectId, prompt, userId).catch((err) => {
            console.error(err);
          });
        }
        // No more upfront action-vs-build routing here — the main dispatch
        // inside runFastBuild() now decides for itself (via the MCP connector
        // + request_write_action tool) whether this is a build, an action on
        // a connected service, or both. See runFastBuild()'s post-dispatch
        // "zero files produced" branch for how a pure-action response is
        // handled without running the sandbox/fix-loop machinery.
        return runFastBuild(sessionId, projectId, prompt, userId, refImgFlag, agentFlag, animationFlag, memoryFlag, manifestFlag, attachments).catch((err) => {
          console.error(err);
          // Nothing to refund — whatever dispatches actually ran before this
          // failure already deducted their real usage via dispatcher.ts's
          // per-dispatch hook, and that stays charged regardless of whether
          // the overall build ultimately succeeded.
        });
      })();
    });
  } catch (err) {
    // Session creation itself failed (DB insert or project update) — no
    // dispatch could have run yet, so no usage was incurred either.
    throw err;
  }

  return c.json({ sessionId, status: "running", projectId });
});


// GET /api/build/:projectId/last-session
buildRouter.get("/:projectId/last-session", async (c) => {
  const authUser = c.get("authUser");
  const { projectId } = c.req.param();

  const rows = await db
    .select({ sessionId: buildSessions.id, status: buildSessions.status })
    .from(buildSessions)
    .where(and(eq(buildSessions.projectId, projectId), eq(buildSessions.userId, authUser.id)))
    .orderBy(desc(buildSessions.createdAt))
    .limit(1);

  if (!rows.length) return c.json({ sessionId: null });
  return c.json({ sessionId: rows[0]!.sessionId, status: rows[0]!.status });
});

// GET /api/build/:projectId/sessions — list recent sessions for a project (most recent first)
buildRouter.get("/:projectId/sessions", async (c) => {
  const authUser = c.get("authUser");
  const { projectId } = c.req.param();

  const rows = await db
    .select({
      id: buildSessions.id,
      status: buildSessions.status,
      prompt: buildSessions.prompt,
      creditsUsed: buildSessions.creditsUsed,
      createdAt: buildSessions.createdAt,
      completedAt: buildSessions.completedAt,
    })
    .from(buildSessions)
    .where(and(eq(buildSessions.projectId, projectId), eq(buildSessions.userId, authUser.id)))
    .orderBy(desc(buildSessions.createdAt))
    .limit(20);

  return c.json({ sessions: rows });
});

// GET /api/build/:sessionId/status
buildRouter.get("/:sessionId/status", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();

  const sessionRows = await db
    .select()
    .from(buildSessions)
    .where(
      and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)),
    )
    .limit(1);
  const session = sessionRows[0];
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");

  // Fetch agent tasks for this session
  const tasks = await db
    .select({
      agentType: agentTasks.agentType,
      status: agentTasks.status,
      inputTokens: agentTasks.inputTokens,
      outputTokens: agentTasks.outputTokens,
    })
    .from(agentTasks)
    .where(eq(agentTasks.sessionId, sessionId));

  const agents = tasks.map((t) => ({
    type: t.agentType,
    status: t.status,
    progress: t.status === "complete" ? 100 : t.status === "failed" ? 0 : 50,
    tokens: (t.inputTokens ?? 0) + (t.outputTokens ?? 0),
  }));

  return c.json({
    sessionId,
    phase: session.phase,
    status: session.status,
    agents,
    creditsUsed: session.creditsUsed,
    usageUsd: session.usageUsd,
    outputDir: session.outputDir,
    previewUrl: session.previewUrl,
    // What the build actually did — rounds, tool calls, and whether the model's
    // own gates passed. Null on every session built before this was recorded,
    // and on the pipeline path, which has no agent gates to report. The eval
    // harness (scripts/eval) scores builds from this.
    buildOutcome: session.buildOutcome,
    error: session.error,
    createdAt: session.createdAt,
    startedAt: session.startedAt,
    completedAt: session.completedAt,
  });
});

// POST /api/build/:sessionId/eval-journey
// The eval harness runs a fixed, validated browser journey independently of
// the generation agent. This accepts the same small no-JavaScript DSL used by
// browser_interact; it never accepts code, remote URLs or arbitrary commands.
buildRouter.post("/:sessionId/eval-journey", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();
  const bodyRaw = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });
  const body = z.object({
    steps: z.array(z.unknown()).min(1).max(MAX_JOURNEY_STEPS),
  }).safeParse(bodyRaw);
  if (!body.success) {
    throw new AppError(400, "Provide between 1 and 20 journey steps.", "VALIDATION_ERROR");
  }
  const journey = parseJourney(body.data.steps);
  if ("error" in journey) {
    throw new AppError(400, journey.error, "VALIDATION_ERROR");
  }

  const [session] = await db
    .select({ projectId: buildSessions.projectId, status: buildSessions.status })
    .from(buildSessions)
    .where(and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)))
    .limit(1);
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");
  if (session.status !== "success" && session.status !== "completed") {
    throw new AppError(409, "The build must finish before an eval journey can run.", "BUILD_NOT_READY");
  }

  // runJourney keeps infrastructure-unavailable separate from a journey that
  // ran and failed. The evaluator must never score a missing sandbox as a bug.
  return c.json(await runJourney(session.projectId, journey.steps));
});

// GET /api/build/:sessionId/eval-screenshot?viewport=desktop|mobile
// Returns a fresh screenshot from the session's live sandbox. It is streamed
// directly to the authenticated owner and is not persisted or made public.
buildRouter.get("/:sessionId/eval-screenshot", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();
  const requestedViewport = c.req.query("viewport") ?? "desktop";
  if (requestedViewport !== "desktop" && requestedViewport !== "mobile") {
    throw new AppError(400, "viewport must be desktop or mobile.", "VALIDATION_ERROR");
  }
  const viewport: PreviewScreenshotViewport = requestedViewport;

  const [session] = await db
    .select({ projectId: buildSessions.projectId, status: buildSessions.status })
    .from(buildSessions)
    .where(and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)))
    .limit(1);
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");
  if (session.status !== "success" && session.status !== "completed") {
    throw new AppError(409, "The build must finish before a screenshot can be captured.", "BUILD_NOT_READY");
  }

  const png = await capturePreviewScreenshot(session.projectId, viewport);
  if (!png) {
    return c.json({
      available: false,
      reason: "The preview sandbox or screenshot browser was unavailable.",
      viewport,
    }, 503);
  }
  // Copy Buffer into a plain Uint8Array so Hono's body overload receives
  // an ArrayBuffer-backed view rather than Node's ArrayBufferLike Buffer.
  return c.body(Uint8Array.from(png), 200, {
    "Content-Type": "image/png",
    "Cache-Control": "no-store",
    "X-Eval-Viewport": viewport,
  });
});

// POST /api/build/:sessionId/cancel
buildRouter.post("/:sessionId/cancel", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();

  const sessionRows = await db
    .select()
    .from(buildSessions)
    .where(
      and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)),
    )
    .limit(1);
  const session = sessionRows[0];
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");

  if (session.status !== "running") {
    throw new AppError(409, `Build is already ${session.status}`, "BUILD_NOT_RUNNING");
  }

  // Signal the background runner to stop before writing the next file
  cancelledSessions.add(sessionId);

  // Tear down any E2B preview sandbox tied to this session — otherwise it
  // keeps running (and billing) until E2B's own 30-minute idle timeout.
  killSandbox(session.projectId).catch((err) => {
    logger.warn({ sessionId, projectId: session.projectId, err }, "Failed to kill preview sandbox on cancel");
  });

  // Update DB immediately
  await db
    .update(buildSessions)
    .set({ status: "cancelled", completedAt: new Date() })
    .where(eq(buildSessions.id, sessionId));

  await db
    .update(projects)
    .set({ status: "live" })
    .where(eq(projects.id, session.projectId));

  // Best-effort: delete partial workspace files
  const partialDir = join(WORKSPACE_BASE, session.projectId, sessionId);
  rm(partialDir, { recursive: true, force: true }).catch(() => undefined);

  ws()?.buildFailed(sessionId, {
    sessionId,
    phase: "BUILD",
    reason: "Cancelled by user",
    logs: "",
    timestamp: new Date().toISOString(),
  });

  return c.json({ sessionId, status: "cancelled" });
});

// GET /api/build/:sessionId/files
buildRouter.get("/:sessionId/files", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();

  const sessionRows = await db
    .select()
    .from(buildSessions)
    .where(
      and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)),
    )
    .limit(1);
  const session = sessionRows[0];
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");

  if (session.outputDir === null) {
    return c.json({ sessionId, files: [], message: "No files written yet" });
  }

  const workspaceBase = join(WORKSPACE_BASE, session.projectId, sessionId);
  let files = await walkDirectory(workspaceBase, workspaceBase);

  // ── Disk miss → fall back to storage ────────────────────────────────────
  // WORKSPACE_BASE is local disk, and Railway's disk does not survive a
  // deploy. Without this the endpoint answered `groups: {}` for any project
  // built before the last deploy — measured 2026-10-10, two sessions that
  // returned 19 and 20 files in the morning returned 0 in the afternoon with
  // their files sitting untouched in Supabase Storage. Nothing was lost and
  // nothing said so; the file list simply went empty.
  //
  // The build path already does exactly this on a disk miss
  // (`downloadProjectFiles`), so this endpoint was the one reader that did
  // not. Read-only here on purpose — the build path restores to disk because
  // later steps read from it, and a GET has no reason to write.
  //
  // Storage is keyed by PROJECT, not by session, so this returns the
  // project's current files rather than that session's. For the latest
  // session they are the same thing; for an older one it is the closest
  // honest answer available, and better than claiming there are none.
  if (files.length === 0) {
    try {
      const stored = await downloadProjectFiles(session.projectId);
      const paths = Object.keys(stored);
      if (paths.length > 0) {
        console.log(
          `[files] disk miss for session=${sessionId} — served ${paths.length} file(s) from storage`,
        );
        files = paths.map((p) => {
          const content = stored[p] ?? "";
          return {
            path: p,
            content,
            sizeBytes: Buffer.byteLength(content, "utf8"),
            lines: content.split("\n").length,
          };
        });
      }
    } catch (err) {
      // Never fail the request over this: an empty list is what it returned
      // before, so the worst case is the behaviour that was already there.
      logger.warn({ sessionId, projectId: session.projectId, err }, "[files] storage fallback failed");
    }
  }

  // Group by subdirectory (frontend / backend)
  const grouped: Record<string, typeof files> = {};
  for (const f of files) {
    const segments = f.path.split("/");
    const bucket = segments.length > 1 ? (segments[0] ?? "root") : "root";
    const existing = grouped[bucket];
    if (existing) {
      existing.push(f);
    } else {
      grouped[bucket] = [f];
    }
  }

  return c.json({
    sessionId,
    // The frontend polls this endpoint every 3s when it has no preview URL,
    // and gives up after 120s with "no preview URL was returned". It was
    // polling an endpoint that never returned one, so that message was
    // guaranteed the moment the socket event was missed — about a sandbox
    // that was up and serving.
    previewUrl: session.previewUrl,
    totalFiles: files.length,
    totalSizeBytes: files.reduce((acc, f) => acc + f.sizeBytes, 0),
    groups: grouped,
  });
});

// POST /api/build/:projectId/memory — persist a project rule in the database.
buildRouter.post("/:projectId/memory", async (c) => {
  const authUser = c.get("authUser");
  const { projectId } = c.req.param();

  const body = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });
  const ruleSchema = z.object({ rule: z.string().min(1).max(1_000) });
  const parsed = ruleSchema.safeParse(body);
  if (!parsed.success) throw new AppError(400, "rule must be a non-empty string (max 1000 chars)", "VALIDATION_ERROR");

  const totalRules = await db.transaction(async (tx) => {
    // Lock the project row so concurrent rule writes cannot overwrite one
    // another. Fold any rules written by the older file-backed endpoint into
    // the durable settings field before appending the new rule.
    const [project] = await tx.select({ settings: projects.settings })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.userId, authUser.id)))
      .for("update")
      .limit(1);
    if (!project) throw new AppError(404, "Project not found", "NOT_FOUND");

    let existing = project.settings.memoryRules?.trim() ?? "";
    if (!existing) {
      try { existing = (await readFile(join(WORKSPACE_BASE, projectId, "MEMORY_RULES.md"), "utf8")).trim(); }
      catch { /* no legacy rules */ }
    }
    const newContent = existing
      ? `${existing}\n- ${parsed.data.rule}\n`
      : `# Project Memory Rules\n\n- ${parsed.data.rule}\n`;
    if (newContent.length > 20_000) {
      throw new AppError(400, "Project memory rules are full (20,000 character limit)", "VALIDATION_ERROR");
    }
    await tx.update(projects)
      .set({ settings: { ...project.settings, memoryRules: newContent }, updatedAt: new Date() })
      .where(and(eq(projects.id, projectId), eq(projects.userId, authUser.id)));
    return (newContent.match(/^- /gm) ?? []).length;
  });
  logger.info({ projectId, totalRules }, "Persistent project memory rule saved");
  return c.json({ ok: true, totalRules });
});


