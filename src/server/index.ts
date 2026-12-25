// ── Node.js 18 crypto polyfill ────────────────────────────────────────────────
// Node 18 does not expose `crypto` as a global by default. Polyfill it before
// any other import so Hono, Supabase, and internal callers all see it.
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) {
  (globalThis as unknown as { crypto: Crypto }).crypto =
    webcrypto as unknown as Crypto;
}

import { serve } from "@hono/node-server";
import { config, ALLOWED_ORIGINS } from "./config.js";
import { logger } from "./logger.js";
import { failRunningBuildsOnShutdown } from "./routes/build.js";
import { createApp } from "./app.js";
import { createWebSocketServer } from "../websocket/server.js";
import { setBuildStore } from "./build-store.js";
import { postgresBuildStore } from "./build-store-postgres.js";
import { killAllSandboxes } from "../preview/e2b-service.js";
import { execFileSync } from "node:child_process";

// ── Version stamp ─────────────────────────────────────────────────────────────
// /health reports the commit this running process was started from. EC2 deploys
// kept succeeding while an orphaned process on :3000 kept serving an old binary,
// so "did the fix reach production?" was unanswerable without guessing. Reading
// the commit at startup turns that into a one-line check:
// `curl -s localhost:3000/health` must show the same short SHA as
// `git rev-parse --short HEAD`.
//
// Two ways to learn it, in order. GIT_COMMIT comes first because a container
// image has no .git directory — the Dockerfile takes it as a build argument,
// and several hosts expose their own commit variable that can be mapped onto
// it. The git call is the fallback for running straight from a checkout
// (`npm run dev`, or a VM where the process cwd IS the repo).
const STARTED_AT = Date.now();
const GIT_COMMIT = (() => {
  const fromEnv = process.env["GIT_COMMIT"]?.trim();
  if (fromEnv) return fromEnv.slice(0, 7);
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "ignore"],
    }).toString().trim() || "unknown";
  } catch {
    return "unknown";
  }
})();

// ── Startup diagnostics ───────────────────────────────────────────────────────
// Log enough detail to diagnose connection issues without exposing credentials.
const _dbUrl = process.env["DATABASE_URL"];
const _dbEndpoint = (() => {
  try {
    const p = new URL(_dbUrl ?? "");
    return `${p.hostname}:${p.port || "5432"}`;
  } catch { return _dbUrl ? "SET (unparseable)" : "MISSING"; }
})();
console.log("ENV CHECK:", {
  DATABASE_URL: _dbEndpoint,
  SUPABASE_URL: process.env["SUPABASE_URL"] ? "SET" : "MISSING",
  SUPABASE_SERVICE_KEY: process.env["SUPABASE_SERVICE_KEY"] ? "SET" : "MISSING",
  REDIS_URL: (process.env["REDIS_URL"] ?? process.env["REDIS_PUBLIC_URL"])
    ?.replace(/:\/\/[^@]+@/, "://***@") ?? "MISSING",
  FRONTEND_ORIGIN: process.env["FRONTEND_ORIGIN"] ?? process.env["FRONTEND_URL"] ?? "default",
});

// ── Where a build's record goes ───────────────────────────────────────────────
// Registered BEFORE the app is built, let alone served: `buildStore()` throws
// when nothing is registered, so a request arriving between `serve()` and a
// registration placed further down would fail a build for a reason that has
// nothing to do with the build. The throw is deliberate (a build with nowhere
// to record its outcome has lost the receipt), which is exactly why the
// registration must not sit in a race with the listener.
//
// `scripts/build-store.test.ts` fails if this moves below `const app`.
setBuildStore(postgresBuildStore);

const app = createApp({ origins: ALLOWED_ORIGINS, commit: GIT_COMMIT, startedAt: STARTED_AT });

// Start server
const httpServer = serve(
  { fetch: app.fetch, port: config.PORT },
  (info) => logger.info({ port: info.port }, "Server listening"),
);

// Attach WebSocket server to the same HTTP server
createWebSocketServer(httpServer);

// ── Graceful shutdown ─────────────────────────────────────────────────────────
// Kill any live E2B preview sandboxes so redeploys/restarts don't leak running
// VMs — without this they only die via E2B's own 30-minute idle timeout.
// Also close out any build still in flight: a redeploy landing mid-build used
// to leave the row `running` forever and the user watching a spinner that would
// never resolve, with nothing anywhere saying what happened.
process.on("SIGTERM", () => {
  logger.info("SIGTERM received — shutting down");
  void Promise.allSettled([failRunningBuildsOnShutdown(), killAllSandboxes()]).finally(() => {
    httpServer.close(() => process.exit(0));
  });
});

export { app };

