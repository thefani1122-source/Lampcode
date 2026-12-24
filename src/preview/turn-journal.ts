/**
 * THE UNDO RECORD FOR THE USER'S OWN FOLDER (phase 2, M3 — 2026-12-21).
 *
 * On the local driver the agent edits the user's repository directly. That is
 * only acceptable if every edit can be taken back, so every change a turn makes
 * through the file tools is written down HERE, on disk, BEFORE the change
 * reaches the file:
 *
 *   - the file's bytes as they were (or that it did not exist),
 *   - a hash of what the turn left there,
 *   - any directories the turn had to create for it.
 *
 * WHY NOT GIT. The design said "git checkpoint", and git was the first thing
 * tried on paper. Every git mechanism touches something that belongs to the
 * user: a commit moves their branch, a stash rewrites their index and working
 * tree, `git stash create` ignores untracked files (which is where most new
 * files of a turn live), and none of it works in a folder that is not a
 * repository at all. A journal of exactly the files this turn touched touches
 * nothing of theirs, and undoing it cannot reach a file the agent never wrote.
 *
 * THE THREE RULES.
 *
 * 1. **Recorded before, or not changed.** `recordChanges` persists before the
 *    caller writes. If the record cannot be saved — the disk is full, the file
 *    is too large to keep a copy of — it THROWS, and the caller writes nothing.
 *    An edit that cannot be undone is not one this product makes on a user's
 *    repository. A crash or Ctrl-C after the record and before the write leaves
 *    a record whose file is still in its "before" state, which undo reads as
 *    already restored — so the order is safe in both directions.
 *
 * 2. **Undo never discards the user's own work.** A file is restored only if it
 *    still holds exactly what the turn left. If it changed since, someone —
 *    the user, a formatter, a later command — edited it, and restoring would
 *    throw that away. Then NOTHING is restored and the files are named, unless
 *    the person asks for it by force. Half an undo is a third state of the
 *    project that nobody chose.
 *
 * 3. **What it cannot reverse, it names.** Shell commands change things the
 *    file tools never see (`npm install` rewrites a lockfile and a
 *    node_modules). They are written into the record as they run, and undo
 *    lists them as not reversed, rather than implying the folder is back.
 *
 * WHERE IT LIVES. `<project>/.lampcode/checkpoints/`, whatever `--store` says:
 * an undo record belongs beside the files it can restore, and `.lampcode/` is
 * already refused to the agent's write tools (`user-paths.ts`), so the model
 * cannot edit its own undo record. A `.gitignore` holding `*` is written into
 * `.lampcode/` when it is first created, so the user's repository does not
 * pick up copies of their own files — without touching their `.gitignore`.
 *
 * IMPORT SAFETY. `node:` and `./user-paths.js` only (bite #9).
 */

import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, rmdir, stat, writeFile, chmod } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { protectedPathReason } from "./user-paths.js";

/** Larger than this, a file is not copied — and therefore not changed. */
export const MAX_UNDO_FILE_BYTES = 10 * 1024 * 1024;

export const JOURNAL_VERSION = 1;

export interface JournalFile {
  /** Relative to the project, forward slashes. */
  readonly path: string;
  /** The bytes before the turn, base64. `null` means the file did not exist. */
  readonly before: string | null;
  readonly beforeHash: string | null;
  /** The file's mode before, so a restored file keeps its executable bit. */
  readonly beforeMode: number | null;
  /** What the turn left. `null` means it deleted the file. */
  afterHash: string | null;
  /** Directories the turn created for this file, deepest first. */
  readonly createdDirs: readonly string[];
}

export interface TurnRecord {
  readonly version: number;
  readonly turnId: string;
  readonly prompt: string;
  readonly startedAt: string;
  status: "open" | "closed" | "undone" | "partial";
  readonly files: JournalFile[];
  readonly commands: string[];
}

export class JournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JournalError";
  }
}

/** A record that exists and cannot be read. Never treated as "no record". */
export class JournalCorruptError extends Error {
  constructor(readonly path: string, detail: string) {
    super(
      `The undo record at ${path} is damaged (${detail}). Nothing has been restored and ` +
        `nothing has been overwritten. Move that file aside to undo an earlier turn.`,
    );
    this.name = "JournalCorruptError";
  }
}

export function checkpointsDir(projectDir: string): string {
  return join(projectDir, ".lampcode", "checkpoints");
}

export function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A path from the record or a tool, checked before anything is read or written. */
export function journalPathProblem(path: string): string | null {
  if (typeof path !== "string" || path.trim() === "") return "it is empty";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "it is absolute";
  if (path.split(/[\\/]/).includes("..")) return "it leaves the project";
  return protectedPathReason(path);
}

function inside(projectDir: string, rel: string): string {
  const root = resolve(projectDir);
  const full = resolve(root, rel);
  if (full !== root && !full.startsWith(root + sep)) {
    throw new JournalError(`"${rel}" is not inside the project`);
  }
  return full;
}

async function readOrNull(full: string): Promise<Buffer | null> {
  try {
    return await readFile(full);
  } catch (err) {
    // ENOTDIR is absence too: a parent of the path is now a file, so nothing
    // can be at the path. Read as an error it crashed the whole undo with a
    // raw errno instead of restoring what it could (found by its own case).
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

export async function writeAtomic(full: string, text: string): Promise<void> {
  const tmp = `${full}.${process.pid}.${Date.now()}.${(writeCounter += 1)}.tmp`;
  const handle = await open(tmp, "w", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, full);
}
let writeCounter = 0;

/** `.lampcode/.gitignore` holding `*`, written once, never over the user's. */
export async function ensureIgnored(projectDir: string): Promise<void> {
  const dir = join(projectDir, ".lampcode");
  await mkdir(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if ((await readOrNull(ignore)) === null) {
    await writeFile(ignore, "# Lampcode's records for this project, kept out of git.\n*\n", "utf8");
  }
}

/** Every missing ancestor of `full` up to (not including) the project, deepest first. */
async function missingDirs(projectDir: string, full: string): Promise<string[]> {
  const root = resolve(projectDir);
  const out: string[] = [];
  let dir = dirname(full);
  while (dir !== root && dir.startsWith(root + sep)) {
    try {
      await stat(dir);
      break;
    } catch {
      out.push(relative(root, dir).split(sep).join("/"));
      dir = dirname(dir);
    }
  }
  return out;
}

/**
 * One turn's record. Nothing touches the disk until the first change, so a turn
 * that only answered a question leaves no record — and `/undo` then reaches the
 * last turn that actually changed something.
 */
/**
 * Answers "was this path absent when the turn began?" True only when that is
 * KNOWN; false and a throw both mean "not known", and a copy is kept.
 */
export type AbsentAtStart = (path: string) => Promise<boolean>;

export class TurnJournal {
  private record: TurnRecord;
  private file: string | null = null;
  private readonly maxFileBytes: number;
  private absentAtStart: AbsentAtStart | null;

  constructor(
    readonly projectDir: string,
    turnId: string,
    prompt: string,
    opts: { maxFileBytes?: number; now?: () => Date; absentAtStart?: AbsentAtStart } = {},
  ) {
    this.maxFileBytes = opts.maxFileBytes ?? MAX_UNDO_FILE_BYTES;
    this.absentAtStart = opts.absentAtStart ?? null;
    this.record = {
      version: JOURNAL_VERSION,
      turnId,
      prompt: prompt.slice(0, 500),
      startedAt: (opts.now?.() ?? new Date()).toISOString(),
      status: "open",
      files: [],
      commands: [],
    };
  }

  /** Set once the turn's starting state is known (see AbsentAtStart). */
  knowStartingState(absentAtStart: AbsentAtStart): void {
    this.absentAtStart = absentAtStart;
  }

  /** What has been recorded so far. */
  get changedPaths(): readonly string[] {
    return this.record.files.map((f) => f.path);
  }

  get commands(): readonly string[] {
    return this.record.commands;
  }

  /**
   * Records these changes BEFORE they are made. `null` content is a deletion.
   * Throws `JournalError` when a copy cannot be kept; the caller must then
   * change nothing.
   */
  async recordChanges(changes: Record<string, string | null>): Promise<void> {
    let grew = false;
    for (const [path, content] of Object.entries(changes)) {
      const problem = journalPathProblem(path);
      if (problem !== null) throw new JournalError(`"${path}" cannot be recorded: ${problem}`);
      const afterHash = content === null ? null : hashBytes(Buffer.from(content, "utf8"));
      const existing = this.record.files.find((f) => f.path === path);
      if (existing) {
        // The first "before" of the turn stands; only what it leaves moves.
        existing.afterHash = afterHash;
        grew = true;
        continue;
      }
      const full = inside(this.projectDir, path);
      let bytes = await readOrNull(full);
      // A file a COMMAND made earlier in this turn (a screenshot, a generated
      // file) is present now and was not when the turn began. Its state at
      // the start of the turn is "absent", and that is what undo must put
      // back: recording the command's bytes as "before" brought the file BACK
      // on undo — measured 2026-12-24, a page.png a headless browser wrote and
      // the model then deleted reappeared after the turn was undone. Only a
      // definite "absent" changes anything; unknown keeps the copy, because
      // deleting a file that did exist would be the worse mistake.
      if (bytes !== null && this.absentAtStart !== null && (await this.absentAtStart(path).catch(() => false)) === true) {
        bytes = null;
      }
      if (bytes !== null && bytes.byteLength > this.maxFileBytes) {
        throw new JournalError(
          `"${path}" is ${bytes.byteLength} bytes, over the ${this.maxFileBytes}-byte limit for keeping an undo copy, so it was not changed`,
        );
      }
      const mode = bytes === null ? null : (await stat(full)).mode & 0o7777;
      this.record.files.push({
        path,
        before: bytes === null ? null : bytes.toString("base64"),
        beforeHash: bytes === null ? null : hashBytes(bytes),
        beforeMode: mode,
        afterHash,
        createdDirs: content === null ? [] : await missingDirs(this.projectDir, full),
      });
      grew = true;
    }
    if (grew) await this.persist();
  }

  /** A command that may have changed the folder, recorded before it runs. */
  async noteCommand(command: string): Promise<void> {
    this.record.commands.push(command.slice(0, 500));
    await this.persist();
  }

  /** Marks the turn finished. A turn that recorded nothing writes nothing. */
  async close(): Promise<void> {
    if (this.file === null) return;
    this.record.status = "closed";
    await this.persist();
  }

  private async persist(): Promise<void> {
    try {
      if (this.file === null) {
        await ensureIgnored(this.projectDir);
        const dir = checkpointsDir(this.projectDir);
        await mkdir(dir, { recursive: true });
        const seq = (await nextSequence(dir)).toString().padStart(6, "0");
        this.file = join(dir, `${seq}-${safeName(this.record.turnId)}.json`);
      }
      await writeAtomic(this.file, JSON.stringify(this.record));
    } catch (err) {
      if (err instanceof JournalError) throw err;
      throw new JournalError(
        `the undo record could not be saved (${err instanceof Error ? err.message : String(err)}), so nothing was changed`,
      );
    }
  }
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "turn";
}

const RECORD_NAME = /^(\d{6})-[A-Za-z0-9_-]+\.json$/;

async function nextSequence(dir: string): Promise<number> {
  let max = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = RECORD_NAME.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/** Every record, oldest first. A damaged one throws rather than vanishing. */
export async function listTurnRecords(projectDir: string): Promise<Array<{ file: string; record: TurnRecord }>> {
  const dir = checkpointsDir(projectDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: Array<{ file: string; record: TurnRecord }> = [];
  for (const name of names.filter((n) => RECORD_NAME.test(n)).sort()) {
    const file = join(dir, name);
    out.push({ file, record: parseRecord(file, await readFile(file, "utf8")) });
  }
  return out;
}

function parseRecord(file: string, text: string): TurnRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new JournalCorruptError(file, "it is not valid JSON");
  }
  const r = raw as Partial<TurnRecord> | null;
  if (!r || typeof r !== "object" || r.version !== JOURNAL_VERSION || !Array.isArray(r.files) || !Array.isArray(r.commands)) {
    throw new JournalCorruptError(file, "it is not a record this version understands");
  }
  for (const f of r.files) {
    const problem = journalPathProblem((f as JournalFile)?.path);
    if (problem !== null) throw new JournalCorruptError(file, `it names "${String((f as JournalFile)?.path)}", which ${problem}`);
  }
  return r as TurnRecord;
}

export interface UndoResult {
  /** Null when there was nothing left to undo. */
  readonly turn: { readonly prompt: string; readonly startedAt: string; readonly turnId: string } | null;
  readonly restored: readonly string[];
  /** Already back in their "before" state — nothing to do. */
  readonly alreadyRestored: readonly string[];
  /** Changed since the turn; with `force` false, nothing at all was restored. */
  readonly conflicts: readonly string[];
  /** Commands the turn ran, which undo does not reverse. */
  readonly commands: readonly string[];
  /** Set when a restore failed partway; `restored` says how far it got. */
  readonly failure: { readonly path: string; readonly reason: string } | null;
  readonly refused: boolean;
}

/**
 * Undoes the most recent turn that has not been undone.
 *
 * Without `force` it is all or nothing: one file changed since the turn and the
 * whole undo is refused, naming it. With `force`, those files are restored too.
 */
export async function undoLastTurn(projectDir: string, opts: { force?: boolean } = {}): Promise<UndoResult> {
  const records = await listTurnRecords(projectDir);
  const target = [...records].reverse().find((r) => r.record.status !== "undone");
  const empty = { restored: [], alreadyRestored: [], conflicts: [], commands: [], failure: null, refused: false };
  if (!target) return { turn: null, ...empty };
  const { record, file } = target;
  const turn = { prompt: record.prompt, startedAt: record.startedAt, turnId: record.turnId };

  const toRestore: JournalFile[] = [];
  const alreadyRestored: string[] = [];
  const conflicts: string[] = [];
  for (const f of record.files) {
    const bytes = await readOrNull(inside(projectDir, f.path));
    const now = bytes === null ? null : hashBytes(bytes);
    if (now === f.beforeHash) alreadyRestored.push(f.path);
    else if (now === f.afterHash) toRestore.push(f);
    else {
      conflicts.push(f.path);
      toRestore.push(f);
    }
  }

  if (conflicts.length > 0 && !opts.force) {
    return { turn, ...empty, alreadyRestored, conflicts, commands: [...record.commands], refused: true };
  }

  const restored: string[] = [];
  for (const f of toRestore) {
    try {
      await restoreOne(projectDir, f);
      restored.push(f.path);
    } catch (err) {
      const remaining = record.files.filter((x) => !restored.includes(x.path) && !alreadyRestored.includes(x.path));
      await writeAtomic(file, JSON.stringify({ ...record, status: "partial", files: remaining }));
      return {
        turn,
        ...empty,
        restored,
        alreadyRestored,
        conflicts,
        commands: [...record.commands],
        failure: { path: f.path, reason: err instanceof Error ? err.message : String(err) },
      };
    }
  }
  await writeAtomic(file, JSON.stringify({ ...record, status: "undone" }));
  return { turn, ...empty, restored, alreadyRestored, conflicts, commands: [...record.commands] };
}

async function restoreOne(projectDir: string, f: JournalFile): Promise<void> {
  const full = inside(projectDir, f.path);
  if (f.before === null) {
    await rm(full, { force: true });
    // Only directories this turn created, and only while they are empty: a
    // file the user put there since keeps its directory.
    for (const dir of f.createdDirs) {
      try {
        await rmdir(inside(projectDir, dir));
      } catch {
        break;
      }
    }
    return;
  }
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, Buffer.from(f.before, "base64"));
  if (f.beforeMode !== null) await chmod(full, f.beforeMode).catch(() => {});
}

/** The lines a terminal prints for an undo. Shared by `/undo` and `lampcode undo`. */
export function describeUndo(result: UndoResult): string[] {
  if (result.turn === null) return ["Nothing to undo: no turn in this folder has changed a file through Lampcode."];
  const head = `the turn "${oneLine(result.turn.prompt)}" (${result.turn.startedAt})`;
  const lines: string[] = [];
  if (result.refused) {
    lines.push(`Did NOT undo ${head}. Nothing was restored.`);
    lines.push("These files changed after that turn, and restoring them would throw those changes away:");
    for (const p of result.conflicts) lines.push(`  ${p}`);
    lines.push("Run /undo force (or `lampcode undo force`) to restore them anyway.");
  } else if (result.failure) {
    lines.push(`Undo of ${head} stopped partway.`);
    lines.push(`  could not restore ${result.failure.path}: ${result.failure.reason}`);
    if (result.restored.length) lines.push(`  restored before that: ${result.restored.join(", ")}`);
    lines.push("Fix the cause and run /undo again; it continues with the files that are left.");
  } else {
    lines.push(`Undid ${head}.`);
    if (result.restored.length) lines.push(`  restored: ${result.restored.join(", ")}`);
    if (result.alreadyRestored.length) lines.push(`  already as they were: ${result.alreadyRestored.join(", ")}`);
    if (result.conflicts.length) lines.push(`  overwritten by force: ${result.conflicts.join(", ")}`);
    if (!result.restored.length && !result.alreadyRestored.length) lines.push("  it changed no files through the file tools.");
  }
  if (result.commands.length) {
    lines.push("That turn also ran these commands, which undo does NOT reverse:");
    for (const c of result.commands) lines.push(`  $ ${c}`);
  }
  return lines;
}

function oneLine(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 60 ? `${t.slice(0, 57)}...` : t;
}
