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
 * The rule: the project as the loop left it, when its suite passed with nothing
 * written since, is the VERIFIED version. If the suite fails after the repairs
 * and the verified version is different, put the verified files back and run
 * the suite again. Keep the revert only if the suite passes; otherwise the
 * repairs were not the cause, and they go back in, because they may have fixed
 * the page or the types.
 *
 * Kept import-free so the decisions can be tested without the build graph.
 */

/** The loop's gate record, as much of it as this needs. */
export interface LoopTestGate {
  checkTests?: string | undefined;
  writesAfterCheckTests?: number | undefined;
}

/**
 * Whether the loop left the project with a suite that passed on exactly these
 * files. A pass followed by a write describes code that no longer exists, so it
 * verifies nothing; "none" (no tests) and "unavailable" are not passes.
 */
export function testsVerifiedAtLoopEnd(gate: LoopTestGate): boolean {
  return gate.checkTests === "pass" && (gate.writesAfterCheckTests ?? 0) === 0;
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

/** One sentence for the person watching, naming what was put back. */
export function revertSentence(paths: readonly string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  const more = paths.length > 3 ? ` and ${paths.length - 3} more` : "";
  return (
    `A clean-up after the build broke tests that had passed, so I put back the ` +
    `version of ${shown}${more} that the tests passed on.`
  );
}
