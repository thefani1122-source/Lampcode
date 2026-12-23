/**
 * A repair after the tool loop must not make a VERIFIED build worse.
 *
 * Found on the first real E2B build of the web loop (2026-12-23, HISTORY). The
 * model ran the suite inside the loop and it passed 14/14; the done-gate ran it
 * again: pass. Then the post-loop repairs — which dispatch with NO tools and
 * return whole files — "fixed" two files over a false finding, from memory, and
 * the build ended `checkTests: fail`. Nothing measured the damage before keeping
 * it. The false finding is fixed; this is the guard for the class.
 *
 * The rule: the project as the loop left it is the VERIFIED version for every
 * gate that passed on it with nothing written since — the suite, the type check,
 * the page. If a repair changed a verified file and one of those gates now
 * FAILS, put the verified files back and measure them all again. Keep the revert
 * only if every gate that failed now passes and none fails; otherwise the
 * repairs were not the cause (or traded one failure for another), and they go
 * back in.
 *
 * Kept import-free so the decisions can be tested without the build graph.
 */

/** The loop's gate record, as much of it as this needs. */
export interface LoopTestGate {
  checkTests?: string | undefined;
  writesAfterCheckTests?: number | undefined;
}
export interface LoopGates extends LoopTestGate {
  checkTypes?: string | undefined;
  writesAfterCheckTypes?: number | undefined;
  checkPage?: string | undefined;
  writesAfterCheckPage?: number | undefined;
}

/** The gates the guard protects, cheapest to measure first. */
export type GuardGate = "tests" | "types" | "page";
export const GUARD_GATES: readonly GuardGate[] = ["tests", "types", "page"];
/** One measurement. "unknown" — the gate could not run — is never a pass. */
export type GateReading = "pass" | "fail" | "unknown";

/**
 * Whether the loop left the project with a suite that passed on exactly these
 * files. A pass followed by a write describes code that no longer exists, so it
 * verifies nothing; "none" (no tests) and "unavailable" are not passes.
 */
export function testsVerifiedAtLoopEnd(gate: LoopTestGate): boolean {
  return gate.checkTests === "pass" && (gate.writesAfterCheckTests ?? 0) === 0;
}

/**
 * Every gate the loop left verified, in GUARD_GATES order. The same rule as the
 * suite for each: a pass with nothing written since. `not-applicable`,
 * `unavailable`, `never` and a stale pass verify nothing.
 */
export function verifiedGatesAtLoopEnd(gate: LoopGates): GuardGate[] {
  const out: GuardGate[] = [];
  if (testsVerifiedAtLoopEnd(gate)) out.push("tests");
  if (gate.checkTypes === "pass" && (gate.writesAfterCheckTypes ?? 0) === 0) out.push("types");
  if (gate.checkPage === "pass" && (gate.writesAfterCheckPage ?? 0) === 0) out.push("page");
  return out;
}

/**
 * Whether to keep a revert, from the readings before and after it. Every gate
 * that failed must now pass — "unknown" proves nothing — and no gate may fail,
 * so a revert that fixes the suite and breaks the page is not kept.
 */
export function keepRevert(
  before: Partial<Record<GuardGate, GateReading>>,
  after: Partial<Record<GuardGate, GateReading>>,
): boolean {
  const failed = GUARD_GATES.filter((g) => before[g] === "fail");
  if (failed.length === 0) return false;
  if (!failed.every((g) => after[g] === "pass")) return false;
  return GUARD_GATES.every((g) => after[g] !== "fail");
}

/**
 * The paths a revert would put back: every verified file the repairs CHANGED
 * or REMOVED. A file the repairs ADDED is deliberately not deleted — a new file
 * cannot change what an existing test imports, and deleting something the
 * guard cannot attribute is the worse mistake.
 */
export function pathsToRevert(
  verified: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): string[] {
  return Object.keys(verified)
    .filter((path) => current[path] !== verified[path])
    .sort();
}

const GATE_WORDS: Record<GuardGate, string> = { tests: "the tests", types: "the type check", page: "the page" };

/** One sentence for the person watching, naming what broke and what was put back. */
export function revertSentence(paths: readonly string[], broke: readonly GuardGate[] = ["tests"]): string {
  const shown = paths.slice(0, 3).join(", ");
  const more = paths.length > 3 ? ` and ${paths.length - 3} more` : "";
  const words = broke.map((g) => GATE_WORDS[g]);
  const what = words.length <= 1 ? (words[0] ?? "a check") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
  return (
    `A clean-up after the build broke ${what}, which had passed, so I put back the ` +
    `version of ${shown}${more} that passed.`
  );
}
