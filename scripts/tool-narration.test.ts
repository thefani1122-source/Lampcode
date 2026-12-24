/**
 * The two halves of making a build readable: words for each tool call, and a
 * diff that reports what was APPLIED.
 *
 * The drift guard at the bottom is the important one. Tool names live in
 * registry.ts and their phrasing lives in tool-narration.ts, which is exactly
 * the two-places-must-agree shape that CLAUDE.md calls the #1 bug class here.
 * A tool added without a phrase would quietly show the user "Ran find wiring
 * gaps" — readable, but not the sentence that sells the product.
 */

import { REGISTRY } from "../src/agents/tools/registry.js";
import { readFileSync } from "node:fs";
import { diffFile } from "../src/agents/file-diff.js";
import { narrateTool, formatLineDelta } from "../src/agents/tool-narration.js";

let failures = 0;
let checks = 0;
function ok(name: string, pass: boolean, detail?: string): void {
  checks++;
  if (pass) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}
function eq(name: string, got: unknown, want: unknown): void {
  ok(name, JSON.stringify(got) === JSON.stringify(want), `got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}

// ── diffFile ────────────────────────────────────────────────────────────────

eq("an unchanged file produces no diff", diffFile("a.ts", "one\ntwo", "one\ntwo"), null);

{
  const diff = diffFile("a.ts", "one\ntwo\nthree", "one\nTWO\nthree");
  eq("a one-line change counts one added and one removed", [diff?.added, diff?.removed], [1, 1]);
  eq("it produces a single hunk", diff?.hunks.length, 1);
  const signs = diff?.hunks[0]?.lines.map((l) => l.sign).join("") ?? "";
  ok("the changed lines carry context either side", signs.includes("-+") && signs.startsWith(" "), signs);
  eq("the hunk starts at the first context line", diff?.hunks[0]?.oldStart, 1);
}

{
  const diff = diffFile("a.ts", "one\ntwo", "one\nmiddle\ntwo");
  eq("a pure insertion removes nothing", [diff?.added, diff?.removed], [1, 0]);
}

{
  const diff = diffFile("a.ts", "one\ngone\ntwo", "one\ntwo");
  eq("a pure deletion adds nothing", [diff?.added, diff?.removed], [0, 1]);
}

{
  // Two edits far enough apart that they cannot share one hunk's context.
  const before = ["a", ...Array.from({ length: 40 }, (_, i) => `line${i}`), "z"].join("\n");
  const after = before.replace("a\n", "A\n").replace("\nz", "\nZ");
  const diff = diffFile("a.ts", before, after);
  eq("two distant edits become two hunks", diff?.hunks.length, 2);
}

{
  // Past the LCS budget the counts must still be exact — only the line-by-line
  // view is given up, and the flag has to say so.
  const before = Array.from({ length: 1200 }, (_, i) => `old${i}`).join("\n");
  const after = Array.from({ length: 1200 }, (_, i) => `new${i}`).join("\n");
  const diff = diffFile("big.ts", before, after);
  eq("an oversized diff still reports exact counts", [diff?.added, diff?.removed], [1200, 1200]);
  eq("and drops the hunks", diff?.hunks.length, 0);
  eq("and admits it was truncated", diff?.truncated, true);
}

{
  const diff = diffFile("a.ts", "x\n".repeat(30) + "old", "x\n".repeat(30) + "new");
  ok("a late edit reports a line number from the real file, not the trimmed middle",
    (diff?.hunks[0]?.oldStart ?? 0) > 20, String(diff?.hunks[0]?.oldStart));
}

// ── narrateTool ─────────────────────────────────────────────────────────────

// Arguments arrive as the JSON STRING the model emitted. The first version of
// these tests passed objects, which no caller sends — so every one of them
// passed while production showed "Read" and "Edited" with no filename on them.
// Pass what the callers pass.
eq("an edit names the file in both tenses",
  narrateTool("edit_file", JSON.stringify({ path: "src/App.tsx" })),
  { label: "Edited src/App.tsx", active: "Editing src/App.tsx" });

eq("an object still works, for any caller that holds one",
  narrateTool("edit_file", { path: "src/App.tsx" }).label,
  "Edited src/App.tsx");

eq("a multi-file write counts the files",
  narrateTool("write_files", JSON.stringify({ files: [{ path: "a" }, { path: "b" }, { path: "c" }] })).label,
  "Wrote 3 files");

eq("one file is not pluralised",
  narrateTool("write_files", JSON.stringify({ files: [{ path: "a" }] })).label,
  "Wrote 1 file");

eq("plugin library tools have readable narration",
  ["install_plugin_from_github", "list_plugins", "load_plugin_capability", "manage_plugin"].map((name) => narrateTool(name).label),
  ["Installed a GitHub plugin", "Checked your installed plugins", "Loaded plugin guidance", "Updated an installed plugin"]);

eq("GitHub skill installation is narrated clearly",
  [narrateTool("install_skill_from_github").label, narrateTool("install_skill_from_github").active],
  ["Installed a GitHub skill", "Installing a GitHub skill"]);

// A tool call is streamed in fragments, so the arguments are not valid JSON
// until the last one lands.
eq("a half-streamed argument string does not break the label",
  narrateTool("edit_file", '{"path":"src/Ap').label,
  "Edited");

// A replayed event carries no arguments. "Wrote 0 files" would be a lie about
// the build; saying less is the honest option.
eq("a write with no arguments does not claim zero files",
  narrateTool("write_files", undefined).label,
  "Wrote");

// `check_page` and `check_types` were deleted on 2026-12-09 (the note in
// `tools.ts`), so the two gate labels they had are gone with them and the
// fallback — "Ran check page" — is what an unregistered name produces. The
// remaining free checks still owe the user plain words, and so do the tools
// that replaced the two: a model running a command or opening a page is the
// most visible thing the product does, and "Ran shell" tells a user nothing.
eq("the free checks speak plainly",
  [narrateTool("find_wiring_gaps").label, narrateTool("find_dead_code").label],
  ["Checked every button and form", "Looked for unused code"]);

ok("a long path keeps the filename visible",
  narrateTool("read_file", JSON.stringify({ path: "src/a/very/deeply/nested/directory/tree/that/keeps/going/Component.tsx" }))
    .label.endsWith("Component.tsx"));

eq("a search quotes its pattern",
  narrateTool("grep", JSON.stringify({ pattern: "useEffect" })).label,
  'Searched the code for "useEffect"');

// A glob contains "/", so it goes down `describeArg`'s path branch and is shown
// as written rather than quoted. That is the behaviour wanted — the pattern is
// the whole point of the row and must not be shortened away.
eq("a file search shows its pattern",
  narrateTool("glob", JSON.stringify({ pattern: "**/*.tsx" })).label,
  "Looked for files matching **/*.tsx");

eq("reading a page names the page",
  narrateTool("web_fetch", JSON.stringify({ url: "https://example.com/docs" })).label,
  "Read the page https://example.com/docs");

// A long URL keeps the HOST, which is the part that says where the model went.
// Shortened as a path it became "…/routing", which could be any site.
{
  const long = "https://nextjs.org/docs/app/building-your-application/routing/route-handlers";
  const label = narrateTool("web_fetch", JSON.stringify({ url: long })).label;
  ok("a long URL keeps the host", label.includes("nextjs.org"), label);
  ok("and is still short enough to read in a row", label.length <= 62, `${label.length}: ${label}`);
}

eq("an unknown tool still reads as words",
  narrateTool("some_new_tool").label,
  "Ran some new tool");

eq("a delta uses a real minus sign", formatLineDelta(12, 3), "+12 −3");
eq("no change means no delta", formatLineDelta(0, 0), undefined);
eq("an insertion-only delta omits the minus half", formatLineDelta(4, 0), "+4");

// ── drift guard ─────────────────────────────────────────────────────────────

{
  const narration = readFileSync("src/agents/tool-narration.ts", "utf8");
  // Names read from the MAP, not from the file's text. This used to match
  // `["name", xHandler]` with a regex, which found 0 the day the registry's
  // values became loaders — a drift guard pointed at a syntax rather than at
  // the thing it guards. Its own floor is what caught that, and the floor
  // stays: nothing here may pass by finding no tools at all.
  const registered = [...REGISTRY.keys()];
  ok("the registry was actually parsed", registered.length > 20, `found ${registered.length}`);
  const missing = registered.filter((name) => !new RegExp(`^\\s{2}${name}:`, "m").test(narration));
  ok("every registered tool has a phrase", missing.length === 0, `missing: ${missing.join(", ")}`);
}

// The guard that would have caught the shipped bug: the callers' own type.
// Rows read off a real terminal turn on 2026-12-24: every deletion printed a
// bare "Deleted", because delete_file takes `paths` and the phrase read `path`.
{
  const { narrateTool: n } = await import("../src/agents/tool-narration.js");
  ok("a deletion names the file", n("delete_file", JSON.stringify({ paths: ["page.png"] })).label === "Deleted page.png");
  ok("…and several files as the first and a count", n("delete_file", { paths: ["a.ts", "src/b.ts", "c.ts"] }).label === "Deleted a.ts and 2 more");
  ok("an image look names the image", n("view_image", { path: "docs/design.png" }).label === "Looked at docs/design.png");
  ok("…and still reads as a sentence without one", n("view_image", {}).label === "Looked at an image");
  // Every phrase that names an argument must name one its tool really takes.
  const { TOOL_DEFINITIONS, AGENTIC_BUILD_TOOLS, LOCAL_ONLY_TOOLS } = await import("../src/agents/tools.js");
  const schema = new Map([...TOOL_DEFINITIONS, ...AGENTIC_BUILD_TOOLS, ...LOCAL_ONLY_TOOLS].map((d) => [d.name, Object.keys((d.input_schema as { properties?: object }).properties ?? {})]));
  const src = readFileSync("src/agents/tool-narration.ts", "utf8");
  const wrong: string[] = [];
  for (const m of src.matchAll(/^\s*([a-z_]+): \{[^}]*\b(?:arg|countArg): "([a-z_]+)"/gm)) {
    const props = schema.get(m[1]!);
    if (props && !props.includes(m[2]!)) wrong.push(`${m[1]}.${m[2]} (takes ${props.join(", ")})`);
  }
  ok("every narrated argument is one the tool's schema has", wrong.length === 0, wrong.join("; "));
}

// If arguments ever stop being a string, these tests are describing something
// the code no longer does.
{
  const stream = readFileSync("src/agents/stream-handler.ts", "utf8");
  ok("stream-handler still passes tool arguments as a string",
    /toolCalls:\s*Array<\{[^}]*arguments:\s*string/.test(stream));
  ok("and it is that same value that is narrated",
    stream.includes("narrateTool(chunk.toolCall.name, chunk.toolCall.arguments)"));
  const dispatcher = readFileSync("src/agents/dispatcher.ts", "utf8");
  ok("the dispatcher narrates the arguments it was given too",
    dispatcher.includes("narrateTool(tc.name, tc.arguments)"));
}

console.log(`\n${checks} tool-narration checks, ${failures} failed`);
if (failures > 0) process.exit(1);
