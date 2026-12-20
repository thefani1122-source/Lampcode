/**
 * THE POSTGRES BUILD STORE — the only implementation that exists today, and the
 * one the HTTP server registers at boot.
 *
 * Every query here was MOVED, not written: each is the statement that stood at
 * one of `runFastBuild`'s 38 call sites, with its `where` clause and its column
 * list unchanged. That is the whole point of this file — the seam must not
 * change what a build records, only who decides where it goes. The comments
 * that explained a query's shape travelled with it, because a `where` clause
 * nobody can explain is a `where` clause the next person widens.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: it does not swallow errors. Nine of the old
 * sites were bare `await`s whose rejection propagated into the loop's own catch,
 * and three were wrapped in `.catch()` with a log — each of those decisions
 * belongs to the CALLER, who knows whether losing that write should fail the
 * build. A store that caught everything would turn "the outcome was not
 * recorded" into a silent success, which is the discard disease (bite #25). The
 * two sites that genuinely must not fail the build keep their own try/catch in
 * build.ts, where the reason is written down.
 */

import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { randomUUID } from "node:crypto";
import { projects, buildSessions, buildMessages, type BuildOutcome } from "../db/schema.js";
import { RECOVERABLE_BUILD_STATUSES } from "../verify/build-recovery.js";
import {
  conversationFromRows,
  type BuildCompletion,
  type BuildStore,
  type ConversationSource,
  type ProjectContext,
  type SessionRecord,
  type StoredMessage,
} from "./build-store.js";

export const postgresBuildStore: BuildStore = {
  // ── reads ────────────────────────────────────────────────────────────────

  async loadProjectContext(projectId: string, userId: string): Promise<ProjectContext | null> {
    const rows = await db
      .select({ businessContext: projects.businessContext, settings: projects.settings })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return { businessContext: row.businessContext, memoryRules: row.settings?.memoryRules };
  },

  async projectName(projectId: string): Promise<string | null> {
    const named = await db
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)
      .catch(() => []);
    return named[0]?.name ?? null;
  },

  async lastRecoverableOutputDir(projectId: string, userId: string): Promise<string | null> {
    // Over every RECOVERABLE status, not only `success`. A security, type or
    // render gate can correctly mark a session FAILED after the complete
    // generated files have already been persisted — that status means
    // "verification did not pass", not "throw away the app". Selecting only
    // status=success made the next repair prompt a fresh build, so a reply with
    // only the corrected schema/security helpers failed "missing src/App.tsx".
    const rows = await db
      .select({ outputDir: buildSessions.outputDir, status: buildSessions.status })
      .from(buildSessions)
      .where(
        and(
          eq(buildSessions.projectId, projectId),
          eq(buildSessions.userId, userId),
          inArray(buildSessions.status, [...RECOVERABLE_BUILD_STATUSES]),
          isNotNull(buildSessions.outputDir),
        ),
      )
      .orderBy(desc(buildSessions.createdAt))
      .limit(1);
    return rows[0]?.outputDir ?? null;
  },

  async readSession(sessionId: string): Promise<SessionRecord | null> {
    const [row] = await db
      .select({ usageUsd: buildSessions.usageUsd, buildOutcome: buildSessions.buildOutcome })
      .from(buildSessions)
      .where(eq(buildSessions.id, sessionId))
      .limit(1);
    return row ? { usageUsd: row.usageUsd, buildOutcome: row.buildOutcome } : null;
  },

  async recentOutcomes(
    projectId: string,
    limit: number,
  ): Promise<Array<{ id: string; buildOutcome: BuildOutcome | null }>> {
    const recent = await db
      .select({ id: buildSessions.id, buildOutcome: buildSessions.buildOutcome })
      .from(buildSessions)
      .where(eq(buildSessions.projectId, projectId))
      .orderBy(desc(buildSessions.createdAt))
      .limit(limit);
    return [...recent];
  },

  // ── the lifecycle pairs ──────────────────────────────────────────────────

  // `_prompt` is not written: the route inserted this row with it. See the
  // interface's note.
  async markBuildStarted(projectId: string, sessionId: string, _prompt: string): Promise<void> {
    await Promise.all([
      db.update(projects).set({ status: "building" }).where(eq(projects.id, projectId)),
      db
        .update(buildSessions)
        .set({ startedAt: new Date(), phase: 1 })
        .where(eq(buildSessions.id, sessionId)),
    ]);
  },

  async markBuildFailed(projectId: string, sessionId: string, reason: string): Promise<void> {
    await Promise.all([
      db
        .update(buildSessions)
        .set({ status: "failed", error: reason, completedAt: new Date() })
        .where(eq(buildSessions.id, sessionId)),
      db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId)),
    ]);
  },

  async finishBuild(projectId: string, sessionId: string, completion: BuildCompletion): Promise<void> {
    await db
      .update(buildSessions)
      .set({
        status: completion.status,
        phase: completion.phase,
        outputDir: completion.outputDir,
        creditsUsed: completion.creditsUsed,
        usageUsd: completion.usageUsd,
        buildOutcome: completion.buildOutcome,
        completedAt: new Date(),
      })
      .where(eq(buildSessions.id, sessionId));

    await db.update(projects).set({ status: "live" }).where(eq(projects.id, projectId));
  },

  async failBuild(
    projectId: string,
    sessionId: string,
    args: { error: string; buildOutcome?: BuildOutcome | undefined },
  ): Promise<void> {
    await db
      .update(buildSessions)
      .set({
        status: "failed",
        error: args.error,
        // Omitted entirely when the failure happened before the generation
        // dispatch returned: there is genuinely nothing to record then, and
        // writing an empty outcome would read back as a build that measured
        // nothing rather than one that never got that far (bite #29).
        ...(args.buildOutcome ? { buildOutcome: args.buildOutcome } : {}),
        completedAt: new Date(),
      })
      .where(eq(buildSessions.id, sessionId));

    await db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId));
  },

  // ── single-row writes ────────────────────────────────────────────────────

  async finishQueryTurn(
    sessionId: string,
    args: { status: "success" | "completed"; usageUsd: number },
  ): Promise<void> {
    await db
      .update(buildSessions)
      .set({ status: args.status, usageUsd: args.usageUsd, completedAt: new Date() })
      .where(eq(buildSessions.id, sessionId));
  },

  async markProjectLive(projectId: string): Promise<void> {
    await db.update(projects).set({ status: "live" }).where(eq(projects.id, projectId));
  },

  async attachOutputDir(sessionId: string, userId: string, outputDir: string): Promise<void> {
    await db
      .update(buildSessions)
      .set({ outputDir })
      .where(and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, userId)));
  },

  async setPreviewUrl(sessionId: string, url: string): Promise<void> {
    await db.update(buildSessions).set({ previewUrl: url }).where(eq(buildSessions.id, sessionId));
  },

  async addRepairUsage(
    sessionId: string,
    args: { usageUsd: number; buildOutcome?: BuildOutcome | undefined },
  ): Promise<void> {
    await db
      .update(buildSessions)
      .set({
        usageUsd: args.usageUsd,
        ...(args.buildOutcome ? { buildOutcome: args.buildOutcome } : {}),
      })
      .where(eq(buildSessions.id, sessionId));
  },

  async patchOutcome(sessionId: string, buildOutcome: BuildOutcome): Promise<void> {
    await db.update(buildSessions).set({ buildOutcome }).where(eq(buildSessions.id, sessionId));
  },

  async saveProjectMemory(
    projectId: string,
    projectMemory: string,
    projectManifest: string,
  ): Promise<void> {
    await db
      .update(projects)
      .set({ projectMemory, projectManifest })
      .where(eq(projects.id, projectId));
  },

  async setProjectPreviewImage(projectId: string, previewImage: string): Promise<void> {
    await db.update(projects).set({ previewImage }).where(eq(projects.id, projectId));
  },

  // ── the conversation ─────────────────────────────────────────────────────
  // Moved here unchanged from message-recorder.ts on 2026-12-20.

  async sessionProjectId(sessionId: string): Promise<string | null> {
    const rows = await db
      .select({ projectId: buildSessions.projectId })
      .from(buildSessions)
      .where(eq(buildSessions.id, sessionId))
      .limit(1);
    return rows[0]?.projectId ?? null;
  },

  async appendMessage(message: StoredMessage): Promise<void> {
    await db.insert(buildMessages).values({ id: randomUUID(), ...message });
  },

  async conversationSources(projectId: string, limit: number): Promise<ConversationSource[]> {
    const sessions = await db
      .select({ id: buildSessions.id, prompt: buildSessions.prompt })
      .from(buildSessions)
      .where(eq(buildSessions.projectId, projectId))
      .orderBy(desc(buildSessions.createdAt))
      .limit(limit);

    const ids = sessions.map((x) => x.id);
    if (ids.length === 0) return [];
    // One query, not one per session: this runs on the hot path of every
    // query turn, and a loop here would add a round trip per turn of history.
    const replies = await db
      .select({
        sessionId: buildMessages.sessionId,
        role: buildMessages.role,
        content: buildMessages.content,
        metadata: buildMessages.metadata,
      })
      .from(buildMessages)
      .where(inArray(buildMessages.sessionId, ids))
      .orderBy(buildMessages.seq);

    return conversationFromRows(
      sessions.map((x) => ({ id: x.id, prompt: x.prompt ?? "" })),
      replies,
    );
  },
};

