/**
 * A focused review, for a pull request. Run by `npm test`.
 *
 * The reason this is a scope and not a replacement: "review my code", "find
 * the weak points" and "understand this system" are questions about the whole
 * project, and narrowing them answers a different question than the one asked.
 * Only a specific change — a PR's files, or files just edited — earns a narrow
 * review. These cases hold that line in both directions, and they hold the
 * accounting: a file left out of scope was not read AT ALL, which is a
 * different fact from "reviewed and clean", and the module's whole reason for
 * existing is that nobody gets to blur the two.
 */
import { readFileSync } from "node:fs";
import { focusedUnits, formatReview, reviewProject, type ReviewResult } from "../src/verify/code-review.js";
import type { AgentDispatcher } from "../src/agents/dispatcher.js";
import { enumerateUnits } from "../src/verify/review-units.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

// a.ts is imported by b.ts; c.ts and d.ts are unrelated to it.
const files: Record<string, string> = {
  "src/a.ts": "export function a() { return 1; }\n",
  "src/b.ts": "import { a } from './a.js';\nexport function b() { return a() + 1; }\n",
  "src/c.ts": "export function c() { return 3; }\n",
  "src/d.ts": "import { c } from './c.js';\nexport function d() { return c(); }\n",
};
const units = enumerateUnits(files);

// ═══ 1. No focus is the whole project, unchanged ═══════════════════════════
{
  const all = focusedUnits(units, undefined);
  ok("no focus reviews everything", all.units.length === units.length && all.outOfScope === 0,
     `${all.units.length} of ${units.length}`);
  const empty = focusedUnits(units, []);
  ok("an empty focus is the same as none", empty.units.length === units.length && empty.outOfScope === 0);
}

// ═══ 2. A focus brings its blast radius ════════════════════════════════════
{
  const scoped = focusedUnits(units, ["src/a.ts"]);
  const paths = scoped.units.map((u) => u.path);
  ok("the focused file is reviewed", paths.includes("src/a.ts"), JSON.stringify(paths));
  ok("and so is the file that imports it — a change's bugs land in its callers",
     paths.includes("src/b.ts"), JSON.stringify(paths));
  ok("unrelated files are left out", !paths.includes("src/c.ts") && !paths.includes("src/d.ts"),
     JSON.stringify(paths));
  ok("and they are COUNTED as left out, not forgotten", scoped.outOfScope === 2, String(scoped.outOfScope));
  ok("the changed file comes first, so a budget that runs out spares the diff",
     paths[0] === "src/a.ts", JSON.stringify(paths));
}

// ═══ 3. Paths compare equal however they are written ═══════════════════════
{
  ok("a ./-prefixed path still matches",
     focusedUnits(units, ["./src/a.ts"]).units.some((u) => u.path === "src/a.ts"));
  ok("a /-prefixed path still matches",
     focusedUnits(units, ["/src/a.ts"]).units.some((u) => u.path === "src/a.ts"));
}

// ═══ 4. A focus that matches nothing reviews everything ════════════════════
{
  // A stale path out of a diff is an ordinary mistake. Reviewing zero files
  // and reporting "clean" is the worst outcome this module can produce, so a
  // focus nobody recognises falls back to the whole project rather than to
  // nothing.
  const stale = focusedUnits(units, ["src/deleted-last-week.ts"]);
  ok("a focus matching no file falls back to the whole project, never to nothing",
     stale.units.length === units.length && stale.outOfScope === 0, String(stale.units.length));
}

// ═══ 5. The accounting always adds up ══════════════════════════════════════
{
  const scoped = focusedUnits(units, ["src/a.ts"]);
  ok("total = in-scope + out-of-scope, so a narrow scope cannot flatter the ratio",
     scoped.units.length + scoped.outOfScope === units.length,
     `${scoped.units.length} + ${scoped.outOfScope} vs ${units.length}`);
}

// ═══ 5b. And it adds up in reviewProject itself, not just in the helper ════
{
  // A canary proved this needed its own case: changing `total` to the in-scope
  // count instead of the whole project left every assertion above green, and
  // that single number is what turns "reviewed 4 of 40" into "reviewed 4 of 4"
  // — exactly the overstatement this module exists to prevent. Testing the
  // helper in isolation could never catch it, so this runs the real function
  // with a dispatcher that always fails: every in-scope unit comes back
  // `unreviewed`, which is enough to check the arithmetic without a model.
  const failing = {
    dispatch: async () => { throw new Error("no model in a test"); },
  } as unknown as AgentDispatcher;

  const result = await reviewProject({
    dispatcher: failing,
    files,
    sessionId: "", userId: "u", projectId: "p", provider: "modal",
    focus: ["src/a.ts"],
  });
  const c = result.coverage;
  ok("total stays the WHOLE project on a focused review — 4 of 40, never 4 of 4",
     c.total === units.length, JSON.stringify(c));
  ok("the out-of-scope files are counted there too", c.outOfScope === 2, JSON.stringify(c));
  ok("and every file is accounted for exactly once",
     c.deep + c.cheapOnly + c.unreviewed + c.outOfScope === c.total, JSON.stringify(c));
  ok("the free findings still cover the whole project, focus or not",
     result.prePass.every((f) => typeof f.path === "string"));
}

// ═══ 6. The report says what was not read ══════════════════════════════════
{
  const result: ReviewResult = {
    findings: [],
    prePass: [],
    coverage: { total: 40, deep: 4, cheapOnly: 0, unreviewed: 0, truncated: 0, outOfScope: 36 },
    droppedUncorroborated: 0,
    costUsd: 0,
  };
  const out = formatReview(result);
  ok("the out-of-scope count is printed", /36 file\(s\) were OUTSIDE/.test(out), out);
  ok("and it says they were not read at all",
     /not read at all/.test(out), out);
  ok("and it says what to run for a whole-project answer",
     /run it again with no file list/.test(out), out);

  const whole: ReviewResult = { ...result, coverage: { ...result.coverage, outOfScope: 0, total: 4 } };
  ok("a whole-project review says nothing about scope", !/OUTSIDE/.test(formatReview(whole)));
}

// ═══ 7. Wiring, and the instruction the model reads ════════════════════════
{
  const tool = readFileSync("src/agents/tools/review-code.ts", "utf8");
  ok("the tool forwards `paths` as the focus", /\.\.\.\(focus\.length === 0 \? \{\} : \{ focus \}\)/.test(tool));
  ok("non-string entries are dropped rather than passed through",
     /typeof p === "string"/.test(tool));

  const defs = readFileSync("src/agents/tools.ts", "utf8");
  const at = defs.indexOf('name: "review_code"');
  const block = defs.slice(at, at + 3000);
  ok("`paths` is offered on review_code", /paths: \{/.test(block));
  ok("the description tells the model to OMIT it for a whole-project ask",
     /review my code/.test(block) && /find the weak points/.test(block) && /understand this/.test(block),
     block.slice(0, 200));
  ok("and to pass it only for a specific change",
     /pull request/.test(block) && /get_pull_request_files/.test(block));
}

console.log(failures === 0 ? "\nAll review-scope cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
