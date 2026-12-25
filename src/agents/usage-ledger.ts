/**
 * Where a dispatch's usage is written down — phase 2, M5 (2026-12-21).
 *
 * Two writes follow every model call: an `agent_tasks` row (begin, then
 * complete or fail) and a deduction from the user's balance. Both go to
 * Postgres. A terminal has no Postgres, so on every dispatch both writes threw
 * `DATABASE_URL is not set`, were caught as best-effort, and left three
 * warnings per dispatch in the log: twelve on a two-turn session, and the
 * first thing anyone reading the log for a real failure had to wade through.
 *
 * This is the fourth seam, in the shape of the other three: a registry, a
 * `setUsageLedger(impl)` that returns a restore, and a `usageLedger()` the
 * dispatcher calls. Unlike `buildStore()` it does NOT throw when nothing is
 * registered: the server never registers one and gets the database ledger,
 * which is the behaviour it has always had. Only the CLI installs another,
 * and `scripts/usage-ledger.test.ts` fails if anything outside `src/cli/`
 * does — a server that installed the unrecorded ledger would stop charging.
 *
 * WHY a no-op is honest here (bite 37): the terminal never promised either
 * write. `localStoreLimitations()` already tells the user that no credits are
 * checked or deducted on this machine, and what a turn cost is recorded on the
 * turn itself (`build_outcome.costUsd` in the local store). Nothing the user
 * was told they have is lost — only an attempt that could never succeed.
 */
import { randomUUID } from "node:crypto";
import { deductUsage } from "../build/credits.js";
import type { UsageCategory } from "../db/schema.js";
import { TokenTracker, type TokenUsage } from "./token-tracker.js";

export interface UsageLedger {
  /** A short name for logs and tests. */
  readonly name: string;
  /** Records that a dispatch began. Returns the task id the other two take. */
  begin(
    sessionId: string,
    agentType: string,
    modelUsed: string,
    tierUsed: number,
    userId?: string | undefined,
    projectId?: string | undefined,
    usageCategory?: UsageCategory | undefined,
  ): Promise<string>;
  complete(taskId: string, usage: TokenUsage): Promise<void>;
  fail(taskId: string, error: string): Promise<void>;
  /** Charges the user for a completed dispatch. Never throws. */
  deduct(userId: string, actualCostUsd: number, category: UsageCategory): Promise<void>;
  /**
   * Whether this ledger spends LAMPCODE'S money. The waitlist and the budget
   * check on `POST /api/build/fast` exist to bound that spend, so they apply
   * exactly when it is true. The desktop engine's ledger is false: the person
   * runs their own model key, and a waitlist on their own machine would only
   * lock them out of software they already have.
   */
  readonly billsLampcode: boolean;
}

const tracker = new TokenTracker();

/** The server's ledger: `agent_tasks` rows and the user's balance, in Postgres. */
export const databaseLedger: UsageLedger = {
  name: "database",
  billsLampcode: true,
  begin: (...args) => tracker.begin(...args),
  complete: (taskId, usage) => tracker.complete(taskId, usage),
  fail: (taskId, error) => tracker.fail(taskId, error),
  deduct: (userId, cost, category) => deductUsage(userId, cost, category),
};

/**
 * The terminal's ledger: nothing is written, because there is nowhere to
 * write it and the user was told so. `begin` still returns a fresh id, so a
 * caller that logs or correlates by task id behaves exactly as before.
 */
export const unrecordedLedger: UsageLedger = {
  name: "unrecorded",
  billsLampcode: false,
  begin: async () => randomUUID(),
  complete: async () => undefined,
  fail: async () => undefined,
  deduct: async () => undefined,
};

/**
 * The desktop window's engine: its database is this machine's own (PGlite), so
 * the task rows the web keeps — which dispatch ran, on which model, at what
 * cost — are recorded there as the web records them. Nothing is CHARGED: the
 * person pays their own model provider, and Lampcode holds no credits here.
 */
export const localDatabaseLedger: UsageLedger = {
  name: "local-database",
  billsLampcode: false,
  begin: (...args) => tracker.begin(...args),
  complete: (taskId, usage) => tracker.complete(taskId, usage),
  fail: (taskId, error) => tracker.fail(taskId, error),
  deduct: async () => undefined,
};

let active: UsageLedger | null = null;

/** Installs a ledger and returns a function that puts back the previous one. */
export function setUsageLedger(ledger: UsageLedger | null): () => void {
  const previous = active;
  active = ledger;
  return () => {
    active = previous;
  };
}

/** The ledger in force: the registered one, else the database's. */
export function usageLedger(): UsageLedger {
  return active ?? databaseLedger;
}
