/**
 * One record store for every surface on this machine (2026-12-25).
 *
 * Until now the terminal wrote JSON files (`local-build-store.ts`) and the
 * window's engine (`lampcode serve`) wrote a PGlite database, both for the same
 * folder — so a conversation held in the terminal was not in the window and the
 * other way round. Claude Code has one transcript store that every surface
 * reads. This is that: the terminal opens the SAME database the window does,
 * through the same web store (`build-store-postgres.ts`), with the same
 * identity, so a turn taken in one is history in the other.
 *
 * The database is in the folder's state directory (`project-state.ts`), not in
 * the folder. PGlite is one process at a time, so while the window has a
 * folder open the terminal is refused for it and the other way round — which
 * is also the honest rule for two agents editing one folder.
 */

import type { LocalIdentity } from "./identity.js";

export interface ProjectRecords {
  readonly identity: LocalIdentity;
  /** The database directory, for messages. */
  readonly dataDir: string;
  /** Puts the previous database back and closes this one. */
  close(): Promise<void>;
}

/**
 * Opens the folder's database, installs it as THE database for this process,
 * and makes sure the folder's user and project rows exist. Throws
 * `LocalDatabaseBusyError` (by name: callers reach this module dynamically)
 * when another Lampcode holds the folder.
 */
export async function openProjectRecords(
  projectDir: string,
  warn: (line: string) => void,
): Promise<ProjectRecords> {
  const { localIdentity } = await import("./identity.js");
  const { openLocalDatabase, localDatabaseDir } = await import("./local-database.js");
  const local = await openLocalDatabase(localDatabaseDir(projectDir));
  if (local.setAside !== null) {
    warn(
      `! This folder's earlier records were written by another version of Lampcode, so they were moved to ` +
        `${local.setAside} and a new record was started. Your files were not touched.`,
    );
  }
  const { setDatabase, db } = await import("../db/client.js");
  const restoreDb = setDatabase(local.db);
  const identity = localIdentity(projectDir);
  try {
    await ensureProject(db, identity, projectDir);
  } catch (err) {
    restoreDb();
    await local.close();
    throw err;
  }
  return {
    identity,
    dataDir: local.dataDir,
    close: async () => {
      restoreDb();
      await local.close();
    },
  };
}

/**
 * The folder IS the project: one row, made on first start, found on every
 * later one. A turn left `running` by a process that died is closed as failed,
 * and the project put back to idle, or every later turn would read as a build
 * already in progress.
 */
export async function ensureProject(
  db: typeof import("../db/client.js").db,
  identity: { readonly userId: string; readonly projectId: string },
  projectDir: string,
): Promise<void> {
  const { user, projects, buildSessions } = await import("../db/schema.js");
  const { and, eq } = await import("drizzle-orm");
  const { basename } = await import("node:path");
  await db
    .insert(user)
    .values({
      id: identity.userId,
      email: `${identity.userId}@this-machine.lampcode.invalid`,
      name: "You (this machine)",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
  await db
    .insert(projects)
    .values({
      id: identity.projectId,
      userId: identity.userId,
      name: basename(projectDir) || projectDir,
      slug: identity.projectId,
      mode: "fast",
      description: projectDir,
    })
    .onConflictDoNothing();
  await db.update(projects).set({ status: "idle" }).where(eq(projects.id, identity.projectId));
  await db
    .update(buildSessions)
    .set({ status: "failed", failedAt: new Date(), failureReason: "Lampcode stopped while this turn was running." })
    .where(and(eq(buildSessions.projectId, identity.projectId), eq(buildSessions.status, "running")));
}

/**
 * The row a turn runs against — the one `POST /api/build/fast` inserts before
 * it starts a turn on the web and in the window. A terminal turn has no route
 * in front of it, so it inserts the same row itself; without it every update
 * the turn makes to its own session would match nothing and the turn would
 * leave no record.
 */
export async function startTurnRow(
  identity: { readonly userId: string; readonly projectId: string },
  sessionId: string,
  prompt: string,
): Promise<void> {
  const { db } = await import("../db/client.js");
  const { buildSessions } = await import("../db/schema.js");
  await db.insert(buildSessions).values({
    id: sessionId,
    projectId: identity.projectId,
    userId: identity.userId,
    prompt,
    mode: "fast",
    status: "running",
    phase: 0,
  });
}

/** What a person should know about where their records are. Returned, not logged (bite 25). */
export function recordLimitations(stateDir: string): readonly string[] {
  return [
    `Your conversations and turns are recorded in ${stateDir}, on this machine only — never inside the folder. ` +
      `The terminal and the Lampcode window share them; the Lampcode web app does not see them.`,
    "No credits are checked or deducted. The cost of each turn is still measured and recorded, but nothing is billed.",
    "Another machine or another folder is a separate set of records. Moving or renaming this folder starts a new one.",
    "One Lampcode at a time per folder: while the window has this folder open, the terminal is refused for it, and the other way round.",
  ];
}
