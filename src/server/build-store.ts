/**
 * WHERE A BUILD'S RECORD GOES — the seam under the build pipeline's persistence.
 *
 * WHY THIS EXISTS. `runFastBuild` is 5,709 lines and reaches for Drizzle in
 * **38 places**: it marks the project building, writes eight different failure
 * pairs, attaches a recoverable source directory, records the preview URL, reads
 * its own usage back to add a repair's cost to it, patches the outcome blob
 * twice, compares against the last six builds, and finally writes the outcome
 * and flips the project live. Every one of those is a Postgres call, so the loop
 * could only ever run with a Supabase database behind it.
 *
 * (That count was reported as "28" earlier in this work. It was taken with a
 * grep that required `db.update(` on one line, and the loop writes
 * `await db\n  .update(buildSessions)` in eleven places. The real figures are 38
 * inside `runFastBuild` and 56 in the file.)
 *
 * Third seam of the same shape, for the same reason: `sandbox-driver.ts`
 * (2026-12-16) put the substrate behind an interface, `build-reporter.ts`
 * (2026-12-17) put the output behind one, and this puts the record behind one.
 * The loop says WHAT happened; something else decides where it is kept.
 *
 * TWO WRITES THAT MUST TRAVEL TOGETHER. The pairs are not a convenience. Every
 * failure path in the loop writes `buildSessions.status = failed` AND
 * `projects.status = failed`, and the two were separate statements in a
 * `Promise.all` at nine separate sites. Half of that pair landing is a project
 * showing as live with a failed session under it — so the pairing is now a
 * single operation that an implementation cannot perform halfway by accident.
 *
 * NOT NULLABLE, AND NOT SILENT. `buildReporter()` returns null because "nobody
 * is watching" is a normal state. Persistence is not like that: a build that
 * cannot record its outcome has lost the receipt, which is this product's whole
 * differentiator. So `buildStore()` THROWS when nothing is registered, with a
 * message naming what to do — fail-closed, like `selectTemplate` (bite #10) and
 * the deploy gate. A no-op store would be the lie bite #37 is about: the
 * substrate promising to keep a record and keeping none.
 *
 * IMPORT SAFETY. Only `import type` here, so a CLI can depend on the contract
 * without loading the Postgres client (bite #9). The Drizzle implementation
 * lives in `build-store-postgres.ts` and is registered at boot.
 */

import type { BuildOutcome, BusinessContext } from "../db/schema.js";

/** What the loop needs from the `projects` row before it starts. */
export interface ProjectContext {
  businessContext: BusinessContext;
  /** Undefined means the column held nothing — the loop then tries the file. */
  memoryRules?: string | undefined;
}

/** A build session's own money and verdict, read back mid-build. */
export interface SessionRecord {
  usageUsd: number;
  buildOutcome: BuildOutcome | null;
}

/** What `finishBuild` writes. The loop decides the status; the store keeps it. */
export interface BuildCompletion {
  /** `"success"` or `"completed"` — "completed" is a build the user got that did not verify. */
  status: "success" | "completed";
  phase: number;
  outputDir: string;
  creditsUsed: number;
  usageUsd: number;
  buildOutcome: BuildOutcome;
}

/** Who a stored conversation row belongs to. */
export type MessageRole = "user" | "thinking" | "tool" | "assistant" | "error";

/** One row of a session's conversation, as the recorder writes it. */
export interface StoredMessage {
  sessionId: string;
  projectId: string;
  /** Order within the session. Writes are fire-and-forget and may land out of
   *  order, so readers sort by this rather than trusting arrival. */
  seq: number;
  role: MessageRole;
  content: string;
  metadata: Record<string, unknown>;
}

/** One earlier turn of a project, as a follow-up reads it back. */
export interface ConversationSource {
  id: string;
  /** The user's own text for this turn. */
  prompt: string;
  /** This turn's assistant replies, already joined. May be empty: a turn that
   *  produced no answer still had a question worth remembering. */
  assistant: string;
  /** What this turn's tools actually found. Only the most recent prior turn's
   *  are carried into a prompt — see `assembleConversation`. */
  toolFindings?: { tool: string; text: string }[];
}

export interface BuildStore {
  // ── reads ────────────────────────────────────────────────────────────────

  /** Null when the project is not this user's, or does not exist. */
  loadProjectContext(projectId: string, userId: string): Promise<ProjectContext | null>;

  /** Used only to name a Vercel deployment. Null when unknown. */
  projectName(projectId: string): Promise<string | null>;

  /**
   * The newest build whose source tree is still on disk, over every RECOVERABLE
   * status — not only successful ones. A gate can mark a session failed after
   * the complete files were persisted; that means "verification did not pass",
   * not "throw the app away".
   */
  lastRecoverableOutputDir(projectId: string, userId: string): Promise<string | null>;

  /** This session's usage and outcome so far. Null when the row is gone. */
  readSession(sessionId: string): Promise<SessionRecord | null>;

  /** The most recent builds of this project, newest first, for comparison. */
  recentOutcomes(projectId: string, limit: number): Promise<Array<{ id: string; buildOutcome: BuildOutcome | null }>>;

  // ── the lifecycle pairs ──────────────────────────────────────────────────

  /**
   * project → building, session → started. One operation, two rows.
   *
   * `prompt` is the user's text for this session. The Postgres store does not
   * write it: the route inserted the row WITH the prompt before the build
   * began, and rewriting it here would change a production write for nothing.
   * The local store has no such route, so this is the only place it learns it
   * — and without it a follow-up turn would remember the replies and not the
   * questions.
   */
  markBuildStarted(projectId: string, sessionId: string, prompt: string): Promise<void>;

  /** project → failed, session → failed with its reason. One operation, two rows. */
  markBuildFailed(projectId: string, sessionId: string, reason: string): Promise<void>;

  /** session → its final status and outcome, project → live. One operation, two rows. */
  finishBuild(projectId: string, sessionId: string, completion: BuildCompletion): Promise<void>;

  /**
   * The catch-all failure at the end of the loop: session → failed with the
   * error and whatever outcome draft exists, project → failed.
   * `buildOutcome` is absent when the failure happened before the generation
   * dispatch returned — there is genuinely nothing to record then, and an
   * absence must not be faked as an empty one (bite #29).
   */
  failBuild(
    projectId: string,
    sessionId: string,
    args: { error: string; buildOutcome?: BuildOutcome | undefined },
  ): Promise<void>;

  // ── single-row writes ────────────────────────────────────────────────────

  /** A query turn, which answers rather than builds, and flips the project live. */
  finishQueryTurn(
    sessionId: string,
    args: { status: "success" | "completed"; usageUsd: number },
  ): Promise<void>;

  markProjectLive(projectId: string): Promise<void>;

  /**
   * Points the session at its source tree BEFORE the gates can fail it, so a
   * failed session with complete source is a repairable draft and not a dead
   * end. Scoped by userId at the write, not only at the read.
   */
  attachOutputDir(sessionId: string, userId: string, outputDir: string): Promise<void>;

  setPreviewUrl(sessionId: string, url: string): Promise<void>;

  /** Adds a post-loop repair's money to the session, and its cost to the outcome. */
  addRepairUsage(
    sessionId: string,
    args: { usageUsd: number; buildOutcome?: BuildOutcome | undefined },
  ): Promise<void>;

  /** Replaces the outcome blob with one the caller built from the row it read. */
  patchOutcome(sessionId: string, buildOutcome: BuildOutcome): Promise<void>;

  saveProjectMemory(projectId: string, projectMemory: string, projectManifest: string): Promise<void>;

  setProjectPreviewImage(projectId: string, previewImage: string): Promise<void>;

  // ── the conversation ─────────────────────────────────────────────────────
  // Behind the seam since 2026-12-20. The recorder used to reach Postgres
  // directly, so on the terminal every row was a failed connection and a
  // follow-up turn was always a first turn.

  /** The project a session belongs to. Null when there is no such session. */
  sessionProjectId(sessionId: string): Promise<string | null>;

  /** Stores one conversation row. */
  appendMessage(message: StoredMessage): Promise<void>;

  /** This project's most recent `limit` sessions, NEWEST FIRST, each with its
   *  prompt, its assistant replies joined, and its tools' stored findings. */
  conversationSources(projectId: string, limit: number): Promise<ConversationSource[]>;
}

/**
 * Sessions plus their rows, into conversation sources — shared by both stores
 * so the two cannot disagree about what counts as a reply or a finding.
 *
 * Only rows that carry what a tool FOUND become findings. A row with just the
 * tool's name is skipped rather than listed: "github_query" in a prompt is not
 * evidence, it is noise that reads like evidence.
 */
export function conversationFromRows(
  sessions: Array<{ id: string; prompt: string }>,
  rows: Array<{ sessionId: string; role: string; content: string; metadata: unknown }>,
): ConversationSource[] {
  const bySession = new Map<string, string[]>();
  const findingsBySession = new Map<string, { tool: string; text: string }[]>();
  for (const r of rows) {
    if (r.role === "assistant") {
      const list = bySession.get(r.sessionId) ?? [];
      list.push(r.content);
      bySession.set(r.sessionId, list);
      continue;
    }
    if (r.role !== "tool") continue;
    const meta = (r.metadata ?? {}) as Record<string, unknown>;
    const text = typeof meta["resultText"] === "string" ? meta["resultText"] : "";
    if (text.trim() === "") continue;
    const list = findingsBySession.get(r.sessionId) ?? [];
    list.push({ tool: r.content, text });
    findingsBySession.set(r.sessionId, list);
  }
  return sessions.map((x) => ({
    id: x.id,
    prompt: x.prompt,
    assistant: (bySession.get(x.id) ?? []).join("\n"),
    toolFindings: findingsBySession.get(x.id) ?? [],
  }));
}

let activeStore: BuildStore | null = null;

/**
 * Installs the store the build loop records into, and returns a function that
 * puts back whatever was there before.
 *
 * Same shape as `setSandboxDriver` and `setBuildReporter`, deliberately: three
 * seams with three different registration idioms would be three things to learn.
 */
export function setBuildStore(store: BuildStore | null): () => void {
  const previous = activeStore;
  activeStore = store;
  return () => {
    activeStore = previous;
  };
}

/** True when a store is registered. For a caller that wants to ask rather than catch. */
export function hasBuildStore(): boolean {
  return activeStore !== null;
}

/**
 * The store in force.
 *
 * THROWS when nothing is registered, because a build with nowhere to record
 * its outcome must not run silently. The message names the remedy rather than
 * describing the fault (bite #16: a refusal that names what to do).
 */
export function buildStore(): BuildStore {
  if (activeStore === null) {
    throw new Error(
      "No build store is registered, so this build has nowhere to record what it did. " +
        "The HTTP server registers the Postgres store in src/server/index.ts " +
        "(setBuildStore(postgresBuildStore)); a CLI must register one of its own before building.",
    );
  }
  return activeStore;
}
