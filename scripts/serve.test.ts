/**
 * `lampcode serve` and the seams it stands on (2026-12-25).
 *
 * The desktop window runs the web product's own UI against the web product's
 * own routes, served on this machine. Two things have to be true at once and
 * this suite holds both:
 *
 *   - on this machine: one folder's database, one engine at a time, a token
 *     nobody else has, a Host check, no waitlist and no credits;
 *   - on the web: NOTHING changes — the default of every seam is the web's
 *     own behaviour, and only `src/cli/` installs another.
 *
 * `npm run e2e:serve` drives the whole engine with the mock model; this suite
 * is the free, fast half that runs on every push.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

let failures = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}
const read = (p: string) => readFileSync(p, "utf8");

async function main(): Promise<void> {
  const { tokenMatches, loopbackGuard } = await import("../src/cli/serve.js");

  // ── 1. the token ───────────────────────────────────────────────────────────
  ok("the launch token matches itself", tokenMatches("a".repeat(43), "a".repeat(43)));
  ok("a different token of the same length does not", !tokenMatches("b".repeat(43), "a".repeat(43)));
  ok("a prefix of the token does not", !tokenMatches("a".repeat(42), "a".repeat(43)));
  ok("an empty token does not", !tokenMatches("", "a".repeat(43)));
  {
    const src = stripComments(read("src/cli/serve.ts"));
    ok("the token is compared in constant time", /timingSafeEqual\(/.test(src));
    ok("the token is 32 random bytes, minted per launch", /randomBytes\(32\)/.test(src));
    ok("it listens on 127.0.0.1 only", /hostname:\s*"127\.0\.0\.1"/.test(src) && !/hostname:\s*"0\.0\.0\.0"/.test(src));
    ok("the payment webhooks, the admin console and billing are not mounted",
      /omit:\s*new Set\(\[\s*"webhooks",\s*"admin",\s*"billing"\s*\]\)/.test(src));
    ok("the socket runs without the Redis adapter", /redisAdapter:\s*false/.test(src));
    ok("it serves the web's own app, not a second one", /createApp\(/.test(src) && /createWebSocketServer\(/.test(src));
  }

  // ── 2. the Host check (DNS rebinding) ─────────────────────────────────────
  {
    const app = new Hono();
    app.use("*", loopbackGuard(() => 4321));
    app.get("/x", (c) => c.text("hi"));
    const at = async (host: string): Promise<number> => (await app.request("http://whatever/x", { headers: { host } })).status;
    ok("127.0.0.1:<port> is answered", (await at("127.0.0.1:4321")) === 200);
    ok("localhost:<port> is answered", (await at("localhost:4321")) === 200);
    ok("another name resolved to loopback is refused", (await at("evil.example:4321")) === 421);
    ok("the loopback name on another port is refused", (await at("127.0.0.1:9999")) === 421);
    ok("a missing Host is refused", (await app.request("http://whatever/x", { headers: { host: "" } })).status === 421);
  }

  // ── 3. the replay buffer ──────────────────────────────────────────────────
  {
    const { memoryEventBuffer } = await import("../src/websocket/event-buffer.js");
    let t = 1_000;
    const b = memoryEventBuffer({ maxPerRoom: 3, maxRooms: 2, now: () => t });
    await b.append("s1", "a", 60);
    await b.append("s1", "b", 60);
    ok("events come back oldest first", JSON.stringify(await b.read("s1")) === JSON.stringify(["a", "b"]));
    await b.append("s1", "c", 60);
    await b.append("s1", "d", 60);
    ok("a room keeps only its newest entries", JSON.stringify(await b.read("s1")) === JSON.stringify(["b", "c", "d"]));
    await b.append("s2", "x", 60);
    await b.append("s3", "y", 60);
    ok("the oldest room goes first when there are too many", (await b.read("s1")).length === 0 && (await b.read("s3")).length === 1);
    t += 61_000;
    ok("an expired room reads as empty", (await b.read("s3")).length === 0);
    await b.append("s3", "z", 60);
    ok("and starts fresh rather than reviving old events", JSON.stringify(await b.read("s3")) === JSON.stringify(["z"]));
    ok("an unknown room reads as empty", (await b.read("nope")).length === 0);
  }

  // ── 4. the folder's database ──────────────────────────────────────────────
  {
    const { openLocalDatabase, LocalDatabaseBusyError } = await import("../src/cli/local-database.js");
    const { LOCAL_SCHEMA_HASH } = await import("../src/db/local-schema.js");
    const root = mkdtempSync(join(tmpdir(), "lampcode-localdb-"));
    const dir = join(root, ".lampcode", "db");
    try {
      const a = await openLocalDatabase(dir);
      ok("a new folder's database is created", a.created && a.setAside === null);
      const { drizzle } = await import("drizzle-orm/pglite");
      void drizzle;
      const { sql } = await import("drizzle-orm");
      const db = a.db as { execute: (q: unknown) => Promise<{ rows: Array<Record<string, unknown>> }> };
      const tables = await db.execute(sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`);
      const names = new Set(tables.rows.map((r) => String(r["table_name"])));
      ok("it holds the web's own tables", ["user", "projects", "build_sessions", "build_messages", "agent_tasks"].every((n) => names.has(n)),
        [...names].sort().join(", "));
      ok("the lock file holds this process", read(`${dir}.lock`).trim() === String(process.pid));
      ok("the lock is readable only by its owner", (statSync(`${dir}.lock`).mode & 0o077) === 0);

      // A second engine on the same folder, from another process.
      const holderPid = process.pid;
      let busy: unknown = null;
      try {
        // Same process: the lock names us, which is stale-by-definition for a
        // NEW open, so simulate another live holder instead.
        writeFileSync(`${dir}.lock`, String(process.ppid));
        await openLocalDatabase(dir);
      } catch (err) {
        busy = err;
      }
      ok("a database another live process holds is refused, naming it",
        busy instanceof LocalDatabaseBusyError && (busy as Error).message.includes(String(process.ppid)), String(busy));
      writeFileSync(`${dir}.lock`, String(holderPid));
      await a.close();
      ok("closing releases the lock", !existsSync(`${dir}.lock`));

      writeFileSync(`${dir}.lock`, "999999999");
      const b = await openLocalDatabase(dir);
      ok("a lock left by a process that is gone is cleared", !b.created && b.setAside === null);
      await b.close();

      // A record written by another version of the schema.
      const { PGlite } = await import("@electric-sql/pglite");
      const pg = new PGlite(dir);
      await pg.query("UPDATE lampcode_local_meta SET value = 'an-older-schema' WHERE key = 'schema_hash'");
      await pg.close();
      const c = await openLocalDatabase(dir);
      ok("a database from another schema version is set aside, not read", c.created && c.setAside !== null && existsSync(c.setAside),
        String(c.setAside));
      const pg2 = c.db as typeof db;
      const meta = await pg2.execute(sql`SELECT value FROM lampcode_local_meta WHERE key = 'schema_hash'`);
      ok("and the new one carries this version's hash", meta.rows[0]?.["value"] === LOCAL_SCHEMA_HASH);
      await c.close();
      ok("nothing outside .lampcode was written", readdirSync(root).join(",") === ".lampcode");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // ── 5. the committed schema is the one drizzle-kit generates ──────────────
  {
    const gen = await import("./tools/gen-local-schema.mjs");
    let fresh = "";
    try {
      fresh = gen.renderModule(gen.exportSchemaSql());
    } catch (err) {
      fresh = `FAILED: ${(err as Error).message}`;
    }
    ok("src/db/local-schema.ts matches src/db/schema.ts (run `npm run db:local-schema`)",
      fresh === read("src/db/local-schema.ts"), fresh.startsWith("FAILED") ? fresh.slice(0, 300) : "the committed file is stale");
  }

  // ── 6. the web's defaults are unchanged ───────────────────────────────────
  {
    const { usageLedger, databaseLedger, unrecordedLedger, localDatabaseLedger } = await import("../src/agents/usage-ledger.js");
    ok("with nothing installed the ledger is the database one", usageLedger() === databaseLedger);
    ok("and it bills Lampcode, so the waitlist and the budget apply", databaseLedger.billsLampcode === true);
    ok("the terminal's and the window's ledgers do not", unrecordedLedger.billsLampcode === false && localDatabaseLedger.billsLampcode === false);
    ok("the window's ledger never deducts", (await localDatabaseLedger.deduct("u", 5, "build" as never)) === undefined &&
      !/deductUsage/.test(stripComments(read("src/agents/usage-ledger.ts")).split("localDatabaseLedger")[1] ?? ""));
    const { routeTurnRunner } = await import("../src/build/turn-runner.js");
    ok("with nothing installed the build route runs the app generator", routeTurnRunner() === null);

    const route = stripComments(read("src/server/routes/build.ts"));
    ok("the waitlist applies whenever the ledger bills Lampcode", /billsLampcode && config\.WAITLIST_MODE && !isAdmin\(authUser\.email\)/.test(route));
    ok("the budget check is still assertHasBudget", /if \(billsLampcode\) await assertHasBudget\(authUser\.id\)/.test(route));
    ok("the generator still runs when no runner is installed", /if \(installedRunner !== null\)/.test(route) && /runFastBuild\(sessionId, projectId, prompt, userId, refImgFlag/.test(route));

    const index = stripComments(read("src/server/index.ts"));
    ok("production builds the app with ALLOWED_ORIGINS and omits nothing",
      /createApp\(\{\s*origins:\s*ALLOWED_ORIGINS,\s*commit:\s*GIT_COMMIT,\s*startedAt:\s*STARTED_AT\s*\}\)/.test(index));
    ok("production's socket server is built with no options", /createWebSocketServer\(httpServer\)/.test(index));
    const app = stripComments(read("src/server/app.ts"));
    for (const [group, path] of [["billing", "/api/users/me/billing"], ["webhooks", "/api/webhooks"], ["admin", "/api/admin"]] as const) {
      ok(`${group} is mounted unless it is omitted`, app.includes(`if (!omit.has("${group}")) app.route("${path}"`));
    }
    // The mounts production had before the move (2026-12-25), in order. A
    // group dropped, added or reordered here changes what the web serves.
    const PRODUCTION_MOUNTS = [
      '"/api/auth", authRouter', '"/api/users", usersRouter', '"/api/projects", projectsRouter',
      '"/api/build", buildRouter', '"/api/projects/:id/brain", brainRouter', '"/api/projects/:id/ingest", ingestRouter',
      '"/api/projects/:id/settings", settingsRouter', '"/api/projects/:id/deploy", deployRouter', '"/api/projects/:id/env", envRouter',
      '"/api/users/me/settings", userSettingsRouter', '"/api/users/me/billing", billingRouter',
      '"/api/context", contextRouter', '"/api/webhooks", webhooksRouter',
      '"/api/integrations", mcpOAuthCallbackRouter', '"/api/integrations", integrationsRouter',
      '"/api/admin", adminRouter', '"/api/skills", skillsRouter', '"/api/inventory", inventoryRouter',
    ];
    const mounts = [...app.matchAll(/app\.route\(([^)]*)\)/g)].map((m) => m[1]!.trim());
    ok("the app mounts exactly production's route groups, in production's order",
      JSON.stringify(mounts) === JSON.stringify(PRODUCTION_MOUNTS), mounts.join(" | "));

    const verifier = stripComments(read("src/auth/token-verifier.ts"));
    ok("with nothing installed tokens are checked by Supabase", /installed \?\? supabaseVerifier/.test(verifier) && /getSupabaseAdmin\(\)\.auth\.getUser\(token\)/.test(verifier));
    for (const f of ["src/auth/middleware.ts", "src/websocket/middleware/auth.ts"]) {
      const s = stripComments(read(f));
      ok(`${f} asks the one verifier`, /verifyAccessToken\(token\)/.test(s) && !/auth\.getUser\(/.test(s));
    }
  }

  // ── 7. only the CLI installs the machine's pieces ─────────────────────────
  {
    const files = execFileSync("git", ["ls-files", "src"], { encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".ts"));
    const installers: Record<string, string> = {
      setTokenVerifier: "src/auth/token-verifier.ts",
      setDatabase: "src/db/client.ts",
      setRouteTurnRunner: "src/build/turn-runner.ts",
      setEventBuffer: "src/websocket/event-buffer.ts",
    };
    const extra = ["src/cli/serve.ts", "src/cli/serve-local-routes.ts", "src/cli/local-database.ts"];
    for (const [fn, home] of Object.entries(installers)) {
      const callers = [...files, ...extra.filter((f) => !files.includes(f))]
        .filter((f) => f !== home && existsSync(f))
        .filter((f) => new RegExp(`\\b${fn}\\(`).test(stripComments(read(f))));
      ok(`${fn} is called only from src/cli/`, callers.length > 0 && callers.every((f) => f.startsWith("src/cli/")), callers.join(", ") || "no caller at all");
    }
    ok("installing localDatabaseLedger is the CLI's alone",
      files.filter((f) => /setUsageLedger\(localDatabaseLedger\)/.test(read(f))).every((f) => f.startsWith("src/cli/")));
  }

  // ── 8. the local routes keep the terminal's rules ─────────────────────────
  {
    const src = stripComments(read("src/cli/serve-local-routes.ts"));
    ok("every /api/local route is behind requireAuth", /router\.use\("\*", requireAuth\)/.test(src));
    ok("undo requires force to be a boolean", /force:\s*z\.boolean\(\)/.test(src) && !/force:\s*z\.boolean\(\)\.optional\(\)/.test(src));
    ok("undo and forget refuse while a turn runs", (src.match(/if \(await busy\(\)\) return c\.json\(refusedWhileRunning, 409\)/g) ?? []).length === 2);
    ok("they call the terminal's own functions",
      /undoTurnWithMemory\(projectDir/.test(src) && /memoryLines\(projectDir\)/.test(src) && /forgetLines\(projectDir\)/.test(src) &&
      /approveShownServer\(projectDir, parsed\.data\.name, parsed\.data\.fingerprint\)/.test(src));
  }
}

// ── S2: the web UI served by the engine (2026-12-25) ─────────────────────────
async function uiCases(): Promise<void> {
  const { servesUiPage, uiEntryFile } = await import("../src/cli/serve.js");
  ok("the app's own routes get its page", servesUiPage("/") && servesUiPage("/workspace/local-1") && servesUiPage("/billing"));
  ok("the API, the socket and /health never get the page — an unmounted route stays a 404, not HTML with a 200",
    !servesUiPage("/api") && !servesUiPage("/api/users/me/billing") && !servesUiPage("/socket.io/") &&
    !servesUiPage("/socket.io") && !servesUiPage("/health"));
  ok("a path that merely starts with the letters is still the app's", servesUiPage("/apiary") && servesUiPage("/healthy"));
  {
    const dir = mkdtempSync(join(tmpdir(), "lampcode-ui-"));
    let threw = "";
    try { uiEntryFile(dir, existsSync); } catch (err) { threw = (err as Error).message; }
    ok("a --ui folder with no page is a refusal naming it, not a blank window", threw.includes(dir) && threw.includes("_shell.html"));
    writeFileSync(join(dir, "_shell.html"), "<html></html>");
    ok("the desktop build's SPA shell is found", uiEntryFile(dir, existsSync) === "_shell.html");
    writeFileSync(join(dir, "index.html"), "<html></html>");
    ok("a Vite index.html wins when both are there", uiEntryFile(dir, existsSync) === "index.html");
    rmSync(dir, { recursive: true, force: true });
  }
  {
    const src = stripComments(read("src/cli/serve.ts"));
    const mount = src.indexOf("await mountUi(app, ctx.uiDir)");
    const listen = src.indexOf("listen({ fetch: app.fetch");
    ok("the UI is mounted (and awaited) before the engine listens",
      mount > -1 && listen > -1 && mount < listen, `mount=${mount} listen=${listen}`);
    ok("the page fallback asks servesUiPage first", /if \(!servesUiPage\(c\.req\.path\)\) return next\(\);/.test(src));
  }
  {
    // e2b-service hangs on import (bite 9), so its half is read as text.
    const svc = stripComments(read("src/preview/e2b-service.ts"));
    ok("a project is brought back on open only by a driver that has template previews",
      /export function resumesPreviewOnOpen\(\): boolean \{\s*return sandboxDriver\(\)\.usesTemplates;/.test(svc));
    ok("…and both resume paths refuse without it",
      (svc.match(/if \(!sandboxCanStart\(\) \|\| !resumesPreviewOnOpen\(\)\) return null;/g) ?? []).length === 2);
    const handler = stripComments(read("src/websocket/handlers/build-handler.ts"));
    const guard = handler.indexOf("if (!resumesPreviewOnOpen()) return;");
    const ensure = handler.indexOf("void ensurePreviewForProject(");
    ok("opening a project on this machine starts no preview and reports no failed one",
      guard > -1 && ensure > -1 && guard < ensure, `guard=${guard} ensure=${ensure}`);
    const local = stripComments(read("src/preview/local-driver.ts"));
    ok("the local driver has no templates, so that guard applies to it", /usesTemplates:\s*false/.test(local) || /usesTemplates: false/.test(local));
  }
}

main()
  .then(uiCases)
  .catch((err) => {
    failures += 1;
    console.error("serve test crashed:", err);
  })
  .finally(() => {
    console.log(failures === 0 ? "\nAll serve cases passed" : `\n${failures} case(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
  });
