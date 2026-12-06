/**
 * Does this project have a SEPARATE backend process to verify?
 *
 * WHY THIS IS ITS OWN MODULE. The probe used to be one line inside
 * `verifyPreview`:
 *
 *     test -f src/server/index.ts -o -f src/server/main.py && echo y
 *
 * and the E2B SDK's own types say what that costs: *"If the command exits with
 * a non-zero exit code, it throws a `CommandExitError`."* When there is no
 * backend, `test` exits 1, `&&` short-circuits, the command exits 1, and the
 * SDK THROWS. The catch around it then reported
 * *"the sandbox did not answer a probe for a backend entrypoint"* — so
 * `if (!hasBackend) return { ok: true, issues: [] }`, the no-op the function's
 * own comment promises for frontend-only apps, was **unreachable**.
 *
 * Measured 2026-12-06 on a live build: a weather app that correctly has no
 * backend (Open-Meteo supports CORS, so the browser calls it directly) showed
 * the user *"The backend start-up check could not run, so the backend is
 * unverified"*. The sandbox had answered perfectly well. The answer was "no".
 *
 * So the command must never rely on its exit code to carry an answer, and the
 * reading of it must tell "no backend" apart from "no answer". Both live here,
 * pure and tested, because `e2b-service.ts` cannot be imported outside the
 * server process (CLAUDE.md bite #9).
 */

/** What the probe found. `unknown` means the sandbox did not answer. */
export type BackendProbeResult = "has-backend" | "no-backend" | "unknown";

const HAS = "LAMPCODE_HAS_BACKEND";
const NONE = "LAMPCODE_NO_BACKEND";

/**
 * The probe, run from the project directory.
 *
 * `if/then/else` rather than `&&`, so the command exits 0 whatever the answer
 * is and the answer travels in stdout where it can be read. Distinctive tokens
 * rather than `y`/`n`, so a stray character in a noisy shell cannot be mistaken
 * for a verdict.
 *
 * A separate backend means a process of our own on :3001 — Hono or FastAPI.
 * Next.js Route Handlers are served by the Next dev server itself, so a Next.js
 * app with `app/api/**` correctly answers "no backend": there is no second
 * process whose start-up could have failed.
 */
export const BACKEND_PROBE_COMMAND =
  `if [ -f src/server/index.ts ] || [ -f src/server/main.py ]; ` +
  `then echo ${HAS}; else echo ${NONE}; fi`;

/**
 * Read the probe's stdout.
 *
 * Checked in this order deliberately: a sandbox that echoes both tokens is
 * malfunctioning, and claiming "no backend" for it would silently skip the
 * check. "has-backend" costs one wasted HTTP probe and reports honestly.
 */
export function readBackendProbe(stdout: string | null | undefined): BackendProbeResult {
  const out = stdout ?? "";
  if (out.includes(HAS)) return "has-backend";
  if (out.includes(NONE)) return "no-backend";
  return "unknown";
}
