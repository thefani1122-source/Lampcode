/**
 * Work a local turn did not finish, kept for the next turn in the same folder.
 *
 * Why this exists. A big request — a whole program, a game, an automation —
 * does not fit one turn: a turn stops at its round limit or its spending
 * ceiling. Before this file, what survived that stop was the files on disk,
 * the reply text and any `note_finding` notes. The CHECKLIST (`update_plan`)
 * lived in memory keyed by the turn's session id, and every turn mints a new
 * one, so "continue" began a fresh turn that had to rediscover from the files
 * what it had meant to do next. Claude Code keeps its todo list in the session
 * transcript; this is the same continuity for a surface whose turns are
 * separate processes.
 *
 * What is kept is deliberately small: the request, why the turn stopped, the
 * plan as the model last left it, and the files it changed. Never file
 * contents (they are on disk) and never tool output.
 *
 * Lifecycle, chosen so a record cannot silently vanish or silently go stale:
 *  - written when a turn is cut short, or ends with plan steps still open;
 *  - a turn that ends with every step done CLEARS it;
 *  - a turn that neither changed the plan nor was cut short leaves it alone —
 *    a question asked halfway through a build must not erase the build;
 *  - `/undo` of the turn that wrote it removes it, `/forget` removes it;
 *  - a damaged file is reported and never overwritten (bite 25).
 *
 * Imports no server code, so its cases run without a database.
 */

import { readFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "../preview/turn-journal.js";
import { ensureProjectStateDir, stateDirs } from "../preview/project-state.js";
import { redactShellOutput } from "../verify/shell-policy.js";

/** Beside findings.json, in the folder's state directory (project-state.ts). */
export const UNFINISHED_FILE = "unfinished.json";

/** The same three states the plan tool uses. Restated rather than imported:
 *  `tools/plan.ts` reaches the build reporter, and this module must not. */
export type UnfinishedStatus = "pending" | "in_progress" | "done";
export interface UnfinishedStep {
  readonly step: string;
  readonly status: UnfinishedStatus;
}

export type StopReason = "rounds" | "budget" | "open-plan";

export interface UnfinishedWork {
  /** The turn that last advanced this work. */
  readonly turnId: string;
  readonly at: string;
  /** The request that started it — the FIRST prompt, kept across resumes. */
  readonly request: string;
  readonly reason: StopReason;
  readonly plan: readonly UnfinishedStep[];
  /** Files changed, newest turn's first, capped. */
  readonly changed: readonly string[];
}

export type UnfinishedRead =
  | { readonly state: "absent" }
  | { readonly state: "ok"; readonly work: UnfinishedWork }
  | { readonly state: "damaged"; readonly reason: string };

const REQUEST_MAX_CHARS = 2_000;
const CHANGED_MAX = 60;

export function unfinishedFile(dir: string): string {
  return join(stateDirs.memory(dir), UNFINISHED_FILE);
}

function isStep(v: unknown): v is UnfinishedStep {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o["step"] === "string" &&
    (o["status"] === "pending" || o["status"] === "in_progress" || o["status"] === "done")
  );
}

function isWork(v: unknown): v is UnfinishedWork {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o["turnId"] === "string" &&
    typeof o["at"] === "string" &&
    typeof o["request"] === "string" &&
    (o["reason"] === "rounds" || o["reason"] === "budget" || o["reason"] === "open-plan") &&
    Array.isArray(o["plan"]) &&
    (o["plan"] as unknown[]).every(isStep) &&
    Array.isArray(o["changed"]) &&
    (o["changed"] as unknown[]).every((c) => typeof c === "string")
  );
}

export async function readUnfinished(dir: string): Promise<UnfinishedRead> {
  const path = unfinishedFile(dir);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "absent" };
    return { state: "damaged", reason: `${path} could not be read (${code ?? String(err)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "damaged", reason: `${path} is not valid JSON` };
  }
  const o = parsed as { version?: unknown; work?: unknown } | null;
  if (o === null || typeof o !== "object" || o.version !== 1 || !isWork(o.work)) {
    return { state: "damaged", reason: `${path} is not an unfinished-work record this version understands` };
  }
  return { state: "ok", work: o.work };
}

export async function clearUnfinished(dir: string): Promise<void> {
  await rm(unfinishedFile(dir), { force: true });
}

/** True when any step is not done. An empty plan has nothing open. */
export function hasOpenSteps(plan: readonly UnfinishedStep[]): boolean {
  return plan.some((s) => s.status !== "done");
}

export interface TurnEnd {
  readonly turnId: string;
  readonly prompt: string;
  readonly budgetExhausted: boolean;
  readonly turnsExhausted: boolean;
  /** The plan as the turn left it. */
  readonly plan: readonly UnfinishedStep[];
  /** The plan as the turn was handed it (the restored one, or empty). */
  readonly seededPlan: readonly UnfinishedStep[];
  readonly changed: readonly string[];
}

export type UnfinishedDecision =
  | { readonly action: "save"; readonly work: UnfinishedWork }
  | { readonly action: "clear" }
  | { readonly action: "keep" };

/**
 * What a turn's end does to the record. Pure, so every branch has a case.
 * `previous` is the record the turn STARTED with (or null).
 */
export function decideUnfinished(
  end: TurnEnd,
  previous: UnfinishedWork | null,
  now: Date = new Date(),
): UnfinishedDecision {
  const cutShort = end.budgetExhausted || end.turnsExhausted;
  const planChanged = JSON.stringify(end.plan) !== JSON.stringify(end.seededPlan);
  if (!cutShort) {
    // Every step done (and there were steps): the work is finished.
    if (end.plan.length > 0 && !hasOpenSteps(end.plan)) return { action: "clear" };
    // Nothing moved: a question asked mid-build must not erase the build.
    if (!planChanged) return { action: "keep" };
    // A plan was written or advanced and is still open.
    if (!hasOpenSteps(end.plan)) return { action: "keep" };
  }
  const reason: StopReason = end.budgetExhausted ? "budget" : end.turnsExhausted ? "rounds" : "open-plan";
  const changed = [...new Set([...end.changed, ...(previous?.changed ?? [])])].slice(0, CHANGED_MAX);
  return {
    action: "save",
    work: {
      turnId: end.turnId,
      at: now.toISOString(),
      // The ORIGINAL request survives a "continue": that word alone says
      // nothing about what is being built.
      request: redactShellOutput((previous?.request ?? end.prompt).trim()).text.slice(0, REQUEST_MAX_CHARS),
      reason,
      plan: end.plan,
      changed,
    },
  };
}

export async function applyUnfinished(dir: string, decision: UnfinishedDecision): Promise<void> {
  if (decision.action === "keep") return;
  if (decision.action === "clear") {
    await clearUnfinished(dir);
    return;
  }
  await ensureProjectStateDir(dir);
  await mkdir(stateDirs.memory(dir), { recursive: true, mode: 0o700 });
  await writeAtomic(unfinishedFile(dir), JSON.stringify({ version: 1, work: decision.work }, null, 2) + "\n");
}

function mark(s: UnfinishedStatus): string {
  return s === "done" ? "[x]" : s === "in_progress" ? "[>]" : "[ ]";
}

const REASON_TEXT: Record<StopReason, string> = {
  rounds: "it reached its round limit",
  budget: "it reached its spending ceiling",
  "open-plan": "it ended with steps still open",
};

/** The block a turn's task opens with when there is unfinished work. */
export function unfinishedBlock(work: UnfinishedWork): string {
  const plan =
    work.plan.length === 0
      ? "There was no checklist. Work out what remains from the request and the files."
      : `Your checklist as you left it (restored — update_plan continues it):\n${work.plan
          .map((s) => `${mark(s.status)} ${s.step}`)
          .join("\n")}`;
  const changed =
    work.changed.length === 0
      ? ""
      : `\nFiles already changed for it: ${work.changed.slice(0, 30).join(", ")}${
          work.changed.length > 30 ? `, …and ${work.changed.length - 30} more` : ""
        }.`;
  return (
    `UNFINISHED WORK in this folder — your last turn on it stopped because ${REASON_TEXT[work.reason]} ` +
    `(${work.at.slice(0, 16).replace("T", " ")} UTC).\n` +
    `The request was: ${work.request}\n${plan}${changed}\n` +
    `If the user's new message continues this ("continue", "carry on", "finish it"), pick up at the ` +
    `first open step: read the files it touched first — they are the truth, not this summary — and ` +
    `do not redo a step marked done without checking it. If the message is about something else, ` +
    `answer that and leave this work as it is.`
  );
}

/** One line for the closing hint of a turn that leaves work unfinished. */
export function resumeHint(work: UnfinishedWork, limits: { rounds: number; costUsd: number }): string {
  const open = work.plan.filter((s) => s.status !== "done").length;
  const why =
    work.reason === "rounds"
      ? `Stopped at the round limit (${limits.rounds}; AGENTIC_MAX_TURNS raises it).`
      : work.reason === "budget"
        ? `Stopped at this turn's spending ceiling ($${limits.costUsd.toFixed(2)}; MAX_BUILD_COST_USD raises it).`
        : "Some planned steps are still open.";
  return `${why} ${open > 0 ? `${open} step(s) left. ` : ""}Say "continue" to pick up where it stopped — the plan is kept.`;
}

/** For `/memory`. */
export function describeUnfinished(read: UnfinishedRead): string[] {
  if (read.state === "absent") return ["Unfinished work: none."];
  if (read.state === "damaged") {
    return [`Unfinished work could not be read: ${read.reason}. It was not overwritten; /forget deletes it.`];
  }
  const w = read.work;
  const open = w.plan.filter((s) => s.status !== "done").length;
  return [
    `Unfinished work: "${w.request.slice(0, 100)}${w.request.length > 100 ? "…" : ""}" — stopped because ${REASON_TEXT[w.reason]}` +
      `${w.plan.length > 0 ? `, ${open} of ${w.plan.length} step(s) open` : ""}. "continue" resumes it; /forget drops it.`,
  ];
}
