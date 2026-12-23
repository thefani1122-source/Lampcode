/**
 * The dead-code cut, made by program. Run by `npm test`.
 *
 * Until 2026-12-23 the cut was a model dispatch with no tools that returned
 * whole files; the real E2B build of that day paid for a rewrite of a 59-line
 * file to remove three `export` keywords. `src/verify/dead-code-cut.ts` makes
 * the same edits with the TypeScript parser. These cases pin what each kind
 * becomes, that nothing else moves, and that every uncertain case leaves the
 * file alone.
 */
import { cutDeadCode } from "../src/verify/dead-code-cut.js";
import { findDeadCode, type DeadCodeFinding } from "../src/verify/dead-code.js";
import { readFileSync } from "node:fs";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}
const f = (path: string, kind: DeadCodeFinding["kind"], symbol: string): DeadCodeFinding =>
  ({ path, kind, symbol, detail: "" });

// ── unused imports ─────────────────────────────────────────────────────────
{
  const src = `import { a, b, c } from "./x";\nexport const y = a + c;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unused-import", "b")]);
  ok("one binding leaves a named import, the others stay", r.code === `import { a, c } from "./x";\nexport const y = a + c;\n`, JSON.stringify(r.code));
  ok("…and it is reported as applied", r.applied.length === 1 && r.applied[0]!.action === "removed-import");
}
{
  const src = `import { a } from "./x";\nimport { keep } from "./k";\n\nexport const y = keep;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unused-import", "a")]);
  ok("an import left with no bindings goes, line and all, in TypeScript",
     r.code === `import { keep } from "./k";\n\nexport const y = keep;\n`, JSON.stringify(r.code));
}
{
  const src = `import { a } from "./polyfill.js";\nexport const y = 1;\n`;
  const r = cutDeadCode("m.js", src, [f("m.js", "unused-import", "a")]);
  ok("…but becomes a bare import in JavaScript, where side effects still run",
     r.code === `import "./polyfill.js";\nexport const y = 1;\n`, JSON.stringify(r.code));
}
{
  const src = `import React, { useState } from "react";\nexport function C() { return useState(0); }\n`;
  const r = cutDeadCode("c.tsx", src, [f("c.tsx", "unused-import", "React")]);
  ok("an unused default goes and the named binding stays",
     r.code.startsWith(`import { useState } from "react";\n`), JSON.stringify(r.code));
}
{
  const src = `import type { T, U } from "./types";\nexport const y: U = 1 as U;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unused-import", "T")]);
  ok("a type-only import keeps its `type`", r.code.startsWith(`import type { U } from "./types";`), JSON.stringify(r.code));
}
{
  const src = `import { a as alias, b } from "./x";\nexport const y = b;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unused-import", "alias")]);
  ok("an aliased binding is matched by its LOCAL name", r.code.startsWith(`import { b } from "./x";`), JSON.stringify(r.code));
}
{
  const src = `import * as ns from "./x";\nexport const y = 1;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unused-import", "ns")]);
  ok("an unused namespace import goes", r.code === `export const y = 1;\n`, JSON.stringify(r.code));
}
{
  const src = `import "./side-effect.css";\nexport const y = 1;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unused-import", "anything")]);
  ok("a side-effect import is never touched, and the finding is skipped by name",
     r.code === src && r.skipped.some((s) => s.symbol === "anything"));
}

// ── unreferenced exports ───────────────────────────────────────────────────
{
  // The real build's case: types nothing else imports, used inside the file.
  const src =
    `export interface Expense { cents: number }\n` +
    `export type Total = { cents: number };\n` +
    `export function total(list: Expense[]): Total { return { cents: list.reduce((n, e) => n + e.cents, 0) }; }\n`;
  const r = cutDeadCode("lib/expenses.ts", src, [
    f("lib/expenses.ts", "unreferenced-export", "Expense"),
    f("lib/expenses.ts", "unreferenced-export", "Total"),
  ]);
  ok("an export the file still uses loses only its `export`",
     r.code ===
       `interface Expense { cents: number }\n` +
       `type Total = { cents: number };\n` +
       `export function total(list: Expense[]): Total { return { cents: list.reduce((n, e) => n + e.cents, 0) }; }\n`,
     JSON.stringify(r.code));
  ok("…and says so", r.applied.every((a) => a.action === "removed-export-keyword") && r.applied.length === 2);
}
{
  const src =
    `export function live() { return 1; }\n` +
    `\n` +
    `/** The old version, replaced by live(). */\n` +
    `export function legacy() {\n  return 0;\n}\n` +
    `export const after = live();\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unreferenced-export", "legacy")]);
  ok("an export nothing uses, here or elsewhere, goes with its doc comment",
     r.code === `export function live() { return 1; }\n\nexport const after = live();\n`, JSON.stringify(r.code));
  ok("…recorded as a removed declaration", r.applied[0]?.action === "removed-declaration");
}
{
  const src = `const a = 1;\nconst b = 2;\nexport { a, b };\nexport const c = a + b;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unreferenced-export", "a")]);
  ok("a name leaves an export list and the declaration stays",
     r.code === `const a = 1;\nconst b = 2;\nexport { b };\nexport const c = a + b;\n`, JSON.stringify(r.code));
}
{
  const src = `export { gone } from "./elsewhere";\nexport const kept = 1;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unreferenced-export", "gone")]);
  ok("a re-export whose only name goes is removed whole", r.code === `export const kept = 1;\n`, JSON.stringify(r.code));
}

// ── fail closed ────────────────────────────────────────────────────────────
{
  const src = `export const a = 1, b = 2;\nexport const c = b;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unreferenced-export", "a")]);
  ok("a name sharing its statement with another is SKIPPED, not split", r.code === src && r.skipped.length === 1, JSON.stringify(r));
}
{
  const src = `export function o(a: string): string;\nexport function o(a: number): number;\nexport function o(a: any) { return a; }\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unreferenced-export", "o")]);
  ok("an overloaded function is skipped", r.code === src && r.skipped.length === 1);
}
{
  const src = `export interface Merged { a: 1 }\nexport interface Merged { b: 2 }\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unreferenced-export", "Merged")]);
  ok("a merged declaration is skipped", r.code === src);
}
{
  // Declared twice, exported once: the declaration-count guard is what stops
  // this — the "exported in one place" check above passes it.
  const src = `export interface Half { b: 2 }\ninterface Half { a: 1 }\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unreferenced-export", "Half")]);
  ok("a merge exported from only one of its halves is skipped too", r.code === src && r.skipped.length === 1, JSON.stringify(r));
}
{
  const src = `export default function Page() { return null; }\n`;
  const r = cutDeadCode("app/page.tsx", src, [f("app/page.tsx", "unreferenced-export", "Page")]);
  ok("a default export is never cut", r.code === src && r.skipped.length === 1);
}
{
  const src = `export const kept = 1;\n`;
  const r = cutDeadCode("m.ts", src, [f("m.ts", "unreferenced-export", "notHere")]);
  ok("a symbol that is not in the file is skipped by name", r.code === src && r.skipped[0]?.symbol === "notHere");
}
{
  const src = `export function View() { return <div/>; }\n`;
  const r = cutDeadCode("v.tsx", src, [f("v.tsx", "never-rendered", "View"), f("v.css", "orphan-stylesheet", "v.css")]);
  ok("never-rendered is never cut, and another file's finding is ignored", r.code === src && r.skipped.length === 1 && r.skipped[0]!.kind === "never-rendered");
}
{
  const src = `import { a } from "./x";\nexport const y = 1;\n`;
  const r = cutDeadCode("m.ts", src, []);
  ok("no findings, no change", r.code === src && r.applied.length === 0);
}

{
  // The real build of 2026-12-23 lost its <title>: the finder had called this
  // unreferenced. Even handed such a finding, the cut leaves it.
  const src = `import type { Metadata } from 'next'\nexport const metadata: Metadata = { title: 'tally.' }\nexport default function L() { return null }\n`;
  const r = cutDeadCode("app/layout.tsx", src, [f("app/layout.tsx", "unreferenced-export", "metadata")]);
  ok("an export in a file the framework loads by convention is never cut", r.code === src && r.skipped.length === 1, JSON.stringify(r));
}

// ── round trip: what the finder reported, the cut removes, and nothing more ─
{
  const files: Record<string, string> = {
    "app/page.tsx": `import { Tracker } from "../components/tracker";\nexport default function Page() { return <Tracker/>; }\n`,
    "components/tracker.tsx":
      `import { useState, useEffect } from "react";\n` +
      `import { total, type Expense } from "../lib/expenses";\n` +
      `export function Tracker() { const [list] = useState<Expense[]>([]); return <p>{total(list)}</p>; }\n`,
    "lib/expenses.ts":
      `export interface Expense { cents: number }\n` +
      `export function total(list: Expense[]) { return list.reduce((n, e) => n + e.cents, 0); }\n` +
      `export function oldTotal(list: Expense[]) { let n = 0; for (const e of list) n += e.cents; return n; }\n`,
  };
  const found = findDeadCode(files).filter((x) => x.kind === "unused-import" || x.kind === "unreferenced-export");
  ok("the finder sees the unused hook and the superseded function",
     found.some((x) => x.symbol === "useEffect") && found.some((x) => x.symbol === "oldTotal"),
     JSON.stringify(found.map((x) => `${x.kind}:${x.path}:${x.symbol}`)));
  const after: Record<string, string> = { ...files };
  for (const path of Object.keys(files)) after[path] = cutDeadCode(path, files[path]!, found).code;
  const left = findDeadCode(after).filter((x) => x.kind === "unused-import" || x.kind === "unreferenced-export");
  ok("after the cut the finder reports none of them", left.length === 0, JSON.stringify(left.map((x) => x.symbol)));
  ok("the live code is untouched", after["app/page.tsx"] === files["app/page.tsx"] &&
     after["lib/expenses.ts"]!.includes("export function total(") && after["components/tracker.tsx"]!.includes("useState"));
}

// ── the build loop uses it, and no longer pays a model to do it ────────────
{
  const src = readFileSync(new URL("../src/build/run-fast-build.ts", import.meta.url), "utf8")
    .split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
  const start = src.indexOf("const CUTTABLE = new Set<DeadCodeKind>");
  const end = src.indexOf("await uploadProjectFiles(projectId, syncMap)", start);
  const block = start >= 0 && end > start ? src.slice(start, end) : "";
  ok("the cut block is found", block.length > 500, `start=${start} end=${end}`);
  ok("the cut calls cutDeadCode", block.includes("cutDeadCode("));
  ok("…and dispatches no model", !block.includes("dispatcher.dispatch("));
  ok("…and still type-checks before and after, with its revert", block.includes("typesBefore") && block.includes("typesAfter") && block.includes('"dead-code-cut-revert"'));
}

console.log(failures === 0 ? "\nAll dead-code-cut cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
