/**
 * Cases for the dead-code analyser. Run by `npm test`.
 *
 * The property these protect is PRECISION, not recall. The response to a
 * dead-code finding is deleting code, so a false positive costs a working app
 * while a missed finding costs a few stale lines. Every rule is therefore
 * written to under-report, and most of the cases below assert that something
 * which LOOKS dead is left alone.
 */

import { readFileSync } from "node:fs";
import {
  findDeadCode,
  tallyDeadCode,
  formatDeadCode,
  parseImports,
  parseNamedExports,
  stripComments,
  identifierCount,
  isConventionEntry,
} from "../src/verify/dead-code.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}
// `detail` is printed only on failure. It used to be absent while ten call
// sites passed one anyway: TypeScript would have said so, but this file is
// checked by `npm run typecheck`, not by `tsc -p tsconfig.json`, and the
// evidence those calls meant to show was being dropped on the floor.
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const kinds = (files: Record<string, string>) =>
  findDeadCode(files).map((f) => `${f.kind}:${f.path}:${f.symbol}`);

// ── parsing ──────────────────────────────────────────────────────────────────

check(
  "parseImports: named, renamed, default and namespace",
  parseImports(
    `import React from "react"\n` +
    `import { useState, useEffect as fx } from "react"\n` +
    `import * as path from "node:path"\n` +
    `import type { Note } from "./types"\n`,
  ).map((b) => b.local).sort(),
  ["Note", "React", "fx", "path", "useState"],
);

// A side-effect import binds nothing, and is not dead merely because no
// identifier refers to it — a stylesheet import is the common case.
check(
  "parseImports: a side-effect import yields no binding",
  parseImports(`import "./styles.css"`),
  [],
);

check(
  "parseNamedExports: declarations and braced re-exports",
  parseNamedExports(
    `export const MAX = 1\n` +
    `export function helper() {}\n` +
    `export type Note = { id: string }\n` +
    `export interface Props { a: 1 }\n` +
    `const inner = 2\nexport { inner as outer }\n`,
  ).sort(),
  ["MAX", "Note", "Props", "helper", "outer"],
);

// Default exports are out of scope on purpose: a default import can be renamed
// at the import site, so proving one unreferenced needs module resolution, and
// being wrong deletes an entry point.
check(
  "parseNamedExports: a default export is not reported",
  parseNamedExports(`export default function App() { return null }`),
  [],
);

check(
  "stripComments: a name in a comment is not code",
  identifierCount(stripComments(`// uses helper\nconst x = 1`), "helper"),
  0,
);

check(
  "stripComments: a URL inside a string survives",
  stripComments(`const u = "https://example.com/x"`).includes("https://example.com/x"),
  true,
);

// ── The regression that mattered, measured 2026-10-07 ────────────────────────
// Run over this repo's own build.ts, the regex version of stripComments deleted
// 45% of the file — 154,668 characters down to 85,224 — and then reported
// findDeadCode, CompletionAudit and requireAuth as unused imports while all
// three were in use. A glob inside a STRING carries a block-comment opener, the
// regex treated it as one, and everything up to the next real terminator went
// with it. A 36-file sample of generated app code contained no such string, so
// nothing caught it until the analyser was pointed at a real backend.
const GLOB_TRAP = `const pattern = "src/**/*.ts"
import { keepMe } from "./x"
export const use = keepMe()
`;
ok(
  "stripComments: a glob in a string does not open a comment",
  stripComments(GLOB_TRAP).includes("keepMe()"),
);
check(
  "a glob in a string no longer makes a used import look unused",
  kinds({ "src/a.ts": GLOB_TRAP }).filter((k) => k.startsWith("unused-import")),
  [],
);

// The same shape with a genuine block comment after it: the comment must still
// go, and the code between must not.
const stripped = stripComments(
  `const g = "**/*.ts"
const live = 1
/* a real comment */
const alsoLive = 2
`,
);
ok("stripComments: a real block comment after a glob is still removed",
  !stripped.includes("a real comment"));
ok("stripComments: code between a glob and a real comment survives",
  stripped.includes("const live = 1") && stripped.includes("const alsoLive = 2"));

// Line comments inside strings are the same trap one character smaller.
ok(
  "stripComments: a // inside a string does not start a comment",
  stripComments(`const s = "a//b"
const after = 1`).includes("const after = 1"),
);

// An escaped quote must not end the string early, or everything after it is
// read as code and the next quote re-enters string state out of phase.
ok(
  "stripComments: an escaped quote does not end the string",
  stripComments(`const s = "he said \\"/*\\" ok"
const after = 1`).includes("const after = 1"),
);

// ── unused imports ───────────────────────────────────────────────────────────

check(
  "an import never mentioned again is unused",
  kinds({ "src/a.ts": `import { helper } from "./b"\nexport const x = 1` }),
  ["unused-import:src/a.ts:helper", "unreferenced-export:src/a.ts:x"],
);

check(
  "an import that IS used is not reported",
  kinds({ "src/a.ts": `import { helper } from "./b"\nexport const x = helper()` }).filter((k) =>
    k.startsWith("unused-import"),
  ),
  [],
);

// The import of a type used only in a type position is live. Counting
// identifiers rather than parsing value usage is what makes this work.
check(
  "a type import used only in an annotation is live",
  kinds({ "src/a.ts": `import type { Note } from "./types"\nexport const f = (n: Note) => n.id` })
    .filter((k) => k.startsWith("unused-import")),
  [],
);

check(
  "a component import used only in JSX is live",
  kinds({
    "src/a.tsx":
      `import { Preview } from "./Preview"\n` +
      `export function View() { return (<div><Preview note={n} /></div>) }`,
  }).filter((k) => k.startsWith("unused-import")),
  [],
);

// ── unreferenced exports, and what must NOT be reported ──────────────────────

const PROJECT = {
  // App is actually used here: an unused import in an entry file IS still an
  // unused import, so leaving it dangling would make the case below assert the
  // opposite of what it means to test.
  "src/index.tsx": `import App from "./App"\nexport const mount = () => <App />`,
  "src/App.tsx": `import { Sidebar } from "./Sidebar"\nexport default function App() { return <Sidebar /> }`,
  "src/Sidebar.tsx": `export function Sidebar() { return (<aside>x</aside>) }`,
  "src/OldSidebar.tsx": `export function OldSidebar() { return (<aside>old</aside>) }`,
  "src/lib/util.ts": `export const used = 1\nexport const orphan = 2`,
  "src/lib/other.ts": `import { used } from "./util"\nexport const z = used`,
};

check(
  "a component nobody renders is reported as never-rendered",
  kinds(PROJECT).filter((k) => k.includes("OldSidebar")),
  ["never-rendered:src/OldSidebar.tsx:OldSidebar"],
);

check(
  "a rendered component is not reported",
  kinds(PROJECT).filter((k) => k.includes("Sidebar.tsx:Sidebar")),
  [],
);

check(
  "an unused helper is an unreferenced export, not never-rendered",
  kinds(PROJECT).filter((k) => k.includes("orphan")),
  ["unreferenced-export:src/lib/util.ts:orphan"],
);

check(
  "an imported helper is not reported",
  kinds(PROJECT).filter((k) => k.includes("util.ts:used")),
  [],
);

// Entry files are consumed by the framework, so "nothing imports it" is normal
// there and reporting it would point the model at its own entry point.
check(
  "an export from an entry file is never reported",
  kinds(PROJECT).filter((k) => k.includes("index.tsx")),
  [],
);

// A capitalised CONSTANT is not a component, even in a file full of markup.
check(
  "a SCREAMING_CASE constant is not called a component",
  kinds({ "src/c.tsx": `export const MAX_ENTRIES = 200\nexport function V() { return (<p>x</p>) }` })
    .filter((k) => k.includes("MAX_ENTRIES")),
  ["unreferenced-export:src/c.tsx:MAX_ENTRIES"],
);

// Tests count as references. A symbol used only by its own test is arguably
// dead, but deleting it on that basis also deletes a passing test, so this
// under-reports deliberately.
check(
  "a symbol used only by its own test is left alone",
  kinds({
    "src/lib/sum.ts": `export function sum(a: number, b: number) { return a + b }`,
    "src/lib/sum.test.ts": `import { sum } from "./sum"\nit("adds", () => { sum(1, 2) })`,
  }),
  [],
);

// A test file's own exports are not findings either.
check(
  "a test file's exports are not reported",
  kinds({ "src/lib/x.test.ts": `export const fixture = 1` }),
  [],
);

// A non-code file is never parsed for symbols — no imports, no exports, no
// component rules. Since 2026-10-10 a stylesheet nothing imports is reported as
// an orphan (the ASTERISK theme.css case below), so the stylesheet is taken out
// of this fixture rather than the assertion being weakened: SQL still yields
// nothing at all, and the symbol rules still do not look inside CSS.
check(
  "non-code files are not parsed for symbols",
  kinds({ "db/schema.sql": `CREATE TABLE t (id int)` }),
  [],
);

check(
  "a stylesheet is not mined for symbols even when it is wired up",
  kinds({
    "src/theme.css": `:root { --primary: red }`,
    "src/index.tsx": `import "./theme.css";`,
  }),
  [],
);

check("an empty project yields nothing", findDeadCode({}), []);

// ── tally and formatting ─────────────────────────────────────────────────────

check(
  "tallyDeadCode separates the kinds",
  tallyDeadCode(findDeadCode(PROJECT)),
  // Two unreferenced exports: util.ts's `orphan`, and other.ts's `z`, which
  // nothing imports either. The second was not noticed when this fixture was
  // written and the analyser found it — which is the job.
  { unusedImports: 0, unreferencedExports: 2, neverRendered: 1, orphanStylesheets: 0 },
);

ok(
  "formatDeadCode says so plainly when there is nothing",
  formatDeadCode([]).includes("Nothing to clean up"),
);

const report = formatDeadCode(findDeadCode(PROJECT));
ok("formatDeadCode names the file and symbol", report.includes("src/OldSidebar.tsx") && report.includes("OldSidebar"));
// The analysis is textual, so the reply must tell the model to confirm before
// deleting. A bare list invites deleting things it has not looked at.
ok("formatDeadCode tells the model to confirm first", report.includes("read_file"));


// ── B8: what may be cut, and what must never be ──────────────────────────────
// These read build.ts as TEXT. The loop itself needs a sandbox and a dispatch,
// so what IS testable here is the part a later change would quietly get wrong:
// which findings are eligible, and whether the cut can run unverified.
//
// dead-code.ts says of itself that it is "advisory, never a gate… the response
// to a dead-code report is deleting code, which is the most expensive thing to
// be wrong about." Everything below is that sentence turned into assertions.
{
  const build = readFileSync(new URL("../src/build/run-fast-build.ts", import.meta.url), "utf8");
  const cutAt = build.indexOf("Cut what the edits left behind");
  const syncAt = build.indexOf("Sync project files to Supabase Storage");
  const block = build.slice(cutAt, syncAt);

  ok("the cut exists", cutAt > 0);
  ok("and runs before the files are synced anywhere", cutAt > 0 && cutAt < syncAt);

  // The two that an edit abandoned.
  ok("unused imports are eligible", /"unused-import"/.test(block));
  ok("unreferenced exports are eligible", /"unreferenced-export"/.test(block));

  // The two that are NOT dead code. A view nothing renders is as often one the
  // user asked for and the model forgot to wire — the audit caught exactly
  // that, four requested views on one build, with all three gates green. And a
  // stylesheet nothing imports leaves the app on the template's greyscale
  // tokens; the fix is to import it, not to delete the design and call the
  // result clean.
  ok("a never-rendered view is NOT eligible", !/CUTTABLE[\s\S]{0,200}"never-rendered"/.test(block));
  ok("an orphan stylesheet is NOT eligible", !/CUTTABLE[\s\S]{0,200}"orphan-stylesheet"/.test(block));

  // Nothing is cut that cannot be checked.
  ok("it refuses to cut with no sandbox to verify in", /hasSandbox\(projectId\)/.test(block));
  ok("it requires the type check GREEN before cutting", /types-not-green-before/.test(block));
  ok("it type-checks again after cutting", (block.match(/runTypeCheck\(projectId\)/g) ?? []).length >= 2);

  // Reversible, and the sandbox goes back too — otherwise a reverted cut
  // leaves the broken copy running behind a restored file map.
  ok("it restores the snapshot when the check breaks", /Object\.assign\(allFiles, snapshot\)/.test(block));
  ok("and rewrites the sandbox from the restored copy", /REVERTED[\s\S]{0,400}|writeFilesToSandbox[\s\S]{0,200}REVERTED/.test(block));
  // Since 2026-12-23 the cut is made by program (dead-code-cut.ts), so it
  // edits only files the record already holds and spends no model money.
  ok("it only edits files that already exist", /if \(before === undefined/.test(block));
  ok("it cannot fail the build", !/throw |buildFailed/.test(block));
  ok("it pays no model to make the cut", !/dispatcher\.dispatch\(/.test(block) && /cutDeadCode\(/.test(block));
}

// ── COMPILER-BACKED FACTS, 2026-12-02 ─────────────────────────────────────
// Each case below is a disagreement between the text rules and the compiler
// that was checked by hand against this repo before being pinned here.

// The text rule counts a name inside a STRING as a use, so it misses this.
{
  const files = {
    "src/a.ts": "export const thing = 1;\n",
    "src/b.ts": 'import { thing } from "./a.js";\nexport const msg = "thing is nice";\n',
  };
  const f = findDeadCode(files, "dc-string");
  ok("an import whose name appears only in a string IS unused",
     f.some((x) => x.kind === "unused-import" && x.path === "src/b.ts" && x.symbol === "thing"),
     JSON.stringify(f));
}

// `.join()` is Array.prototype.join, a different symbol from an imported one.
// Verified in this repo: src/server/routes/context.ts imports `join` from
// "path" and only ever calls `.join("; ")` on an array.
{
  const files = {
    "src/p.ts": "export function join(a: string) { return a; }\n",
    "src/q.ts": 'import { join } from "./p.js";\nexport const r = ["a", "b"].join("; ");\n',
  };
  ok("an import shadowed by a same-named METHOD call is unused",
     findDeadCode(files, "dc-method").some((x) => x.kind === "unused-import" && x.symbol === "join"),
     "the text rule counts the method call as a use of the import");
}

// prompt-builder.ts:693 carries an import statement as a line of EXAMPLE CODE
// inside a prompt string. The text rule parsed it as real and produced 12
// findings telling the model to delete imports that do not exist — which would
// have edited the prompt's text.
{
  const files = {
    "src/prompt.ts": [
      "export const PROMPT = `",
      '  import { Card, CardHeader, CardTitle } from "@/components/ui/card"',
      "`;",
    ].join("\n") + "\n",
  };
  const f = findDeadCode(files, "dc-phantom");
  ok("an import statement inside a STRING is not reported at all",
     !f.some((x) => x.kind === "unused-import"),
     JSON.stringify(f));
}

// A regex literal containing a quote desynchronises stripComments' string
// tracking, so the following line's `//` is swallowed and its text survives as
// code. Reproduced from manifest-generator.ts:29.
{
  const files = {
    "src/re.ts": [
      "export const R = /@app\\s*\\(\\s*['\"`]([^'\"`]+)['\"`]/g;",
      '// import { A, B as C } from "./x"  — only a comment',
      "export const other = 1;",
    ].join("\n") + "\n",
  };
  const f = findDeadCode(files, "dc-regex");
  ok("an import inside a COMMENT after a quote-bearing regex is not reported",
     !f.some((x) => x.kind === "unused-import"),
     JSON.stringify(f));
}

// Under jsx:"preserve" nothing in the AST references the factory, so the
// compiler would correctly call the import unused for THIS program and wrongly
// for a classic-runtime build, where deleting it breaks compilation.
{
  const files = { "src/c.tsx": 'import React from "react";\nexport const C = () => <div />;\n' };
  ok("a React import used only by JSX is left alone",
     !findDeadCode(files, "dc-jsx").some((x) => x.kind === "unused-import" && x.symbol === "React"),
     "deleting it breaks a classic-runtime build");
}

// ── the safety property: a hole in the graph must disable rules 2 and 3 ────
// `thing` is named only inside a STRING in another file. The compiler can see
// that is not a reference and would report it dead; the text rule cannot and
// calls it live. With an unresolved project-local import the graph has a hole,
// so the text answer must win — reporting live code as dead is the one error
// this module must never make.
{
  const holed = {
    "src/a.ts": "export const thing = 1;\n",
    "src/b.ts": 'import { missing } from "./nowhere.js";\nexport const x = missing;\n',
    "src/c.ts": 'export const s = "thing";\n',
  };
  ok("an incomplete reference graph falls back to the text rule",
     !findDeadCode(holed, "dc-hole").some((x) => x.symbol === "thing" && x.path === "src/a.ts"),
     "an unresolved local import means the missing edge could be the one looked for");

  // Same project with the hole closed: now the compiler's answer is used.
  const whole = {
    "src/a.ts": "export const thing = 1;\n",
    "src/b.ts": "export const x = 2;\n",
    "src/c.ts": 'export const s = "thing";\n',
  };
  ok("a complete graph does use the compiler's answer",
     findDeadCode(whole, "dc-whole").some((x) => x.symbol === "thing" && x.path === "src/a.ts"),
     "with no hole, a name in a string is correctly not a reference");
}

// A barrel re-export is only visible through the module symbol; a regex over
// one file cannot see it, so this used to be reported dead.
{
  const files = {
    "src/impl.ts": "export const deepThing = 1;\n",
    "src/index2.ts": 'export * from "./impl.js";\n',
    "src/use.ts": 'import { deepThing } from "./index2.js";\nexport const u = deepThing;\n',
  };
  ok("a symbol used through an `export * from` barrel is not dead",
     !findDeadCode(files, "dc-barrel").some((x) => x.symbol === "deepThing"),
     "the module symbol carries re-exports; a per-file regex cannot");
}

// NO exit here. This line used to be an UNCONDITIONAL
// `process.exit(failures === 0 ? 0 : 1)`, which ended the process at this
// point — so every orphan-stylesheet case below it never ran at all, in any
// run, ever. Not "counted and unchecked": never executed. Those cases exist
// for a measured bug (ASTERISK, 2026-10-10: a correct theme.css written and
// never imported, while eleven files rendered through the template's
// greyscale tokens and all three gates passed), so a dead check there is the
// bug waiting to come back. The gate is at the end of the file now.

// ── orphan stylesheets ───────────────────────────────────────────────────────
// Measured on ASTERISK, 2026-10-10: a correct src/theme.css was written and
// never imported, while 11 files rendered through bg-primary / text-muted-
// foreground — which resolve through the template's GREYSCALE baked tokens. The
// palette was written, paid for and did nothing, and all three gates passed.

// These fixtures used a DEFAULT import that nothing went on to use —
// `import App from "./App";` as the whole file — which is itself a correct
// `unused-import` finding, from the text rules as much as from the compiler.
// The expectations omitted it, and nobody found out because the unconditional
// process.exit above meant these cases never ran. Changed to a side-effect
// import, which binds no name: the cases are about stylesheets and should
// report on stylesheets only.
check(
  "a stylesheet nobody imports is reported",
  kinds({
    "src/theme.css": ":root { --primary: oklch(0.45 0.11 155); }",
    "src/index.tsx": `import "./App";`,
  }),
  ["orphan-stylesheet:src/theme.css:theme.css"],
);

check(
  "a stylesheet that IS imported is left alone",
  kinds({
    "src/theme.css": ":root { --primary: oklch(0.45 0.11 155); }",
    "src/index.tsx": `import "./styles.css";\nimport "./theme.css";\nimport "./App";`,
  }),
  [],
);

// Wiring can be non-standard — a side-effect import, an alias, a @import from
// another sheet. Any mention counts, because the response to this finding is
// editing code and a false positive would delete a working palette.
check(
  "an @import from another stylesheet counts as wiring",
  kinds({
    "src/theme.css": ":root { --primary: oklch(0.45 0.11 155); }",
    "src/extra.css": `@import "./theme.css";`,
    "src/index.tsx": `import "./extra.css";`,
  }).filter((k) => k.startsWith("orphan-stylesheet")),
  [],
);

check(
  "an aliased import counts as wiring",
  kinds({
    "src/theme.css": ":root { --primary: oklch(0.45 0.11 155); }",
    "src/index.tsx": `import "@/theme.css";`,
  }).filter((k) => k.startsWith("orphan-stylesheet")),
  [],
);

check(
  "scss and less are covered too",
  kinds({ "src/brand.scss": "$x: 1;", "src/index.tsx": "export {};" })
    .filter((k) => k.startsWith("orphan-stylesheet")),
  ["orphan-stylesheet:src/brand.scss:brand.scss"],
);

check(
  "a project with no stylesheets reports nothing",
  kinds({ "src/index.tsx": "export {};" }).filter((k) => k.startsWith("orphan-stylesheet")),
  [],
);

{
  const t = tallyDeadCode(
    findDeadCode({
      "src/theme.css": ":root{}",
      "src/index.tsx": `import App from "./App";`,
    }),
  );
  check("the tally counts orphan stylesheets separately", t.orphanStylesheets, 1);
  check("an orphan stylesheet is not counted as an unreferenced export", t.unreferencedExports, 0);
}

// Found by running it, one build after the rule shipped: the model wrote its
// review report to output.md, that report named theme.css, and the finding went
// quiet while the palette was still unwired. Prose cannot import anything.
check(
  "a markdown file naming the stylesheet does NOT count as wiring",
  kinds({
    "src/theme.css": ":root { --primary: oklch(0.45 0.11 155); }",
    "output.md": "The project has a src/theme.css which is never imported.",
    "src/index.tsx": `import App from "./App";`,
  }).filter((k) => k.startsWith("orphan-stylesheet")),
  ["orphan-stylesheet:src/theme.css:theme.css"],
);

check(
  "JSON naming the stylesheet does not count either",
  kinds({
    "src/theme.css": ":root{}",
    "manifest.json": `{ "styles": ["theme.css"] }`,
    "src/index.tsx": "export {};",
  }).filter((k) => k.startsWith("orphan-stylesheet")),
  ["orphan-stylesheet:src/theme.css:theme.css"],
);

check(
  "an html file CAN wire a stylesheet, so it still counts",
  kinds({
    "src/theme.css": ":root{}",
    "index.html": `<link rel="stylesheet" href="./theme.css">`,
  }).filter((k) => k.startsWith("orphan-stylesheet")),
  [],
);

// ── THE GATE, at the END of the file ─────────────────────────────────────
// It used to sit mid-file (or be missing), with assertions appended after it,
// so the last 11 case(s) here were counted and never checked: they printed a
// failure mark and the process exited 0, which means CI was green on a real
// regression. Found 2026-12-02 when two of them genuinely broke and the suite
// still passed. A check that cannot fail is not a check — so this goes last,
// and the success line below is conditional on it.
// ── files a framework loads by convention ──────────────────────────────────
// The real E2B build of 2026-12-23: `export const metadata` in app/layout.tsx
// was reported unreferenced and the cut deleted it, taking the page's <title>
// with it. Next.js reads it without any import, so it is not a finding.
{
  for (const p of [
    "app/layout.tsx", "app/page.tsx", "app/(shop)/cart/page.tsx", "app/api/items/route.ts",
    "src/app/layout.tsx", "app/not-found.tsx", "app/error.tsx", "app/loading.tsx",
    "app/sitemap.ts", "app/opengraph-image.tsx", "pages/index.tsx", "pages/api/x.ts",
    "middleware.ts", "src/proxy.ts", "instrumentation.ts", "next.config.ts",
    "vitest.config.mts", "tailwind.config.js", "src/main.tsx",
  ]) ok(`${p} is loaded by convention`, isConventionEntry(p));
  for (const p of [
    "components/page.tsx", "lib/layout.ts", "app/components/card.tsx", "lib/expenses.ts",
    "src/pages-helper.ts", "app/page.test.tsx",
  ]) ok(`${p} is ordinary project code`, !isConventionEntry(p));

  const files = {
    "app/layout.tsx": `import type { Metadata } from 'next'\nexport const metadata: Metadata = { title: 't' }\nexport default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html> }\n`,
    "app/page.tsx": `import { total } from '../lib/money'\nexport const dynamic = 'force-dynamic'\nexport default function Page() { return <p>{total(1)}</p> }\n`,
    "app/api/items/route.ts": `export async function GET() { return Response.json([]) }\n`,
    "lib/money.ts": `export function total(n: number) { return n }\nexport function unusedHelper() { return 0 }\n`,
  };
  const found = findDeadCode(files);
  ok("metadata, dynamic and GET are not reported", !found.some((f) => ["metadata", "dynamic", "GET"].includes(f.symbol)),
    JSON.stringify(found.map((f) => `${f.kind}:${f.path}:${f.symbol}`)));
  ok("…while a helper nothing calls still is", found.some((f) => f.symbol === "unusedHelper" && f.kind === "unreferenced-export"));
  ok("…and an unused import inside a convention file still is", findDeadCode({
    ...files, "app/layout.tsx": `import type { Metadata } from 'next'\nimport { useState } from 'react'\nexport const metadata: Metadata = { title: 't' }\nexport default function L() { return null }\n`,
  }).some((f) => f.kind === "unused-import" && f.symbol === "useState"));
}

// ── a module opened at RUN time is a use (2026-12-24) ───────────────────────
// `next/dynamic(() => import("@/lib/chart"))` gave the opened module's exports
// no reference, so they read as unreferenced — and the cut deletes those.
{
  const lib = { "lib/money.ts": `export function formatMoney(n: number) { return "$" + n }\n` };
  const shapes: Record<string, string> = {
    "await import() with the @/ alias": `export default async function Page() { const m = await import("@/lib/money"); return <p>{m.formatMoney(1)}</p> }\n`,
    "import() with a relative path": `export default async function Page() { const m = await import("../lib/money"); return <p>{m.formatMoney(1)}</p> }\n`,
    "next/dynamic(() => import().then(...))": `import dynamic from "next/dynamic"\nconst X = dynamic(() => import("@/lib/money").then((m) => () => <p>{m.formatMoney(1)}</p>))\nexport default function Page() { return <X /> }\n`,
    "require()": `const { formatMoney } = require("../lib/money")\nexport default function Page() { return <p>{formatMoney(1)}</p> }\n`,
  };
  for (const [shape, page] of Object.entries(shapes)) {
    const found = findDeadCode({ ...lib, "app/page.tsx": page });
    ok(`an export reached through ${shape} is not unreferenced`, !found.some((f) => f.symbol === "formatMoney"),
      JSON.stringify(found.map((f) => `${f.kind}:${f.path}:${f.symbol}`)));
  }
  // The other direction: opening one module at run time clears only that one.
  const found = findDeadCode({
    ...lib,
    "lib/other.ts": `export function forgotten() { return 1 }\n`,
    "app/page.tsx": shapes["await import() with the @/ alias"]!,
  });
  ok("…while an export of a module nothing opens is still reported",
    found.some((f) => f.symbol === "forgotten" && f.kind === "unreferenced-export"),
    JSON.stringify(found.map((f) => `${f.kind}:${f.path}:${f.symbol}`)));
}

if (failures > 0) {
  console.error(`\n${failures} dead-code case(s) failed.`);
  process.exit(1);
}
console.log("\nAll dead-code cases passed.");
