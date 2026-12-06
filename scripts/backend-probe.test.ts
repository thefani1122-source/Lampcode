/**
 * Does the project have a separate backend to verify?
 *
 * THE BUG THIS COVERS, measured live on 2026-12-06. A user's weather app
 * worked — city in, weather out — and the chat still warned:
 *
 *   "The backend start-up check could not run, so the backend is unverified.
 *    the sandbox did not answer a probe for a backend entrypoint"
 *
 * The app has no backend, correctly: Open-Meteo supports CORS, so the browser
 * calls it directly. The probe was
 *
 *   test -f src/server/index.ts -o -f src/server/main.py && echo y
 *
 * and the E2B SDK's own types say *"If the command exits with a non-zero exit
 * code, it throws a `CommandExitError`."* No backend → `test` exits 1 → `&&`
 * short-circuits → the command exits 1 → the SDK throws → the catch reports
 * "did not answer". So `if (!hasBackend) return { ok: true, issues: [] }` —
 * the no-op the function's own comment promised — could never be reached, and
 * EVERY frontend-only app was told its backend was unverified.
 *
 * These cases RUN the command in a real shell, because the defect was in the
 * command's exit code, not in how its output was read. Asserting on the string
 * would have passed the broken version.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKEND_PROBE_COMMAND,
  readBackendProbe,
  type BackendProbeResult,
} from "../src/preview/backend-probe.js";

let failed = 0;
function ok(name: string, cond: boolean, why = ""): void {
  if (cond) { console.log(`✔ ${name}`); return; }
  failed += 1;
  console.log(`✘ ${name}`);
  if (why) console.log(`    ${why}`);
}

/** Run the probe for real, the way the sandbox runs it. */
function runProbe(entrypoints: string[]): { code: number; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "backend-probe-"));
  try {
    for (const rel of entrypoints) {
      mkdirSync(join(dir, rel.split("/").slice(0, -1).join("/")), { recursive: true });
      writeFileSync(join(dir, rel), "// entrypoint\n");
    }
    const r = spawnSync("sh", ["-c", BACKEND_PROBE_COMMAND], { cwd: dir, encoding: "utf8" });
    return { code: r.status ?? -1, stdout: r.stdout ?? "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const verdict = (entrypoints: string[]): BackendProbeResult =>
  readBackendProbe(runProbe(entrypoints).stdout);

// §1 — the exit code. This is the whole bug.
{
  const none = runProbe([]);
  ok("a project with NO backend exits 0",
     none.code === 0,
     `exited ${none.code}; a non-zero exit makes the E2B SDK throw, and the throw is read as "the sandbox did not answer"`);

  const hono = runProbe(["src/server/index.ts"]);
  ok("a project WITH a backend exits 0 too",
     hono.code === 0,
     `exited ${hono.code}`);

  ok("the answer travels in stdout, not in the exit code",
     none.stdout.trim().length > 0 && hono.stdout.trim().length > 0 &&
     none.stdout.trim() !== hono.stdout.trim(),
     "both exits are 0, so stdout is the only thing that can tell the two apart");
}

// §2 — what each shape of project answers.
{
  ok("a Hono backend is found", verdict(["src/server/index.ts"]) === "has-backend");
  ok("a FastAPI backend is found", verdict(["src/server/main.py"]) === "has-backend");
  ok("either entrypoint is enough",
     verdict(["src/server/index.ts", "src/server/main.py"]) === "has-backend");

  ok("a frontend-only app answers NO BACKEND, and that is an answer",
     verdict([]) === "no-backend",
     "the weather app: this is the case that was reported to the user as unverified");

  ok("a Next.js app with Route Handlers has no SEPARATE backend",
     verdict(["app/api/weather/route.ts", "app/page.tsx"]) === "no-backend",
     "the Next dev server serves its own route handlers — there is no second process whose start-up could have failed");

  ok("a frontend file that merely lives near the name is not a backend",
     verdict(["src/server-status.ts", "src/serverless.ts"]) === "no-backend");
}

// §3 — reading the output.
{
  ok("nothing read is not silently a pass", readBackendProbe("") === "unknown");
  ok("null is not silently a pass", readBackendProbe(null) === "unknown");
  ok("noise around the token is still read",
     readBackendProbe("npm notice\nLAMPCODE_NO_BACKEND\n") === "no-backend");
  ok("a sandbox that answers BOTH is treated as having a backend",
     readBackendProbe("LAMPCODE_NO_BACKEND\nLAMPCODE_HAS_BACKEND") === "has-backend",
     "claiming no-backend for a malfunctioning sandbox would skip the check silently; this way it reports honestly");
  ok("an unrelated word is not a verdict",
     readBackendProbe("backend") === "unknown" && readBackendProbe("y") === "unknown",
     "the old probe's answer was the single letter y");
}

console.log(failed === 0 ? "\nAll backend probe cases passed." : `\n${failed} case(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
