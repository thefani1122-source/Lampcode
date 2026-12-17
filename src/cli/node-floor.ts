/**
 * THE NODE VERSION CHECK, as a testable decision.
 *
 * `bin.ts` does NOT import this. That is not an oversight — it is the whole
 * design, and it is written in both files so neither can be "tidied" into the
 * other. In ESM every static import is resolved and evaluated BEFORE a single
 * line of the importing module's body runs, so a floor check that sits below
 * an import does not run before it: the process dies inside somebody else's
 * module, on a Node that cannot load it, with an error naming neither the
 * version nor the floor. That is exactly bite #13 — `ERR_REQUIRE_ESM` reported
 * by the host as a healthcheck failure, which reads like a network problem.
 *
 * So `bin.ts` inlines the comparison with zero imports, and this module holds
 * the same decision in a form `scripts/node-floor.test.ts` can drive. The test
 * asserts the two agree and that `bin.ts` still has no static imports.
 */

import { compareVersions, NODE_FLOOR, NODE_FLOOR_REASON } from "./toolchain.js";

export interface FloorVerdict {
  readonly ok: boolean;
  /** Empty when ok. Several lines, ending with what to do about it. */
  readonly message: string;
}

/**
 * Decides whether a Node version can run this.
 *
 * An unreadable version is NOT treated as a failure. `process.versions.node` is
 * always set in practice, so an unparsable value means something stranger than
 * an old Node — a patched runtime, a shim — and refusing to start on a version
 * we merely could not read would block a runtime that works. It says so
 * instead, which is the unknown-vs-none distinction: not known to be too old is
 * not the same as known to be fine, and the user is told which they have.
 */
export function checkNodeFloor(version: string): FloorVerdict {
  const parsed = /^v?\d+(\.\d+)*/.exec(version.trim());
  if (!parsed) {
    return {
      ok: true,
      message:
        `Could not read the Node version from "${version}", so it has not been checked against the ` +
        `${NODE_FLOOR} floor. Carrying on: a version that cannot be read is not a version known to be ` +
        `too old. If something fails at start-up, check the version first.`,
    };
  }
  if (compareVersions(version, NODE_FLOOR) >= 0) return { ok: true, message: "" };
  return {
    ok: false,
    message:
      `Lampcode needs Node ${NODE_FLOOR} or newer. This is Node ${version.trim()}.\n\n` +
      `${NODE_FLOOR_REASON}\n\n` +
      `Install Node ${NODE_FLOOR} or newer and run this again. Nothing has been started.`,
  };
}

export { NODE_FLOOR, NODE_FLOOR_REASON };
