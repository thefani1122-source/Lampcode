/**
 * The terminal's log file — phase 2, M5 (2026-12-21).
 *
 * The property: what the build loop says to a SERVER'S log (pino records and
 * the `[stream]`/`[parser]`/`[e2b]` console lines) goes to one file under
 * `~/.lampcode/logs/`, and what the CLI says to the USER stays on the
 * terminal. Both halves are proved by running real child processes, because
 * "this did not reach stdout" cannot be shown by reading source.
 *
 * Run: tsx scripts/log-file.test.ts
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chooseLogFile, logsDir, pruneLogs, routeConsoleTo, setUpLogFile, LOG_KEEP } from "../src/cli/log-file.js";
import { lazyAppendStream } from "../src/lib/lazy-append.js";
import { logLines } from "../src/cli/main.js";

let passed = 0;
let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`  ✔ ${name}`);
  } else {
    failed++;
    console.log(`  ✘ ${name}${detail ? `\n      ${detail}` : ""}`);
  }
}

const ROOT = resolve(import.meta.dirname, "..");
const TMP = mkdtempSync(join(tmpdir(), "lampcode-logfile-"));
const NOW = new Date("2026-12-21T09:08:07.123Z");
const mode = (p: string): number => statSync(p).mode & 0o777;

/** Lines of source with comments dropped, line by line (bite 27). */
function code(path: string): string {
  const src = readFileSync(join(ROOT, path), "utf8");
  const kept = src.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
  if (kept.length < src.length * 0.3) throw new Error(`stripping comments ate ${path}`);
  return kept;
}

console.log("\n── chooseLogFile ──");
{
  const at = (env: Record<string, string | undefined>, home: string | null = "/h") =>
    chooseLogFile(env, { home, now: NOW, pid: 42 });
  const d = at({});
  ok("by default the log goes to ~/.lampcode/logs/<stamp>-<pid>.log",
    d.kind === "file" && d.path === join("/h", ".lampcode", "logs", "20261221T090807-42.log") && d.how === "default",
    JSON.stringify(d));
  const n = at({ LAMPCODE_LOG_FILE: "  /var/x.log " });
  ok("an explicit LAMPCODE_LOG_FILE is honoured, trimmed", n.kind === "file" && n.path === "/var/x.log" && n.how === "LAMPCODE_LOG_FILE");
  ok("an EMPTY LAMPCODE_LOG_FILE is absent, not a file named '' (bite 30)", at({ LAMPCODE_LOG_FILE: "  " }).kind === "file" && (at({ LAMPCODE_LOG_FILE: " " }) as { how: string }).how === "default");
  ok("LAMPCODE_DEBUG=1 keeps everything on the terminal", at({ LAMPCODE_DEBUG: "1" }).kind === "terminal");
  ok("LAMPCODE_DEBUG=0 does not", at({ LAMPCODE_DEBUG: "0" }).kind === "file");
  ok("an explicit file wins over LAMPCODE_DEBUG", at({ LAMPCODE_DEBUG: "1", LAMPCODE_LOG_FILE: "/x" }).kind === "file");
  const nh = at({}, null);
  ok("no home directory keeps the log on the terminal, with the reason", nh.kind === "terminal" && /home directory/.test(nh.reason));
}

console.log("\n── lazyAppendStream ──");
{
  const p = join(TMP, "lazy", "deep", "a.log");
  const s = lazyAppendStream(p);
  ok("nothing touches the disk until something is written", !existsSync(join(TMP, "lazy")) && !s.opened);
  s.write("one\n");
  s.write("two\n");
  ok("writes append, in order", readFileSync(p, "utf8") === "one\ntwo\n");
  ok("the file is mode 600 — it holds the user's prompts", mode(p) === 0o600, mode(p).toString(8));
  ok("a directory it creates is mode 700", mode(join(TMP, "lazy", "deep")) === 0o700, mode(join(TMP, "lazy", "deep")).toString(8));
  s.close();
  const again = lazyAppendStream(p);
  again.write("three\n");
  again.close();
  ok("a second stream appends rather than truncates", readFileSync(p, "utf8") === "one\ntwo\nthree\n");
  writeFileSync(join(TMP, "blocker"), "a file, not a directory");
  const bad = lazyAppendStream(join(TMP, "blocker", "x.log"));
  let threw = false;
  let r1 = true;
  let r2 = true;
  try {
    r1 = bad.write("x\n");
    r2 = bad.write("y\n");
  } catch {
    threw = true;
  }
  ok("a write that cannot land is DROPPED, not thrown — a full disk is not a failed build", !threw && r1 === false && r2 === false);
}

console.log("\n── pruneLogs ──");
{
  const dir = join(TMP, "prune");
  mkdirSync(dir);
  const ours: string[] = [];
  for (let i = 0; i < 5; i++) {
    const n = `2026122${i}T000000-${100 + i}.log`;
    writeFileSync(join(dir, n), "x");
    utimesSync(join(dir, n), 1_000_000 + i, 1_000_000 + i);
    ours.push(n);
  }
  writeFileSync(join(dir, "notes.txt"), "mine");
  writeFileSync(join(dir, "server.log"), "mine too");
  writeFileSync(join(dir, "20261201T000000-1.log.bak"), "almost ours");
  const removed = pruneLogs(dir, 2);
  const left = readdirSync(dir).sort();
  ok("the oldest of OUR files beyond the limit are removed", JSON.stringify(removed.sort()) === JSON.stringify(ours.slice(0, 3).sort()), JSON.stringify(removed));
  ok("the newest are kept", left.includes(ours[3]!) && left.includes(ours[4]!));
  ok("a file whose name this module did not write is never touched",
    left.includes("notes.txt") && left.includes("server.log") && left.includes("20261201T000000-1.log.bak"), JSON.stringify(left));
  ok("a directory that does not exist prunes nothing and does not throw", pruneLogs(join(TMP, "nope")).length === 0);
  ok("the default keep is a small finite number", LOG_KEEP > 0 && LOG_KEEP <= 100);
}

console.log("\n── routeConsoleTo ──");
{
  const p = join(TMP, "console.log");
  const restore = routeConsoleTo(p);
  console.log("[stream] chunk %d", 3);
  console.error(new Error("DATABASE_URL is not set"));
  console.warn({ a: 1 });
  restore();
  const body = readFileSync(p, "utf8");
  ok("console.log goes to the file, formatted", body.includes("[stream] chunk 3"));
  ok("console.error goes too, with the error's stack", body.includes("DATABASE_URL is not set") && body.includes("at "));
  ok("objects are formatted, not [object Object]", body.includes("a: 1"));
  const before = body.length;
  console.log("  (this line is the suite's own, after restore)");
  ok("restore puts console back", readFileSync(p, "utf8").length === before);
}

console.log("\n── setUpLogFile ──");
{
  const env: Record<string, string | undefined> = { LAMPCODE_LOG_FILE: join(TMP, "setup", "x.log") };
  const saved = { log: console.log };
  const got = setUpLogFile(env, NOW);
  console.log("routed by setUpLogFile");
  console.log = saved.log;
  ok("it returns the file and leaves it in the environment for the logger", got === join(TMP, "setup", "x.log") && env["LAMPCODE_LOG_FILE"] === got);
  ok("and console reaches it", readFileSync(got!, "utf8").includes("routed by setUpLogFile"));
  const dbg: Record<string, string | undefined> = { LAMPCODE_DEBUG: "1" };
  ok("with LAMPCODE_DEBUG=1 it returns null and sets nothing", setUpLogFile(dbg, NOW) === null && dbg["LAMPCODE_LOG_FILE"] === undefined);
}

console.log("\n── logLines ──");
{
  ok("the terminal is told where the log went", JSON.stringify(logLines({ LAMPCODE_LOG_FILE: "/a/b.log" })) === JSON.stringify(["Full log: /a/b.log"]));
  ok("and is told nothing when the log is the terminal", logLines({}).length === 0 && logLines({ LAMPCODE_LOG_FILE: " " }).length === 0);
}

console.log("\n── the logger, in a child process ──");
{
  const file = join(TMP, "pino", "p.log");
  const script = `import { logger } from ${JSON.stringify(join(ROOT, "src/server/logger.ts"))};
logger.error({ err: "x" }, "DATABASE_URL is not set");
logger.debug("a debug record");
process.stdout.write("USER-FACING\\n");`;
  const scriptPath = join(TMP, "pino-child.ts");
  writeFileSync(scriptPath, script);
  const tsx = join(ROOT, "node_modules", ".bin", "tsx");
  const r = spawnSync(tsx, [scriptPath], { env: { ...process.env, LAMPCODE_LOG_FILE: file, NODE_ENV: "development" }, encoding: "utf8", timeout: 30_000 });
  const body = existsSync(file) ? readFileSync(file, "utf8") : "";
  ok("with LAMPCODE_LOG_FILE set, pino records go to the file", body.includes("DATABASE_URL is not set"), `status=${r.status} ${r.stderr.slice(0, 300)}`);
  ok("at debug level — the file is read after something went wrong", body.includes("a debug record"));
  ok("and NOT to stdout, which in the desktop host is the protocol", r.stdout === "USER-FACING\n", JSON.stringify(r.stdout.slice(0, 300)));
  ok("nor to stderr", !r.stderr.includes("DATABASE_URL"));
  const r2 = spawnSync(tsx, [scriptPath], { env: { ...process.env, LAMPCODE_LOG_FILE: "", NODE_ENV: "production" }, encoding: "utf8", timeout: 30_000 });
  ok("without it the server's logger is unchanged: JSON on stdout (Railway reads that)",
    r2.stdout.includes('"msg":"DATABASE_URL is not set"') && !r2.stdout.includes("a debug record"), r2.stdout.slice(0, 300));
}

console.log("\n── bin.ts, in a child process ──");
{
  const home = join(TMP, "home");
  mkdirSync(home);
  const tsx = join(ROOT, "node_modules", ".bin", "tsx");
  const env = { ...process.env, HOME: home, LAMPCODE_LOG_FILE: "", LAMPCODE_DEBUG: "" };
  const v = spawnSync(tsx, [join(ROOT, "src/cli/bin.ts"), "--version"], { env, encoding: "utf8", timeout: 60_000 });
  ok("`lampcode --version` still prints its version", v.status === 0 && /\d+\.\d+\.\d+/.test(v.stdout), v.stderr.slice(0, 300));
  ok("and leaves no log file behind — nothing was logged", !existsSync(logsDir(home)) || readdirSync(logsDir(home)).length === 0);
}

console.log("\n── source order ──");
{
  const bin = code("src/cli/bin.ts");
  const setup = bin.indexOf("setUpLogFile()");
  const main = bin.indexOf('import("./main.js")');
  const floor = bin.indexOf("process.exit(1)");
  ok("bin.ts sets the log file up", setup > 0);
  ok("before main is imported — main's imports create the logger", main > 0 && setup < main);
  ok("after the Node floor check, so an old Node still gets its sentence (bite 13)", floor > 0 && floor < setup);
  ok("log-file.ts imports only node: built-ins and the lazy stream",
    [...code("src/cli/log-file.ts").matchAll(/from\s+"([^"]+)"/g)].every((m) => m[1]!.startsWith("node:") || m[1] === "../lib/lazy-append.js"));
  ok("lazy-append.ts imports only node: built-ins",
    [...code("src/lib/lazy-append.ts").matchAll(/from\s+"([^"]+)"/g)].every((m) => m[1]!.startsWith("node:")));
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
