/**
 * A terminal build does not behave like a server it is not.
 *
 * Measured 2026-12-20 on `lampcode build` against a mock model, three things
 * that were right for the web backend and wrong on a user's machine:
 *
 *   1. config.ts printed "MISSING REQUIRED ENVIRONMENT VARIABLES — DATABASE_URL,
 *      SUPABASE_URL, REDIS_URL … The server will start" mid-build.
 *   2. redis.ts, given no URL, connected to redis://localhost:6379 — which on a
 *      developer's machine may be THEIR Redis.
 *   3. Build scratch went to `<cwd>/workspace`, i.e. into the user's repository.
 *
 * Each is pinned in BOTH directions. The cheap way to pass "the CLI does not
 * connect to Redis" is to stop connecting anywhere, which would take rate
 * limiting, sandbox persistence and event replay down on the server.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

delete process.env["REDIS_URL"];
delete process.env["REDIS_PUBLIC_URL"];

// ── 2. Redis: no socket from a terminal, a socket from a server ──────────────
const { setSurface, surface } = await import("../src/lib/surface.js");
const { createRedis } = await import("../src/lib/redis.js");

let connections = 0;
const listener = net.createServer((s) => {
  connections += 1;
  s.destroy();
});
const bound = await new Promise<boolean>((resolve) => {
  listener.once("error", () => resolve(false));
  listener.listen(6379, "127.0.0.1", () => resolve(true));
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (!bound) {
  console.log("· Redis socket cases NOT CHECKED — port 6379 is in use on this machine");
} else {
  const restore = setSurface("cli");
  const cliClient = createRedis();
  const cliGet = await cliClient.get("k").then(() => "resolved", (e: Error) => `rejected: ${e.message}`);
  await wait(300);
  ok("a terminal with no REDIS_URL opens no Redis connection", connections === 0, `${connections} made`);
  ok("…and its commands fail at once instead of hanging", cliGet.startsWith("rejected"), cliGet);
  restore();

  const serverClient = createRedis();
  await serverClient.get("k").catch(() => undefined);
  await wait(500);
  ok("a server with no REDIS_URL still tries localhost:6379, as before", connections >= 1, `${connections} made`);
  serverClient.disconnect();
}
listener.close();

// ── 1. The banner: absent in a terminal, present on a server ─────────────────
// A child process each, because config.ts prints at MODULE LOAD and a module
// loads once per process.
const childEnv: Record<string, string> = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" };
function boot(surfaceName: "cli" | "server"): { out: string; booted: boolean } {
  const scratch = mkdtempSync(join(tmpdir(), "cli-surface-boot-"));
  const script = join(scratch, "boot.mts");
  const root = process.cwd();
  writeFileSync(
    script,
    `const { setSurface } = await import(${JSON.stringify(join(root, "src/lib/surface.ts"))});\n` +
      `setSurface(${JSON.stringify(surfaceName)});\n` +
      `await import(${JSON.stringify(join(root, "src/server/config.ts"))});\n` +
      `console.log("BOOTED");\n`,
  );
  const r = spawnSync(join(root, "node_modules/.bin/tsx"), [script], { env: childEnv, encoding: "utf8", timeout: 60_000 });
  rmSync(scratch, { recursive: true, force: true });
  const out = `${r.stdout}${r.stderr}`;
  // Without this, a child that failed to start "prints no banner" too.
  return { out, booted: r.status === 0 && r.stdout.includes("BOOTED") };
}
const server = boot("server");
const cli = boot("cli");
ok("the server-surface child booted", server.booted, server.out.slice(0, 300));
ok("a server with nothing configured still prints the missing-variables banner", server.out.includes("MISSING REQUIRED ENVIRONMENT VARIABLES"));
ok("the terminal-surface child booted", cli.booted, cli.out.slice(0, 300));
ok("a terminal does not print the server's banner", cli.booted && !cli.out.includes("MISSING REQUIRED ENVIRONMENT VARIABLES"), cli.out.slice(0, 300));

// ── 3. Build scratch: under the record directory, never the repository ───────
const { runCli } = await import("../src/cli/main.js");
const { projectStateDir } = await import("../src/preview/project-state.js");
const quiet = { out: () => undefined, err: () => undefined };
const dir = mkdtempSync(join(tmpdir(), "cli-surface-"));
delete process.env["WORKSPACE_BASE"];
ok("the surface is server before the CLI runs", surface() === "server");
await runCli(["doctor", "--driver", "local", "--dir", dir], quiet);
ok("running the CLI declares the terminal surface", surface() === "cli");
ok(
  "a terminal's build scratch goes in the folder's state directory, never into the project",
  process.env["WORKSPACE_BASE"] === join(projectStateDir(dir), "workspace"),
  String(process.env["WORKSPACE_BASE"]),
);
process.env["WORKSPACE_BASE"] = "/explicit/choice";
await runCli(["doctor", "--driver", "local", "--dir", dir], quiet);
ok("an explicit WORKSPACE_BASE still wins", process.env["WORKSPACE_BASE"] === "/explicit/choice");
rmSync(dir, { recursive: true, force: true });

if (failures > 0) {
  console.log(`\n${failures} surface case(s) failed`);
  process.exit(1);
}
console.log("\nCLI surface tests passed.");
process.exit(0);
