/**
 * WHO A LOCAL BUILD BELONGS TO.
 *
 * A build takes a `userId`, a `projectId` and a `sessionId`. On the server all
 * three come from an authenticated request. On somebody's own machine there is
 * no request and no account, so they have to come from somewhere — and the
 * tempting answers are all wrong in the same way:
 *
 *   - A fixed string such as `"local"` makes every directory on the machine one
 *     project, so `lastRecoverableOutputDir` offers one app's source tree to
 *     the next app's build.
 *   - A fresh id each run makes every run a new project, so nothing is ever
 *     recovered, no history accumulates, and `recentOutcomes` is always empty —
 *     the build loop reads that list to decide whether it is repeating a
 *     failure.
 *
 * So the project is derived from the ABSOLUTE PATH of its directory: the same
 * folder is the same project every time, two folders are never the same
 * project, and nothing has to be stored to make that true. The session is
 * fresh per run, because a session IS one run.
 *
 * WHAT THIS IS NOT, and the CLI says so out loud: it is not a Lampcode
 * account. It authenticates nothing, it is not the identity the web app knows,
 * and a build run here does not appear there. `localStoreLimitations` states
 * the same thing about the records; this states it about the identity.
 */

import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

export interface LocalIdentity {
  readonly userId: string;
  readonly projectId: string;
  readonly sessionId: string;
  /** The absolute directory the ids were derived from. */
  readonly projectDir: string;
}

/** A short, stable, lower-case hash — readable in a log and in a filename. */
function shortHash(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 24);
}

/**
 * Derives the three ids for a build in `dir`.
 *
 * `sessionId` is a UUID rather than a hash: the build store keys a record by
 * it, and two runs of the same project must not write over each other's record
 * — which is precisely what a path-derived session id would do.
 */
export function localIdentity(dir: string, now: () => string = randomUUID): LocalIdentity {
  const projectDir = resolve(dir);
  return {
    // Prefixed so it is never mistaken for a real account id in a log, a
    // database row or a bug report.
    userId: `local-user-${shortHash(`user:${projectDir}`)}`,
    projectId: `local-${shortHash(`project:${projectDir}`)}`,
    sessionId: now(),
    projectDir,
  };
}

/** What to tell the user about the identity they are building under. */
export function describeIdentity(id: LocalIdentity): string[] {
  return [
    `Project ${id.projectId}`,
    `  derived from ${id.projectDir} — the same folder is the same project every time, and no other folder is.`,
    `  This is not a Lampcode account. It authenticates nothing and the web app does not know it.`,
  ];
}
