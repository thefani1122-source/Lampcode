// ── Node.js 18 crypto polyfill ────────────────────────────────────────────────
// Node 18 does not expose `crypto` as a global by default. Polyfill it before
// any other import so Hono, Supabase, and internal callers all see it.
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) {
  (globalThis as unknown as { crypto: Crypto }).crypto =
    webcrypto as unknown as Crypto;
}

import { Hono } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { logger as honoLogger } from "hono/logger";
import { serve } from "@hono/node-server";
import { config, ALLOWED_ORIGINS } from "./config.js";
import { logger } from "./logger.js";
import { errorHandler } from "./middleware/error-handler.js";
import { rateLimitMiddleware } from "./middleware/rate-limit.js";
import { authRouter } from "./routes/auth.js";
import { usersRouter } from "./routes/users.js";
import { projectsRouter } from "./routes/projects.js";
import { buildRouter, failRunningBuildsOnShutdown } from "./routes/build.js";
import { brainRouter } from "./routes/brain.js";
import { ingestRouter } from "./routes/ingest.js";
import { settingsRouter, userSettingsRouter } from "./routes/settings.js";
import { deployRouter } from "./routes/deploy.js";
import { envRouter } from "./routes/env.js";
import { billingRouter } from "./routes/billing.js";
import { contextRouter } from "./routes/context.js";
import { webhooksRouter } from "./routes/webhooks.js";
import { integrationsRouter, mcpOAuthCallbackRouter } from "./routes/integrations.js";
import { adminRouter } from "./routes/admin.js";
import { inventoryRouter } from "./routes/inventory.js";
import { skillsRouter } from "./routes/skills.js";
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

const app = new Hono();

// CORS — allow all configured origins with credentials
app.use(
  "*",
  cors({
    origin: (origin) => (ALLOWED_ORIGINS.includes(origin) ? origin : null),
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-Request-ID"],
    credentials: true,
  }),
);

// Security headers
app.use("*", secureHeaders({
  xContentTypeOptions: "nosniff",
  xFrameOptions: "DENY",
  xXssProtection: "1; mode=block",
  referrerPolicy: "strict-origin-when-cross-origin",
}));

// Request logging
app.use("*", honoLogger((message, ...rest) => logger.info({ msg: message }, ...rest)));

// Rate limiting
app.use("*", rateLimitMiddleware);

// Health check (public). The commit/pid/uptime fields exist so a stale-binary
// deploy (old process still holding the port) is provable from one curl instead
// of a log archaeology session.
app.get("/health", (c) =>
  c.json({
    status: "ok",
    commit: GIT_COMMIT,
    pid: process.pid,
    uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    node: process.version,
    timestamp: new Date().toISOString(),
  }),
);

// API routes
// authRouter handles custom routes (register/login/logout/me/refresh) and
// has a catch-all at the bottom that forwards everything else to auth.handler.
app.route("/api/auth", authRouter);
app.route("/api/users", usersRouter);
app.route("/api/projects", projectsRouter);
app.route("/api/build", buildRouter);
app.route("/api/projects/:id/brain", brainRouter);
app.route("/api/projects/:id/ingest", ingestRouter);
app.route("/api/projects/:id/settings", settingsRouter);
app.route("/api/projects/:id/deploy", deployRouter);
app.route("/api/projects/:id/env", envRouter);
app.route("/api/users/me/settings", userSettingsRouter);
app.route("/api/users/me/billing", billingRouter);
app.route("/api/context", contextRouter);
app.route("/api/webhooks", webhooksRouter);
app.route("/api/integrations", mcpOAuthCallbackRouter);
app.route("/api/integrations", integrationsRouter);
app.route("/api/admin", adminRouter);
app.route("/api/skills", skillsRouter);
app.route("/api/inventory", inventoryRouter);

// 404 handler
app.notFound((c) =>
  c.json(
    { error: { message: "Route not found", code: "NOT_FOUND" } },
    404,
  ),
);

// Global error handler
app.onError(errorHandler);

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

