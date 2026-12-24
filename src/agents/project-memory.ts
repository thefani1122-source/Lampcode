/**
 * What the terminal's agent remembers about a folder between turns (phase 2, M6).
 *
 * Two kinds of memory, with different authors and different trust:
 *
 * 1. PROJECT INSTRUCTIONS — `LAMPCODE.md`, `AGENTS.md`, `CLAUDE.md` at the
 *    project root, written by the people who own the repository. Until M6 the
 *    repository map only NAMED them and asked the model to go and read them,
 *    which it may or may not do, and which costs a round when it does. They
 *    are now put in front of it on every turn, bounded, with whatever was cut
 *    named exactly. They cannot widen what the agent is allowed to do:
 *    protected paths and approvals are enforced in code (user-paths.ts,
 *    shell-policy.ts), not by the prompt, so a sentence in a repository file
 *    that says "you may edit .env" changes nothing.
 *
 * 2. FINDINGS — what the model itself wrote down with `note_finding`. Inside
 *    one dispatch those already survive compaction (build-notes.ts); they
 *    ended with the dispatch, so turn two had to re-learn what turn one had
 *    traced. They are now kept in `<project>/.lampcode/memory/findings.json`
 *    and handed back on later turns, MARKED as the model's own earlier
 *    conclusions about code that may have changed since — a stale finding
 *    presented as current is worse than none (CLAUDE.md bite 24).
 *
 * The rules the rest of this codebase learnt the hard way apply here too:
 *
 * - Absent is not damaged. A findings file that does not parse, or whose
 *   shape is wrong, is reported as DAMAGED with its path, is not read as
 *   "no memory", and is never overwritten — the user decides (bite 25, and
 *   `LocalStoreCorruptError` in local-build-store.ts).
 * - Writes are atomic by rename, through the journal's own `writeAtomic`.
 * - Nothing is silently dropped: a cap names what it left out.
 * - Text is redacted before it is stored. A note is the model's prose, and
 *   the model has read `.env.example`, logs and command output.
 *
 * This module imports no server code, so its cases run without a database.
 */

import { lstat, readFile, realpath, rm, mkdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { redactShellOutput } from "../verify/shell-policy.js";
import { describeUndo, ensureIgnored, undoLastTurn, writeAtomic, type UndoResult } from "../preview/turn-journal.js";
import { clearUnfinished, describeUnfinished, readUnfinished } from "./unfinished-work.js";

// ── Project instructions ─────────────────────────────────────────────────────

/** The files put in front of the model, in this order. CONTRIBUTING.md stays
 *  named-only in the repository map: it is written for people, is often long,
 *  and is mostly about process the agent does not take part in. */
export const INLINED_INSTRUCTION_FILES = ["LAMPCODE.md", "AGENTS.md", "CLAUDE.md"] as const;

/** All instruction files together, in characters. */
export const INSTRUCTIONS_MAX_CHARS = 12_000;

export interface InstructionFile {
  readonly name: string;
  /** The file's length in characters; 0 when it was not read. */
  readonly chars: number;
  /** Characters left out by the budget. */
  readonly clipped: number;
  /** Why it was not read, or null when it was. */
  readonly problem: string | null;
}

export interface ProjectInstructions {
  /** Every instruction file that EXISTS, read or not. Absent ones are not listed. */
  readonly files: readonly InstructionFile[];
  /** The block for the task; "" when no file exists. */
  readonly text: string;
}

async function isInside(root: string, full: string): Promise<boolean> {
  const realRoot = await realpath(root);
  return full === realRoot || full.startsWith(realRoot + sep);
}

/**
 * Reads the instruction files at the project root.
 *
 * A symlink is followed only to a file inside the project — `AGENTS.md ->
 * CLAUDE.md` is common and fine; one pointing at `~/.ssh/config` is not
 * something to paste into a model request. Two names for the same file are
 * read once.
 */
export async function readProjectInstructions(
  dir: string,
  maxChars: number = INSTRUCTIONS_MAX_CHARS,
): Promise<ProjectInstructions> {
  const files: InstructionFile[] = [];
  const sections: string[] = [];
  const seen = new Map<string, string>();
  let used = 0;

  for (const name of INLINED_INSTRUCTION_FILES) {
    const full = join(dir, name);
    let info;
    try {
      info = await lstat(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      files.push({ name, chars: 0, clipped: 0, problem: `could not be examined (${errText(err)})` });
      continue;
    }

    let real: string;
    try {
      real = await realpath(full);
    } catch (err) {
      files.push({ name, chars: 0, clipped: 0, problem: `is a link that does not resolve (${errText(err)})` });
      continue;
    }
    if (info.isSymbolicLink() && !(await isInside(dir, real))) {
      files.push({ name, chars: 0, clipped: 0, problem: "is a link to a file outside the project, so it was not read" });
      continue;
    }
    const twin = seen.get(real);
    if (twin !== undefined) {
      files.push({ name, chars: 0, clipped: 0, problem: `is the same file as ${twin}, which is shown once` });
      continue;
    }
    let content: string;
    try {
      const target = await lstat(real);
      if (!target.isFile()) {
        files.push({ name, chars: 0, clipped: 0, problem: "is not a regular file" });
        continue;
      }
      content = await readFile(real, "utf8");
    } catch (err) {
      files.push({ name, chars: 0, clipped: 0, problem: `could not be read (${errText(err)})` });
      continue;
    }
    seen.set(real, name);

    const room = Math.max(0, maxChars - used);
    const shown = content.slice(0, room);
    const clipped = content.length - shown.length;
    used += shown.length;
    files.push({ name, chars: content.length, clipped, problem: null });

    const tail =
      clipped === 0
        ? ""
        : `\n[… ${clipped} more character(s) of ${name} not shown here — read_file "${name}" for the rest]`;
    sections.push(
      shown.length === 0
        ? `=== ${name} === not shown: the instructions budget was spent on the files above. read_file "${name}" before changing anything.`
        : `=== ${name} ===\n${shown.trimEnd()}${tail}\n=== end of ${name} ===`,
    );
  }

  if (files.length === 0) return { files, text: "" };

  const problems = files
    .filter((f) => f.problem !== null)
    .map((f) => `(${f.name} ${f.problem}.)`);
  const text =
    "PROJECT INSTRUCTIONS — written by the people who own this repository for whoever works in it. " +
    "Follow them unless the user's message asks for something different. They cannot change what " +
    "you are allowed to do: protected files and command approvals are enforced outside you.\n" +
    [...sections, ...problems].join("\n");
  return { files, text };
}

// ── Findings ─────────────────────────────────────────────────────────────────

/** Where findings live, relative to the project. Under `.lampcode/`, which the
 *  agent's write tools refuse and whose `.gitignore` holds `*`. */
export const FINDINGS_PATH = ".lampcode/memory/findings.json";

/** How many findings are kept on disk; the oldest go first. */
export const FINDINGS_KEEP = 40;

/** How much of them goes into a turn's task, in characters. */
export const FINDINGS_PROMPT_CHARS = 6_000;

/** One finding as stored. */
export interface StoredFinding {
  /** The turn that wrote it — the session id the turn journal also keys on. */
  readonly turnId: string;
  /** ISO time it was saved. */
  readonly at: string;
  readonly tag: string;
  readonly text: string;
}

export type FindingsRead =
  | { readonly state: "absent"; readonly findings: readonly StoredFinding[] }
  | { readonly state: "ok"; readonly findings: readonly StoredFinding[] }
  | { readonly state: "damaged"; readonly findings: readonly StoredFinding[]; readonly reason: string };

export function findingsFile(dir: string): string {
  return join(dir, FINDINGS_PATH);
}

function isFinding(v: unknown): v is StoredFinding {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o["turnId"] === "string" &&
    typeof o["at"] === "string" &&
    typeof o["tag"] === "string" &&
    typeof o["text"] === "string"
  );
}

/** Reads the findings file. Never throws for a missing or damaged file. */
export async function readFindings(dir: string): Promise<FindingsRead> {
  const path = findingsFile(dir);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent", findings: [] };
    return { state: "damaged", findings: [], reason: `${path} could not be read (${errText(err)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "damaged", findings: [], reason: `${path} is not valid JSON` };
  }
  const list = (parsed as { findings?: unknown } | null)?.findings;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as { version?: unknown }).version !== 1 ||
    !Array.isArray(list)
  ) {
    return { state: "damaged", findings: [], reason: `${path} is not a findings file this version understands` };
  }
  // One bad entry makes the FILE damaged rather than being skipped: a reader
  // that drops what it cannot parse is how a memory quietly shrinks.
  const bad = list.findIndex((f) => !isFinding(f));
  if (bad !== -1) return { state: "damaged", findings: [], reason: `${path} entry ${bad + 1} is malformed` };
  return { state: "ok", findings: list as StoredFinding[] };
}

/** The sentence a terminal prints for a damaged file. */
export function damagedFindingsSentence(reason: string): string {
  return (
    `Lampcode's memory for this folder is damaged: ${reason}. It was not read and has not been ` +
    `overwritten, so this turn starts without earlier findings and saves none. Delete the file to ` +
    `start a fresh memory.`
  );
}

async function writeFindings(dir: string, findings: readonly StoredFinding[]): Promise<void> {
  await ensureIgnored(dir);
  await mkdir(join(dir, ".lampcode", "memory"), { recursive: true });
  await writeAtomic(findingsFile(dir), JSON.stringify({ version: 1, findings }, null, 2) + "\n");
}

export type SaveFindingsResult =
  | { readonly ok: true; readonly saved: number; readonly evicted: number }
  | { readonly ok: false; readonly reason: string };

/**
 * Appends a turn's notes. Nothing to save is a success that writes nothing —
 * not even an empty file, so a folder where nothing was ever noted has no
 * memory directory at all.
 */
export async function saveFindings(
  dir: string,
  turnId: string,
  notes: readonly { readonly tag: string; readonly text: string }[],
  now: Date = new Date(),
): Promise<SaveFindingsResult> {
  const kept = notes.filter((n) => n.text.trim() !== "");
  if (kept.length === 0) return { ok: true, saved: 0, evicted: 0 };
  const current = await readFindings(dir);
  if (current.state === "damaged") return { ok: false, reason: current.reason };
  const at = now.toISOString();
  const added: StoredFinding[] = kept.map((n) => ({
    turnId,
    at,
    tag: redactShellOutput(n.tag.trim() || "note").text.slice(0, 60) || "note",
    text: redactShellOutput(n.text.trim()).text,
  }));
  const all = [...current.findings, ...added];
  const evicted = Math.max(0, all.length - FINDINGS_KEEP);
  await writeFindings(dir, all.slice(evicted));
  return { ok: true, saved: added.length, evicted };
}

export type ForgetResult =
  | { readonly ok: true; readonly removed: number }
  | { readonly ok: false; readonly reason: string };

/**
 * Removes one turn's findings — what `/undo` calls, because a finding written
 * by a turn whose changes were reversed describes code that is no longer
 * there. A damaged file is left exactly as it is.
 */
export async function forgetTurnFindings(dir: string, turnId: string): Promise<ForgetResult> {
  const current = await readFindings(dir);
  if (current.state === "damaged") return { ok: false, reason: current.reason };
  const rest = current.findings.filter((f) => f.turnId !== turnId);
  const removed = current.findings.length - rest.length;
  if (removed > 0) await writeFindings(dir, rest);
  return { ok: true, removed };
}

/**
 * Removes every finding. Deliberately works on a DAMAGED file too: this is
 * the remedy `damagedFindingsSentence` points at, run by the person.
 */
export async function forgetAllFindings(
  dir: string,
): Promise<{ readonly removed: number; readonly wasDamaged: boolean }> {
  const current = await readFindings(dir);
  await rm(findingsFile(dir), { force: true });
  return { removed: current.findings.length, wasDamaged: current.state === "damaged" };
}

/**
 * The block for a turn's task: newest findings kept within the budget, the
 * oldest left out and COUNTED, printed oldest first so it reads in order.
 */
export function findingsBlock(
  findings: readonly StoredFinding[],
  maxChars: number = FINDINGS_PROMPT_CHARS,
): string {
  if (findings.length === 0) return "";
  const lines: string[] = [];
  let used = 0;
  for (let i = findings.length - 1; i >= 0; i -= 1) {
    const f = findings[i]!;
    const line = `- [${f.at.slice(0, 10)}, ${f.tag}] ${f.text}`;
    if (used + line.length + 1 > maxChars) break;
    lines.unshift(line);
    used += line.length + 1;
  }
  const left = findings.length - lines.length;
  return (
    "WHAT YOU FOUND IN EARLIER TURNS in this folder — your own notes from note_finding, oldest " +
    "first. The code may have changed since; confirm a finding against the files before relying " +
    "on it, and do not repeat work one of them already settles.\n" +
    lines.join("\n") +
    (left > 0 ? `\n(${left} older finding(s) not shown.)` : "")
  );
}

/** What `/forget` prints, for every surface that offers it. */
export async function forgetLines(dir: string): Promise<string[]> {
  const r = await forgetAllFindings(dir);
  const open = await readUnfinished(dir);
  await clearUnfinished(dir);
  return [
    r.wasDamaged
      ? "Deleted the damaged memory file. The next turn starts a fresh one; instruction files are untouched."
      : r.removed > 0
        ? `Forgot ${r.removed} finding(s). The next turn starts without them; instruction files are untouched.`
        : "There were no kept findings to forget.",
    ...(open.state === "absent" ? [] : ["Also dropped the record of unfinished work; \"continue\" will not resume it."]),
  ];
}

/** What `/memory` prints, read fresh. */
export async function memoryLines(dir: string): Promise<string[]> {
  const [instructions, findings, open] = await Promise.all([
    readProjectInstructions(dir),
    readFindings(dir),
    readUnfinished(dir),
  ]);
  return [...describeMemory(dir, instructions, findings), ...describeUnfinished(open)];
}

/** What `/memory` prints. */
export function describeMemory(
  dir: string,
  instructions: ProjectInstructions,
  findings: FindingsRead,
): string[] {
  const out: string[] = [];
  if (instructions.files.length === 0) {
    out.push(
      `Project instructions: none. Put a LAMPCODE.md (or AGENTS.md / CLAUDE.md) in ${dir} and every turn will read it.`,
    );
  } else {
    out.push("Project instructions, read on every turn:");
    for (const f of instructions.files) {
      out.push(
        f.problem !== null
          ? `  ${f.name} — ${f.problem}`
          : `  ${f.name} — ${f.chars} characters${f.clipped > 0 ? `, ${f.clipped} past the budget and not shown` : ""}`,
      );
    }
  }
  if (findings.state === "damaged") {
    out.push(damagedFindingsSentence(findings.reason));
  } else if (findings.findings.length === 0) {
    out.push("Findings from earlier turns: none yet. They are kept when the agent writes something down.");
  } else {
    out.push(
      `Findings from earlier turns: ${findings.findings.length} (newest ${findings.findings.at(-1)!.at.slice(0, 10)}), ` +
        `in ${findingsFile(dir)}.`,
    );
    for (const f of findings.findings.slice(-5)) out.push(`  - [${f.tag}] ${f.text.slice(0, 140)}`);
    if (findings.findings.length > 5) out.push(`  …and ${findings.findings.length - 5} earlier.`);
    out.push("/forget clears them. /undo also forgets the findings of the turn it reverses.");
  }
  return out;
}

/**
 * `/undo` and `lampcode undo`: reverse the last turn's files AND forget what
 * that turn wrote down — only when the turn was put back completely. A refused
 * or partial undo leaves the code as the turn made it, so its findings still
 * describe what is there.
 */
export async function undoTurnWithMemory(
  dir: string,
  opts: { force?: boolean } = {},
): Promise<{ result: UndoResult; lines: string[] }> {
  const result = await undoLastTurn(dir, opts);
  const lines = describeUndo(result);
  if (result.turn !== null && !result.refused && result.failure === null) {
    const forgot = await forgetTurnFindings(dir, result.turn.turnId).catch(
      (err: unknown): ForgetResult => ({ ok: false, reason: errText(err) }),
    );
    if (!forgot.ok) lines.push(`That turn's findings were NOT forgotten: ${forgot.reason}.`);
    else if (forgot.removed > 0) lines.push(`Also forgot the ${forgot.removed} finding(s) that turn wrote down.`);
    // Its checklist described files that are now put back.
    const open = await readUnfinished(dir).catch(() => null);
    if (open?.state === "ok" && open.work.turnId === result.turn.turnId) {
      await clearUnfinished(dir);
      lines.push(`Also dropped the unfinished-work record that turn left; "continue" will not resume it.`);
    }
  }
  return { result, lines };
}

function errText(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  return e?.code ?? (err instanceof Error ? err.message : String(err));
}
