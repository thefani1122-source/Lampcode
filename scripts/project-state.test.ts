/**
 * Lampcode's records live OUTSIDE the person's folder (2026-12-25), and the
 * terminal and the window share one store.
 *
 *   A. where the state directory is, and that it is per folder
 *   B. moving what an older Lampcode left in <folder>/.lampcode — never
 *      overwriting, never touching what it did not write
 *   C. LAMPCODE.md works like CLAUDE.md: a personal file, parent folders in the
 *      same repository, `@path` imports — and CLAUDE.md is not read
 *   D. one store: a turn recorded by the terminal is history the window reads,
 *      and a second opener of the same folder is refused by name
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { isolateHome } = await import("./support/temp-records.js");
const HOME = isolateHome();
const state = await import("../src/preview/project-state.js");
const mem = await import("../src/agents/project-memory.js");
const journal = await import("../src/preview/turn-journal.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures++;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

const tmp: string[] = [];
async function fresh(label: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), label));
  tmp.push(d);
  return d;
}

try {
  // ════ A. the state directory ═════════════════════════════════════════════
  {
    const a = await fresh("lampcode-state-a-");
    const b = await fresh("lampcode-state-b-");
    const dirA = state.projectStateDir(a);
    ok("it is under ~/.lampcode/projects", dirA.startsWith(join(HOME, ".lampcode", "projects") + "/"), dirA);
    ok("it is NOT inside the folder", !dirA.startsWith(a));
    ok("its name starts with the folder's name, so a person can find it", /\/lampcode-state-a-[A-Za-z0-9]+-[0-9a-f]{12}$/.test(dirA), dirA);
    ok("two folders get two directories", state.projectStateDir(b) !== dirA);
    ok("the same folder always gets the same one", state.projectStateDir(a) === dirA && state.projectStateDir(join(a, ".")) === dirA);
    ok("every piece is inside it",
      Object.values(state.stateDirs).every((f) => f(a).startsWith(dirA + "/")));
    ok("the database, undo, memory and unfinished work all resolve there",
      journal.checkpointsDir(a).startsWith(dirA) && mem.findingsFile(a).startsWith(dirA));
    ok("nothing is created by asking", !existsSync(dirA));
    await state.ensureProjectStateDir(a);
    const marker = JSON.parse(readFileSync(join(dirA, "folder.json"), "utf8")) as { path?: string };
    ok("ensureProjectStateDir writes folder.json naming the folder", marker.path === a, JSON.stringify(marker));
    if (process.platform !== "win32") {
      const { statSync } = await import("node:fs");
      ok("and the directory is the owner's alone (0700)", (statSync(dirA).mode & 0o777) === 0o700, (statSync(dirA).mode & 0o777).toString(8));
    }
  }

  // ════ B. moving an older Lampcode's records out ══════════════════════════
  {
    const dir = await fresh("lampcode-state-legacy-");
    const legacy = join(dir, ".lampcode");
    mkdirSync(join(legacy, "checkpoints"), { recursive: true });
    writeFileSync(join(legacy, "checkpoints", "000001-t.json"), "{\"record\":1}");
    mkdirSync(join(legacy, "memory"), { recursive: true });
    writeFileSync(join(legacy, "memory", "findings.json"), "{\"version\":1,\"findings\":[]}");
    mkdirSync(join(legacy, "db"), { recursive: true });
    writeFileSync(join(legacy, "db", "PG_VERSION"), "16");
    mkdirSync(join(legacy, "sessions"), { recursive: true });
    writeFileSync(join(legacy, "sessions", "s.json"), "{}");
    mkdirSync(join(legacy, "shots"), { recursive: true });
    writeFileSync(join(legacy, "shots", "a.png"), "png");
    writeFileSync(join(legacy, ".gitignore"), state.LEGACY_GITIGNORE);
    writeFileSync(join(legacy, "db.lock"), "999999999"); // a holder that is not alive

    const m = await state.migrateLegacyState(dir);
    const dest = state.projectStateDir(dir);
    ok("every record moved", m.moved.length === 5 && m.left.length === 0 && m.skipped === null, JSON.stringify(m));
    ok("undo records arrive intact", readFileSync(join(dest, "checkpoints", "000001-t.json"), "utf8") === "{\"record\":1}");
    ok("findings arrive intact", readFileSync(join(dest, "memory", "findings.json"), "utf8").includes("\"version\":1"));
    ok("the database directory moved whole", readFileSync(join(dest, "db", "PG_VERSION"), "utf8") === "16");
    ok("the old JSON records are KEPT, set apart, not thrown away", existsSync(join(dest, "legacy-records", "sessions", "s.json")));
    ok("screenshots go to the scratch folder", existsSync(join(dest, "scratch", "shots", "a.png")));
    ok("and the folder's .lampcode/ is gone: it held only records and Lampcode's own .gitignore",
      m.removedFolder && !existsSync(legacy));
    ok("the person is told where they went", state.describeMigration(m, dir).some((l) => l.includes(dest)));
    ok("a second run finds nothing and says nothing",
      state.describeMigration(await state.migrateLegacyState(dir), dir).length === 0);
  }
  {
    // What Lampcode did not write stays exactly where it is.
    const dir = await fresh("lampcode-state-mine-");
    const legacy = join(dir, ".lampcode");
    mkdirSync(join(legacy, "skills", "house-style"), { recursive: true });
    writeFileSync(join(legacy, "skills", "house-style", "SKILL.md"), "mine");
    writeFileSync(join(legacy, "LAMPCODE.md"), "my rules");
    mkdirSync(join(legacy, "checkpoints"), { recursive: true });
    writeFileSync(join(legacy, ".gitignore"), state.LEGACY_GITIGNORE);
    const m = await state.migrateLegacyState(dir);
    ok("the records still move", m.moved.length === 1 && existsSync(join(state.projectStateDir(dir), "checkpoints")));
    ok("the person's own skills and LAMPCODE.md are left alone",
      readFileSync(join(legacy, "skills", "house-style", "SKILL.md"), "utf8") === "mine" && readFileSync(join(legacy, "LAMPCODE.md"), "utf8") === "my rules");
    ok("and named as left, with the reason", m.left.some((l) => /skills \(not something Lampcode wrote\)/.test(l)));
    ok("so the folder is NOT removed", !m.removedFolder && existsSync(legacy));
  }
  {
    // A destination that exists is never overwritten.
    const dir = await fresh("lampcode-state-clash-");
    mkdirSync(join(dir, ".lampcode", "memory"), { recursive: true });
    writeFileSync(join(dir, ".lampcode", "memory", "findings.json"), "OLD");
    mkdirSync(join(state.projectStateDir(dir), "memory"), { recursive: true });
    writeFileSync(join(state.projectStateDir(dir), "memory", "findings.json"), "NEW");
    const m = await state.migrateLegacyState(dir);
    ok("a clash moves nothing", m.moved.length === 0 && m.left.some((l) => /already exists, so nothing was overwritten/.test(l)), JSON.stringify(m));
    ok("both copies are untouched",
      readFileSync(join(dir, ".lampcode", "memory", "findings.json"), "utf8") === "OLD" &&
        readFileSync(join(state.projectStateDir(dir), "memory", "findings.json"), "utf8") === "NEW");
  }
  {
    // A live older engine still holding the database: nothing is moved.
    const dir = await fresh("lampcode-state-live-");
    mkdirSync(join(dir, ".lampcode", "db"), { recursive: true });
    writeFileSync(join(dir, ".lampcode", "db.lock"), String(process.ppid));
    const m = await state.migrateLegacyState(dir);
    ok("a database still open in another process is not moved", m.skipped !== null && existsSync(join(dir, ".lampcode", "db")), JSON.stringify(m));
    ok("and the reason names the process", m.skipped?.includes(String(process.ppid)) === true);
  }
  {
    const dir = await fresh("lampcode-state-none-");
    const m = await state.migrateLegacyState(dir);
    ok("no .lampcode/ at all: nothing happens and nothing is created",
      m.moved.length === 0 && m.left.length === 0 && !existsSync(state.projectStateDir(dir)));
  }

  // ════ C. LAMPCODE.md, the way CLAUDE.md works for Claude Code ═════════════
  {
    const outer = await fresh("lampcode-state-outer-");
    const repo = join(outer, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "LAMPCODE.md"), "ROOT-RULE\n");
    const pkg = join(repo, "packages", "web");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "LAMPCODE.md"), "PACKAGE-RULE @docs/style.md @../../shared.md @~/.lampcode/mine.md @./missing.md\n");
    mkdirSync(join(pkg, "docs"));
    writeFileSync(join(pkg, "docs", "style.md"), "STYLE-RULE @deeper.md\n");
    writeFileSync(join(pkg, "docs", "deeper.md"), "DEEPER-RULE\n");
    writeFileSync(join(repo, "shared.md"), "SHARED-OUTSIDE-PACKAGE\n");
    writeFileSync(join(pkg, "CLAUDE.md"), "CLAUDE-MARKER\n");
    mkdirSync(join(pkg, ".lampcode"), { recursive: true });
    writeFileSync(join(pkg, ".lampcode", "LAMPCODE.md"), "DOT-LAMPCODE-RULE\n");
    mkdirSync(join(HOME, ".lampcode"), { recursive: true });
    writeFileSync(join(HOME, ".lampcode", "LAMPCODE.md"), "PERSONAL-RULE\n");
    writeFileSync(join(HOME, ".lampcode", "mine.md"), "PERSONAL-IMPORT\n");
    // Outside the repository: never a parent of anything inside it.
    writeFileSync(join(outer, "LAMPCODE.md"), "ABOVE-THE-REPO\n");

    const r = await mem.readProjectInstructions(pkg);
    const at = (m: string) => r.text.indexOf(m);
    ok("the person's own ~/.lampcode/LAMPCODE.md is read", at("PERSONAL-RULE") >= 0);
    ok("the repository root's LAMPCODE.md applies to a package inside it", at("ROOT-RULE") >= 0);
    ok("the folder's own LAMPCODE.md and .lampcode/LAMPCODE.md are read", at("PACKAGE-RULE") >= 0 && at("DOT-LAMPCODE-RULE") >= 0);
    ok("general first, specific last: personal, then root, then the folder",
      at("PERSONAL-RULE") < at("ROOT-RULE") && at("ROOT-RULE") < at("PACKAGE-RULE"));
    ok("a LAMPCODE.md above the repository is never read", at("ABOVE-THE-REPO") === -1);
    ok("CLAUDE.md is not read", at("CLAUDE-MARKER") === -1);
    ok("an @import is read, after the file that imports it", at("STYLE-RULE") > at("PACKAGE-RULE"));
    ok("imports nest", at("DEEPER-RULE") > at("STYLE-RULE"));
    ok("an import may reach elsewhere in the same repository", at("SHARED-OUTSIDE-PACKAGE") >= 0);
    ok("@~/.lampcode/ imports the person's own file", at("PERSONAL-IMPORT") >= 0);
    ok("a missing import is NAMED, not silently skipped",
      r.files.some((f) => f.name.startsWith("./missing.md") && f.problem === "was not found"));
    ok("each import is listed with who imported it",
      r.files.some((f) => f.name === "docs/style.md (imported by LAMPCODE.md)" && f.problem === null), r.files.map((f) => f.name).join(" | "));
  }
  {
    const dir = await fresh("lampcode-state-imports-");
    const outside = await fresh("lampcode-state-out-");
    writeFileSync(join(outside, "secret.md"), "OUTSIDE-SECRET\n");
    writeFileSync(join(dir, "LAMPCODE.md"), `@${join("..", outside.split("/").pop()!, "secret.md")} @~/.ssh/config.md @a.md\n`);
    writeFileSync(join(dir, "a.md"), "A @b.md\n");
    writeFileSync(join(dir, "b.md"), "B @a.md\n");
    const r = await mem.readProjectInstructions(dir);
    ok("an import that leaves the folder is NOT read", !r.text.includes("OUTSIDE-SECRET"));
    ok("…and says so", r.files.some((f) => /outside the folder it was imported from/.test(f.problem ?? "")), r.files.map((f) => `${f.name}: ${f.problem}`).join(" | "));
    ok("a personal import outside ~/.lampcode is refused", r.files.some((f) => f.name.startsWith("~/.ssh/config.md") && f.problem !== null));
    ok("a cycle is read once each and stops", r.text.split("A @b.md").length === 2 && r.text.split("B @a.md").length === 2);

    const deep = await fresh("lampcode-state-deep-");
    writeFileSync(join(deep, "LAMPCODE.md"), "@l1.md\n");
    for (let i = 1; i <= 7; i++) writeFileSync(join(deep, `l${i}.md`), `LEVEL-${i} @l${i + 1}.md\n`);
    const d = await mem.readProjectInstructions(deep);
    ok(`imports stop at ${mem.IMPORT_MAX_DEPTH} levels, and the next is named`,
      d.text.includes(`LEVEL-${mem.IMPORT_MAX_DEPTH}`) && !d.text.includes(`LEVEL-${mem.IMPORT_MAX_DEPTH + 1}`) &&
        d.files.some((f) => /imports deep/.test(f.problem ?? "")));
    ok("@types/node, an email and code are not imports",
      mem.importReferences("Use @types/node, mail me@example.com, run `@x.md` and\n```\n@y.md\n```\n").length === 0);

    const link = await fresh("lampcode-state-link-");
    symlinkSync(join(outside, "secret.md"), join(link, "AGENTS.md"));
    const l = await mem.readProjectInstructions(link);
    ok("a link out of the folder is still not followed", !l.text.includes("OUTSIDE-SECRET"));
  }

  // ════ D. one store for the terminal and the window ════════════════════════
  {
    const { openTempRecords } = await import("./support/temp-records.js");
    const { startTurnRow, openProjectRecords } = await import("../src/cli/project-records.js");
    const { buildStore } = await import("../src/server/build-store.js");
    const { recordUserPrompt, settleRecorder, loadProjectConversation } = await import("../src/websocket/message-recorder.js");
    const dir = await fresh("lampcode-state-store-");

    // The terminal takes a turn…
    const term = await openTempRecords(dir);
    await startTurnRow(term.identity, "turn-from-terminal", "rename foo to bar");
    await buildStore().markBuildStarted(term.identity.projectId, "turn-from-terminal", "rename foo to bar");
    recordUserPrompt("turn-from-terminal", "rename foo to bar");
    await settleRecorder();

    // …and while it holds the folder, a second opener is refused by name.
    let refusal: unknown = null;
    try {
      await openProjectRecords(dir, () => undefined);
    } catch (err) {
      refusal = err;
    }
    ok("a second Lampcode on the same folder is refused, by name",
      refusal instanceof Error && refusal.name === "LocalDatabaseBusyError" && /Another Lampcode engine/.test(refusal.message), String(refusal));
    await term.close();

    // The window opens the same folder later: the terminal's turn is there.
    const win = await openTempRecords(dir);
    ok("the window gets the same project as the terminal", win.identity.projectId === term.identity.projectId);
    const history = await loadProjectConversation(win.identity.projectId, {});
    ok("the terminal's turn is history the window reads",
      history.some((t) => t.role === "user" && t.content.includes("rename foo to bar")), JSON.stringify(history));
    await win.close();
    ok("the database is in the state directory, not the folder",
      existsSync(state.stateDirs.database(dir)) && !existsSync(join(dir, ".lampcode")) && readdirSync(dir).length === 0);
  }
} finally {
  for (const d of tmp) await rm(d, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nAll project-state cases passed" : `\n${failures} project-state case(s) failed`);
process.exit(failures === 0 ? 0 : 1);
