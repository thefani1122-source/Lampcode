/**
 * Which builds this PROCESS has been asked to cancel, and which it is running.
 *
 * Its own module because both sides of the build need it and neither owns it.
 * `POST /api/build/:sessionId/cancel` adds to `cancelledSessions`; the loop in
 * `src/build/run-fast-build.ts` reads it at seven points between dispatches.
 * `runningSessions` is written by the loop and read by the HTTP server's
 * SIGTERM handler. Putting either inside the loop module would make the route
 * file import the loop in order to answer a cancel, and putting them in the
 * route file is what kept the loop inside an HTTP route in the first place.
 *
 * IN-MEMORY AND PER-PROCESS, deliberately. A second replica's builds are never
 * touched by this process's cancel, and a restart forgets both sets — which is
 * why `failRunningBuildsOnShutdown` exists to mark in-flight rows failed before
 * the process goes away, rather than leaving a client watching a spinner that
 * will never resolve.
 */

/** Sessions a cancel has been requested for, checked between dispatches. */
export const cancelledSessions = new Set<string>();

/**
 * Sessions this process is currently building. Only this process's own, so a
 * second replica's builds are never touched.
 */
export const runningSessions = new Set<string>();
