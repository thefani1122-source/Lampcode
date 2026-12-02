/**
 * The cached TypeScript project must never answer from stale state. Run by `npm test`.
 *
 * WHY THIS EXISTS. code-intel used to build a fresh ts.Program on every call —
 * slow, but incapable of being stale. Caching bought a measured 9.8x on repeat
 * queries (381ms → 39ms on this repo's 187 files) and in exchange introduced
 * the one failure mode the old design could not have: answering a question
 * about code that has since changed.
 *
 * A stale symbol answer is worse than a slow one. The model would be told a
 * function still exists, rewrite callers around it, and only find out at
 * compile time — and the build would blame the generated code, not the index.
 * So every case below is about invalidation, not speed: rename, delete, add,
 * revert, and eviction. Speed is measured in the benchmark; correctness is
 * pinned here.
 *
 * Synthetic files on purpose: a handful of tiny modules make each case exact
 * and the whole file fast, where running it over the real repo would prove the
 * same invariants more slowly and less precisely.
 */
import { codeIntel } from "../src/verify/code-intel.js";
import { acquireProject, projectCacheSize, releaseProject, warmCacheBytes } from "../src/verify/ts-project.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const base: Record<string, string> = {
  "src/budget.ts": "export class Budget {\n  reserve(n: number) { return n; }\n}\n",
  "src/use.ts": 'import { Budget } from "./budget.js";\nconst b = new Budget();\nexport const x = b.reserve(1);\n',
  "src/other.ts": "export const unrelated = 1;\n",
};

// ── a baseline answer, so the invalidation cases have something to differ from
releaseProject("t");
const first = codeIntel(base, { symbol: "Budget" }, "t");
ok("a symbol resolves at all", first.definition?.path === "src/budget.ts",
   `got ${JSON.stringify(first.definition)}`);
ok("and its use is found as a reference",
   first.references.some((r) => r.path === "src/use.ts"),
   `refs: ${JSON.stringify(first.references)}`);

// ── warm reuse must be real, and honest about itself ────────────────────────
releaseProject("warm");
ok("the first view of a project is not warm", acquireProject(base, "warm").warm === false);
ok("an unchanged second view is warm", acquireProject(base, "warm").warm === true);
ok("a view whose content changed is not warm",
   acquireProject({ ...base, "src/other.ts": "export const unrelated = 2;\n" }, "warm").warm === false);

// ── RENAME: the old name must stop resolving, the new one must start ────────
releaseProject("rename");
codeIntel(base, { symbol: "Budget" }, "rename"); // warm it first — that is the risk
const renamed = { ...base, "src/budget.ts": base["src/budget.ts"]!.replace("class Budget", "class Ledger") };
ok("after a rename the OLD name no longer resolves",
   codeIntel(renamed, { symbol: "Budget" }, "rename").definition === undefined);
ok("after a rename the NEW name resolves",
   codeIntel(renamed, { symbol: "Ledger" }, "rename").definition?.path === "src/budget.ts");

// ── DELETE: a removed file must leave no trace ──────────────────────────────
releaseProject("del");
codeIntel(base, { symbol: "Budget" }, "del");
const { "src/budget.ts": _removed, ...deleted } = base;
ok("after a delete the symbol is gone",
   codeIntel(deleted, { symbol: "Budget" }, "del").definition === undefined);

// ── ADD: a file that appears mid-build must be seen ─────────────────────────
releaseProject("add");
codeIntel(base, { symbol: "Added" }, "add");
const added = { ...base, "src/added.ts": "export function Added() { return 1; }\n" };
ok("a file added after the project warmed is seen",
   codeIntel(added, { symbol: "Added" }, "add").definition?.path === "src/added.ts");

// ── REVERT: the risky direction is going BACK to content already seen ──────
// `warm` is false here and that is correct: a revert differs from the previous
// call, so a file is re-parsed. What must not happen is the answer coming from
// the version in between.
releaseProject("revert");
codeIntel(base, { symbol: "Budget" }, "revert");
const bumped = { ...base, "src/budget.ts": base["src/budget.ts"]!.replace("class Budget", "class Ledger") };
codeIntel(bumped, { symbol: "Ledger" }, "revert");
ok("reverting to earlier content resolves against THAT content",
   codeIntel(base, { symbol: "Budget" }, "revert").definition?.path === "src/budget.ts");
ok("and the intermediate version does not survive the revert",
   codeIntel(base, { symbol: "Ledger" }, "revert").definition === undefined);

// ── projects stay isolated: one project's edit must not leak into another ───
releaseProject("a"); releaseProject("b");
codeIntel(base, { symbol: "Budget" }, "a");
codeIntel(deleted, { symbol: "Budget" }, "b");
ok("project A still has the symbol project B deleted",
   codeIntel(base, { symbol: "Budget" }, "a").definition?.path === "src/budget.ts");

// ── memory is bounded ──────────────────────────────────────────────────────
for (let i = 0; i < 12; i++) acquireProject(base, `evict-${i}`);
ok("the cache is bounded by MAX_PROJECTS", projectCacheSize() <= 4,
   `cache holds ${projectCacheSize()} projects`);

// ── a syntax error degrades honestly instead of silently resolving ─────────
releaseProject("broken");
const broken = { ...base, "src/use.ts": 'import { Budget } from "./budget.js";\nconst b = new Budget(' };
const brokenResult = codeIntel(broken, { symbol: "Budget" }, "broken");
ok("an unparseable file marks the result degraded", brokenResult.degraded === true);
ok("and its matches are flagged as textual, not resolved",
   brokenResult.references.every((r) => r.path !== "src/use.ts" || r.degraded === true),
   `refs: ${JSON.stringify(brokenResult.references)}`);

// ── PATH ALIASES: silently wrong before 2026-12-02 ────────────────────────
// Both sandbox templates define `@/*` and generated code uses it throughout,
// while these compiler options carried no `paths`. The same project answered 0
// references through the alias and 1 through a relative import, with
// `degraded: false` both times — so "nothing calls this" and "I cannot see
// what calls this" were indistinguishable for the import style the templates
// actually emit.
const aliased: Record<string, string> = {
  "src/lib/queryClient.ts": "export const queryClient = { tag: 1 };\n",
  "src/App.tsx": 'import { queryClient } from "@/lib/queryClient";\nexport const App = () => queryClient.tag;\n',
};
releaseProject("alias");
const aliasResult = codeIntel(aliased, { symbol: "queryClient" }, "alias");
ok("an @/ aliased import resolves with no tsconfig present (Vite template shape)",
   aliasResult.references.some((r) => r.path === "src/App.tsx"),
   `refs: ${JSON.stringify(aliasResult.references)} — the templates emit this style`);

// The Next.js template maps @/* to ./* rather than ./src/*. Both candidates
// are listed under one key, and TypeScript takes the first that exists.
const nextShape: Record<string, string> = {
  "lib/db.ts": "export const db = { tag: 2 };\n",
  "app/page.tsx": 'import { db } from "@/lib/db";\nexport default function Page() { return db.tag; }\n',
};
releaseProject("next");
ok("an @/ aliased import resolves in the Next.js template shape too",
   codeIntel(nextShape, { symbol: "db" }, "next").references.some((r) => r.path === "app/page.tsx"));

// An ingested repository brings its own aliases, which are whatever it chose.
const ownConfig: Record<string, string> = {
  // Comments and a trailing comma: a tsconfig is not strict JSON, and
  // JSON.parse rejects both, which is why TypeScript's reader is used.
  "tsconfig.json": '{\n  // project aliases\n  "compilerOptions": { "paths": { "#core/*": ["./packages/core/*"], } }\n}\n',
  "packages/core/thing.ts": "export const thing = 3;\n",
  "app/use.ts": 'import { thing } from "#core/thing";\nexport const used = thing;\n',
};
releaseProject("own");
ok("a project's own tsconfig paths are honoured, comments and all",
   codeIntel(ownConfig, { symbol: "thing" }, "own").references.some((r) => r.path === "app/use.ts"),
   "an ingested repo's aliases are its own, not the templates'");

// Defaults are APPENDED, so a project with its own paths keeps @/ working.
releaseProject("both");
ok("the defaults still apply alongside a project's own paths",
   codeIntel({ ...ownConfig, "app/two.ts": 'import { thing } from "@/packages/core/thing";\nexport const t2 = thing;\n' },
     { symbol: "thing" }, "both").references.some((r) => r.path === "app/two.ts"));

// Module resolution changing must invalidate: nothing parsed under the old
// settings can be trusted.
releaseProject("optchange");
acquireProject(aliased, "optchange");
ok("a tsconfig appearing mid-session makes the view not warm",
   acquireProject({ ...aliased, "tsconfig.json": '{"compilerOptions":{"paths":{"%x/*":["./src/*"]}}}' }, "optchange").warm === false);

// ── MEMORY, not a count: the bug measurement found ────────────────────────
// RSS grows ~37 MB per MB of source and the container limit is 1 GB, so four
// warm projects of a real repository is an OOM kill while four generated apps
// are nothing. A count cannot tell those apart.
releaseProject("big-a"); releaseProject("big-b");
const budget = warmCacheBytes().budget;
const chunk = "export const x = 1;\n".padEnd(Math.ceil(budget / 1.5), " ") + "\n";
acquireProject({ "src/big.ts": chunk }, "big-a");
acquireProject({ "src/big.ts": chunk }, "big-b");
ok("two projects that together exceed the byte budget do not both stay warm",
   warmCacheBytes().bytes <= budget,
   `holding ${warmCacheBytes().bytes} bytes against a ${budget} budget`);
ok("the project just asked for is the one kept",
   projectCacheSize() >= 1 && acquireProject({ "src/big.ts": chunk }, "big-b").warm === true,
   "evicting the caller's own project would dispose the program about to be read");

console.log(failures === 0 ? "\nAll cached-project cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
