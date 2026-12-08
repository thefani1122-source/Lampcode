/**
 * The test suite must be able to fail. Run by `npm test`.
 *
 * WHY THIS EXISTS — found 2026-12-02, and it had been true for a long time.
 * Four files had assertions sitting AFTER their failure gate, so those cases
 * were counted and never checked: they printed a failure mark and the process
 * exited 0. CI was green on a real regression, which is how it was noticed —
 * two cases genuinely broke and `npm test` still passed.
 *
 * dead-code.test.ts was worse. Its gate was an UNCONDITIONAL
 * `process.exit(failures === 0 ? 0 : 1)` in the middle of the file, so the
 * eleven orphan-stylesheet cases below it never executed in any run, ever —
 * and their expectations had therefore never been verified. Two of them were
 * wrong. Those cases exist for a measured bug (a correct theme.css written and
 * never imported, while every gate passed), so a dead check there was the bug
 * waiting to come back.
 *
 * One rule catches both shapes: nothing that asserts may come after the point
 * where the process can exit.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const dir = new URL(".", import.meta.url).pathname;
const files: string[] = [];
/**
 * `scripts/fixtures/` holds files that are NOT suites — inputs a suite reads
 * or runs. One of them has to be NAMED `*.test.ts`: `redis-exit-probe.test.ts`
 * exists to be spawned as a child by `redis-test-safety.test.ts`, and
 * `lib/redis.ts` decides whether to leave a reconnect timer behind by looking
 * at `process.argv[1]`, so a probe under any other name would not exercise the
 * thing being proved. Its whole point is to exit NATURALLY, so giving it the
 * failure gate this file demands would destroy what it measures.
 *
 * An exemption is a hole, so it is fenced by the two cases below: a fixture
 * must say in its own text that it is not a suite, and no fixture may be
 * chained into `npm test`. The danger was never a fixture skipping this rule —
 * it is a file skipping this rule while being RUN as a suite, which is exactly
 * the silent pass this whole file exists to stop.
 */
const fixtures: string[] = [];
const walk = (base: string, prefix = ""): void => {
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (entry.isDirectory()) walk(join(base, entry.name), `${prefix}${entry.name}/`);
    else if (entry.name.endsWith(".test.ts")) {
      (prefix.startsWith("fixtures/") ? fixtures : files).push(`${prefix}${entry.name}`);
    }
  }
};
walk(dir);

ok("the test files were found at all", files.length > 40, `found ${files.length}`);

const testScript = String(
  (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    scripts?: Record<string, string>;
  }).scripts?.["test"] ?? "",
);
ok("the npm test chain was read", testScript.includes("tsx scripts/"), "cannot check the fixtures");

for (const name of fixtures.sort()) {
  // Opt-in: the file itself has to claim the exemption, so a real suite
  // dropped into this directory by mistake is still scanned.
  const src = readFileSync(join(dir, name), "utf8");
  ok(`fixtures/${name.slice("fixtures/".length)} declares it is not a suite`,
     /NOT a suite/.test(src),
     "a file here is exempt from the failure-gate rule, so it must say why");
  // The property that matters: exempt AND run would be an unverified suite.
  ok(`fixtures/${name.slice("fixtures/".length)} is not chained into npm test`,
     !testScript.includes(`scripts/${name}`),
     "it is exempt from the failure-gate rule, so running it as a suite hides failures");
}

const ASSERTION = /^\s*(?:ok|check|assert|expect)\s*\(/m;

/**
 * Two harness styles live in this suite and the rules differ by style. A first
 * version of this file applied the counter-style rules to every file and
 * reported 26 failures that were all its own fault.
 *
 *  - THROW style: a failed assertion throws (node:assert, or a helper that
 *    throws). It can fail by construction, it needs no gate, and reaching the
 *    last line genuinely means everything passed — so an unconditional success
 *    message there is correct.
 *  - COUNTER style: failures are tallied and the process exits on the count.
 *    That one needs a gate, nothing may assert after it, and the success
 *    message has to be guarded by the count.
 */
const COUNTER_STYLE = /\b(?:failures|failed|failCount)\s*(?:\+\+|\+=)/;
const EXITS = /process\.exit\s*\(|process\.exitCode\s*=/g;
const THROWS = /\bthrow\s+|\bassert\b/;

for (const name of files.sort()) {
  // This file is the scanner; exempting it would be the one hole that makes the
  // rule meaningless, so it is scanned like the rest.
  const src = readFileSync(join(dir, name), "utf8");
  const counter = COUNTER_STYLE.test(src);

  // 1. It has to be ABLE to fail, by either route.
  const exits = [...src.matchAll(EXITS)];
  ok(`${name} can fail the process`, exits.length > 0 || THROWS.test(src),
     "a suite member that neither exits nor throws reports problems and returns 0");

  if (!counter) continue; // throw style: the rest does not apply

  ok(`${name} has a failure gate`, exits.length > 0,
     "it counts failures and then never acts on the count");

  // 2a. An UNCONDITIONAL exit is a hard stop: everything after it never RUNS.
  //     dead-code.test.ts had one in the middle, so its eleven orphan-stylesheet
  //     cases had never executed in any run, and two of their expectations were
  //     therefore wrong when finally run.
  //
  //     Recognised by the line starting the statement itself, with no `if`
  //     before it. `process.exit(failures === 0 ? 0 : 1)` is the shape that
  //     reads like a gate and is not one — it always exits. A real gate is
  //     either indented inside an `if` block or written `if (...) process.exit`,
  //     and both are excluded here.
  //
  //     Checked separately from 2b because a file can have BOTH: adding a
  //     proper gate at the end does not revive what a mid-file stop killed, and
  //     a first version of this rule looked only at the LAST exit and therefore
  //     passed the very bug it was written for.
  for (const stop of src.matchAll(/^process\.(?:exit\s*\(|exitCode\s*=)/gm)) {
    if (stop.index === undefined) continue;
    const after = src.slice(stop.index);
    const nextLine = after.indexOf("\n");
    const rest = nextLine === -1 ? "" : after.slice(nextLine);
    const stray = ASSERTION.exec(rest);
    ok(`${name} has nothing after its unconditional exit`, stray === null,
       stray
         ? `this never runs: ${rest.slice(stray.index, stray.index + 70).replace(/\n/g, " ")}`
         : "");
  }

  // 2b. And nothing may assert after the LAST exit of any kind — those run and
  //     cannot fail, which is how four files reported failures and returned 0.
  const last = exits[exits.length - 1];
  if (last?.index !== undefined) {
    const after = src.slice(last.index + last[0].length);
    const stray = ASSERTION.exec(after);
    ok(`${name} asserts nothing after its last exit`, stray === null,
       stray
         ? `${after.slice(stray.index, stray.index + 70).replace(/\n/g, " ")}`
         : "");
  }

  // 3. A success line that prints whatever happened is a lie waiting to be
  //    read, so in this style it must be guarded by the count.
  for (const claim of src.matchAll(/console\.log\((["'`])\\n?All [^"'`]*passed\.?\1\)/g)) {
    const before = src.slice(0, claim.index);
    ok(`${name} does not claim success unconditionally`,
       /failures\s*(?:===|==)\s*0|failures\s*>\s*0|if \(failures/.test(before.slice(-400)),
       `"${claim[0].slice(0, 60)}" has no reference to the failure count near it`);
  }
}

console.log(failures === 0 ? "\nAll test-harness cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
