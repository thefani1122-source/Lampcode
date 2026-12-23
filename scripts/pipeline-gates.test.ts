/**
 * Four defects in the web build loop's gates, found on 2026-12-23 by running
 * runFastBuild for free against a real Next.js template, a fake E2B driver and
 * a scripted model (`npm run e2e:web`). Run by `npm test`.
 *
 *  1. A page that CRASHES answers HTTP 500, and readiness read `status < 500`,
 *     so a running dev server looked absent: ~90 s per write, two pointless
 *     restarts, a second (billed) sandbox, and a final "not checked" in place
 *     of the crash.                                     → devServerAnswered
 *  2. tsc's failures with no `file(line,col)` — TS18003, an unreadable
 *     tsconfig, exit 127 — read as a PASS.              → typeCheckVerdict
 *  3. A page with a type error renders, the model was told "no errors" and
 *     ended its turn; types were only checked after the loop, where the repair
 *     has no tools.                                     → runProjectTypeCheck
 *  4. After a failing sweep the fix did not re-open the page for two more
 *     writes, so the done-gate objected twice, at model cost, to a crash that
 *     was already gone.                                 → autoCheckReason
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { devServerAnswered, typeCheckVerdict } from "../src/preview/e2b-service.js";
import { autoCheckReason } from "../src/verify/auto-check.js";
import { gateNudgeMessage, typeErrorLines, TYPE_ERROR_LINES, unfinishedGates } from "../src/agents/unfinished-gates.js";
import { findBrokenImports, resolveSpecifier } from "../src/verify/import-graph.js";
import { findOrphanExports } from "../src/agents/manifest-generator.js";
import { keepRevert, pathsToRevert, revertSentence, testsVerifiedAtLoopEnd, verifiedGatesAtLoopEnd } from "../src/build/repair-guard.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
function ok(name: string, value: boolean, detail = ""): void {
  if (value) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}
const strip = (src: string): string =>
  src.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

// ---------------------------------------------------------------- 1. readiness
console.log("\n1. a dev server that answers 500 is UP — the app failed, not the server");
ok("500 (a component threw) counts as the server answering", devServerAnswered(500));
ok("200, 404 and 307 count too", devServerAnswered(200) && devServerAnswered(404) && devServerAnswered(307));
ok("502 (E2B's edge: nothing listening on that port) does not", !devServerAnswered(502));
ok("nor 503 or 504", !devServerAnswered(503) && !devServerAnswered(504));
const service = strip(read("src/preview/e2b-service.ts"));
ok("the sandbox service rejects a status with `< 500` nowhere any more", !/status\s*<\s*500/.test(service));
ok("waitForServerReady asks devServerAnswered", /async function waitForServerReady[\s\S]{0,1200}if \(devServerAnswered\(res\.status\)\) return true;/.test(service));
ok("and so does ensureDevServer's probe", /serverUp = devServerAnswered\(res\.status\);/.test(service));

// ---------------------------------------------------------------- 2. tsc verdict
console.log("\n2. the type check reads tsc's exit code, not only its located errors");
const located = [{ source: "app/page.tsx", message: "TS2322: Type 'string' is not assignable to type 'number'. (line 5)" }];
ok("located errors fail", typeCheckVerdict(2, "", located).ok === false);
ok("exit 0 with nothing to report passes", typeCheckVerdict(0, "", []).ok === true && typeCheckVerdict(0, "", []).unavailable !== true);
const ts18003 = typeCheckVerdict(2, "error TS18003: No inputs were found in config file '/x/tsconfig.json'.\n", []);
ok("TS18003 with no location FAILS — it used to read as a pass", ts18003.ok === false, JSON.stringify(ts18003));
ok("and names what tsc said", ts18003.issues[0]?.source === "tsc" && /TS18003/.test(ts18003.issues[0]?.message ?? ""));
const missing = typeCheckVerdict(127, "bash: line 1: tsc: command not found", []);
ok("exit 127 is UNAVAILABLE (tsc not installed), never a pass", missing.unavailable === true && /not installed/.test(missing.reason ?? ""), JSON.stringify(missing));
const usage = typeCheckVerdict(1, "Version 5.9.3\ntsc: The TypeScript Compiler\nCOMMON COMMANDS", []);
ok("a non-zero exit with no error line is unavailable, and quotes what it said", usage.unavailable === true && /exited 1/.test(usage.reason ?? "") && /TypeScript Compiler/.test(usage.reason ?? ""));
// Behaviourally, against the real compiler: a project tsc refuses to check.
const dir = mkdtempSync(join(tmpdir(), "lampcode-tsc-"));
writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true }, include: ["src/**/*"] }));
const tscBin = join(ROOT, "node_modules", ".bin", "tsc");
const real = spawnSync(tscBin, ["--noEmit", "--pretty", "false"], { cwd: dir, encoding: "utf8" });
ok("the real tsc exits non-zero on that project", (real.status ?? 0) !== 0, `exit ${real.status}`);
ok("and its real output is read as a FAILURE, not a pass", typeCheckVerdict(real.status ?? 1, real.stdout + real.stderr, []).ok === false,
  JSON.stringify(typeCheckVerdict(real.status ?? 1, real.stdout + real.stderr, [])));
ok("runTypeCheck decides through typeCheckVerdict, with the exit code", /return typeCheckVerdict\(exitCode, stdout, issues\);/.test(service) && /exitCode = err\.exitCode;/.test(service));

// ---------------------------------------------------------------- 3. types at the break
console.log("\n3. the model is told about type errors while it still has tools");
const nudge = gateNudgeMessage(
  unfinishedGates({ checkTypes: "fail" }, { pageApplies: true, wrote: true }),
  undefined, 1, null, undefined, typeErrorLines(located),
) ?? "";
ok("a failing type check's nudge quotes the error, its file and its line", nudge.includes("app/page.tsx: TS2322") && nudge.includes("(line 5)"), nudge.slice(0, 400));
ok("and says why the page rendered anyway", /dev server does not type-check/.test(nudge));
const noTypeGate = gateNudgeMessage(
  unfinishedGates({ checkPage: "fail" }, { pageApplies: true, wrote: true }),
  undefined, 1, null, undefined, typeErrorLines(located),
) ?? "";
ok("the type errors are quoted only when the TYPE gate is the one failing", !noTypeGate.includes("TS2322"));
const many = typeErrorLines(Array.from({ length: TYPE_ERROR_LINES + 5 }, (_, i) => ({ source: `f${i}.ts`, message: `TS1: e${i}` })));
ok(`at most ${TYPE_ERROR_LINES} are quoted, and the rest are COUNTED, not dropped`, many.split("\n").length === TYPE_ERROR_LINES + 1 && many.endsWith("and 5 more."));
const dispatcher = strip(read("src/agents/dispatcher.ts"));
const callAt = dispatcher.indexOf("options.runProjectTypeCheck()");
const objectionsAt = dispatcher.indexOf("const objections = unfinishedGates(gateResults");
ok("the tool loop runs the project's type check at the break", callAt !== -1);
ok("BEFORE the objections are computed, so a failure is one", objectionsAt !== -1 && callAt < objectionsAt);
ok("an unavailable check records nothing", /if \(types && types\.unavailable !== true\)/.test(dispatcher));
ok("a stale FAIL is re-measured rather than objected to again", /gateResults\.checkTypes === "fail" && \(gateResults\.writesAfterCheckTypes \?\? 0\) > 0/.test(dispatcher));
ok("and the errors reach the nudge", /gateResults\.testFailure,\s*typesAtBreak\.errors,\s*\)/.test(dispatcher));
ok("the web build loop supplies the check", /runProjectTypeCheck: \(\) => runTypeCheck\(projectId\)/.test(strip(read("src/build/run-fast-build.ts"))));

// ---------------------------------------------------------------- 4. re-open after a failure
console.log("\n4. the write after a failing page verdict re-opens the page");
ok("a FAIL goes stale on the very next write", autoCheckReason({ checkPage: "fail", writesAfterCheckPage: 1 }) === "stale");
ok("a fail with no write since is not re-checked", autoCheckReason({ checkPage: "fail", writesAfterCheckPage: 0 }) === null);
ok("a PASS still waits for three writes", autoCheckReason({ checkPage: "pass", writesAfterCheckPage: 1 }) === null &&
  autoCheckReason({ checkPage: "pass", writesAfterCheckPage: 3 }) === "stale");
ok("an unavailable verdict is not swept on every write", autoCheckReason({ checkPage: "unavailable", writesAfterCheckPage: 1 }) === null);

// ---------------------------------------------------------------- 5. the root `@/` alias
// From the first real E2B build (2026-12-23): Next.js maps `@/*` to the ROOT,
// the import graph read it as src/ only, called `@/lib/expenses` missing while
// tsc passed, and a repair with no tools rewrote the real file from memory.
console.log("\n5. `@/` means src/ on React/Vite and the root on Next.js");
const nextApp = {
  "app/page.tsx": "import { greet } from '@/lib/greet'\nexport default function P() { return greet('x') }\n",
  "components/tracker.tsx": "import { total } from '@/lib/expenses'\nexport function Tracker() { return total }\n",
  "lib/greet.ts": "export function greet(n: string) { return n }\n",
  "lib/expenses.ts": "export const total = 1\n",
};
ok("a Next.js import through the root alias is not reported missing", findBrokenImports(nextApp).length === 0,
  JSON.stringify(findBrokenImports(nextApp)));
ok("the React/Vite meaning still resolves", resolveSpecifier("src/App.tsx", "@/lib/x", new Set(["src/lib/x.ts"])) === "src/lib/x.ts");
ok("and src/ wins when both exist, as the Vite template's tsconfig says",
  resolveSpecifier("src/App.tsx", "@/lib/x", new Set(["src/lib/x.ts", "lib/x.ts"])) === "src/lib/x.ts");
const noTarget = findBrokenImports({ "app/page.tsx": "import { F } from '@/components/fancy'\nexport default F\n" });
ok("an alias that names nothing in EITHER place is still broken", noTarget.length === 1 && noTarget[0]?.specifier === "@/components/fancy");
const orphanApp = {
  "app/page.tsx": "import { Tracker } from '@/components/tracker'\nexport default function P() { return Tracker }\n",
  "components/tracker.tsx": "export function Tracker() { return null }\n",
  "components/unused.tsx": "export function Unused() { return null }\n",
};
const orphans = findOrphanExports(orphanApp).map((x) => `${x.path}:${x.name}`);
ok("an export used only through `@/` is not an orphan", !orphans.includes("components/tracker.tsx:Tracker"), JSON.stringify(orphans));
ok("an export nothing imports still is one", orphans.includes("components/unused.tsx:Unused"), JSON.stringify(orphans));

// ---------------------------------------------------------------- 6. edit_file re-opens the page
// The same real build: the model fixed a failing page with edit_file, which
// never re-opened it, spent two nudge rounds, then rewrote the whole file with
// write_files only so that it would be looked at.
console.log("\n6. a fix made with edit_file is looked at, as one made with write_files is");
const editSrc = strip(read("src/agents/tools/edit-file.ts"));
const writeSrc = strip(read("src/agents/tools/write-files.ts"));
ok("edit_file returns the shared after-write sweep", /return sweepAfterWrite\(ctx, projectId, url, /.test(editSrc));
ok("write_files returns the same one", /return sweepAfterWrite\(ctx, projectId, url, head\)/.test(writeSrc));
ok("and only that function runs the sweep", (writeSrc.match(/runPageSweep\(/g) ?? []).length === 1 && !/runPageSweep\(/.test(editSrc));

// ---------------------------------------------------------------- 7. the repair guard
// The same real build: the suite passed in the loop, a tool-less post-loop
// repair rewrote a module from memory, and the build ended with it failing.
console.log("\n7. a post-loop repair cannot make a verified suite, type check or page fail");
ok("a pass with nothing written since is verified", testsVerifiedAtLoopEnd({ checkTests: "pass", writesAfterCheckTests: 0 }));
ok("and so is a pass whose counter was never set", testsVerifiedAtLoopEnd({ checkTests: "pass" }));
ok("a pass followed by a write verifies nothing", !testsVerifiedAtLoopEnd({ checkTests: "pass", writesAfterCheckTests: 1 }));
ok("neither do fail, none, unavailable or never",
  ["fail", "none", "unavailable", "never", undefined].every((v) => !testsVerifiedAtLoopEnd({ checkTests: v, writesAfterCheckTests: 0 })));
const verified = { "lib/a.ts": "A", "lib/b.ts": "B", "app/page.tsx": "P" };
const repairedSet = { "lib/a.ts": "A2", "app/page.tsx": "P", "lib/new.ts": "N" };
ok("it reverts what the repairs changed AND what they removed", JSON.stringify(pathsToRevert(verified, repairedSet)) === JSON.stringify(["lib/a.ts", "lib/b.ts"]),
  JSON.stringify(pathsToRevert(verified, repairedSet)));
ok("and never a file they added", !pathsToRevert(verified, repairedSet).includes("lib/new.ts"));
ok("nothing to revert when nothing changed", pathsToRevert(verified, { ...verified }).length === 0);
ok("the sentence names the files, and counts past three", revertSentence(["a", "b", "c", "d", "e"]).includes("a, b, c and 2 more"));
ok("and what broke", revertSentence(["a"], ["types", "page"]).includes("broke the type check and the page"));
ok("every gate that passed on the loop's files with nothing since is verified",
  JSON.stringify(verifiedGatesAtLoopEnd({ checkTests: "pass", checkTypes: "pass", writesAfterCheckTypes: 0, checkPage: "pass", writesAfterCheckPage: 0 })) === JSON.stringify(["tests", "types", "page"]));
ok("a stale type or page pass is not",
  verifiedGatesAtLoopEnd({ checkTypes: "pass", writesAfterCheckTypes: 1, checkPage: "pass", writesAfterCheckPage: 2 }).length === 0);
ok("not-applicable, unavailable and fail verify nothing",
  verifiedGatesAtLoopEnd({ checkTests: "none", checkTypes: "unavailable", checkPage: "not-applicable" }).length === 0 &&
  verifiedGatesAtLoopEnd({ checkTypes: "fail", checkPage: "fail" }).length === 0);
ok("a revert is kept when every gate that failed now passes", keepRevert({ tests: "fail" }, { tests: "pass", types: "pass", page: "pass" }));
ok("not when the failure stays", !keepRevert({ tests: "fail" }, { tests: "fail", types: "pass" }));
ok("not when it cannot be measured — unknown is not a pass", !keepRevert({ page: "fail" }, { page: "unknown" }));
ok("not when it trades one failure for another", !keepRevert({ tests: "fail" }, { tests: "pass", page: "fail" }));
ok("and never when nothing failed", !keepRevert({ tests: "pass", types: "pass" }, { tests: "pass", types: "pass" }));
const build = strip(read("src/build/run-fast-build.ts"));
const snapAt = build.indexOf("const loopVerifiedFiles");
const firstRepairAt = build.indexOf("Syntax errors or orphan exports — dispatching fix");
ok("the verified snapshot is taken", snapAt !== -1);
ok("BEFORE the first post-loop repair", firstRepairAt !== -1 && snapAt < firstRepairAt);
ok("and copied, since repairs edit the objects they are handed", /\? \{ \.\.\.currentProjectFiles\(/.test(build));
ok("the guard runs before EVERY freshness pass",
  (build.match(/await revalidateStaleGates\(\);/g) ?? []).length === (build.match(/await guardVerifiedGates\(\);\s*await revalidateStaleGates\(\);/g) ?? []).length &&
  (build.match(/await revalidateStaleGates\(\);/g) ?? []).length >= 2);
ok("it guards every gate the loop verified", /const loopVerifiedGates = verifiedGatesAtLoopEnd\(result\.gateResults\);/.test(build) &&
  /for \(const gate of loopVerifiedGates\)/.test(build));
ok("a revert is kept only by keepRevert", /if \(keepRevert\(before, after\)\) \{/.test(build));
ok("otherwise the repairs are put back", /"verified-gates-revert-undone"/.test(build));
ok("and nothing is reverted unless a verified gate fails now", /if \(broke\.length === 0\) \{/.test(build));
ok("the freshness pass and the guard measure the page through one function",
  (build.match(/await measurePage\(\)/g) ?? []).length === 2 && (build.match(/checkRender\(/g) ?? []).length === 1);

console.log(failures === 0 ? "\nAll pipeline-gate checks passed." : `\n${failures} pipeline-gate check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
