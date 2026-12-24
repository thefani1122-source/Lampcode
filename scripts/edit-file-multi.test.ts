/**
 * edit_file with several edits in one call — 2026-12-24.
 *
 * Before this, every change to a file was its own round: five changes to one
 * component were five requests, each paying for the whole conversation again.
 * `edits` applies a list in one call, and the property that matters is ALL OR
 * NOTHING: a list whose third entry misses must leave the file exactly as it
 * was, because the model believes either all of it landed or none did.
 *
 * Driven through the real handler on a real folder (the local driver), so what
 * is asserted is what reaches the disk.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

delete process.env["E2B_API_KEY"];

const service = await import("../src/preview/e2b-service.js");
const { setSandboxDriver } = await import("../src/preview/sandbox-driver.js");
const { createLocalDriver } = await import("../src/preview/local-driver.js");
const { editFileHandler, applyEdits, parseEdits, MAX_EDITS_PER_CALL } = await import("../src/agents/tools/edit-file.js");
const { AGENTIC_BUILD_TOOLS } = await import("../src/agents/tools.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else { failures += 1; console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`); }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ctxFor = (projectId: string): any => ({ projectId, projectFiles: {}, generatedFiles: {}, deletedFiles: new Set<string>(), writeCounter: { value: 0 } });
const call = async (args: Record<string, unknown>, ctx: unknown): Promise<string> => String(await (editFileHandler as (a: unknown, c: unknown) => Promise<unknown>)(args, ctx));

const ORIGINAL = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n";
const dir = await mkdtemp(join(tmpdir(), "lampcode-multi-"));
mkdirSync(join(dir, "src"));
const file = join(dir, "src", "values.ts");
writeFileSync(file, ORIGINAL);
const restore = setSandboxDriver(createLocalDriver(dir));
const projectId = "multi-edit";

try {
  await service.attachUserWorkspace(projectId);

  // ── all of them land, in one write ──────────────────────────────────────
  const ctx = ctxFor(projectId);
  const r1 = await call({ path: "src/values.ts", edits: [
    { old_string: "a = 1", new_string: "a = 10" },
    { old_string: "b = 2", new_string: "b = 20" },
    { old_string: "c = 3", new_string: "c = 30" },
  ] }, ctx);
  ok("three edits in one call all reach the disk", readFileSync(file, "utf8") === "export const a = 10;\nexport const b = 20;\nexport const c = 30;\n", readFileSync(file, "utf8"));
  ok("the answer says how many were applied", /^Edited src\/values\.ts — applied 3 edits\./.test(r1), r1);
  ok("the build's record of the file is the edited text", ctx.generatedFiles["src/values.ts"] === readFileSync(file, "utf8"));

  // ── a later edit sees what the earlier ones left ───────────────────────
  writeFileSync(file, ORIGINAL);
  const r2 = await call({ path: "src/values.ts", edits: [
    { old_string: "a = 1", new_string: "a = 7" },
    { old_string: "a = 7;", new_string: "a = 8;" },
  ] }, ctxFor(projectId));
  ok("edits apply in order, each to the text the last one left", readFileSync(file, "utf8").startsWith("export const a = 8;\n"), r2);

  // ── all or nothing ─────────────────────────────────────────────────────
  writeFileSync(file, ORIGINAL);
  const ctx3 = ctxFor(projectId);
  const r3 = await call({ path: "src/values.ts", edits: [
    { old_string: "a = 1", new_string: "a = 10" },
    { old_string: "b = 2", new_string: "b = 20" },
    { old_string: "z = 9", new_string: "z = 90" },
  ] }, ctx3);
  ok("a list whose third edit misses leaves the file EXACTLY as it was", readFileSync(file, "utf8") === ORIGINAL, readFileSync(file, "utf8"));
  ok("and the build's record holds no half-edited copy", ctx3.generatedFiles["src/values.ts"] === undefined);
  ok("the refusal names which edit missed and says none applied",
    /^No change made: edit 3 of 3: that exact text does not appear in src\/values\.ts as the earlier edits left it\./.test(r3) && /None of the edits were applied\./.test(r3), r3);

  writeFileSync(file, "x;\nx;\n");
  const r4 = await call({ path: "src/values.ts", edits: [{ old_string: "x;", new_string: "y;" }, { old_string: "q", new_string: "r" }] }, ctxFor(projectId));
  ok("an ambiguous edit is refused the same way, naming it", /^No change made: edit 1 of 2: that text appears 2 times/.test(r4) && readFileSync(file, "utf8") === "x;\nx;\n", r4);

  // ── what a real model sent: every property filled (2026-12-24) ──────────
  writeFileSync(file, ORIGINAL);
  const r6 = await call({ path: "src/values.ts", old_string: "a = 1", new_string: "a = 6", edits: [] }, ctxFor(projectId));
  ok("a real old_string beside an EMPTY edits list is the single form, not a refusal", r6.startsWith("Edited src/values.ts — replaced 1 occurrence.") && readFileSync(file, "utf8").includes("a = 6;"), r6);
  writeFileSync(file, ORIGINAL);
  const r7 = await call({ path: "src/values.ts", old_string: "", new_string: "", edits: [{ old_string: "c = 3", new_string: "c = 7" }, { old_string: "b = 2", new_string: "b = 7" }] }, ctxFor(projectId));
  ok("a real list beside an EMPTY old_string/new_string is the list, not a refusal", /applied 2 edits/.test(r7) && readFileSync(file, "utf8").includes("c = 7;") && readFileSync(file, "utf8").includes("b = 7;"), r7);

  // ── the single form is unchanged ───────────────────────────────────────
  writeFileSync(file, ORIGINAL);
  const r5 = await call({ path: "src/values.ts", old_string: "b = 2", new_string: "b = 5" }, ctxFor(projectId));
  ok("one old_string/new_string still works and says what it always said", r5.startsWith("Edited src/values.ts — replaced 1 occurrence.") && readFileSync(file, "utf8").includes("b = 5;"), r5);
} finally {
  restore();
  await rm(dir, { recursive: true, force: true });
}

// ── the parsing rules, directly ──────────────────────────────────────────
ok("both forms at once is refused, not guessed between",
  /pass either `edits` or `old_string`\/`new_string`, not both/.test(String(parseEdits({ edits: [{ old_string: "a", new_string: "b" }], old_string: "a" }))));
ok("an empty list with no pair either is refused, as having nothing to do", /`old_string` is required/.test(String(parseEdits({ edits: [] }))));
ok("both forms with content is still refused",
  /not both/.test(String(parseEdits({ edits: [{ old_string: "a", new_string: "b" }], old_string: "x", new_string: "y" }))));
ok("an edit with no old_string is refused by number", /edit 2: `old_string` is required/.test(String(parseEdits({ edits: [{ old_string: "a", new_string: "b" }, { new_string: "x" }] }))));
ok("more than the cap is refused and points at write_files",
  /at most 30\. For a change that large, write the file whole with write_files/.test(String(parseEdits({ edits: Array.from({ length: MAX_EDITS_PER_CALL + 1 }, (_, i) => ({ old_string: `a${i}`, new_string: `b${i}` })) }))));
ok("a $& in new text is written literally", JSON.stringify(applyEdits("k = 1", [{ oldString: "1", newString: "[$&]" }], "f")) === JSON.stringify({ text: "k = [$&]" }));
const def = AGENTIC_BUILD_TOOLS.find((t) => t.name === "edit_file") ?? (await import("../src/agents/tools.js")).TOOL_DEFINITIONS.find((t) => t.name === "edit_file");
const schema = def?.input_schema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
ok("the tool's schema offers `edits` and no longer requires old_string", schema?.properties?.["edits"] !== undefined && JSON.stringify(schema?.required) === '["path"]');
ok("the description says the list is all or nothing", /All of them\s+apply or none does/.test(def?.description ?? ""));

if (failures > 0) { console.log(`\n${failures} multi-edit case(s) failed.`); process.exit(1); }
console.log("\nAll multi-edit cases passed.");
process.exit(0);
