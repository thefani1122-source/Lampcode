/**
 * `lampcode serve` — the web product's own server, on this machine.
 *
 * The desktop window used to have a UI and a wire protocol of its own
 * (`desktop/renderer.js`, `lampcode host`), so every feature was written twice
 * and drifted: the question card was right in the browser and broken in the
 * window (2026-12-25). This is the other way round. The window loads the web
 * product's React app, and the app talks to the SAME Hono routes and the SAME
 * Socket.IO server the web runs — `createApp` and `createWebSocketServer`,
 * unchanged. What differs is only what sits underneath, through the seams the
 * terminal already uses:
 *
 *   database      an embedded Postgres in `<project>/.lampcode/db`, holding the
 *                 web's schema (local-database.ts)
 *   who you are   a token minted for this launch, not a Supabase session
 *   a turn        `runLocalAgent` in this folder, not the app generator
 *   money         recorded, never charged — the person pays their own model
 *
 * Safety, because a server on a person's machine is reachable by every other
 * program on it and by any web page that can make it a request:
 *
 * - It listens on 127.0.0.1 only, never on a public interface.
 * - Every route and the socket require the launch token, which is printed once,
 *   to the parent that started this process, and never stored.
 * - A request whose Host is not this loopback address is refused (421): a web
 *   page that rebinds its own name to 127.0.0.1 is talking to "evil.example",
 *   not to us, and has no token either.
 * - The payment webhooks, the admin console and billing are not mounted.
 *
 * Things only a machine has — undo, memory, the folder's own MCP servers — are
 * routes under `/api/local`, calling the same functions `/undo`, `/memory` and
 * `lampcode mcp` call, so a terminal and a window cannot say different things
 * about one folder.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { basename } from "node:path";
import type { MiddlewareHandler } from "hono";
import type { BuildReporter } from "../websocket/build-reporter.js";

export interface ServeIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export interface ServeContext {
  readonly io: ServeIo;
  readonly projectDir: string;
  readonly storeDir: string;
  readonly driverName: "e2b" | "local";
  readonly config: import("./config.js").LoadedConfig;
  /** 0 picks a free port; the chosen one is printed in the ready line. */
  readonly port: number;
  /** The built web UI to serve at "/", when the window wants it from here. */
  readonly uiDir: string | null;
}

export interface ServeDeps {
  readonly readyToBuild: (ctx: ServeContext) => Promise<number | null>;
  readonly installPieces: (
    ctx: ServeContext,
    reporter: BuildReporter | null,
    opts: { readonly store: "database" },
  ) => Promise<{ readonly restore: () => Promise<void> }>;
  /** Resolves when the server should stop. Defaults to SIGTERM, SIGINT or the
   *  parent closing stdin. */
  readonly untilStopped?: () => Promise<string>;
}

/** The one line a parent reads to learn where the engine is. */
export interface ReadyLine {
  readonly lampcode: "serve";
  readonly version: 1;
  readonly url: string;
  readonly token: string;
  readonly projectId: string;
  readonly projectDir: string;
}

/** Constant-time, and false for any length mismatch. */
export function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Refuses a request not addressed to this loopback port. */
export function loopbackGuard(port: () => number): MiddlewareHandler {
  return async (c, next) => {
    const host = (c.req.header("host") ?? "").toLowerCase();
    const p = port();
    if (host !== `127.0.0.1:${p}` && host !== `localhost:${p}`) {
      return c.json({ error: { message: "This engine only answers on its own loopback address.", code: "MISDIRECTED" } }, 421);
    }
    await next();
  };
}

function waitForStop(): Promise<string> {
  return new Promise((resolve) => {
    process.once("SIGTERM", () => resolve("SIGTERM"));
    process.once("SIGINT", () => resolve("SIGINT"));
    // The window starts this with a pipe on stdin and closes it when the
    // window goes; an engine that outlived its window would keep the folder's
    // database locked against the next one.
    if (!process.stdin.isTTY) {
      process.stdin.resume();
      process.stdin.once("end", () => resolve("parent closed stdin"));
    }
  });
}

export async function serve(ctx: ServeContext, deps: ServeDeps): Promise<number> {
  const { io } = ctx;
  if (ctx.driverName !== "local") {
    io.err("`lampcode serve` works in this folder (--driver local). The e2b driver is the web's; use the website for it.");
    return 2;
  }
  const notReady = await deps.readyToBuild(ctx);
  if (notReady !== null) return notReady;

  const { localIdentity } = await import("./identity.js");
  const { openLocalDatabase, localDatabaseDir, LocalDatabaseBusyError } = await import("./local-database.js");
  let local;
  try {
    local = await openLocalDatabase(localDatabaseDir(ctx.projectDir));
  } catch (err) {
    if (err instanceof LocalDatabaseBusyError) {
      io.err(err.message);
      return 1;
    }
    throw err;
  }
  if (local.setAside !== null) {
    io.err(
      `! This folder's earlier records were written by another version of Lampcode, so they were moved to ` +
        `${local.setAside} and a new record was started. Your files were not touched.`,
    );
  }

  const restores: Array<() => void | Promise<void>> = [];
  try {
    const { setDatabase, db } = await import("../db/client.js");
    restores.push(setDatabase(local.db));

    const pieces = await deps.installPieces(ctx, null, { store: "database" });
    restores.push(() => pieces.restore());

    const { setUsageLedger, localDatabaseLedger } = await import("../agents/usage-ledger.js");
    restores.push(setUsageLedger(localDatabaseLedger));

    const { setRouteTurnRunner } = await import("../build/turn-runner.js");
    const { runLocalAgent } = await import("../build/run-local-agent.js");
    restores.push(setRouteTurnRunner(runLocalAgent));

    const identity = localIdentity(ctx.projectDir);
    const token = randomBytes(32).toString("base64url");
    const now = new Date().toISOString();
    const { setTokenVerifier } = await import("../auth/token-verifier.js");
    restores.push(
      setTokenVerifier(async (given) =>
        tokenMatches(given, token)
          ? {
              id: identity.userId,
              email: `${identity.userId}@this-machine.lampcode.invalid`,
              user_metadata: { name: "You (this machine)" },
              email_confirmed_at: now,
              created_at: now,
            }
          : null,
      ),
    );

    await ensureProject(db, identity, ctx.projectDir);

    const { createApp } = await import("../server/app.js");
    const { localRouter } = await import("./serve-local-routes.js");
    let port = 0;
    // Filled once the port is known; the CORS middleware reads it per request.
    const origins: string[] = [];
    const app = createApp({
      origins,
      commit: "local",
      startedAt: Date.now(),
      guard: loopbackGuard(() => port),
      omit: new Set(["webhooks", "admin", "billing"]),
    });
    app.route("/api/local", localRouter(ctx.projectDir, identity.projectId));
    if (ctx.uiDir !== null) mountUi(app, ctx.uiDir);

    const { serve: listen } = await import("@hono/node-server");
    const httpServer = await new Promise<import("@hono/node-server").ServerType>((resolve, reject) => {
      const s = listen({ fetch: app.fetch, port: ctx.port, hostname: "127.0.0.1" }, (info) => {
        port = info.port;
        resolve(s);
      });
      s.once("error", reject);
    });
    restores.push(() => new Promise<void>((r) => httpServer.close(() => r())));
    origins.push(`http://127.0.0.1:${port}`, `http://localhost:${port}`);

    const { setEventBuffer, memoryEventBuffer } = await import("../websocket/event-buffer.js");
    restores.push(setEventBuffer(memoryEventBuffer()));
    const { createWebSocketServer } = await import("../websocket/server.js");
    createWebSocketServer(httpServer, { origins, redisAdapter: false });

    const ready: ReadyLine = {
      lampcode: "serve",
      version: 1,
      url: `http://127.0.0.1:${port}`,
      token,
      projectId: identity.projectId,
      projectDir: ctx.projectDir,
    };
    io.out(JSON.stringify(ready));

    const why = await (deps.untilStopped ?? waitForStop)();
    io.err(`Stopping (${why}).`);
    return 0;
  } finally {
    for (const restore of restores.reverse()) {
      try {
        await restore();
      } catch {
        /* keep restoring the rest */
      }
    }
    await local.close();
  }
}

/**
 * The folder IS the project: one row, made on first start, found on every
 * later one. A build left `building` by a process that died is reset, or the
 * route would refuse every build in this folder with 409 for ever.
 */
async function ensureProject(
  db: typeof import("../db/client.js").db,
  identity: { readonly userId: string; readonly projectId: string },
  projectDir: string,
): Promise<void> {
  const { user, projects, buildSessions } = await import("../db/schema.js");
  const { and, eq } = await import("drizzle-orm");
  await db
    .insert(user)
    .values({
      id: identity.userId,
      email: `${identity.userId}@this-machine.lampcode.invalid`,
      name: "You (this machine)",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
  await db
    .insert(projects)
    .values({
      id: identity.projectId,
      userId: identity.userId,
      name: basename(projectDir) || projectDir,
      slug: identity.projectId,
      mode: "fast",
      description: projectDir,
    })
    .onConflictDoNothing();
  await db.update(projects).set({ status: "idle" }).where(eq(projects.id, identity.projectId));
  await db
    .update(buildSessions)
    .set({ status: "failed", failedAt: new Date(), failureReason: "Lampcode stopped while this turn was running." })
    .where(and(eq(buildSessions.projectId, identity.projectId), eq(buildSessions.status, "running")));
}

/** Serves the built web UI, with the SPA's own routes falling back to index.html. */
function mountUi(app: import("hono").Hono, uiDir: string): void {
  void import("@hono/node-server/serve-static").then(({ serveStatic }) => {
    app.use("/*", serveStatic({ root: uiDir }));
    app.get("*", serveStatic({ root: uiDir, path: "index.html" }));
  });
}
