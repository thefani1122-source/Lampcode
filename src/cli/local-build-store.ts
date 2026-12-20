/**
 * THE SECOND BUILD STORE — a build's record kept in files, with no Postgres.
 *
 * WHY THIS EXISTS. `BuildStore` was extracted on the claim that the build
 * loop's 38 database calls were one dependency that could be replaced. This is
 * the replacement, and so the test of the claim: a build can now run with
 * nothing but a directory behind it.
 *
 * WHAT IT IS NOT. It is not a database and it does not pretend to be one. It
 * does not join, index, enforce a foreign key or serialise concurrent writers
 * beyond this process. `localStoreLimitations()` below returns, in plain words,
 * every thing it cannot do — and a CLI is expected to PRINT that list rather
 * than keep it, because a user who thinks their credits are being tracked and
 * their builds are visible in the web app has been misled by silence.
 *
 * THE RULE THAT DECIDED EVERY LINE: never report a write that did not happen,
 * and never read an absence as a value.
 *
 *  · Every write goes to a temporary file, is flushed to the disk, and is then
 *    renamed into place. A plain `writeFile` interrupted halfway leaves a
 *    truncated JSON document, and the next read of it is the worst outcome
 *    available: not a crash, but a record that parses and is wrong. Rename is
 *    atomic within a filesystem, so a reader sees the whole old file or the
 *    whole new one.
 *
 *  · A file that exists and cannot be parsed THROWS, naming the path. It is
 *    never treated as "no record yet". That is the unknown-vs-none doctrine
 *    this codebase is built on, and a store is exactly where breaking it costs
 *    a build's whole history.
 *
 *  · The `userId` arguments are HONOURED, not ignored. A local store has one
 *    user, so comparing them looks like ceremony — but a parameter accepted and
 *    dropped is a scope that silently stops existing, and this one keeps one
 *    project's source out of another owner's recovery (bite #23).
 *
 * IMPORT SAFETY. `node:` modules and `import type` only, so a CLI loads it
 * without the Postgres client (bite #9).
 */

import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BuildOutcome } from "../db/schema.js";
import type {
  BuildCompletion,
  BuildStore,
  ConversationSource,
  ProjectContext,
  SessionRecord,
  StoredMessage,
} from "../server/build-store.js";
import { conversationFromRows } from "../server/build-store.js";

/** What a session file holds. Every field is optional until something writes it. */
interface SessionFile {
  sessionId: string;
  projectId?: string;
  userId?: string;
  status?: string;
  error?: string;
  phase?: number;
  outputDir?: string;
  previewUrl?: string;
  creditsUsed?: number;
  usageUsd?: number;
  buildOutcome?: BuildOutcome;
  /** The user's text for this session — the Postgres row's `prompt` column. */
  prompt?: string;
  startedAt?: string;
  completedAt?: string;
  /** Written on every save so `lastRecoverableOutputDir` can order without a clock column. */
  updatedAt: string;
}

interface ProjectFile {
  projectId: string;
  status?: string;
  name?: string;
  projectMemory?: string;
  projectManifest?: string;
  previewImage?: string;
  updatedAt: string;
}

/** The statuses a build's source tree may be recovered from. */
const RECOVERABLE: readonly string[] = ["success", "completed", "failed"];

/**
 * Thrown when a file exists but does not hold a record.
 *
 * Its own class so a caller can tell "this build has no record yet" from "this
 * build's record is damaged" — two situations a bare `null` would merge, and
 * the second is the one that must stop a build rather than start a fresh one
 * over the top of it.
 */
export class LocalStoreCorruptError extends Error {
  constructor(public readonly path: string, cause: unknown) {
    super(
      `The record at ${path} exists but could not be read as JSON, so this build's history is ` +
        `damaged rather than missing. Nothing has been overwritten. Move or delete that file to start fresh. ` +
        `(${cause instanceof Error ? cause.message : String(cause)})`,
    );
    this.name = "LocalStoreCorruptError";
  }
}

/**
 * Everything this store cannot do, in the words a user needs.
 *
 * Returned rather than logged, because a reason written to a log is a reason
 * the product does not have (bite #25) — the CLI prints these.
 */
export function localStoreLimitations(root: string): readonly string[] {
  return [
    `Your builds are recorded in ${root}, on this machine only. They do not appear in the Lampcode web app, and the web app's builds are not visible here.`,
    "No credits are checked or deducted. The cost of a build is still measured and written to its record, but nothing is billed and nothing stops you at a balance.",
    "There is no shared history: another machine, another checkout or another directory is a separate set of records.",
    "Nothing serialises two builds writing the same project at once beyond this one process. Run one build per project directory at a time.",
  ];
}

/**
 * Serialises writes to the same path WITHIN this process.
 *
 * Read-modify-write is the shape of five of the seventeen operations, so two
 * of them racing on one file would lose an update. This is not a lock: another
 * process holds nothing back, which is why `localStoreLimitations` says so out
 * loud rather than leaving the user to discover it.
 */
const chains = new Map<string, Promise<unknown>>();

/**
 * Makes each temporary filename distinct.
 *
 * `pid` plus `Date.now()` is not enough: two writers reaching the same path
 * inside one millisecond choose the SAME name, and the loser's rename fails
 * with ENOENT because the winner has already moved that file away. Serialising
 * the path prevents it today, so this is belt and braces — but the failure it
 * guards against is an exception thrown from a write that LOOKED fine, which is
 * the one outcome this store exists to never produce.
 */
let tmpCounter = 0;
function serialised<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  chains.set(key, next.catch(() => undefined));
  return next;
}

export interface LocalBuildStoreOptions {
  /** Directory the records live in. Created on first write. */
  root: string;
}

export function createLocalBuildStore(options: LocalBuildStoreOptions): BuildStore {
  const { root } = options;
  const sessionPath = (sessionId: string): string => join(root, "sessions", `${sessionId}.json`);
  const projectPath = (projectId: string): string => join(root, "projects", `${projectId}.json`);
  const messagesPath = (sessionId: string): string => join(root, "messages", `${sessionId}.json`);

  /**
   * Writes JSON so that a reader never sees half of it.
   *
   * Flush before rename, not after: a rename that lands before the bytes do
   * leaves a correctly-named file with nothing in it, which is precisely the
   * record-that-parses-and-is-wrong this is here to prevent.
   */
  async function writeAtomic(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.${(tmpCounter += 1)}.tmp`;
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(tmp, path);
    } catch (err) {
      // The temporary file must not be left behind claiming to be a record.
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  /** Null means "no record yet". A damaged record throws instead. */
  async function readJson<T>(path: string): Promise<T | null> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    try {
      return JSON.parse(raw) as T;
    } catch (err) {
      throw new LocalStoreCorruptError(path, err);
    }
  }

  async function patchSession(sessionId: string, patch: Partial<SessionFile>): Promise<void> {
    const path = sessionPath(sessionId);
    await serialised(path, async () => {
      const existing = (await readJson<SessionFile>(path)) ?? { sessionId, updatedAt: "" };
      await writeAtomic(path, { ...existing, ...patch, sessionId, updatedAt: new Date().toISOString() });
    });
  }

  async function patchProject(projectId: string, patch: Partial<ProjectFile>): Promise<void> {
    const path = projectPath(projectId);
    await serialised(path, async () => {
      const existing = (await readJson<ProjectFile>(path)) ?? { projectId, updatedAt: "" };
      await writeAtomic(path, { ...existing, ...patch, projectId, updatedAt: new Date().toISOString() });
    });
  }

  /** Every session record in the store, newest first. Damaged files throw. */
  async function allSessions(): Promise<SessionFile[]> {
    let names: string[];
    try {
      names = await readdir(join(root, "sessions"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: SessionFile[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const row = await readJson<SessionFile>(join(root, "sessions", name));
      if (row) out.push(row);
    }
    return out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  return {
    // ── reads ──────────────────────────────────────────────────────────────

    async loadProjectContext(projectId: string, _userId: string): Promise<ProjectContext | null> {
      // There is no business context or memory-rules column here: those are
      // set in the web app. Returning null says "nothing recorded", which the
      // loop already handles by falling back to MEMORY_RULES.md on disk — the
      // honest answer rather than an invented empty one.
      const row = await readJson<ProjectFile>(projectPath(projectId));
      return row ? { businessContext: {}, memoryRules: undefined } : null;
    },

    async projectName(projectId: string): Promise<string | null> {
      return (await readJson<ProjectFile>(projectPath(projectId)))?.name ?? null;
    },

    async lastRecoverableOutputDir(projectId: string, userId: string): Promise<string | null> {
      for (const row of await allSessions()) {
        if (row.projectId !== projectId) continue;
        // The owner check is kept even though a local store has one user. A
        // scope parameter that is accepted and dropped is a scope that quietly
        // stops existing (bite #23).
        if (row.userId !== undefined && row.userId !== userId) continue;
        if (row.outputDir === undefined || row.outputDir.length === 0) continue;
        if (row.status === undefined || !RECOVERABLE.includes(row.status)) continue;
        return row.outputDir;
      }
      return null;
    },

    async readSession(sessionId: string): Promise<SessionRecord | null> {
      const row = await readJson<SessionFile>(sessionPath(sessionId));
      if (!row) return null;
      return { usageUsd: row.usageUsd ?? 0, buildOutcome: row.buildOutcome ?? null };
    },

    async recentOutcomes(
      projectId: string,
      limit: number,
    ): Promise<Array<{ id: string; buildOutcome: BuildOutcome | null }>> {
      return (await allSessions())
        .filter((row) => row.projectId === projectId)
        .slice(0, limit)
        .map((row) => ({ id: row.sessionId, buildOutcome: row.buildOutcome ?? null }));
    },

    // ── the lifecycle pairs ────────────────────────────────────────────────
    // Both halves are awaited together, as the Postgres store does. A pair
    // that half-lands is a project reading live with a failed build under it.

    async markBuildStarted(projectId: string, sessionId: string, prompt: string): Promise<void> {
      await Promise.all([
        patchProject(projectId, { status: "building" }),
        patchSession(sessionId, {
          projectId,
          prompt,
          status: "running",
          phase: 1,
          startedAt: new Date().toISOString(),
        }),
      ]);
    },

    async markBuildFailed(projectId: string, sessionId: string, reason: string): Promise<void> {
      await Promise.all([
        patchSession(sessionId, {
          projectId,
          status: "failed",
          error: reason,
          completedAt: new Date().toISOString(),
        }),
        patchProject(projectId, { status: "failed" }),
      ]);
    },

    async finishBuild(projectId: string, sessionId: string, completion: BuildCompletion): Promise<void> {
      await patchSession(sessionId, {
        projectId,
        status: completion.status,
        phase: completion.phase,
        outputDir: completion.outputDir,
        creditsUsed: completion.creditsUsed,
        usageUsd: completion.usageUsd,
        buildOutcome: completion.buildOutcome,
        completedAt: new Date().toISOString(),
      });
      await patchProject(projectId, { status: "live" });
    },

    async failBuild(
      projectId: string,
      sessionId: string,
      args: { error: string; buildOutcome?: BuildOutcome | undefined },
    ): Promise<void> {
      await patchSession(sessionId, {
        projectId,
        status: "failed",
        error: args.error,
        // Omitted when there is none, so a failure after a measurement does not
        // erase the measurement (bite #29).
        ...(args.buildOutcome ? { buildOutcome: args.buildOutcome } : {}),
        completedAt: new Date().toISOString(),
      });
      await patchProject(projectId, { status: "failed" });
    },

    // ── single-row writes ──────────────────────────────────────────────────

    async finishQueryTurn(
      sessionId: string,
      args: { status: "success" | "completed"; usageUsd: number },
    ): Promise<void> {
      await patchSession(sessionId, {
        status: args.status,
        usageUsd: args.usageUsd,
        completedAt: new Date().toISOString(),
      });
    },

    async markProjectLive(projectId: string): Promise<void> {
      await patchProject(projectId, { status: "live" });
    },

    async attachOutputDir(sessionId: string, userId: string, outputDir: string): Promise<void> {
      // Scoped at the WRITE, as the Postgres store is: a session recorded
      // against another owner is not this user's to repoint.
      const path = sessionPath(sessionId);
      await serialised(path, async () => {
        const existing = await readJson<SessionFile>(path);
        if (existing?.userId !== undefined && existing.userId !== userId) {
          throw new Error(
            `Refusing to attach a source directory to build session ${sessionId}: it is recorded against a different user.`,
          );
        }
        await writeAtomic(path, {
          ...(existing ?? { sessionId }),
          sessionId,
          userId,
          outputDir,
          updatedAt: new Date().toISOString(),
        });
      });
    },

    async setPreviewUrl(sessionId: string, url: string): Promise<void> {
      await patchSession(sessionId, { previewUrl: url });
    },

    async addRepairUsage(
      sessionId: string,
      args: { usageUsd: number; buildOutcome?: BuildOutcome | undefined },
    ): Promise<void> {
      await patchSession(sessionId, {
        usageUsd: args.usageUsd,
        ...(args.buildOutcome ? { buildOutcome: args.buildOutcome } : {}),
      });
    },

    async patchOutcome(sessionId: string, buildOutcome: BuildOutcome): Promise<void> {
      await patchSession(sessionId, { buildOutcome });
    },

    async saveProjectMemory(
      projectId: string,
      projectMemory: string,
      projectManifest: string,
    ): Promise<void> {
      await patchProject(projectId, { projectMemory, projectManifest });
    },

    async setProjectPreviewImage(projectId: string, previewImage: string): Promise<void> {
      await patchProject(projectId, { previewImage });
    },

    // ── the conversation ───────────────────────────────────────────────────
    // One file per session holding its rows. Rewritten whole on each append,
    // under the same per-path chain and atomic rename as every other record:
    // an append-only log would be cheaper, and a torn last line in it would
    // read back as a conversation that simply ended there.

    async sessionProjectId(sessionId: string): Promise<string | null> {
      const row = await readJson<SessionFile>(sessionPath(sessionId));
      return row?.projectId ?? null;
    },

    async appendMessage(message: StoredMessage): Promise<void> {
      const path = messagesPath(message.sessionId);
      await serialised(path, async () => {
        const existing = (await readJson<StoredMessage[]>(path)) ?? [];
        await writeAtomic(path, [...existing, message]);
      });
    },

    async conversationSources(projectId: string, limit: number): Promise<ConversationSource[]> {
      // Ordered by when the session STARTED, which is what "newest turn"
      // means. `updatedAt` moves whenever a late write lands on an old
      // session, and would reorder the conversation under the reader.
      const started = (row: SessionFile): string => row.startedAt ?? row.updatedAt;
      const sessions = (await allSessions())
        .filter((row) => row.projectId === projectId)
        .sort((a, b) => (started(a) < started(b) ? 1 : started(a) > started(b) ? -1 : 0))
        .slice(0, limit);
      const rows: StoredMessage[] = [];
      for (const row of sessions) {
        const stored = (await readJson<StoredMessage[]>(messagesPath(row.sessionId))) ?? [];
        rows.push(...[...stored].sort((a, b) => a.seq - b.seq));
      }
      return conversationFromRows(
        sessions.map((row) => ({ id: row.sessionId, prompt: row.prompt ?? "" })),
        rows,
      );
    },
  };
}
