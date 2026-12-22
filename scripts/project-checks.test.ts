/**
 * The project's own checks, run by Lampcode after the terminal agent changes
 * the user's folder — phase 2, M4 (2026-12-21).
 *
 *   A. What runs is only what the project declares, and never a script that
 *      changes files or never exits (planProjectChecks, detectProjectChecks).
 *   B. A check that could not run or finish is "unavailable" — never a pass —
 *      and its output is bounded and has its secrets removed (runProjectChecks,
 *      against real processes in a temp folder).
 *   C. Only a measured pass makes a changed turn a success; "no check" is not
 *      a pass (localTurnStatus, checksVerdict, gateFieldsFrom).
 *   D. The model is handed the failing command and its output, bounded, and
 *      the hook is wired into the dispatcher's bounded nudge — never around it.
 */
import { exec } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pc = await import("../src/agents/project-checks.js");
const { localTurnStatus, verificationLine } = await import("../src/build/run-local-agent.js");

let checks = 0;
let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  checks++;
  if (cond) console.log(`✔ ${name}`);
  else {
    failures++;
    console.error(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join("\n");
}

const NO_FACTS = { hasTsconfig: false, hasLocalTsc: false };
const cmds = (plan: { checks: readonly { command: string }[] }): string[] => plan.checks.map((c) => c.command);

// ── A. what runs ─────────────────────────────────────────────────────────────
console.log("— A. planning —");
{
  const p = pc.planProjectChecks({ scripts: { test: "node --test", lint: "eslint .", typecheck: "tsc --noEmit" } }, NO_FACTS);
  ok("declared scripts are run, cheapest first: typecheck, lint, test",
    JSON.stringify(cmds(p)) === JSON.stringify(["npm run typecheck", "npm run lint", "npm test"]), JSON.stringify(cmds(p)));
  ok("each says where it came from", p.checks.every((c) => c.source.includes("package.json")));
  ok("and there is no none-reason when something runs", p.noneReason === null);
}
{
  const p = pc.planProjectChecks({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }, NO_FACTS);
  ok("npm's placeholder test is skipped, not run", cmds(p).length === 0 && p.skipped.some((s) => /placeholder/.test(s.reason)));
  ok("and the turn is told why nothing ran", typeof p.noneReason === "string" && p.noneReason.length > 0);
}
for (const [label, body] of [
  ["lint --fix", "eslint . --fix"],
  ["prettier --write", "prettier --write ."],
  ["jest -u", "jest -u"],
  ["--updateSnapshot", "jest --updateSnapshot"],
] as const) {
  const p = pc.planProjectChecks({ scripts: { lint: body, test: body } }, NO_FACTS);
  ok(`a script that changes files is skipped (${label})`,
    cmds(p).length === 0 && p.skipped.length === 2 && p.skipped.every((s) => /changes files/.test(s.reason)), JSON.stringify(p));
}
for (const [label, body] of [
  ["--watch", "jest --watch"],
  ["--watchAll", "jest --watchAll"],
  ["vitest watch", "vitest watch"],
  ["next dev", "next dev"],
] as const) {
  const p = pc.planProjectChecks({ scripts: { test: body } }, NO_FACTS);
  ok(`a script that never exits is skipped (${label})`, cmds(p).length === 0 && /never exits/.test(p.skipped[0]?.reason ?? ""));
}
{
  const ordinary = pc.planProjectChecks({ scripts: { test: "vitest run", lint: "eslint src" } }, NO_FACTS);
  ok("ordinary run-once scripts are NOT mistaken for watchers or fixers", cmds(ordinary).length === 2, JSON.stringify(ordinary));
  const env = pc.planProjectChecks({ scripts: { test: "NODE_ENV=dev jest" } }, NO_FACTS);
  ok("`NODE_ENV=dev` is not a dev server", cmds(env).length === 1, JSON.stringify(env));
}
{
  const both = pc.planProjectChecks({ scripts: { "type-check": "tsc -p ." } }, { hasTsconfig: true, hasLocalTsc: true });
  ok("a declared type-check script is preferred to a bare tsc", JSON.stringify(cmds(both)) === JSON.stringify(["npm run type-check"]));
  const tsc = pc.planProjectChecks({ scripts: {} }, { hasTsconfig: true, hasLocalTsc: true });
  ok("with a tsconfig AND the project's own tsc, `tsc --noEmit` runs without installing anything",
    JSON.stringify(cmds(tsc)) === JSON.stringify(["npx --no tsc --noEmit"]), JSON.stringify(cmds(tsc)));
  ok("without the project's own tsc, no type check is guessed",
    cmds(pc.planProjectChecks({ scripts: {} }, { hasTsconfig: true, hasLocalTsc: false })).length === 0);
  ok("without a tsconfig, no type check is guessed",
    cmds(pc.planProjectChecks({ scripts: {} }, { hasTsconfig: false, hasLocalTsc: true })).length === 0);
}
{
  ok("no manifest: nothing runs, and the reason names package.json",
    /no package\.json/.test(pc.planProjectChecks(null, NO_FACTS).noneReason ?? ""));
  ok("no scripts: nothing runs, and the reason says none is declared",
    /declares no test/.test(pc.planProjectChecks({ name: "x" }, NO_FACTS).noneReason ?? ""));
  ok("non-string and empty scripts are ignored",
    cmds(pc.planProjectChecks({ scripts: { test: 3, lint: "  " } }, NO_FACTS)).length === 0);
  ok("a scripts ARRAY is not read as scripts", cmds(pc.planProjectChecks({ scripts: ["test"] }, NO_FACTS)).length === 0);
  ok("a script named for something else does not run", cmds(pc.planProjectChecks({ scripts: { build: "tsc", deploy: "x" } }, NO_FACTS)).length === 0);
}
{
  const dir = mkdtempSync(join(tmpdir(), "lc-checks-"));
  writeFileSync(join(dir, "package.json"), "{ not json");
  const broken = pc.detectProjectChecks(dir);
  ok("an unparsable package.json plans nothing and SAYS so (damaged is not absent)",
    broken.checks.length === 0 && /could not be parsed/.test(broken.noneReason ?? ""), JSON.stringify(broken));
  const empty = mkdtempSync(join(tmpdir(), "lc-checks-"));
  ok("an empty folder plans nothing because there is no package.json", /no package\.json/.test(pc.detectProjectChecks(empty).noneReason ?? ""));
  const ts = mkdtempSync(join(tmpdir(), "lc-checks-"));
  writeFileSync(join(ts, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  writeFileSync(join(ts, "tsconfig.json"), "{}");
  mkdirSync(join(ts, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(ts, "node_modules", ".bin", "tsc"), "");
  ok("the folder's facts are read off the disk",
    JSON.stringify(cmds(pc.detectProjectChecks(ts))) === JSON.stringify(["npx --no tsc --noEmit", "npm test"]),
    JSON.stringify(cmds(pc.detectProjectChecks(ts))));
}

// ── B. running ──────────────────────────────────────────────────────────────
console.log("— B. running, against real processes —");
const realRunner = (dir: string): import("../src/agents/project-checks.js").CheckRunner => (command, timeoutMs) =>
  new Promise((resolve) => {
    exec(command, { cwd: dir, timeout: timeoutMs }, (err, stdout, stderr) => {
      const e = err as (Error & { code?: number; killed?: boolean }) | null;
      if (e?.killed) return resolve({ ran: false, exitCode: null, stdout, stderr });
      resolve({ ran: true, exitCode: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout, stderr, secrets: ["super-secret-value-123"] });
    });
  });
{
  const dir = mkdtempSync(join(tmpdir(), "lc-run-"));
  writeFileSync(join(dir, "pass.js"), "console.log('ok', process.env.CI);\n");
  writeFileSync(join(dir, "fail.js"), "console.log('x'.repeat(5000)); console.error('the real reason super-secret-value-123 ghp_abcdefghijklmnopqrstuvwxyz0123'); process.exit(3);\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { lint: "node pass.js", test: "node fail.js" } }));
  const plan = pc.detectProjectChecks(dir);
  const results = await pc.runProjectChecks(plan.checks, realRunner(dir));
  const lint = results.find((r) => r.kind === "lint");
  const test = results.find((r) => r.kind === "test");
  ok("a check that exits 0 passes", lint?.verdict === "pass" && lint.exitCode === 0, JSON.stringify(lint));
  ok("it runs with CI=true, so a runner does not prompt or watch", /ok true/.test(lint?.tail ?? ""), lint?.tail);
  ok("a check that exits non-zero fails, keeping its exit code", test?.verdict === "fail" && test.exitCode === 3, JSON.stringify(test?.exitCode));
  ok("its output keeps the END, where the reason is", /the real reason/.test(test?.tail ?? ""));
  ok("bounded", (test?.tail.length ?? 0) <= pc.CHECK_TAIL_CHARS + 1, `${test?.tail.length}`);
  ok("with known secrets and secret shapes removed",
    !/super-secret-value-123/.test(test?.tail ?? "") && !/ghp_abcdefghij/.test(test?.tail ?? "") && /\[redacted\]/.test(test?.tail ?? ""), test?.tail);
  ok("results come back in plan order", results.map((r) => r.kind).join(",") === "lint,test");
}
{
  const slow: import("../src/agents/project-checks.js").CheckRunner = async () => ({ ran: false, exitCode: null, stdout: "", stderr: "" });
  const thrown: import("../src/agents/project-checks.js").CheckRunner = async () => { throw new Error("spawn failed"); };
  const plan = [{ kind: "test" as const, command: "npm test", source: "x" }];
  const a = await pc.runProjectChecks(plan, slow);
  // Caught HERE, so a runner throw that escapes runProjectChecks is a red
  // line rather than a crash that prints no ✘ at all.
  const b = await pc.runProjectChecks(plan, thrown).catch((err: unknown) => [{ verdict: `escaped: ${String(err)}` }]);
  ok("a check that did not finish is UNAVAILABLE, not a pass", a[0]?.verdict === "unavailable" && a[0].exitCode === null);
  ok("a runner that throws is UNAVAILABLE, and the turn goes on", b[0]?.verdict === "unavailable", JSON.stringify(b[0]));
  let seen = -1;
  await pc.runProjectChecks(plan, async (_c, t) => { seen = t; return { ran: true, exitCode: 0, stdout: "", stderr: "" }; });
  ok("every check has a deadline", seen === pc.CHECK_TIMEOUT_MS && seen > 0 && Number.isFinite(seen), `${seen}`);
}

// ── C. verdicts ─────────────────────────────────────────────────────────────
console.log("— C. verdicts —");
const R = (kind: "typecheck" | "lint" | "test", verdict: "pass" | "fail" | "unavailable") =>
  ({ kind, command: kind === "test" ? "npm test" : `npm run ${kind}`, verdict, exitCode: verdict === "pass" ? 0 : verdict === "fail" ? 1 : null, ms: 1200, tail: "t" });
ok("nothing ran is NONE, not pass", pc.checksVerdict([]) === "none");
ok("all pass is pass", pc.checksVerdict([R("typecheck", "pass"), R("test", "pass")]) === "pass");
ok("any fail is fail", pc.checksVerdict([R("typecheck", "pass"), R("test", "fail")]) === "fail");
ok("a pass beside an unfinished check is UNVERIFIED", pc.checksVerdict([R("test", "pass"), R("lint", "unavailable")]) === "unverified");
{
  const g = pc.gateFieldsFrom([R("typecheck", "fail"), R("lint", "pass"), R("test", "pass")]);
  ok("the record's gate fields fold by kind", g.checkTypes === "fail" && g.checkTests === "pass", JSON.stringify(g));
  ok("a kind that did not run is NEVER", pc.gateFieldsFrom([R("lint", "pass")]).checkTests === "never");
  ok("an unfinished test run is UNAVAILABLE", pc.gateFieldsFrom([R("test", "unavailable")]).checkTests === "unavailable");
}
ok("a changed turn whose checks pass is a SUCCESS",
  localTurnStatus({ answered: true, changed: 2, cutShort: false, checks: "pass" }) === "success");
for (const v of ["fail", "unverified", "none", null, undefined] as const) {
  ok(`a changed turn whose checks are ${String(v)} is NOT a success`,
    localTurnStatus({ answered: true, changed: 2, cutShort: false, checks: v }) === "completed");
}
ok("passing checks do not rescue a turn that was cut short",
  localTurnStatus({ answered: true, changed: 1, cutShort: true, checks: "pass" }) === "completed");
ok("or one with no answer", localTurnStatus({ answered: false, changed: 1, cutShort: false, checks: "pass" }) === "completed");
ok("an answered question that changed nothing is still a success",
  localTurnStatus({ answered: true, changed: 0, cutShort: false, checks: null }) === "success");
ok("the closing line claims verification only on a pass",
  /^Verified/.test(verificationLine("pass")) && (["fail", "unverified", "none", null] as const).every((v) => /^NOT verified/.test(verificationLine(v))));
ok("each check prints as one line saying what happened",
  /^✓ npm test passed \(1\.2 s\)$/.test(pc.describeCheckResult(R("test", "pass"))) &&
    /^✗ npm test failed \(exit 1/.test(pc.describeCheckResult(R("test", "fail"))) &&
    /could not be checked/.test(pc.describeCheckResult(R("test", "unavailable"))));

// ── D. the nudge ────────────────────────────────────────────────────────────
console.log("— D. the nudge —");
ok("no failure, no nudge", pc.checksNudge([R("test", "pass"), R("lint", "unavailable")], 1) === null);
ok("no checks, no nudge", pc.checksNudge([], 1) === null);
{
  const f = { ...R("test", "fail"), tail: `${"noise ".repeat(400)}AssertionError: expected 150, got 50` };
  const n = pc.checksNudge([R("typecheck", "pass"), f], 1) ?? "";
  ok("the nudge names the failing command and its exit code", n.includes("`npm test` FAILED (exit 1)"), n.slice(0, 300));
  ok("and quotes the end of its output, where the reason is", n.includes("AssertionError: expected 150, got 50"));
  ok("bounded, so a huge failure cannot push the files out of context", n.length < 2_500, `${n.length}`);
  ok("it does not name a check that passed", !n.includes("npm run typecheck"));
  ok("it accepts 'this failure predates my change' as an answer", /already there before your change/.test(n));
  ok("the first nudge does not say it is the last", !/last time/.test(n));
  const last = pc.checksNudge([f], pc.MAX_CHECK_NUDGES) ?? "";
  ok("the last one asks for a reason instead of another attempt", /last time/.test(last) && /why it cannot be cleared/.test(last));
}
{
  const { MAX_GATE_NUDGES } = await import("../src/agents/unfinished-gates.js");
  ok("the check nudge is bounded exactly like the gate nudge", pc.MAX_CHECK_NUDGES === MAX_GATE_NUDGES && MAX_GATE_NUDGES <= 3);
}
{
  const src = readFileSync("src/agents/dispatcher.ts", "utf8");
  const code = stripComments(src);
  ok("(stripping comments left the dispatcher's code)", code.length > src.length * 0.4);
  const bound = code.indexOf("gateNudges < MAX_GATE_NUDGES && enableTools");
  const hook = code.indexOf("options.finishObjection(gateNudges + 1)");
  const done = code.indexOf("break; // model is done");
  ok("the dispatcher calls the finish check", hook > 0);
  ok("inside the bounded nudge block, so it adds no rounds to the bound", bound > 0 && hook > bound && hook < done, `${bound} ${hook} ${done}`);
  ok("only when no gate already objected", /if \(nudge === null && options\.finishObjection\)/.test(code));
  ok("and a throw from it is caught rather than failing the turn", /options\.finishObjection\(gateNudges \+ 1\)\.catch\(/.test(code));
}
{
  const src = stripComments(readFileSync("src/build/run-local-agent.ts", "utf8"));
  ok("the local agent supplies the finish check", /finishObjection: async \(attempt\)/.test(src));
  // Since 2026-12-22 a change a COMMAND made counts too (folder-snapshot.ts);
  // a turn that changed nothing either way is still not measured.
  ok("checks run only once the turn changed a file, through the tools or a command",
    /const touched = \[\.\.\.activity\.files, \.\.\.changedByCommands\];\s*if \(touched\.length === 0\) return null/.test(src));
  ok("and the folder is only re-read when a command that may change it ran",
    /if \(activity\.commands\.length > 0 && before !== null\) \{\s*changedByCommands = \(await changedSince\(dir, before\)\)/.test(src));
  ok("the snapshot is taken before the dispatch",
    src.indexOf("const before = await snapshotFolder(dir)") > 0 &&
      src.indexOf("const before = await snapshotFolder(dir)") < src.indexOf("getDispatcher().dispatch("));
  ok("and at most once per state of the changed files", /measured\.key === key\) return measured/.test(src));
  const run = src.indexOf("const checked = await measure()");
  const status = src.indexOf("localTurnStatus({");
  const end = src.indexOf("await endWorkspaceTurn(projectId)");
  ok("the record's measurement is taken after the dispatch and before the status is decided",
    run > 0 && status > run, `${run} ${status}`);
  ok("and before the turn's undo record is closed", end > 0 && run < end, `${run} ${end}`);
}

console.log(`\n${checks - failures}/${checks} project-check cases passed`);
process.exit(failures > 0 ? 1 : 0);
