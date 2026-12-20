import { Redis, type RedisOptions } from "ioredis";
import { surface } from "./surface.js";

// Base options applied to every ioredis connection in the app.
// family: 0 — let the OS pick IPv4 or IPv6. Required for Railway's private
// networking where *.railway.internal resolves to an IPv6 address only.
const BASE_OPTIONS: RedisOptions = {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  lazyConnect: true,
  family: 0,
  // Do NOT queue commands issued while the connection is down. ioredis's
  // offline queue is unbounded, and maxRetriesPerRequest: null means a queued
  // command is never flushed with an error — so while Redis is unreachable
  // every command accumulates forever and none of the .catch() handlers at the
  // call sites ever run. Measured against a dead endpoint: 200 buffered build
  // events left 800 commands resident and produced zero rejections, which is
  // why a Redis outage lasting ~2 months logged nothing but reconnects.
  //
  // The cost is that the first command after process start is rejected with
  // "Stream isn't writeable", because the socket has not finished opening yet
  // (verified — eager connect does not avoid it either). Every call site in
  // this app already degrades on a Redis failure rather than propagating it
  // (rate-limit fails open, e2b-service cold-starts, the event buffer warns),
  // so one rejected command per client per boot is absorbed where it lands.
  enableOfflineQueue: false,
  // Retry up to 20 times with exponential back-off, cap at 30 s.
  retryStrategy: (times: number) => Math.min(times * 500, 30_000),
};

// A dead Redis reconnects on the retryStrategy's 30 s ceiling forever. Logging
// every attempt buries real diagnostics under ~5,800 lines a day, which is
// exactly how the outage above stayed invisible. Report a connection going bad
// once, then stay quiet until it recovers or a minute has passed.
const ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * Under `npm test`, a Redis client must not keep the process alive.
 *
 * `retryStrategy` above never returns null, so a client that cannot reach
 * Redis reconnects on a 30 s timer FOR EVER — which is correct for a server
 * and fatal for a test runner. The suites in `npm test` are `&&`-joined, so
 * one file that never exits hangs the whole run **after printing a clean
 * pass**: green and never finishing, which is worse than a red.
 *
 * Measured 2026-12-08: `prompt-composition.test.ts` printed
 * "All prompt-composition tests passed" and then sat at 0.1% CPU for five
 * minutes until it was killed. It imports `prompt-builder` → `server/logger`
 * → this module, and that is the whole chain. A script whose entire body is
 * `createRedis()` reproduces it exactly: exit code 124 at a 20 s timeout.
 *
 * CLAUDE.md asks every such test to end with an explicit `process.exit`.
 * Fifty-eight suites import `../src/` and do not, and each new one is another
 * chance to forget. So the hazard is removed where it is CREATED instead:
 * under a test, nothing reconnects and nothing is connected eagerly, so no
 * socket and no timer exist to hold the loop open. An explicit exit stays
 * correct and stays necessary for anything else that holds the loop (an open
 * database handle, a server, a watcher) — this only takes Redis off that list.
 *
 * Detected from `process.argv[1]`, which under `tsx scripts/x.test.ts` is that
 * file's path — verified, not assumed. NOT from NODE_ENV, which `npm test`
 * does not set here (also verified), and not from a flag someone has to
 * remember to pass.
 */
const UNDER_TEST = /\.test\.(?:ts|tsx|js|mjs)$/.test(process.argv[1] ?? "");

/**
 * Create a single ioredis connection.
 *
 * Never throws — if REDIS_URL is absent the client targets localhost so the
 * process starts normally; Redis-dependent features will log errors and retry
 * in the background until the var is set and the service redeploys.
 */
export function createRedis(overrides: Partial<RedisOptions> = {}): Redis {
  // Accept REDIS_URL or REDIS_PUBLIC_URL — some hosts inject the second name.
  const url = process.env["REDIS_URL"] ?? process.env["REDIS_PUBLIC_URL"];

  // A terminal with no Redis configured runs WITHOUT Redis — it does not go
  // looking for one. The fallback below is `localhost:6379`, which on a
  // developer's machine may be their own Redis, and a build would write its
  // keys into it. A client that is closed before it ever connects rejects
  // every command at once ("Connection is closed.") and opens no socket —
  // measured: zero connections — and every caller already degrades on a Redis
  // failure, which is the documented contract of this module.
  if (!url && surface() === "cli") {
    const closed = new Redis("redis://127.0.0.1:6379", {
      ...BASE_OPTIONS,
      ...overrides,
      lazyConnect: true,
      retryStrategy: () => null,
    });
    closed.on("error", () => undefined);
    closed.disconnect();
    return closed;
  }

  if (!url) {
    console.warn(
      "[redis] Neither REDIS_URL nor REDIS_PUBLIC_URL is set — " +
        "Redis-dependent features (BullMQ, interview sessions) will be unavailable " +
        "until one of them is set in the host's environment settings.",
    );
  }

  const effective = url ?? "redis://localhost:6379";
  // The test clamp goes LAST, after `overrides`, so a caller cannot reinstate
  // an endless retry strategy and hang the run by accident. `null` from
  // retryStrategy is ioredis's "stop reconnecting".
  const client = new Redis(effective, {
    ...BASE_OPTIONS,
    ...overrides,
    ...(UNDER_TEST ? { retryStrategy: () => null } : {}),
  });

  const masked = effective.replace(/:\/\/[^@]+@/, "://***@");

  // Outage state, so the log describes a condition rather than each retry.
  let downSince: number | null = null;
  let suppressed = 0;
  let lastReported = 0;

  client.on("connect", () => {
    if (downSince === null) {
      console.log(`[redis] connected → ${masked}`);
      return;
    }
    const seconds = Math.round((Date.now() - downSince) / 1000);
    console.log(
      `[redis] reconnected → ${masked} after ${seconds}s down` +
        (suppressed > 0 ? ` (${suppressed} errors suppressed)` : ""),
    );
    downSince = null;
    suppressed = 0;
    lastReported = 0;
  });

  // Log errors but do NOT re-throw — ioredis will retry automatically.
  client.on("error", (err: Error) => {
    const now = Date.now();
    if (downSince === null) {
      // First failure of this outage — always say so, and say it loudly,
      // because from here on the app is running without Redis.
      downSince = now;
      lastReported = now;
      console.error(
        `[redis] UNREACHABLE (${masked}): ${err.message} — ` +
          "rate limiting is now fail-open, sandbox IDs will not persist across " +
          "restarts, and build events are not being buffered for replay.",
      );
      return;
    }
    suppressed++;
    if (now - lastReported < ERROR_LOG_INTERVAL_MS) return;
    const minutes = Math.round((now - downSince) / 60_000);
    console.error(
      `[redis] still unreachable after ${minutes}m — ` +
        `${suppressed} errors since last report (latest: ${err.message})`,
    );
    lastReported = now;
    suppressed = 0;
  });

  // Open the socket now instead of on the first command. lazyConnect defers the
  // handshake until something is sent, and with the offline queue disabled that
  // first command loses the race and is rejected — Railway's healthcheck hits
  // /health within milliseconds of "Server listening", so every deploy logged
  // "[rate-limit] Redis unavailable — failing open" about a Redis that was
  // perfectly healthy. Connecting here gives the socket the whole startup to
  // open; measured, it removes the rejection even with only 50 ms of boot left.
  // Errors are reported by the handler above, so this catch stays empty.
  // Not under a test: connecting eagerly there would open the very socket this
  // module is trying not to leave behind, and no suite needs a live Redis
  // (`npm test` costs nothing and needs no credentials).
  if (!UNDER_TEST && client.status === "wait") void client.connect().catch(() => {});

  return client;
}
