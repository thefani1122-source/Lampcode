/**
 * The spend ceilings, and the one way they can silently stop existing.
 *
 * `MAX_BUILD_COST_USD` and `QUERY_MAX_COST_USD` are read from the environment.
 * Read with `parseFloat` alone — which is how the build ceiling was read until
 * 2026-12-07 — a value that is not a number gives NaN, and the guard that uses
 * it is `cumulativeUsd + loopCostUsd >= maxUsd`. Every comparison against NaN
 * is false, so a typo in a deployment variable does not fail loudly or fall
 * back: it removes the ceiling and the build spends without limit. That is the
 * owner's money, so it gets cases.
 *
 * Neither default value is asserted as a policy here beyond its current number.
 * What is asserted is that a bad value can never read as "no limit".
 */
import { readFileSync } from "node:fs";
import { costCeiling } from "../src/server/cost-ceiling.js";

let failures = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const build = readFileSync(new URL("../src/build/run-fast-build.ts", import.meta.url), "utf8");
const helperRaw = readFileSync(new URL("../src/server/cost-ceiling.ts", import.meta.url), "utf8");

/** Comments stripped before matching. The same trap caught in
 *  tool-result-contract.test.ts on the same day: the helper's docstring
 *  explains the `parseFloat` bug in prose, so a check for "no parseFloat
 *  anywhere" matched the WORD in the comment and failed over the explanation
 *  of the thing it was verifying is gone. A guard a comment can break is as
 *  bad as one a comment can satisfy. */
const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

const helper = stripComments(helperRaw);

// ── the parse ────────────────────────────────────────────────────────────────

ok(
  "both ceilings go through one helper rather than a bare parseFloat",
  /const QUERY_MAX_COST_USD = costCeiling\("QUERY_MAX_COST_USD", 0\.50\);/.test(build) &&
    /const MAX_BUILD_COST_USD = costCeiling\("MAX_BUILD_COST_USD", 1\.0\);/.test(build),
);

ok(
  "no spend ceiling is read with parseFloat any more",
  !/COST_USD = process\.env\[[^\]]+\]\s*\n?\s*\? parseFloat/.test(build),
);

// What the helper DOES is covered by the behavioural cases at the bottom of
// this file, which is the right place for it — the bug being replaced was a
// parse that turned a typo into "no limit", and no regex can prove that is
// gone. Two things are still worth asserting about the source:

// The helper must not be reachable only through build.ts, or it cannot be
// tested without importing the server.
ok(
  "the helper lives in a module a test can import on its own",
  /export function costCeiling\(/.test(helper),
);

// `parseFloat` is the specific call that caused this. Pinned by name so it
// cannot come back as a convenience anywhere in the ceiling path.
ok(
  "no ceiling anywhere is read with parseFloat",
  !/parseFloat/.test(helper) && !/parseFloat\(process\.env/.test(build),
);
ok(
  "and the stripping that check depends on really works",
  !helper.includes("owner's money") && helperRaw.includes("owner's money"),
);

// ── the query ceiling is named, and still 0.10 ───────────────────────────────

ok(
  "the query ceiling is a named constant, not an inline literal",
  /maxUsd: QUERY_MAX_COST_USD/.test(build) && !/maxUsd: [0-9]/.test(build),
);

// Both ceilings are pinned to their current numbers. This is the owner's money:
// these two cases are what make a change to either one a deliberate act with a
// reason attached, rather than a drive-by edit nobody reviews.
ok(
  "the query ceiling is 0.50, raised from 0.10 on 2026-12-08",
  /"QUERY_MAX_COST_USD", 0\.50\)/.test(build),
);
ok("the build ceiling default is unchanged at 1.0", /"MAX_BUILD_COST_USD", 1\.0\)/.test(build));

// The query ceiling must stay well under the build ceiling: one question
// costing what a whole build costs is a pricing mistake, not a generous limit.
// Read from the source so the relationship cannot drift silently.
{
  const q = build.match(/"QUERY_MAX_COST_USD", ([0-9.]+)\)/)?.[1];
  const b = build.match(/"MAX_BUILD_COST_USD", ([0-9.]+)\)/)?.[1];
  ok("both defaults are readable", q !== undefined && b !== undefined);
  // Against the build DEFAULT, not production's 3.0 override: the default is
  // what a deployment that tunes nothing gets, and a question that may cost as
  // much as a whole build there is a pricing mistake, not a generous limit.
  // This is the case that stopped 1.00 going in.
  ok(
    "a query turn may cost at most half of what a build may",
    Number(q) <= Number(b) / 2 + 1e-9,
    `query ${q} vs build default ${b}`,
  );
}

// ── the query turn's cost is recorded ────────────────────────────────────────
//
// The reason the number could not be chosen: every query row from 2026-11-04
// to 2026-12-06 reads usage_usd 0.00, because this branch never wrote it. The
// money was always deducted (deductUsage, per dispatch, in dispatcher.ts) --
// what was missing is the per-session record that billing.ts sums and that is
// the only place a query turn's cost can be read back.

ok(
  "the query branch computes its usage with the same margin as the build path",
  /const queryUsageUsd = queryDispatchResult\.costUsd \* config\.USAGE_MARGIN_MULTIPLIER;/.test(build),
);

// `usageUsd: queryUsageUsd` appears TWICE in the source — once on the write
// that records the turn and once in the log line — so matching the bare string
// proved nothing: a canary that deleted the database write left the log's copy
// behind and this stayed green.
//
// It used to be pinned to `.set({ … })`, the Drizzle call, and went red on
// 2026-12-17 when the build loop's persistence moved behind `BuildStore` —
// with the cost still reaching the session row, through
// `buildStore().finishQueryTurn`. That is the SEVENTH case this month to pin
// HOW instead of WHAT (bite #35). Re-pinned to the property: the figure must
// reach the call that records the turn, and must travel on the same call as
// the status so one cannot land without the other.
ok(
  "and writes it onto the session row, not merely into the log",
  /finishQueryTurn\([^)]*usageUsd: queryUsageUsd,/s.test(build),
);

ok(
  "the write happens on the same call as the status, so one cannot land without the other",
  /status: answered \? "success" : "completed",\s*\n\s*usageUsd: queryUsageUsd,/.test(build),
);

// Whether the turn hit the ceiling is the figure a decision to raise it needs.
// A cost with no ceiling beside it cannot answer "was 0.10 too low?".
ok(
  "the log line carries the cost, the ceiling, and whether the ceiling was hit",
  /"\[query\] turn cost"/.test(build) &&
    /ceilingUsd: QUERY_MAX_COST_USD,/.test(build) &&
    /budgetExhausted: queryDispatchResult\.budgetExhausted,/.test(build),
);

// The margin must be applied exactly once. Applying it twice would overstate
// every query turn, and the first thing anyone does with this column is compare
// it against the build path's.
// Counting occurrences of the prefix did not work either: a second
// `* config.USAGE_MARGIN_MULTIPLIER` appended to the same expression still
// leaves exactly one match of the prefix, so a canary that doubled the margin
// stayed green. Anchor the whole assignment to its semicolon instead.
// Scoped to the query line. Three places legitimately apply the margin — this
// one, the post-build repair reconciliation, and the build total — so a
// file-wide count says nothing. The line itself is what must carry exactly one.
{
  const line = build
    .split("\n")
    .find((l) => l.includes("const queryUsageUsd ="));
  ok("the query usage line exists", line !== undefined);
  ok(
    "the margin is applied once on the query path, not twice",
    (line?.match(/USAGE_MARGIN_MULTIPLIER/g) ?? []).length === 1,
    `line: ${line ?? "(not found)"}`,
  );
  ok(
    "and it is the dispatch's own cost that is margined, not an already-margined figure",
    line?.includes("queryDispatchResult.costUsd * config.USAGE_MARGIN_MULTIPLIER;") === true,
  );
}

// ── costCeiling itself ───────────────────────────────────────────────────────
//
// The source assertions above pin that the helper is USED. These pin what it
// DOES, which is the part that matters: the bug this replaces was not a missing
// call, it was a parse that turned a typo into "no limit".

function ceiling(value: string | undefined): { got: number; warned: string[] } {
  const warned: string[] = [];
  const got = costCeiling(
    "LIMIT",
    2.5,
    (m) => warned.push(m),
    value === undefined ? {} : { LIMIT: value },
  );
  return { got, warned };
}

function eq(name: string, got: unknown, want: unknown): void {
  ok(name, JSON.stringify(got) === JSON.stringify(want),
    `got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}

// The whole point. Each of these used to BE the ceiling, as NaN, which disabled
// it — `cumulativeUsd + loopCostUsd >= NaN` is false for every possible spend.
for (const bad of ["three", "", "   ", "$3", "3,0", "abc1", "NaN", "Infinity", "-Infinity"]) {
  eq(`a ceiling of ${JSON.stringify(bad)} falls back rather than becoming NaN`, ceiling(bad).got, 2.5);
}
ok(
  "the fallback is never NaN for any of those",
  ["three", "$3", "3,0", "NaN", "Infinity"].every((b) => Number.isFinite(ceiling(b).got)),
);

// A ceiling of zero or less is the opposite failure: it stops every turn before
// it starts, which a user reads as the product being broken.
for (const bad of ["0", "0.0", "-1", "-0.5"]) {
  eq(`a ceiling of ${JSON.stringify(bad)} falls back`, ceiling(bad).got, 2.5);
}

// What a person would plausibly write must be accepted, or this helper becomes
// its own outage.
eq("a plain number is taken", ceiling("3").got, 3);
eq("a decimal is taken", ceiling("0.25").got, 0.25);
eq("surrounding whitespace is tolerated", ceiling("  1.5\n").got, 1.5);
eq("a leading plus is tolerated", ceiling("+4").got, 4);
eq("an exponent is tolerated", ceiling("1e-2").got, 0.01);

// `parseFloat` would return 3 here, silently accepting a value whose author
// meant something else. A ceiling should be a number or a complaint.
eq("a number with a trailing unit is rejected, not truncated", ceiling("3.0 dollars").got, 2.5);
eq("a number with a leading unit is rejected", ceiling("usd 3").got, 2.5);

// Unset and blank are the normal case on a deployment that never set the
// variable, so they must be quiet; a typo must not be.
eq("an unset variable is quiet", ceiling(undefined).warned, []);
eq("a blank variable is quiet", ceiling("   ").warned, []);
ok("a typo is reported", ceiling("three").warned.length === 1);
ok(
  "the warning names the variable and the value, so it can be found and fixed",
  ceiling("three").warned[0]?.includes("LIMIT") === true &&
    ceiling("three").warned[0]?.includes("three") === true,
);
ok(
  "and says what would have happened, because NaN disabling a ceiling is not obvious",
  ceiling("three").warned[0]?.includes("DISABLE") === true,
);

// A valid value is not warned about. A warning on every boot would be noise
// that teaches people to ignore the one that matters.
eq("a valid value warns about nothing", ceiling("3").warned, []);

// The guard the ceiling feeds is `spend >= maxUsd`. Pin that the returned value
// is always usable in it — this is the actual property the whole module exists
// for, stated as the comparison that was broken.
ok(
  "every returned ceiling stops some spend",
  ["three", "0", "-1", "3", "0.25", undefined, "", "3.0 dollars"]
    .every((v) => 1e9 >= ceiling(v as string | undefined).got),
);

console.log(failures === 0 ? "\nAll cost-ceiling cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
