/**
 * Memory for the terminal's agent — phase 2, M6 (2026-12-22).
 *
 * Two promises, held against a REAL temp directory:
 *
 *   A. The project's own instruction files (LAMPCODE.md, AGENTS.md, CLAUDE.md)
 *      are in front of the model on every turn — bounded, with what was cut
 *      NAMED, a link out of the project never followed, two names for one
 *      file shown once.
 *
 *   B. What the model wrote down with note_finding outlives the turn: kept in
 *      `~/.lampcode/projects/<folder>/memory/findings.json`, redacted, capped with the eviction
 *      counted, handed back MARKED as possibly stale, forgotten when the turn
 *      that wrote it is undone — and a damaged file is reported, never read
 *      as "no memory" and never overwritten.
 *
 * Plus the wiring: the turn reads both before it dispatches and saves after,
 * the dispatcher exposes the notes and no longer tries the database for this
 * agent, the repo map stops asking for a second read, and /memory, /forget.
 */

import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { isolateHome } = await import("./support/temp-records.js");
const HOME = isolateHome();
const mem = await import("../src/agents/project-memory.js");
const journal = await import("../src/preview/turn-journal.js");
const { buildRepoMap } = await import("../src/agents/repo-map.js");
const local = await import("../src/build/run-local-agent.js");
const { runSession } = await import("../src/cli/session.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

/** Line-by-line comment stripping (bite 27), with a size check so a broken
 *  stripper cannot make every assertion below pass on an empty string. */
function code(src: string): string {
  const out = src
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  if (out.length < src.length * 0.25) throw new Error("comment stripping ate the source");
  return out;
}
const src = async (rel: string): Promise<string> => code(await readFile(new URL(`../${rel}`, import.meta.url), "utf8"));

const tmp: string[] = [];
async function freshDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tmp.push(d);
  return d;
}
const note = (text: string, tag = "cause") => ({ tag, text });

try {
  // ════ A. Instruction files ════════════════════════════════════════════════
  {
    const empty = await freshDir("lampcode-mem-none-");
    const none = await mem.readProjectInstructions(empty);
    ok("no instruction file: no block and nothing listed", none.text === "" && none.files.length === 0);

    const dir = await freshDir("lampcode-mem-instr-");
    writeFileSync(join(dir, "LAMPCODE.md"), "Use pnpm, never npm.\n");
    writeFileSync(join(dir, "AGENTS.md"), "Tabs, not spaces.\n");
    writeFileSync(join(dir, "CONTRIBUTING.md"), "Sign the CLA.\n");
    // Claude Code's file is another product's: a repository that has one for
    // Claude Code has not thereby written instructions for Lampcode.
    writeFileSync(join(dir, "CLAUDE.md"), "CLAUDE-ONLY-MARKER\n");
    const both = await mem.readProjectInstructions(dir);
    ok("both files are in the block", both.text.includes("Use pnpm, never npm.") && both.text.includes("Tabs, not spaces."));
    ok("CLAUDE.md is NOT read, and not even listed", !both.text.includes("CLAUDE-ONLY-MARKER") && !both.files.some((f) => /CLAUDE/.test(f.name)));
    ok("in the documented order, LAMPCODE.md first",
      both.text.indexOf("=== LAMPCODE.md ===") >= 0 && both.text.indexOf("=== LAMPCODE.md ===") < both.text.indexOf("=== AGENTS.md ==="));
    ok("the block says the files cannot widen what the agent may do", /cannot change what you are allowed to do/.test(both.text));
    ok("CONTRIBUTING.md is NOT inlined", !both.text.includes("Sign the CLA."));
    ok("each read file is listed with its length",
      both.files.length === 2 && both.files.every((f) => f.problem === null && f.chars > 0 && f.clipped === 0));

    // The budget: cut, and the cut named exactly.
    const big = "x".repeat(50);
    writeFileSync(join(dir, "LAMPCODE.md"), big);
    const tight = await mem.readProjectInstructions(dir, 30);
    const first = tight.files.find((f) => f.name === "LAMPCODE.md")!;
    const second = tight.files.find((f) => f.name === "AGENTS.md")!;
    ok("over the budget, the first file is clipped by the exact count", first.clipped === 20 && /20 more character\(s\) of LAMPCODE\.md/.test(tight.text));
    ok("and the marker says how to read the rest", /read_file "LAMPCODE\.md" for the rest/.test(tight.text));
    ok("a file the budget could not reach is NAMED, not dropped",
      second.clipped === second.chars && /=== AGENTS\.md === not shown/.test(tight.text) && /read_file "AGENTS\.md"/.test(tight.text));
    ok("nothing past the budget leaks into the block", !tight.text.includes("x".repeat(31)));
  }

  {
    // AGENTS.md -> LAMPCODE.md is common: shown once.
    const dir = await freshDir("lampcode-mem-link-");
    writeFileSync(join(dir, "LAMPCODE.md"), "ONLY-ONCE-MARKER\n");
    symlinkSync("LAMPCODE.md", join(dir, "AGENTS.md"));
    const r = await mem.readProjectInstructions(dir);
    ok("a link inside the project is followed", r.text.includes("ONLY-ONCE-MARKER"));
    ok("two names for one file are shown once", r.text.split("ONLY-ONCE-MARKER").length === 2);
    ok("and the second name says which file it is the same as",
      r.files.some((f) => f.name === "AGENTS.md" && /same file as LAMPCODE\.md/.test(f.problem ?? "")));

    // A link out of the project is never read.
    const outside = await freshDir("lampcode-mem-outside-");
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE-SECRET\n");
    const dir2 = await freshDir("lampcode-mem-escape-");
    symlinkSync(join(outside, "secret.txt"), join(dir2, "LAMPCODE.md"));
    const r2 = await mem.readProjectInstructions(dir2);
    ok("a link to a file outside the project is NOT read", !r2.text.includes("OUTSIDE-SECRET"));
    ok("and is reported as such", /outside the project/.test(r2.files[0]?.problem ?? ""));

    const dir3 = await freshDir("lampcode-mem-dir-");
    mkdirSync(join(dir3, "AGENTS.md"));
    const r3 = await mem.readProjectInstructions(dir3);
    ok("a directory with an instruction file's name is reported, not read", /not a regular file/.test(r3.files[0]?.problem ?? ""));
  }

  {
    // The repo map no longer asks for a second read of what is inlined.
    const dir = await freshDir("lampcode-mem-map-");
    writeFileSync(join(dir, "LAMPCODE.md"), "rules\n");
    writeFileSync(join(dir, "CLAUDE.md"), "for another product\n");
    writeFileSync(join(dir, "CONTRIBUTING.md"), "process\n");
    writeFileSync(join(dir, "index.js"), "console.log(1)\n");
    const map = (await buildRepoMap(dir)).text;
    ok("the map names every instruction file — and not CLAUDE.md", /Project instructions: LAMPCODE\.md, CONTRIBUTING\.md\./.test(map), map);
    ok("says the inlined one is already shown", /LAMPCODE\.md is shown under INSTRUCTIONS above/.test(map));
    ok("asks for a read of only the one that is not", /Read CONTRIBUTING\.md before changing anything/.test(map) && !/Read LAMPCODE\.md/.test(map) && !/Read CLAUDE\.md/.test(map));
  }

  // ════ B. Findings ══════════════════════════════════════════════════════════
  {
    const dir = await freshDir("lampcode-mem-find-");
    const absent = await mem.readFindings(dir);
    ok("no file reads as absent — not damaged", absent.state === "absent" && absent.findings.length === 0);
    ok("and reading creates nothing, in the folder or out of it", !existsSync(join(dir, ".lampcode")) && !existsSync(join(mem.findingsFile(dir), "..", "..")));

    const nothing = await mem.saveFindings(dir, "t0", [note("   ")]);
    ok("a turn with nothing to keep writes nothing", nothing.ok && nothing.saved === 0 && !existsSync(join(dir, ".lampcode")) && !existsSync(join(mem.findingsFile(dir), "..", "..")));

    const s1 = await mem.saveFindings(dir, "t1", [note("totals are computed in cents in src/cart.js", "convention")], new Date("2026-12-20T10:00:00Z"));
    ok("a note is saved", s1.ok && s1.saved === 1);
    // Outside the folder, the way Claude Code keeps its memory in ~/.claude.
    ok("in the folder's state directory under ~/.lampcode/projects",
      existsSync(mem.findingsFile(dir)) && mem.findingsFile(dir).startsWith(join(HOME, ".lampcode", "projects")));
    ok("and NOTHING is written into the person's folder", !existsSync(join(dir, ".lampcode")));
    const back = await mem.readFindings(dir);
    ok("and reads back with its turn, time, tag and text",
      back.state === "ok" && back.findings.length === 1 && back.findings[0]!.turnId === "t1" &&
        back.findings[0]!.tag === "convention" && back.findings[0]!.at.startsWith("2026-12-20") &&
        back.findings[0]!.text === "totals are computed in cents in src/cart.js");

    const token = "sk-proj-" + "A1b2C3d4E5f6G7h8I9j0K1l2";
    await mem.saveFindings(dir, "t2", [note(`the key in use is ${token}`)]);
    const raw = readFileSync(mem.findingsFile(dir), "utf8");
    ok("a secret in a note is redacted before it is stored", !raw.includes(token));
    ok("and the rest of the note is kept", raw.includes("the key in use is"));

    // The cap: the oldest go, counted.
    const many = Array.from({ length: mem.FINDINGS_KEEP + 3 }, (_, i) => note(`finding number ${i}`));
    const capped = await mem.saveFindings(dir, "t3", many);
    const after = await mem.readFindings(dir);
    ok("the file never holds more than FINDINGS_KEEP", after.findings.length === mem.FINDINGS_KEEP);
    ok("the eviction is counted, not silent", capped.ok && capped.evicted === 2 + 3);
    ok("and it is the OLDEST that go", !after.findings.some((f) => f.turnId === "t1") && after.findings.at(-1)!.text === `finding number ${mem.FINDINGS_KEEP + 2}`);

    // Forgetting one turn leaves the others.
    await mem.forgetAllFindings(dir);
    await mem.saveFindings(dir, "keep", [note("kept one")]);
    await mem.saveFindings(dir, "drop", [note("dropped one"), note("dropped two")]);
    const f1 = await mem.forgetTurnFindings(dir, "drop");
    const left = await mem.readFindings(dir);
    ok("forgetting a turn removes exactly its findings", f1.ok && f1.removed === 2 && left.findings.length === 1 && left.findings[0]!.text === "kept one");
    const all = await mem.forgetAllFindings(dir);
    ok("/forget removes the file and counts what it held", all.removed === 1 && !all.wasDamaged && !existsSync(mem.findingsFile(dir)));
  }

  {
    // Damaged is not absent, and is never overwritten.
    const dir = await freshDir("lampcode-mem-damaged-");
    mkdirSync(join(mem.findingsFile(dir), ".."), { recursive: true });
    const cases: Array<[string, string]> = [
      ["not JSON", "{ this is not json"],
      ["the wrong version", JSON.stringify({ version: 2, findings: [] })],
      ["one malformed entry among good ones", JSON.stringify({ version: 1, findings: [{ turnId: "a", at: "x", tag: "t", text: "good" }, { turnId: "b" }] })],
    ];
    for (const [label, bytes] of cases) {
      writeFileSync(mem.findingsFile(dir), bytes);
      const r = await mem.readFindings(dir);
      ok(`${label}: read as DAMAGED, with the path`, r.state === "damaged" && r.reason.includes(mem.findingsFile(dir)));
      ok(`${label}: and not partly read`, r.findings.length === 0);
      const s = await mem.saveFindings(dir, "t", [note("new")]);
      ok(`${label}: a save is refused`, !s.ok);
      ok(`${label}: and the file is byte-for-byte untouched`, readFileSync(mem.findingsFile(dir), "utf8") === bytes);
      const f = await mem.forgetTurnFindings(dir, "a");
      ok(`${label}: forgetting one turn is refused too`, !f.ok && readFileSync(mem.findingsFile(dir), "utf8") === bytes);
    }
    const said = mem.damagedFindingsSentence("X");
    ok("the sentence says it was not read, not overwritten, and what to do", /not read/.test(said) && /not been overwritten/.test(said) && /Delete the file/.test(said));
    const gone = await mem.forgetAllFindings(dir);
    ok("/forget is the remedy and works on a damaged file", gone.wasDamaged && !existsSync(mem.findingsFile(dir)));
  }

  {
    // The block handed to the model.
    ok("no findings, no block", mem.findingsBlock([]) === "");
    const fs = Array.from({ length: 6 }, (_, i) => ({ turnId: "t", at: `2026-12-2${i}T00:00:00Z`, tag: "c", text: `F${i} ${"y".repeat(40)}` }));
    const block = mem.findingsBlock(fs, 200);
    ok("the block marks them as possibly stale", /may have changed since/.test(block) && /confirm a finding/.test(block));
    ok("under the budget the NEWEST are kept", block.includes("F5") && !block.includes("F0"));
    const shown = (block.match(/^- \[/gm) ?? []).length;
    ok("and the ones left out are counted", new RegExp(`\\(${6 - shown} older finding\\(s\\) not shown\\.\\)`).test(block));
    ok("printed oldest first", block.indexOf("F4") < block.indexOf("F5"));
  }

  // ════ C. Undo forgets the reversed turn's findings ═════════════════════════
  {
    const dir = await freshDir("lampcode-mem-undo-");
    writeFileSync(join(dir, "a.js"), "one\n");
    const j = new journal.TurnJournal(dir, "turn-A", "change a");
    await j.recordChanges({ "a.js": "two\n" });
    writeFileSync(join(dir, "a.js"), "two\n");
    await j.close();
    await mem.saveFindings(dir, "earlier", [note("from an earlier turn")]);
    await mem.saveFindings(dir, "turn-A", [note("from the turn being undone")]);

    // A refused undo (the user edited the file since) forgets nothing.
    writeFileSync(join(dir, "a.js"), "user edit\n");
    const refused = await mem.undoTurnWithMemory(dir);
    ok("a refused undo is refused", refused.result.refused);
    ok("and forgets nothing — the code is still as the turn left it", (await mem.readFindings(dir)).findings.length === 2);

    writeFileSync(join(dir, "a.js"), "two\n");
    const done = await mem.undoTurnWithMemory(dir);
    ok("the undo restores the file", readFileSync(join(dir, "a.js"), "utf8") === "one\n" && !done.result.refused);
    const after = await mem.readFindings(dir);
    ok("and forgets exactly that turn's findings",
      after.findings.length === 1 && after.findings[0]!.turnId === "earlier");
    ok("and says so", done.lines.some((l) => /forgot the 1 finding/.test(l)));
    ok("the undo's own lines are still there", done.lines.some((l) => /change a/.test(l)));
  }

  // ════ D. The session commands ═════════════════════════════════════════════
  {
    const lines: string[] = [];
    const errs: string[] = [];
    const builds: string[] = [];
    let memoryCalls = 0;
    let forgetCalls = 0;
    const input = ["/memory", "/forget", "/forget everything", "/exit"];
    await runSession({
      io: { out: (l) => lines.push(l), err: (l) => errs.push(l) },
      readLine: async () => input.shift() ?? null,
      runBuild: async (p) => { builds.push(p); return 0; },
      showConfig: () => {},
      runDoctor: async () => 0,
      describeWhere: () => [],
      undo: async () => [],
      memory: async () => { memoryCalls += 1; return ["MEMORY-LINE"]; },
      forget: async () => { forgetCalls += 1; return ["FORGET-LINE"]; },
      mcp: async () => ["MCP-LINE"],
      skills: async () => ["SKILLS-LINE"],
      banner: [],
    });
    ok("/memory prints what memory reports", memoryCalls === 1 && lines.includes("MEMORY-LINE"));
    ok("/forget runs once for the bare command", forgetCalls === 1 && lines.includes("FORGET-LINE"));
    ok("/forget with words after it is refused, not run", errs.some((e) => /\/forget takes nothing/.test(e)));
    ok("and none of them became a paid build", builds.length === 0);

    const dir = await freshDir("lampcode-mem-describe-");
    const desc = mem.describeMemory(dir, await mem.readProjectInstructions(dir), await mem.readFindings(dir)).join("\n");
    ok("/memory on a bare folder says how to add instructions", /Put a LAMPCODE\.md/.test(desc) && /none yet/.test(desc));
    writeFileSync(join(dir, "AGENTS.md"), "x");
    await mem.saveFindings(dir, "t", [note("a kept finding")]);
    const desc2 = mem.describeMemory(dir, await mem.readProjectInstructions(dir), await mem.readFindings(dir)).join("\n");
    ok("/memory names the files and the findings, with the path", /AGENTS\.md — 1 characters/.test(desc2) && desc2.includes(mem.findingsFile(dir)) && /a kept finding/.test(desc2));
  }

  // ════ E. Wiring ═══════════════════════════════════════════════════════════
  {
    const task = local.localTaskDescription({
      history: [{ role: "user", content: "HISTORY-TURN" }],
      repoMap: "REPO-MAP",
      prompt: "THE-MESSAGE",
      instructions: "INSTRUCTIONS-BLOCK",
      findings: "FINDINGS-BLOCK",
    });
    const order = ["INSTRUCTIONS-BLOCK", "FINDINGS-BLOCK", "HISTORY-TURN", "REPO-MAP", "THE-MESSAGE"].map((m) => task.indexOf(m));
    ok("every part of the task is present", order.every((i) => i >= 0));
    ok("instructions, findings, history, map, message — in that order", order.every((v, i) => i === 0 || order[i - 1]! < v));
    ok("empty memory adds nothing", local.localTaskDescription({ history: [], repoMap: "M", prompt: "p", instructions: "", findings: "" }) === local.localTaskDescription({ history: [], repoMap: "M", prompt: "p" }));

    const run = await src("src/build/run-local-agent.ts");
    const dispatchAt = run.indexOf("getDispatcher().dispatch(");
    const readI = run.indexOf("readProjectInstructions(dir)");
    const readF = run.indexOf("readFindings(dir)");
    const save = run.indexOf("saveFindings(dir, sessionId, result.notes)");
    ok("the turn reads its instructions (exists)", readI > 0);
    ok("…before it dispatches", readI < dispatchAt);
    ok("the turn reads its findings (exists)", readF > 0);
    ok("…before it dispatches", readF < dispatchAt);
    ok("the turn saves the model's notes (exists)", save > 0);
    ok("…after the dispatch returns", save > dispatchAt);
    ok("both blocks reach the task", /instructions: instructions\.text/.test(run) && /findings: findingsBlock\(memory\.findings\)/.test(run));
    ok("a damaged memory is said to the person, not only logged", /memory\.state === "damaged"[\s\S]{0,200}damagedFindingsSentence\(memory\.reason\)/.test(run));

    const disp = await src("src/agents/dispatcher.ts");
    ok("the dispatch result carries the notes", /notes: \[\.\.\.buildNotes\.list\(\)\]/.test(disp));
    ok("the database decision record is not attempted for the local agent",
      /if \(agenticBuild && agentType !== "local_agent" && userId && projectId && changedMemoryPaths\.length > 0\)/.test(disp));
    ok("…and still is for every other agent (the guard was narrowed, not removed)",
      /EngineeringMemoryManager\.recordDecision\(/.test(disp));

    const main = await src("src/cli/main.ts");
    const localRoutes = await src("src/cli/serve-local-routes.ts");
    ok("all three undo doors — the shell, the session and the window — forget the turn's findings",
      (main.match(/undoTurnWithMemory\(/g) ?? []).length === 2 && !/undoLastTurn\(/.test(main) &&
        (localRoutes.match(/undoTurnWithMemory\(/g) ?? []).length === 1 && !/undoLastTurn\(/.test(localRoutes));

    const prompt = await readFile(new URL("../src/agents/prompt-builder.ts", import.meta.url), "utf8");
    ok("the local prompt tells the model its notes are kept for later turns", /kept for LATER turns in this folder/.test(prompt));
    ok("and how to treat the two blocks", /INSTRUCTIONS \(LAMPCODE\.md[\s\S]{0,200}WHAT YOU FOUND IN EARLIER TURNS/.test(prompt));

    // The tool's own description is shared by both surfaces, so it must be
    // true on both: before M6 it promised the terminal's agent a search tool
    // it is not offered.
    const { AGENTIC_BUILD_TOOLS, TOOL_DEFINITIONS } = await import("../src/agents/tools.js");
    const noteDef = [...TOOL_DEFINITIONS, ...AGENTIC_BUILD_TOOLS].find((d) => d.name === "note_finding");
    ok("note_finding's description says where notes go in the terminal",
      noteDef !== undefined && /in the terminal, a file in the project that every later turn is shown/.test(noteDef.description));
  }
} finally {
  for (const d of tmp) await rm(d, { recursive: true, force: true }).catch(() => {});
}

console.log(failures === 0 ? "\nProject memory tests passed." : `\n${failures} project-memory check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
