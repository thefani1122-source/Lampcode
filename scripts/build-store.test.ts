/**
 * THE PERSISTENCE SEAM IS REAL, AND FAIL-CLOSED. Run by `npm test`.
 *
 * WHY THIS EXISTS. `runFastBuild` reached for Drizzle in 38 places, so the
 * build loop could only run with a Postgres database behind it. The seam's
 * claim is that the loop now names WHAT it recorded and something else decides
 * where it goes — and the only way that claim is worth anything is if the loop
 * genuinely stopped touching `db`, which a reading of a 5,594-line function
 * will not establish. So the first case counts.
 *
 * The second property is the one that separates this seam from the reporter
 * one. A reporter may be absent: "nobody is watching" is normal. A store may
 * NOT: a build that cannot record its outcome has lost the receipt, which is
 * this product's whole differentiator. So `buildStore()` throws, and a case
 * drives the throw and reads its message — a refusal that does not name the
 * remedy is a refusal nobody can act on (bite #16).
 *
 * The third is the pairs. Nine failure sites wrote `buildSessions.status` and
 * `projects.status` as two separate statements; half of that pair landing is a
 * project showing live with a failed session under it. The pairing is now one
 * operation, and a fake store proves both rows move together.
 */
import { readFileSync } from "node:fs";
import {
  buildStore,
  setBuildStore,
  hasBuildStore,
  type BuildStore,
} from "../src/server/build-store.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

const storeSrc = readFileSync("src/server/build-store.ts", "utf8");
const pgSrc = readFileSync("src/server/build-store-postgres.ts", "utf8");
const buildSrc = readFileSync("src/build/run-fast-build.ts", "utf8");
const indexSrc = readFileSync("src/server/index.ts", "utf8");
const storeCode = stripComments(storeSrc);
const pgCode = stripComments(pgSrc);
const buildCode = stripComments(buildSrc);
const indexCode = stripComments(indexSrc);

ok(
  "comment stripping keeps the code (bite #27)",
  storeCode.length > storeSrc.length * 0.3 &&
    buildCode.length > buildSrc.length * 0.6 &&
    !storeCode.includes("NOT NULLABLE, AND NOT SILENT"),
  `store ${storeSrc.length}→${storeCode.length}, build ${buildSrc.length}→${buildCode.length}`,
);

// ── 1. the build loop no longer touches the database ──────────────────────
// Measured over `runFastBuild`'s real extent, found by brace-matching rather
// than by a line number that drifts with every edit. A db access ANYWHERE in
// the loop is the seam not being a seam.
{
  const lines = buildSrc.split("\n");
  const start = lines.findIndex((l) => l.startsWith("export async function runFastBuild("));
  ok("runFastBuild is still in run-fast-build.ts", start > -1);
  let depth = 0, started = false, end = -1;
  for (let i = start; i < lines.length && end === -1; i++) {
    for (const ch of lines[i]!) {
      if (ch === "{") { depth++; started = true; }
      else if (ch === "}") {
        depth--;
        if (started && depth === 0) { end = i; break; }
      }
    }
  }
  ok("and its end can be found", end > start, `start ${start} end ${end}`);
  const loop = lines.slice(start, end + 1).join("\n");
  ok("the loop is the big one this seam was cut for (>3,000 lines)", end - start > 3000, `${end - start} lines`);

  // `db` followed by a query method, across the line breaks the loop writes
  // these in. The one-line form of this pattern is what undercounted the
  // sites as 28 when there were 38.
  const dbHits = [...loop.matchAll(/\bdb\s*\.?\s*\n?\s*\.?(update|insert|select|selectDistinctOn|transaction|query)\b/g)];
  ok("runFastBuild makes ZERO direct database calls", dbHits.length === 0,
    dbHits.map((m) => m[1]).join(", "));

  // Positive side: it records through the seam, at a number of sites in the
  // right order of magnitude. A loop that stopped recording would pass the
  // negative check above on its own.
  const storeHits = (loop.match(/buildStore\(\)\./g) ?? []).length;
  ok("and records through the store at 20+ sites", storeHits >= 20, `${storeHits} sites`);
}

// ── 2. the registry: null THROWS, and the throw names the remedy ──────────
{
  const restoreNone = setBuildStore(null);
  ok("hasBuildStore() reports the absence", hasBuildStore() === false);
  let message = "";
  try { buildStore(); } catch (err) { message = err instanceof Error ? err.message : String(err); }
  ok("buildStore() throws when nothing is registered", message.length > 0);
  ok("the message says what went wrong in plain words",
    /nowhere to record/.test(message), message);
  ok("and names the remedy, not just the fault (bite #16)",
    /setBuildStore/.test(message) && /index\.ts/.test(message), message);
  ok("and says a CLI must register one of its own", /CLI/.test(message), message);
  restoreNone();
}

// ── 3. a fake store can be injected and actually serves ───────────────────
{
  const calls: string[] = [];
  const fake: BuildStore = {
    loadProjectContext: async (p, u) => { calls.push(`loadProjectContext:${p}:${u}`); return { businessContext: {}, memoryRules: "rules" }; },
    projectName: async (p) => { calls.push(`projectName:${p}`); return "named"; },
    lastRecoverableOutputDir: async (p) => { calls.push(`lastRecoverableOutputDir:${p}`); return "/out"; },
    readSession: async (s) => { calls.push(`readSession:${s}`); return { usageUsd: 1, buildOutcome: null }; },
    recentOutcomes: async (p, n) => { calls.push(`recentOutcomes:${p}:${n}`); return []; },
    markBuildStarted: async (p, s, q) => { calls.push(`markBuildStarted:${p}:${s}:${q}`); },
    markBuildFailed: async (p, s, r) => { calls.push(`markBuildFailed:${p}:${s}:${r}`); },
    finishBuild: async (p, s, c) => { calls.push(`finishBuild:${p}:${s}:${c.status}`); },
    failBuild: async (p, s, a) => { calls.push(`failBuild:${p}:${s}:${a.error}:${a.buildOutcome === undefined ? "no-outcome" : "outcome"}`); },
    finishQueryTurn: async (s, a) => { calls.push(`finishQueryTurn:${s}:${a.status}:${a.usageUsd}`); },
    markProjectLive: async (p) => { calls.push(`markProjectLive:${p}`); },
    attachOutputDir: async (s, u, d) => { calls.push(`attachOutputDir:${s}:${u}:${d}`); },
    setPreviewUrl: async (s, u) => { calls.push(`setPreviewUrl:${s}:${u}`); },
    addRepairUsage: async (s, a) => { calls.push(`addRepairUsage:${s}:${a.usageUsd}`); },
    patchOutcome: async (s) => { calls.push(`patchOutcome:${s}`); },
    saveProjectMemory: async (p, m, f) => { calls.push(`saveProjectMemory:${p}:${m}:${f}`); },
    setProjectPreviewImage: async (p, i) => { calls.push(`setProjectPreviewImage:${p}:${i}`); },
    sessionProjectId: async (s) => { calls.push(`sessionProjectId:${s}`); return null; },
    appendMessage: async (m) => { calls.push(`appendMessage:${m.sessionId}:${m.seq}`); },
    conversationSources: async (p, n) => { calls.push(`conversationSources:${p}:${n}`); return []; },
  };
  const restore = setBuildStore(fake);
  ok("an injected store is what buildStore() returns", buildStore() === fake);
  ok("hasBuildStore() reports the presence", hasBuildStore() === true);

  await buildStore().markBuildStarted("proj", "sess", "make a todo app");
  await buildStore().markBuildFailed("proj", "sess", "it broke");
  await buildStore().failBuild("proj", "sess", { error: "late failure" });
  ok("calls through the registry reach the injected store",
    calls.join("|") === "markBuildStarted:proj:sess:make a todo app|markBuildFailed:proj:sess:it broke|failBuild:proj:sess:late failure:no-outcome",
    calls.join("|"));

  // An absent outcome stays absent through the seam. Faking it as an empty
  // one would read back as a build that measured nothing rather than one that
  // never got that far (bite #29).
  ok("an absent buildOutcome arrives as absent, not as {}", calls.at(-1)!.endsWith("no-outcome"));

  ok("the fake implements every member of the contract", Object.keys(fake).length === 20, `${Object.keys(fake).length} members`);
  restore();
  ok("restoring leaves the previous store in place", hasBuildStore() === false);
}

// ── 4. the contract is 20 members, and they are the measured ones ─────────
// 17 until 2026-12-20, when the three conversation operations moved behind
// the seam so the terminal could remember a turn.
{
  const ifaceBody = storeCode.slice(
    storeCode.indexOf("export interface BuildStore {"),
    storeCode.indexOf("let activeStore"),
  );
  const declared = (ifaceBody.match(/\n\s{2}[a-zA-Z]+\(/g) ?? []).length;
  ok("BuildStore declares exactly 20 operations", declared === 20, `found ${declared}`);
  for (const m of [
    "loadProjectContext", "projectName", "lastRecoverableOutputDir", "readSession",
    "recentOutcomes", "markBuildStarted", "markBuildFailed", "finishBuild", "failBuild",
    "finishQueryTurn", "markProjectLive", "attachOutputDir", "setPreviewUrl",
    "addRepairUsage", "patchOutcome", "saveProjectMemory", "setProjectPreviewImage",
    "sessionProjectId", "appendMessage", "conversationSources",
  ]) {
    ok(`BuildStore declares ${m}()`, new RegExp(`\\n\\s*${m}\\(`).test(ifaceBody));
  }
}

// ── 5. the two rows travel together ──────────────────────────────────────
// The Postgres implementation must write BOTH rows in each pair. Half a pair
// landing is a project showing live with a failed session under it, and the
// nine old sites could each drift on their own.
for (const [op, a, b] of [
  ["markBuildStarted", 'update(projects).set({ status: "building" })', "update(buildSessions)"],
  ["markBuildFailed", 'update(projects).set({ status: "failed" })', "update(buildSessions)"],
  ["finishBuild", 'update(projects).set({ status: "live" })', "update(buildSessions)"],
  ["failBuild", 'update(projects).set({ status: "failed" })', "update(buildSessions)"],
] as const) {
  const start = pgCode.indexOf(`async ${op}(`);
  const body = pgCode.slice(start, pgCode.indexOf("\n  async ", start + 1));
  ok(`${op}() writes the projects row`, start > -1 && body.includes(a), a);
  ok(`${op}() writes the buildSessions row too`, start > -1 && body.includes(b));
}

// ── 5b. an absent outcome must not become a written null ─────────────────
// Asserted at the SOURCE, and that is a deliberate choice rather than
// laziness: there is no database in this process, so the only behavioural
// witness would be a Postgres connection the test suite is built never to
// need. The canary that found this gap changed the conditional spread to
// `buildOutcome: args.buildOutcome ?? null` and produced ZERO reds, because
// every behavioural case above runs against the FAKE store (bite #27: when a
// canary does not fire, suspect the case).
//
// It matters more than "an absent field stays absent". `addRepairUsage` and
// `patchOutcome` write outcomes DURING the build, so a failure at the end
// writing an explicit null would erase a measurement that had already landed —
// the row would read as a build that measured nothing rather than one that
// failed after measuring (bite #29, bite #25).
{
  const failBody = pgCode.slice(pgCode.indexOf("async failBuild("), pgCode.indexOf("async finishQueryTurn("));
  ok("failBuild() has a body to inspect", failBody.length > 50);
  ok(
    "failBuild() omits buildOutcome when there is none, rather than writing null",
    /\.\.\.\(args\.buildOutcome \? \{ buildOutcome: args\.buildOutcome \} : \{\}\)/.test(failBody),
    failBody.slice(0, 400),
  );
  ok(
    "and never writes a null or empty outcome explicitly",
    !/buildOutcome: null/.test(failBody) && !/buildOutcome: \{\}/.test(failBody),
  );
  const repairBody = pgCode.slice(pgCode.indexOf("async addRepairUsage("), pgCode.indexOf("async patchOutcome("));
  ok(
    "addRepairUsage() omits it the same way, for the same reason",
    /\.\.\.\(args\.buildOutcome \? \{ buildOutcome: args\.buildOutcome \} : \{\}\)/.test(repairBody),
  );
}

// ── 6. registration happens before anything can be served ────────────────
// `buildStore()` throws, so a request arriving between `serve()` and a
// registration placed further down would fail a build for a reason that has
// nothing to do with the build.
{
  const regIdx = indexCode.indexOf("setBuildStore(postgresBuildStore);");
  // `createApp(` since 2026-12-25 (src/server/app.ts); the ordering is the property.
  const appIdx = indexCode.indexOf("const app = createApp(");
  const serveIdx = indexCode.indexOf("const httpServer = serve(");
  ok("index.ts registers the Postgres store", regIdx > -1);
  ok("before the app is constructed", regIdx > -1 && appIdx > -1 && regIdx < appIdx, `reg ${regIdx} app ${appIdx}`);
  ok("and well before the listener starts", regIdx > -1 && serveIdx > -1 && regIdx < serveIdx);
}

// ── 7. import safety: the contract loads without the database ────────────
// This file importing `build-store.ts` at all is half the proof; the other
// half is that it cannot grow a value import later without failing here.
{
  const imports = [...storeCode.matchAll(/^import\s+(type\s+)?/gm)];
  ok("build-store.ts has imports (so the next check is not vacuous)", imports.length > 0);
  ok("every import in build-store.ts is `import type`", imports.every((m) => m[1] !== undefined),
    storeCode.split("\n").filter((l) => l.startsWith("import")).join(" ; "));
  ok("it does not import the db client", !storeCode.includes("db/client.js"));
  ok("it does not import drizzle", !storeCode.includes("drizzle-orm"));
  // And the implementation is the file that DOES, so the split is real rather
  // than a second name for the same module.
  ok("the Postgres implementation imports the db client", pgCode.includes("db/client.js"));
  ok("and drizzle", pgCode.includes("drizzle-orm"));
}

// ── 8. the store does not swallow what the caller must decide ───────────
// Nine of the old sites let a failed write propagate into the loop's own
// catch; three wrapped it in `.catch()` with a log. That decision belongs to
// the caller, who knows whether losing the write should fail the build. A
// store that caught everything would turn "the outcome was not recorded" into
// a silent success (bite #25).
{
  const catches = (pgCode.match(/\.catch\(/g) ?? []).length;
  ok("the Postgres store catches at most the one read it always could", catches <= 1, `${catches} catch sites`);
  ok("and that one is the project-name lookup, which has a documented fallback",
    catches === 0 || /projectName[\s\S]{0,400}\.catch\(\(\) => \[\]\)/.test(pgCode));
  ok("the loop still owns the two writes that must not fail a build",
    /attachOutputDir\(sessionId, userId, outputDir\)\.catch\(/.test(buildCode) &&
      /try \{\s*\n\s*await buildStore\(\)\.setPreviewUrl\(sessionId, url\);/.test(buildCode));
}

console.log(failures === 0 ? "\nAll build-store cases passed" : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
