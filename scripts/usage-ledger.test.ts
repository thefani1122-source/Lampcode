/**
 * The usage ledger seam — phase 2, M5 (2026-12-21).
 *
 * Two directions, and the second is the one with money in it:
 *   1. the terminal does not try to write `agent_tasks` rows or deduct credits
 *      into a database it does not have;
 *   2. the SERVER still does both, on every dispatch — the cheap way to pass
 *      (1) is to stop recording usage everywhere, which stops charging.
 *
 * Run: tsx scripts/usage-ledger.test.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  databaseLedger,
  setUsageLedger,
  unrecordedLedger,
  usageLedger,
  type UsageLedger,
} from "../src/agents/usage-ledger.js";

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
/** Source with comment lines dropped, line by line (bite 27). */
function code(path: string): string {
  const src = readFileSync(join(ROOT, path), "utf8");
  const kept = src.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
  if (kept.length < src.length * 0.3) throw new Error(`stripping comments ate ${path}`);
  return kept;
}
function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(relative(ROOT, p));
  }
  return out;
}

console.log("\n── the registry ──");
{
  ok("with nothing registered the server's database ledger is in force — what the server always had",
    usageLedger() === databaseLedger && databaseLedger.name === "database");
  const restore = setUsageLedger(unrecordedLedger);
  ok("a registered ledger is the one in force", usageLedger() === unrecordedLedger);
  const fake: UsageLedger = { ...unrecordedLedger, name: "fake" };
  const restore2 = setUsageLedger(fake);
  ok("a second registration wins", usageLedger().name === "fake");
  restore2();
  ok("its restore puts back the first", usageLedger() === unrecordedLedger);
  restore();
  ok("and the first's puts back the database", usageLedger() === databaseLedger);
}

console.log("\n── the unrecorded ledger ──");
{
  const a = await unrecordedLedger.begin("s", "local_agent", "m", 1);
  const b = await unrecordedLedger.begin("s", "local_agent", "m", 1);
  ok("begin still returns a task id, and a fresh one each time", /^[0-9a-f-]{36}$/.test(a) && a !== b, `${a} ${b}`);
  let threw = false;
  try {
    await unrecordedLedger.complete(a, { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } as never);
    await unrecordedLedger.fail(a, "x");
    await unrecordedLedger.deduct("u", 0.01, "build");
  } catch {
    threw = true;
  }
  ok("complete, fail and deduct resolve without touching anything", !threw);
}

console.log("\n── the dispatcher goes through the seam ──");
{
  const d = code("src/agents/dispatcher.ts");
  ok("the dispatcher imports the ledger", d.includes('from "./usage-ledger.js"'));
  ok("it no longer deducts or tracks directly",
    !/\bdeductUsage\(/.test(d) && !/this\.tracker\s*\.\s*(begin|complete|fail)\(/.test(d));
  ok("every dispatch begins a task through the ledger", /await usageLedger\(\)\s*\.begin\(/.test(d));
  ok("and completes it through the ledger", /await usageLedger\(\)\.complete\(taskId, usage\)/.test(d));
  ok("a failed dispatch is marked failed through the ledger", /await usageLedger\(\)\.fail\(taskId/.test(d));
  ok("and the user is charged through the ledger, with the dispatch's cost",
    /usageLedger\(\)\.deduct\(userId, usage\.costUsd, usageCategory\)/.test(d));
  const ledger = code("src/agents/usage-ledger.ts");
  ok("the database ledger really deducts — not a stub that also reads 'database'",
    /deduct: \(userId, cost, category\) => deductUsage\(userId, cost, category\)/.test(ledger));
  ok("and really records the task", /begin: \(\.\.\.args\) => tracker\.begin\(\.\.\.args\)/.test(ledger) &&
    /complete: \(taskId, usage\) => tracker\.complete\(taskId, usage\)/.test(ledger));
}

console.log("\n── only the terminal installs another ledger ──");
{
  // Comment lines dropped without code()'s size guard: some files here are
  // mostly prose, and the guard exists for the files whose shape is asserted.
  const stripped = (f: string): string =>
    readFileSync(join(ROOT, f), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
  const installers = walk(join(ROOT, "src")).filter((f) => /setUsageLedger\(/.test(stripped(f)) && !f.endsWith("usage-ledger.ts"));
  ok("something installs one — the CLI", installers.length > 0);
  ok("and nothing outside src/cli/ does: a server that installed it would stop charging",
    installers.every((f) => f.startsWith("src/cli/")), installers.join(", "));
  const main = code("src/cli/main.ts");
  // Since 2026-12-25 every terminal command that builds opens the folder's
  // database (project-records.ts), so usage is RECORDED there and still never
  // billed — the ledger the window's engine already used.
  ok("the CLI installs the local database ledger with the rest of its pieces",
    /const restoreLedger = setUsageLedger\(localDatabaseLedger\);/.test(main));
  ok("and puts the previous one back when it is done", /restoreLedger\(\);/.test(main));
  ok("the server entry installs none", !code("src/server/index.ts").includes("setUsageLedger"));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
