/**
 * update_plan — the model's own checklist for a piece of work that takes many
 * steps (a game, an app from an empty folder, a refactor across a codebase).
 * Added 2026-12-22, for the local agent.
 *
 * WHY A TOOL AND NOT PROSE. A plan written in the model's reply is gone the
 * moment the conversation is compacted, and the person never sees it at all
 * until the turn ends. A plan held here is shown to the person as it changes
 * (the `build:plan` event, which the terminal and the window both render as a
 * checklist) and is handed back whole on every call, so the model always has
 * the current version. It is deliberately not persisted across turns: the
 * findings file (project-memory.ts) is where something worth keeping goes.
 *
 * The rules are the ones that make a checklist mean something: each step has
 * one of three states, at most ONE step is in progress at a time, and a call
 * replaces the whole list — so a step cannot silently disappear from the middle
 * of a stale copy.
 */
import { buildReporter } from "../../websocket/build-reporter.js";
import type { ToolHandler } from "./registry.js";

export const PLAN_MAX_STEPS = 30;
export const PLAN_STEP_MAX_CHARS = 200;
export type PlanStatus = "pending" | "in_progress" | "done";
export interface PlanStep {
  step: string;
  status: PlanStatus;
}

const STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "done"]);
const plans = new Map<string, PlanStep[]>();

export function parsePlan(raw: unknown): PlanStep[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "`steps` must be a non-empty list of { step, status }.";
  if (raw.length > PLAN_MAX_STEPS) return `A plan has at most ${PLAN_MAX_STEPS} steps; this one has ${raw.length}. Group them.`;
  const out: PlanStep[] = [];
  for (const [i, item] of raw.entries()) {
    const o = item as Record<string, unknown> | null;
    const step = typeof o?.["step"] === "string" ? o["step"].trim() : "";
    const status = typeof o?.["status"] === "string" ? o["status"] : "";
    if (step === "") return `Step ${i + 1} has no text.`;
    if (!STATUSES.has(status)) return `Step ${i + 1} has status "${status}"; it must be pending, in_progress or done.`;
    out.push({ step: step.slice(0, PLAN_STEP_MAX_CHARS), status: status as PlanStatus });
  }
  const active = out.filter((s) => s.status === "in_progress").length;
  if (active > 1) return `${active} steps are in_progress; at most one may be. Finish one before starting the next.`;
  return out;
}

export function renderPlan(steps: readonly PlanStep[]): string {
  const mark = (s: PlanStatus): string => (s === "done" ? "[x]" : s === "in_progress" ? "[>]" : "[ ]");
  return steps.map((s) => `${mark(s.status)} ${s.step}`).join("\n");
}

export const updatePlanHandler: ToolHandler = async (args, ctx) => {
  const parsed = parsePlan(args["steps"]);
  if (typeof parsed === "string") return `Error: ${parsed}`;
  const sessionId = ctx.sessionId ?? "";
  plans.set(sessionId, parsed);
  try {
    buildReporter()?.emitToRoom(sessionId, "build:plan", { sessionId, steps: parsed });
  } catch {
    // No reporter: the plan still comes back to the model below.
  }
  const done = parsed.filter((s) => s.status === "done").length;
  return `Plan updated (${done} of ${parsed.length} done):\n${renderPlan(parsed)}`;
};

/** The current plan for a session, for the end-of-turn summary. */
export function currentPlan(sessionId: string): readonly PlanStep[] {
  return plans.get(sessionId) ?? [];
}

/** Hands a new turn the checklist an earlier turn left unfinished, so
 *  update_plan continues it rather than starting from nothing. */
export function seedPlan(sessionId: string, steps: readonly PlanStep[]): void {
  if (steps.length > 0) plans.set(sessionId, steps.slice(0, PLAN_MAX_STEPS).map((s) => ({ ...s })));
}

/** Drops a finished turn's plan: the map is process-wide and a session runs many turns. */
export function forgetPlan(sessionId: string): void {
  plans.delete(sessionId);
}
