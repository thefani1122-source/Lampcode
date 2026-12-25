/**
 * The HTTP app, assembled once and used by two callers.
 *
 * `src/server/index.ts` is production: it builds this app with the configured
 * origins and listens on PORT. `src/cli/serve.ts` is the desktop window's
 * engine: it builds the SAME app on this machine, behind a loopback-only guard
 * and a per-launch token, so the window runs the web product's own UI against
 * the web product's own routes. Until 2026-12-25 the window had a UI and a wire
 * protocol of its own, and every feature had to be written twice — the question
 * card was right in the browser and broken in the window.
 *
 * Nothing here listens and nothing here reads the environment for its shape:
 * what differs between the two callers is passed in, so there is one list of
 * routes and one order of middleware.
 */
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { logger as honoLogger } from "hono/logger";
import { logger } from "./logger.js";
import { errorHandler } from "./middleware/error-handler.js";
import { rateLimitMiddleware } from "./middleware/rate-limit.js";
import { authRouter } from "./routes/auth.js";
import { usersRouter } from "./routes/users.js";
import { projectsRouter } from "./routes/projects.js";
import { buildRouter } from "./routes/build.js";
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

/** Route groups a caller may leave out. Production mounts every one. */
export type OptionalRouteGroup = "webhooks" | "admin" | "billing";

export interface AppOptions {
  /** Origins allowed to call with credentials. */
  readonly origins: readonly string[];
  /** What `/health` reports as the running commit. */
  readonly commit: string;
  readonly startedAt: number;
  /** Runs before every other middleware — the local engine's loopback guard. */
  readonly guard?: MiddlewareHandler;
  /** Groups NOT mounted. A webhook from a payment provider or an admin
   *  console has no business on a person's own machine. */
  readonly omit?: ReadonlySet<OptionalRouteGroup>;
}

export function createApp(opts: AppOptions): Hono {
  const app = new Hono();
  const omit = opts.omit ?? new Set<OptionalRouteGroup>();
  const origins = opts.origins;

  if (opts.guard) app.use("*", opts.guard);


  // CORS — allow all configured origins with credentials
  app.use(
    "*",
    cors({
      origin: (origin) => (origins.includes(origin) ? origin : null),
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
      commit: opts.commit,
      pid: process.pid,
      uptimeSeconds: Math.round((Date.now() - opts.startedAt) / 1000),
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
  if (!omit.has("billing")) app.route("/api/users/me/billing", billingRouter);
  app.route("/api/context", contextRouter);
  if (!omit.has("webhooks")) app.route("/api/webhooks", webhooksRouter);
  app.route("/api/integrations", mcpOAuthCallbackRouter);
  app.route("/api/integrations", integrationsRouter);
  if (!omit.has("admin")) app.route("/api/admin", adminRouter);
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
  return app;
}
