/**
 * The three analysers read DISK and say what they read — and the free checks
 * reach the model inside the loop.
 *
 * Two changes of 2026-12-10, both answers to "yeh gates na hon balki actual
 * mein model ki help kare":
 *
 *  1. `find_dead_code`, `find_wiring_gaps` and `review_code` analysed
 *     `analysisFiles(ctx)` — the build's own RECORD of the project, not what is
 *     on the sandbox's filesystem. Same defect that got `list_files` and
 *     `search_code` deleted the day before. They now go through
 *     `loadAnalysisSource`, which reads disk and returns a sentence naming what
 *     it read and what it left out.
 *  2. `deterministicObjection` runs the free wiring and dead-code checks at the
 *     `break` in the tool loop, so the model is shown its own broken wiring
 *     while it still has tools, instead of a blind repair dispatch being paid
 *     for after the turn ends.
 *
 * Mostly BEHAVIOURAL: the parser and the objection are both pure functions of
 * their input, so they are driven directly. The few source assertions are for
 * wiring that cannot be reached without a sandbox, and they strip imports and
 * comments first — bite 27, twice over.
 */
import {
  parseConcatenatedFiles,
  readCommand,
  ANALYSIS_MAX_CHARS,
  ANALYSIS_MAX_FILES,
  ANALYSIS_MAX_FILE_KB,
} from "../src/agents/analysis-source.js";
import {
  deterministicObjection,
  gateNudgeMessage,
  DETERMINISTIC_MAX_LINES,
  MAX_GATE_NUDGES,
} from "../src/agents/unfinished-gates.js";
import { readFileSync } from "node:fs";

let failed = 0;
function ok(name: string, got: unknown, want: unknown = true): void {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  if (!pass) {
    failed += 1;
    console.log(`✘ ${name}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`);
  } else {
    console.log(`✔ ${name}`);
  }
}

/** Imports AND comments out, so a name matched in either cannot pass a case. */
function codeOnly(src: string): string {
  const out: string[] = [];
  let inImport = false;
  for (const line of src.split("\n")) {
    const t = line.trim();
    if (inImport) {
      if (/\bfrom\b|;\s*$/.test(t)) inImport = false;
      continue;
    }
    if (/^import\b/.test(t)) {
      if (!/\bfrom\b|;\s*$/.test(t)) inImport = true;
      continue;
    }
    if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) continue;
    out.push(line);
  }
  return out.join("\n");
}

const MARK = (p: string) => `\n<<<LAMPCODE-FILE ${p}>>>\n`;

console.log("— reading the project off disk —");
{
  const stdout =
    MARK("src/App.tsx") + "export default function App() { return null; }\n" +
    MARK("src/lib/api.ts") + "export const BASE = '';\n";
  const { files, clipped } = parseConcatenatedFiles(stdout);
  ok("both files come back", Object.keys(files).sort(), ["src/App.tsx", "src/lib/api.ts"]);
  ok("contents are exact, with the file's own trailing newline kept",
    files["src/App.tsx"], "export default function App() { return null; }\n");
  ok("and the LAST file is not treated differently from the rest",
    files["src/lib/api.ts"], "export const BASE = '';\n");
  ok("nothing was clipped", clipped, 0);
}
{
  // A file whose own body contains a brace, a newline-heavy template literal
  // and a `>>>` sequence. The `>>>` is the one that could re-split a chunk.
  const body = "const s = `a\nb`;\nif (x >>> 1) {}\n";
  const { files } = parseConcatenatedFiles(MARK("src/x.ts") + body);
  ok("a body containing >>> survives", files["src/x.ts"], body);
}
{
  const { files, clipped } = parseConcatenatedFiles(
    MARK("a.ts") + "x".repeat(50) + MARK("b.ts") + "y".repeat(50),
    60,
  );
  ok("the first file fits", Object.keys(files), ["a.ts"]);
  ok("the second is REPORTED as not analysed, not silently dropped", clipped, 1);
}
{
  // Output from a sandbox with no matching files at all.
  const { files } = parseConcatenatedFiles("");
  ok("an empty read is an empty map, not a throw", Object.keys(files).length, 0);
}
{
  const src = readFileSync("src/agents/analysis-source.ts", "utf8");
  const code = codeOnly(src);
  ok("the read runs on the sandbox, not on the in-memory map",
    /runShellCommand\(projectId,\s*readCommand\(\)/.test(code), true);
  ok("node_modules is excluded before any transfer", code.includes("-not -path './node_modules/*'"), true);
  ok("and so is the lock file, which no rule reads", code.includes("-not -name 'package-lock.json'"), true);
  // On the COMMAND the sandbox is actually sent, not on the template literal
  // that builds it — the source holds `head -${ANALYSIS_MAX_FILES}` as text,
  // which a source assertion matches while proving nothing about the value.
  const cmd = readCommand();
  ok("the file count is bounded", cmd.includes(`head -${ANALYSIS_MAX_FILES}`), true);
  ok("and the per-file size is bounded by find itself",
    cmd.includes(`-size -${ANALYSIS_MAX_FILE_KB}k`), true);
  ok("deletion tombstones are applied AFTER the merge, or a deleted file returns",
    /for \(const path of ctx\.deletedFiles \?\? \[\]\) delete merged\[path\]/.test(code), true);
  // The meta-check for the stripper, both directions (bite 27).
  ok("the stripper actually removed the imports", /^import/m.test(code), false);
  ok("…and left the file substantially intact", code.length > src.length * 0.4, true);
}

console.log("\n— the scope sentence, which is the whole point —");
{
  const src = readFileSync("src/agents/analysis-source.ts", "utf8");
  const code = codeOnly(src);
  ok("a disk read says where the files came from",
    code.includes("read from the sandbox's real filesystem"), true);
  ok("a fallback says it is NOT from disk",
    code.includes("from this build's own record, NOT from disk"), true);
  ok("and says what such a set is missing",
    code.includes("Files a shell command wrote"), true);
  ok("an empty set says nothing was looked at, not that the project is empty",
    code.includes("this is not the same as the project being empty"), true);
  ok("the clip is named with its budget", code.includes(`${ANALYSIS_MAX_CHARS}`) || code.includes("ANALYSIS_MAX_CHARS"), true);
}
for (const [tool, file] of [
  ["find_dead_code", "src/agents/tools/find-dead-code.ts"],
  ["find_wiring_gaps", "src/agents/tools/find-wiring-gaps.ts"],
  ["review_code", "src/agents/tools/review-code.ts"],
] as const) {
  const code = codeOnly(readFileSync(file, "utf8"));
  ok(`${tool} loads the disk-backed source`, /await loadAnalysisSource\(ctx\)/.test(code), true);
  ok(`${tool} prints the scope with its answer`, /Analysed: \$\{src\.scope\}/.test(code), true);
  ok(`${tool} no longer reads the in-memory map directly`, code.includes("analysisFiles("), false);
  ok(`${tool}'s empty case quotes the scope rather than guessing why`,
    /\$\{src\.scope\}/.test(code.split("Analysed:")[0] ?? ""), true);
}

console.log("\n— the free checks object INSIDE the loop —");
{
  ok("no files, no objection", deterministicObjection({}), null);
}
{
  // A button that calls nothing: the shape the repair dispatch used to be paid
  // for after the turn ended.
  const o = deterministicObjection({
    "src/App.tsx":
      "export default function App() {\n" +
      "  return <div><button>Save</button></div>;\n" +
      "}\n",
  });
  ok("a button with no handler is an objection", o !== null, true);
  ok("and the finding names the file", (o?.detail ?? "").includes("src/App.tsx"), true);
  ok("and names what kind it is", /button-no-handler/.test(o?.detail ?? ""), true);
}
{
  // Advisory kinds must NEVER raise one: their fix is a product decision
  // (CLAUDE.md bite 22), and an unused import is real but trivial.
  const o = deterministicObjection({
    "src/App.tsx":
      "import { useMemo } from 'react';\n" +
      "export default function App() {\n" +
      "  return <div onClick={() => alert('x')}>Lorem ipsum dolor sit amet</div>;\n" +
      "}\n",
  });
  ok("an unused import alone does not spend a round", o, null);
}
{
  const many: Record<string, string> = {};
  for (let i = 0; i < DETERMINISTIC_MAX_LINES + 6; i += 1) {
    many[`src/P${i}.tsx`] =
      `export default function P${i}() { return <button>Go</button>; }\n`;
  }
  const o = deterministicObjection(many);
  ok("every finding is COUNTED", (o?.count ?? 0) >= DETERMINISTIC_MAX_LINES + 1, true);
  const lines = (o?.detail ?? "").split("\n").filter((l) => l.startsWith("- "));
  ok("but only a bounded number are quoted", lines.length <= DETERMINISTIC_MAX_LINES + 1, true);
  ok("and the remainder is named rather than dropped", /and \d+ more/.test(o?.detail ?? ""), true);
}

console.log("\n— imports that point at nothing, at the done-gate (2026-12-24) —");
{
  const files = {
    "app/page.tsx":
      "'use client'\n" +
      "import { cn } from '@/lib/utils'\n" +
      "import { Fancy } from '@/components/fancy-title'\n" +
      "export default function Page() { return <main className={cn('p')}><Fancy /></main>; }\n",
  };
  // The disk: the template's lib/utils.ts is there, fancy-title is not.
  const disk = ["app/page.tsx", "lib/utils.ts", "app/layout.tsx"];
  const o = deterministicObjection(files, disk);
  ok("an import of a file that exists nowhere is an objection", o !== null, true);
  ok("…naming the importing file and the specifier",
    /app\/page\.tsx: missing-import — imports "@\/components\/fancy-title"/.test(o?.detail ?? ""), true);
  ok("…and not the template's own file, which is on disk", (o?.detail ?? "").includes("@/lib/utils"), false);
  ok("…and it is the FIRST line, ahead of advisory-grade findings", (o?.detail ?? "").startsWith("- app/page.tsx: missing-import"), true);

  ok("with the disk NOT known, imports are not judged at all", deterministicObjection(files, null), null);
  ok("…nor with no second argument (every older caller)", deterministicObjection(files), null);
  ok("once the file exists on disk, there is nothing to object to",
    deterministicObjection(files, [...disk, "components/fancy-title.tsx"]), null);
}
{
  const disp = codeOnly(readFileSync("src/agents/dispatcher.ts", "utf8"));
  ok("the dispatcher hands the gate the disk's paths, not the record alone",
    /deterministicObjection\(\s*currentProjectFiles\(options\.projectFiles, generatedFiles, deletedFiles\),\s*onDisk,\s*\)/.test(disp), true);
  ok("a failure to list the disk is read as 'not known', not as an empty project",
    /options\.presentPaths\(\)\.catch\([\s\S]{0,240}return null;/.test(disp), true);
  const build = codeOnly(readFileSync("src/build/run-fast-build.ts", "utf8"));
  ok("the build supplies the sandbox's file list to the loop",
    /presentPaths: \(\) => \(hasSandbox\(projectId\) \? listProjectCodePaths\(projectId\) : Promise\.resolve\(null\)\)/.test(build), true);
}

console.log("\n— the nudge carries them —");
{
  ok("no gates and no findings is still no nudge", gateNudgeMessage([], undefined, 1, null), null);
}
{
  const n = gateNudgeMessage([], undefined, 1, { count: 2, detail: "- src/App.tsx (Save): button-no-handler — nothing" });
  ok("findings alone raise a nudge, with every gate passing", typeof n === "string", true);
  ok("the nudge quotes the finding itself, not a count",
    (n ?? "").includes("src/App.tsx (Save)"), true);
  ok("it says no model judged them", (n ?? "").includes("no model judged them"), true);
  ok("and says where they would otherwise be paid for",
    (n ?? "").includes("without your tools"), true);
}
{
  const withGate = gateNudgeMessage(
    [{ gate: "page", state: "failing" }],
    undefined,
    1,
    { count: 1, detail: "- src/A.tsx (B): dead-link — nowhere" },
  );
  ok("a gate failure and a finding travel together", (withGate ?? "").includes("The page check: FAILED"), true);
  ok("…in the same nudge", (withGate ?? "").includes("dead-link"), true);
}
{
  const code = codeOnly(readFileSync("src/agents/dispatcher.ts", "utf8"));
  // The CALL SITE, not the declaration. `/deterministicObjection\(/` passed while
  // the result was computed and then not passed to the nudge — found by this
  // file's own canary run, which is the fifth time this month a case pinned the
  // presence of a helper rather than its use (bite 27).
  ok("the dispatcher runs the free checks at the break",
    /deterministicObjection\(/.test(code), true);
  // Was `freeFindings,\s*\)` — i.e. "and it is the LAST argument" — which went
  // red on 2026-12-14 when `gateResults.testFailure` was appended after it. The
  // property is that the findings REACH the nudge, not their position in the
  // argument list, so match the argument itself inside the call.
  ok("…and hands the result to the nudge",
    /gateNudgeMessage\([\s\S]{0,400}?\bfreeFindings\b[\s\S]{0,200}?\n\s*\);/.test(code), true);
  ok("on the CURRENT file set, tombstones applied",
    /deterministicObjection\(\s*currentProjectFiles\(options\.projectFiles, generatedFiles, deletedFiles\)/.test(code),
    true);
  ok("they share the existing nudge budget — no new rounds",
    (code.match(/gateNudges < MAX_GATE_NUDGES/g) ?? []).length, 1);
  ok("and the count is logged beside the gates", /freeFindings: freeFindings\?\.count/.test(code), true);
  ok("the budget itself is still two", MAX_GATE_NUDGES, 2);
}

console.log("\n— the deleted tools are no longer advertised to the model —");
{
  // An instruction to call a tool that does not exist is worse than no
  // instruction: it costs a round and teaches nothing. These are the strings
  // the MODEL reads, so the check is on the description text, not on comments.
  const tools = readFileSync("src/agents/tools.ts", "utf8");
  const descriptions = tools
    .split("\n")
    .filter((l) => /^\s*"/.test(l))
    .join("\n");
  ok("no description tells it to call check_page", /check_page/.test(descriptions), false);
  ok("nor check_types", /check_types/.test(descriptions), false);
  ok("nor run_tests", /run_tests/.test(descriptions), false);
  ok("nor list_files", /list_files/.test(descriptions), false);
  // `search_code` survives as the GitHub MCP's OWN operation name, which is a
  // different thing with a live implementation behind it. So the assertion is
  // that every remaining mention is that one.
  const ours = descriptions
    .split("\n")
    .filter((l) => l.includes("search_code"))
    .filter((l) => !/get_file_contents|search_issues|search code/.test(l));
  ok("and every surviving search_code is the GitHub operation", ours, []);
}
{
  const pb = readFileSync("src/agents/prompt-builder.ts", "utf8");
  ok("the system prompt does not send it to list_files either", /list_files/.test(pb), false);
}

console.log(failed === 0 ? "\nAll analysis-scope cases passed." : `\n${failed} case(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
