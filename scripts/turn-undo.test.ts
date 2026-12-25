/**
 * Undo and approvals for the local agent — phase 2, M3 (2026-12-21).
 *
 * Two promises the terminal surface now makes, and the cases that hold it to
 * them, against a REAL temp directory through the REAL tool handlers:
 *
 *   A. Every change the agent makes to the user's folder can be taken back.
 *      The record is on disk BEFORE the change; a change that cannot be
 *      recorded is not made; undo never throws away the user's own later
 *      edits unless told to; what it cannot reverse (commands) it names; a
 *      damaged or tampered record is refused, never read as "nothing".
 *
 *   B. An approval can be answered from a terminal. Only y/yes approves;
 *      --yes allows; with no terminal the answer is NO at once rather than
 *      after the two-minute timeout; one question at a time; a refused command
 *      is never offered for approval at all.
 *
 * Plus the CLI wiring: `lampcode undo`, `/undo`, and the session handing the
 * terminal back in cooked mode during a build so Ctrl-C reaches a handler.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { isolateHome } = await import("./support/temp-records.js");
isolateHome();
const journal = await import("../src/preview/turn-journal.js");
const service = await import("../src/preview/e2b-service.js");
const { setSandboxDriver } = await import("../src/preview/sandbox-driver.js");
const { createLocalDriver } = await import("../src/preview/local-driver.js");
const { writeFilesHandler } = await import("../src/agents/tools/write-files.js");
const { editFileHandler } = await import("../src/agents/tools/edit-file.js");
const { deleteFileHandler } = await import("../src/agents/tools/delete-file.js");
const { shellHandler } = await import("../src/agents/tools/shell.js");
const approvals = await import("../src/cli/approvals.js");
const { TerminalReporter } = await import("../src/cli/terminal-reporter.js");
const { setBuildReporter } = await import("../src/websocket/build-reporter.js");
const { resolveApproval } = await import("../src/agents/pending-approvals.js");
const { parseArgs, ArgumentError } = await import("../src/cli/args.js");
const { runSession } = await import("../src/cli/session.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

/** Line-by-line comment stripping (bite 27). */
function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

function sliceFn(src: string, header: string): string {
  const start = src.indexOf(header);
  if (start < 0) return "";
  const next = src.indexOf("\nasync function ", start + header.length);
  const next2 = src.indexOf("\nexport ", start + header.length);
  const ends = [next, next2].filter((n) => n > 0);
  return src.slice(start, ends.length ? Math.min(...ends) : undefined);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctx = any;
function freshCtx(projectId: string, sessionId = "s-1"): Ctx {
  return {
    projectId,
    sessionId,
    projectFiles: {},
    generatedFiles: {},
    deletedFiles: new Set<string>(),
    writeCounter: { value: 0 },
  };
}
async function call(handler: unknown, args: Record<string, unknown>, ctx: Ctx): Promise<string> {
  const out = await (handler as (a: Record<string, unknown>, c: Ctx) => Promise<unknown>)(args, ctx);
  return typeof out === "string" ? out : JSON.stringify(out);
}
const read = (p: string): string => readFileSync(p, "utf8");
const records = (dir: string): string[] =>
  existsSync(journal.checkpointsDir(dir)) ? readdirSync(journal.checkpointsDir(dir)).filter((n) => n.endsWith(".json")).sort() : [];

const tmp: string[] = [];
async function freshDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tmp.push(d);
  return d;
}

try {
  // ════ A. The journal on its own ═══════════════════════════════════════════
  {
    const dir = await freshDir("lampcode-undo-a-");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
    const binary = Buffer.from([0, 255, 254, 1, 2, 0xc3, 0x28, 10]);
    writeFileSync(join(dir, "logo.bin"), binary);
    writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(dir, "run.sh"), 0o755);

    // A turn that changes nothing writes nothing.
    const quiet = new journal.TurnJournal(dir, "quiet", "what does this do?");
    await quiet.close();
    ok("a turn that changed nothing leaves no record and no .lampcode/", !existsSync(join(dir, ".lampcode")));

    const j = new journal.TurnJournal(dir, "turn-1", "change things");
    await j.recordChanges({ "src/a.ts": "export const a = 2;\n" });
    ok("the record is ON DISK after recordChanges, before the caller writes", records(dir).length === 1);
    ok("the file itself is untouched by recording", read(join(dir, "src", "a.ts")) === "export const a = 1;\n");
    // Copies of the person's files live OUTSIDE their folder (project-state.ts),
    // the way Claude Code keeps its file history in ~/.claude: nothing for
    // git, Dropbox, a zip or an editor's file tree to pick up.
    ok("the record is NOT inside the folder: no .lampcode/ is created there", !existsSync(join(dir, ".lampcode")));
    ok("…it is in the folder's state directory under ~/.lampcode/projects",
      journal.checkpointsDir(dir).startsWith(join(process.env["HOME"]!, ".lampcode", "projects")) && records(dir).length === 1);

    // Simulate the writes the caller makes after recording.
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 2;\n");
    await j.recordChanges({ "src/deep/new/b.ts": "export const b = 1;\n", "logo.bin": "replaced", "run.sh": null });
    mkdirSync(join(dir, "src", "deep", "new"), { recursive: true });
    writeFileSync(join(dir, "src", "deep", "new", "b.ts"), "export const b = 1;\n");
    writeFileSync(join(dir, "logo.bin"), "replaced");
    await rm(join(dir, "run.sh"));
    // The same file twice in a turn: the FIRST before stands.
    await j.recordChanges({ "src/a.ts": "export const a = 3;\n" });
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 3;\n");
    await j.noteCommand("npm install left-pad");
    await j.close();
    ok("one turn is one record, however many changes it made", records(dir).length === 1);
    ok("the record lists each path once", JSON.stringify([...j.changedPaths].sort()) ===
      JSON.stringify(["logo.bin", "run.sh", "src/a.ts", "src/deep/new/b.ts"]));

    const undone = await journal.undoLastTurn(dir);
    ok("undo is not refused when nothing changed since", undone.refused === false && undone.failure === null);
    ok("a twice-written file goes back to its FIRST state", read(join(dir, "src", "a.ts")) === "export const a = 1;\n");
    ok("a binary file is restored byte for byte", Buffer.compare(readFileSync(join(dir, "logo.bin")), binary) === 0);
    ok("a deleted file comes back", existsSync(join(dir, "run.sh")) && read(join(dir, "run.sh")).includes("echo hi"));
    ok("with its executable bit", (statSync(join(dir, "run.sh")).mode & 0o777) === 0o755,
      (statSync(join(dir, "run.sh")).mode & 0o777).toString(8));
    ok("a created file is removed", !existsSync(join(dir, "src", "deep", "new", "b.ts")));
    ok("and the empty directories the turn created for it go too", !existsSync(join(dir, "src", "deep")));
    ok("a directory that existed before stays", existsSync(join(dir, "src")));
    ok("the commands it cannot reverse are NAMED", undone.commands.includes("npm install left-pad"));
    const said = journal.describeUndo(undone).join("\n");
    ok("and said in the lines a person reads", /does NOT reverse/.test(said) && said.includes("$ npm install left-pad"), said);

    const again = await journal.undoLastTurn(dir);
    ok("a second undo with nothing left says so, and touches nothing", again.turn === null &&
      /Nothing to undo/.test(journal.describeUndo(again).join("\n")));
  }

  // ── conflicts: the user's own later edit is never thrown away silently ────
  {
    const dir = await freshDir("lampcode-undo-b-");
    writeFileSync(join(dir, "a.txt"), "A0");
    writeFileSync(join(dir, "b.txt"), "B0");
    const j = new journal.TurnJournal(dir, "t", "edit both");
    await j.recordChanges({ "a.txt": "A1", "b.txt": "B1" });
    writeFileSync(join(dir, "a.txt"), "A1");
    writeFileSync(join(dir, "b.txt"), "B1");
    await j.close();
    writeFileSync(join(dir, "b.txt"), "B1 plus the user's own edit");

    const refused = await journal.undoLastTurn(dir);
    ok("a file edited after the turn REFUSES the whole undo", refused.refused === true &&
      JSON.stringify(refused.conflicts) === JSON.stringify(["b.txt"]));
    ok("and nothing at all was restored — not even the file that was safe", read(join(dir, "a.txt")) === "A1" &&
      read(join(dir, "b.txt")) === "B1 plus the user's own edit");
    ok("the refusal names the file and the way past it", (() => {
      const t = journal.describeUndo(refused).join("\n");
      return t.includes("b.txt") && /force/.test(t) && /Nothing was restored/.test(t);
    })());

    const forced = await journal.undoLastTurn(dir, { force: true });
    ok("force restores both, and says which it overwrote", read(join(dir, "a.txt")) === "A0" &&
      read(join(dir, "b.txt")) === "B0" && forced.conflicts.includes("b.txt"));
  }

  // ── a file already back in its before state is not a conflict ────────────
  {
    const dir = await freshDir("lampcode-undo-c-");
    writeFileSync(join(dir, "a.txt"), "A0");
    const j = new journal.TurnJournal(dir, "t", "x");
    // Recorded, then the write never happened (a crash between the two).
    await j.recordChanges({ "a.txt": "A1", "never.txt": "N" });
    await j.close();
    const r = await journal.undoLastTurn(dir);
    ok("a record whose write never happened reads as already restored, not as a conflict",
      r.refused === false && r.alreadyRestored.length === 2 && read(join(dir, "a.txt")) === "A0");
  }

  // ── turns stack, newest first ─────────────────────────────────────────────
  {
    const dir = await freshDir("lampcode-undo-d-");
    writeFileSync(join(dir, "f.txt"), "v0");
    for (const [id, from, to] of [["t1", "v0", "v1"], ["t2", "v1", "v2"]] as const) {
      const j = new journal.TurnJournal(dir, id, `turn ${id}`);
      await j.recordChanges({ "f.txt": to });
      ok(`(setup ${id}) the file holds ${from} before it is changed`, read(join(dir, "f.txt")) === from);
      writeFileSync(join(dir, "f.txt"), to);
      await j.close();
    }
    const u1 = await journal.undoLastTurn(dir);
    ok("the first undo reverses the NEWEST turn", read(join(dir, "f.txt")) === "v1" && u1.turn?.prompt === "turn t2");
    const u2 = await journal.undoLastTurn(dir);
    ok("the next undo reverses the one before it", read(join(dir, "f.txt")) === "v0" && u2.turn?.prompt === "turn t1");
  }

  // ── a commands-only turn is a record of its own ───────────────────────────
  {
    const dir = await freshDir("lampcode-undo-e-");
    writeFileSync(join(dir, "f.txt"), "v0");
    const j1 = new journal.TurnJournal(dir, "t1", "edit");
    await j1.recordChanges({ "f.txt": "v1" });
    writeFileSync(join(dir, "f.txt"), "v1");
    await j1.close();
    const j2 = new journal.TurnJournal(dir, "t2", "install");
    await j2.noteCommand("npm install zod");
    await j2.close();
    const u = await journal.undoLastTurn(dir);
    ok("undo after a commands-only turn undoes THAT turn, not an older edit behind it",
      u.turn?.prompt === "install" && read(join(dir, "f.txt")) === "v1" && u.commands.includes("npm install zod"));
    ok("and says no file was changed", /changed no files/.test(journal.describeUndo(u).join("\n")));
  }

  // ── a damaged or tampered record is refused, never read as "nothing" ──────
  {
    const dir = await freshDir("lampcode-undo-f-");
    writeFileSync(join(dir, "f.txt"), "v0");
    const j = new journal.TurnJournal(dir, "t1", "edit");
    await j.recordChanges({ "f.txt": "v1" });
    writeFileSync(join(dir, "f.txt"), "v1");
    await j.close();
    const file = join(journal.checkpointsDir(dir), records(dir)[0]!);
    const good = read(file);

    writeFileSync(file, good.slice(0, good.length / 2));
    let threw: unknown = null;
    try { await journal.undoLastTurn(dir); } catch (e) { threw = e; }
    ok("a truncated record THROWS JournalCorruptError naming its path",
      threw instanceof journal.JournalCorruptError && String((threw as Error).message).includes(file));
    ok("and nothing was restored", read(join(dir, "f.txt")) === "v1");

    for (const evil of ["../outside.txt", ".env", ".git/config", "/etc/passwd", ".lampcode/checkpoints/x.json"]) {
      const rec = JSON.parse(good);
      rec.files[0].path = evil;
      writeFileSync(file, JSON.stringify(rec));
      let t: unknown = null;
      try { await journal.undoLastTurn(dir); } catch (e) { t = e; }
      ok(`a record naming "${evil}" is refused as damaged`, t instanceof journal.JournalCorruptError, String(t));
    }
    ok("no file outside the project was written by any of them", !existsSync(join(dir, "..", "outside.txt")));
  }

  // ── recording itself fails closed ─────────────────────────────────────────
  {
    const dir = await freshDir("lampcode-undo-g-");
    writeFileSync(join(dir, "big.txt"), "x".repeat(64));
    const small = new journal.TurnJournal(dir, "t", "x", { maxFileBytes: 32 });
    let e1: unknown = null;
    try { await small.recordChanges({ "big.txt": "y" }); } catch (e) { e1 = e; }
    ok("a file over the copy limit THROWS rather than being recorded without a copy",
      e1 instanceof journal.JournalError && /limit/.test(String(e1)));

    const blocked = await freshDir("lampcode-undo-h-");
    mkdirSync(join(journal.checkpointsDir(blocked), ".."), { recursive: true });
    writeFileSync(journal.checkpointsDir(blocked), "a FILE where the record directory should be");
    const j = new journal.TurnJournal(blocked, "t", "x");
    let e2: unknown = null;
    try { await j.recordChanges({ "new.txt": "n" }); } catch (e) { e2 = e; }
    ok("a record that cannot be saved THROWS JournalError saying nothing was changed",
      e2 instanceof journal.JournalError && /nothing was changed/.test(String(e2)), String(e2));

    for (const evil of ["../x", ".env", ".git/HEAD", ".lampcode/x"]) {
      let e3: unknown = null;
      try { await new journal.TurnJournal(dir, "t", "x").recordChanges({ [evil]: "n" }); } catch (e) { e3 = e; }
      ok(`recording "${evil}" is refused`, e3 instanceof journal.JournalError);
    }
  }

  // ── A3. a file a COMMAND made mid-turn goes back to ABSENT (2026-12-24) ────
  // Measured on a real turn: a headless browser wrote page.png, the model
  // deleted it with delete_file, and undo brought page.png BACK — the journal
  // had taken the command's bytes as the turn's starting state.
  {
    const { snapshotFolder, absentInSnapshot } = await import("../src/agents/folder-snapshot.js");
    const dir = await freshDir("lampcode-undo-midturn-");
    writeFileSync(join(dir, "index.html"), "<p>v0</p>\n");
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 0;\n");
    const restoreDriver = setSandboxDriver(createLocalDriver(dir));
    const projectId = "undo-midturn";
    try {
      await service.attachUserWorkspace(projectId);
      service.beginWorkspaceTurn(projectId, "turn-m", "screenshot and tidy");
      const before = await snapshotFolder(dir);
      service.knowWorkspaceTurnStart(projectId, absentInSnapshot(dir, before));
      const ctx = freshCtx(projectId, "turn-m");

      await call(shellHandler, { command: "printf PNGBYTES > page.png" }, ctx);
      await service.readProjectFile(projectId, "page.png");
      const d = await call(deleteFileHandler, { paths: ["page.png"] }, ctx);
      await call(shellHandler, { command: "printf AGAIN > shot.png" }, ctx);
      await service.readProjectFile(projectId, "shot.png");
      const e = await call(editFileHandler, { path: "shot.png", old_string: "AGAIN", new_string: "EDITED" }, ctx);
      // An existing file a command REPLACED (a new inode, as `sed -i` makes)
      // and the model then edited: it existed at the start, so its copy stays.
      await call(shellHandler, { command: "printf '<p>sed</p>\\n' > index.tmp && mv index.tmp index.html" }, ctx);
      await service.readProjectFile(projectId, "index.html");
      await call(editFileHandler, { path: "index.html", old_string: "sed", new_string: "model" }, ctx);
      // An IGNORED file that existed: never in any listing, so never "absent".
      await service.readProjectFile(projectId, "node_modules/pkg/index.js");
      await call(editFileHandler, { path: "node_modules/pkg/index.js", old_string: "0", new_string: "1" }, ctx);
      ok("(setup) the turn deleted page.png and edited the rest", !existsSync(join(dir, "page.png")) &&
        read(join(dir, "shot.png")) === "EDITED" && read(join(dir, "node_modules", "pkg", "index.js")).includes("= 1"), `${d}\n${e}`);
      await service.endWorkspaceTurn(projectId);

      const u = await journal.undoLastTurn(dir);
      ok("undo does not bring back a file a command made and the turn then deleted", !existsSync(join(dir, "page.png")), JSON.stringify(u));
      ok("…nor leave one a command made and the turn then edited", !existsSync(join(dir, "shot.png")), JSON.stringify(u));
      // What a command did is not reversed (the record names it); what the
      // TOOL did is. The property that matters: a file that existed is never
      // deleted because a command gave it a new inode.
      ok("a file that EXISTED but a command replaced is restored, not deleted", existsSync(join(dir, "index.html")) && read(join(dir, "index.html")) === "<p>sed</p>\n");
      ok("an ignored file that existed is restored, never deleted", existsSync(join(dir, "node_modules", "pkg", "index.js")) && read(join(dir, "node_modules", "pkg", "index.js")) === "module.exports = 0;\n");
    } finally {
      restoreDriver();
    }
    // Unknown is not absent: an incomplete snapshot answers no for everything.
    const half = absentInSnapshot(dir, { files: new Map(), complete: false });
    writeFileSync(join(dir, "fresh.txt"), "x");
    ok("an incomplete snapshot never reports a file as absent", (await half("fresh.txt")) === false);
    const whole = absentInSnapshot(dir, await snapshotFolder(dir));
    ok("…and a complete one does not call a file it listed absent", (await whole("fresh.txt")) === false);
  }

  // ── partial failure resumes ────────────────────────────────────────────────
  {
    const dir = await freshDir("lampcode-undo-i-");
    writeFileSync(join(dir, "a.txt"), "A0");
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "b.txt"), "B0");
    const j = new journal.TurnJournal(dir, "t", "x");
    await j.recordChanges({ "a.txt": "A1", "d/b.txt": null });
    writeFileSync(join(dir, "a.txt"), "A1");
    await rm(join(dir, "d", "b.txt"));
    await j.close();
    // Where b.txt's directory was, there is now a FILE named d, so restoring
    // d/b.txt must fail — and it fails for root too, unlike a permission bit.
    await rm(join(dir, "d"), { recursive: true });
    writeFileSync(join(dir, "d"), "a file in the way");
    let r: Awaited<ReturnType<typeof journal.undoLastTurn>> | null = null;
    let threwInstead: unknown = null;
    try { r = await journal.undoLastTurn(dir); } catch (e) { threwInstead = e; }
    ok("a path whose parent became a FILE is read as absent, not thrown as a raw errno", threwInstead === null, String(threwInstead));
    r ??= { turn: null, restored: [], alreadyRestored: [], conflicts: [], commands: [], failure: null, refused: false };
    ok("a restore that fails partway reports where it stopped", r.failure?.path === "d/b.txt", JSON.stringify(r));
    ok("and what it had restored before that", JSON.stringify(r.restored) === JSON.stringify(["a.txt"]) &&
      read(join(dir, "a.txt")) === "A0");
    ok("the lines say it stopped partway and how to continue", /stopped partway/.test(journal.describeUndo(r).join("\n")));
    await rm(join(dir, "d"));
    // The person edits a file the partial undo ALREADY restored. Continuing
    // must not count that as a conflict: the file is no longer in the record.
    writeFileSync(join(dir, "a.txt"), "the user's edit after the partial undo");
    const r2 = await journal.undoLastTurn(dir);
    ok("a file the partial undo already restored is out of the record, so editing it does not block the rest",
      r2.refused === false && read(join(dir, "a.txt")) === "the user's edit after the partial undo", JSON.stringify(r2));
    ok("and the next undo carries on with ONLY what is left", r2.failure === null && read(join(dir, "d", "b.txt")) === "B0" &&
      JSON.stringify(r2.restored) === JSON.stringify(["d/b.txt"]), JSON.stringify(r2));
    ok("after which there is nothing left to undo", (await journal.undoLastTurn(dir)).turn === null);
  }

  // ════ A2. Through the REAL tools, in a user workspace ══════════════════════
  {
    const dir = await freshDir("lampcode-undo-tools-");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "app.ts"), "export const app = 'v0';\n");
    writeFileSync(join(dir, "src", "old.ts"), "export const old = 1;\n");
    mkdirSync(join(dir, "junk"));
    writeFileSync(join(dir, "junk", "x"), "x");
    const restoreDriver = setSandboxDriver(createLocalDriver(dir));
    const projectId = "undo-tools";
    try {
      await service.attachUserWorkspace(projectId);
      ok("a turn can only be begun once a folder is attached", service.beginWorkspaceTurn("not-attached", "s", "x") === false);
      ok("and is begun for an attached one", service.beginWorkspaceTurn(projectId, "turn-a", "refactor app") === true);
      const ctx = freshCtx(projectId, "turn-a");

      await service.readProjectFile(projectId, "src/app.ts");
      await service.readProjectFile(projectId, "src/old.ts");
      const w = await call(writeFilesHandler, { files: [{ path: "src/new.ts", content: "export const n = 1;\n" }] }, ctx);
      const e = await call(editFileHandler, { path: "src/app.ts", old_string: "'v0'", new_string: "'v1'" }, ctx);
      const d = await call(deleteFileHandler, { paths: ["src/old.ts"] }, ctx);
      ok("(setup) the three tools changed the folder", existsSync(join(dir, "src", "new.ts")) &&
        read(join(dir, "src", "app.ts")).includes("'v1'") && !existsSync(join(dir, "src", "old.ts")), `${w}\n${e}\n${d}`);

      const shellOut = await call(shellHandler, { command: "touch made-by-shell.txt" }, ctx);
      ok("(setup) a changing command ran", existsSync(join(dir, "made-by-shell.txt")), shellOut);
      await call(shellHandler, { command: "ls" }, ctx);
      const redirected = await call(shellHandler, { command: "echo by-redirect > redirected.txt" }, ctx);
      ok("(setup) a read-looking command with a redirect ran", existsSync(join(dir, "redirected.txt")), redirected);

      const ended = await service.endWorkspaceTurn(projectId);
      ok("the turn's record names every file the tools changed",
        JSON.stringify([...(ended?.files ?? [])].sort()) === JSON.stringify(["src/app.ts", "src/new.ts", "src/old.ts"]),
        JSON.stringify(ended));
      ok("and the changing commands — a redirect into a file included — but not the read-only one",
        JSON.stringify(ended?.commands) === JSON.stringify(["touch made-by-shell.txt", "echo by-redirect > redirected.txt"]),
        JSON.stringify(ended?.commands));
      ok("ending twice is harmless and reports nothing", (await service.endWorkspaceTurn(projectId)) === null);

      const u = await journal.undoLastTurn(dir);
      ok("undo puts every tool change back", read(join(dir, "src", "app.ts")) === "export const app = 'v0';\n" &&
        read(join(dir, "src", "old.ts")) === "export const old = 1;\n" && !existsSync(join(dir, "src", "new.ts")), JSON.stringify(u));
      ok("and names, without reversing, what the command did", existsSync(join(dir, "made-by-shell.txt")) &&
        u.commands.includes("touch made-by-shell.txt"));

      // ── fail closed through the tools ──
      service.beginWorkspaceTurn(projectId, "turn-b", "break the record");
      const ctx2 = freshCtx(projectId, "turn-b");
      await service.readProjectFile(projectId, "src/app.ts");
      // Make the record unsavable: the checkpoints directory becomes a file.
      await rm(journal.checkpointsDir(dir), { recursive: true, force: true });
      writeFileSync(journal.checkpointsDir(dir), "not a directory");
      const w2 = await call(writeFilesHandler, { files: [{ path: "src/app.ts", content: "export const app = 'BROKEN';\n" }] }, ctx2);
      ok("when the record cannot be saved, write_files changes NOTHING", read(join(dir, "src", "app.ts")) === "export const app = 'v0';\n", w2);
      ok("and the model is told why", /undo record could not be saved/.test(w2), w2);
      const w3 = await call(writeFilesHandler, { files: [{ path: "brand-new.ts", content: "x" }] }, ctx2);
      ok("not even a brand-new file is created without a record", !existsSync(join(dir, "brand-new.ts")), w3);
      const s2 = await call(shellHandler, { command: "touch should-not-exist.txt" }, ctx2);
      ok("and a changing command does not run", !existsSync(join(dir, "should-not-exist.txt")) && /^Not run:/.test(s2), s2);
      await service.endWorkspaceTurn(projectId).catch(() => null);
      await rm(journal.checkpointsDir(dir), { force: true });

      // ── B. approvals through the REAL shell tool and pending-approvals ──
      const run = async (policy: "allow" | "deny", command: string): Promise<{ out: string; ms: number; lines: string[] }> => {
        const lines: string[] = [];
        const approver = approvals.createApprover({
          policy,
          ask: async () => { throw new Error("must not ask under " + policy); },
          resolve: resolveApproval,
          out: (l) => lines.push(l),
        });
        const reporter = new TerminalReporter({ write: (l) => lines.push(l), onApprovalRequired: approver.onApprovalRequired });
        const restoreReporter = setBuildReporter(reporter);
        const t0 = Date.now();
        try {
          service.beginWorkspaceTurn(projectId, `turn-${policy}`, "approve");
          const out = await call(shellHandler, { command }, freshCtx(projectId, `turn-${policy}`));
          await approver.idle();
          return { out, ms: Date.now() - t0, lines };
        } finally {
          await service.endWorkspaceTurn(projectId).catch(() => null);
          restoreReporter();
        }
      };
      const denied = await run("deny", "rm -r junk");
      ok("with no terminal and no --yes, an approval command is denied AT ONCE, not after 120 s",
        denied.ms < 5_000 && /^Denied/.test(denied.out), `${denied.ms} ms: ${denied.out}`);
      ok("and it did not run", existsSync(join(dir, "junk", "x")));
      ok("and the terminal says why and names --yes", denied.lines.some((l) => /no terminal to ask/.test(l) && /--yes/.test(l)),
        denied.lines.join("\n"));
      ok("the request line shows the command itself", denied.lines.some((l) => l.includes("? approval needed: $ rm -r junk")),
        denied.lines.join("\n"));
      ok("and nothing prints the payload as JSON", !denied.lines.some((l) => l.includes("{\"")), denied.lines.join("\n"));

      const fd = await run("deny", "ls 2>&1");
      ok("`2>&1` is not an approval: with no terminal a read with it still RUNS",
        !/^Denied/.test(fd.out) && !fd.lines.some((l) => /approval needed/.test(l)), fd.out);

      const allowed = await run("allow", "rm -r junk");
      ok("--yes runs an approval command", !existsSync(join(dir, "junk")), allowed.out);
      ok("and still PRINTS what it allowed", allowed.lines.some((l) => l.includes("allowed by --yes") && l.includes("rm -r junk")),
        allowed.lines.join("\n"));

      {
        let asked = "";
        const approver = approvals.createApprover({
          policy: "ask", ask: async (q) => { asked = q; return "n"; }, resolve: resolveApproval, out: () => {},
        });
        const restoreReporter = setBuildReporter(new TerminalReporter({ write: () => {}, onApprovalRequired: approver.onApprovalRequired }));
        try {
          await call(shellHandler, { command: "rm -r junk" }, freshCtx(projectId, "turn-ask"));
          await approver.idle();
        } finally {
          restoreReporter();
        }
        ok("in the user's folder the question says YOUR PROJECT FOLDER, not a sandbox",
          /your project folder/.test(asked) && !/sandbox/.test(asked), asked);
      }

      const refused = await run("allow", "git push origin main");
      ok("--yes does not reach a REFUSED command: it is refused before any approval",
        /^Refused/.test(refused.out) && !refused.lines.some((l) => /approval needed/.test(l)), refused.out);
    } finally {
      await service.detachUserWorkspace(projectId);
      restoreDriver();
    }
  }

  // ════ B. The approver on its own ═══════════════════════════════════════════
  {
    ok("--yes means allow, even with a terminal", approvals.approvalPolicy({ assumeYes: true, interactive: true }) === "allow");
    ok("a terminal means ask", approvals.approvalPolicy({ assumeYes: false, interactive: true }) === "ask");
    ok("no terminal and no --yes means deny", approvals.approvalPolicy({ assumeYes: false, interactive: false }) === "deny");
    const yesCases: Array<[string | null, boolean]> = [
      ["y", true], ["Y", true], [" yes ", true], ["YES", true],
      ["", false], ["n", false], ["no", false], ["yess", false], ["y please", false], [null, false],
    ];
    for (const [a, want] of yesCases) ok(`isYes(${JSON.stringify(a)}) is ${want}`, approvals.isYes(a) === want);

    const req = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      toolCallId: id, sessionId: "s", timeoutMs: 1000, toolName: "shell", serverSlug: "sandbox",
      toolInput: { command: `cmd-${id}` }, tierNote: "it installs", ...extra,
    });

    // Asking, and the answer decides.
    for (const [answer, want] of [["y", true], ["", false], ["nope", false]] as const) {
      const got: Array<[string, boolean]> = [];
      const a = approvals.createApprover({
        policy: "ask",
        ask: async () => answer,
        resolve: (id, _s, ok2) => { got.push([id, ok2]); return true; },
        out: () => {},
      });
      a.onApprovalRequired(req("x"));
      await a.idle();
      ok(`answering ${JSON.stringify(answer)} ${want ? "approves" : "denies"}`, got.length === 1 && got[0]![1] === want);
    }

    // The question names the command and the reason.
    {
      let asked = "";
      const a = approvals.createApprover({ policy: "ask", ask: async (q) => { asked = q; return "n"; }, resolve: () => true, out: () => {} });
      a.onApprovalRequired(req("q"));
      await a.idle();
      ok("the question names the command, the reason, and that the default is no",
        asked.includes("`cmd-q`") && asked.includes("it installs") && asked.includes("[y/N]"), asked);
    }

    // A connector's input is never printed — it can carry a credential.
    {
      const lines: string[] = [];
      let asked = "";
      const a = approvals.createApprover({ policy: "ask", ask: async (q) => { asked = q; return "n"; }, resolve: () => true, out: (l) => lines.push(l) });
      const r = new TerminalReporter({ write: (l) => lines.push(l), onApprovalRequired: a.onApprovalRequired });
      r.emitToRoom("s", "build:write_action_approval_required", req("c", { toolName: "create_issue", serverSlug: "github", toolInput: { token: "ghp_SECRET", body: "x" } }));
      await a.idle();
      const all = lines.join("\n") + asked;
      ok("a non-shell tool's input is NOT printed or asked about", !all.includes("ghp_SECRET"), all);
      ok("its name and server are", asked.includes("create_issue") && asked.includes("github"), asked);
    }

    // No answer by the deadline is NO.
    {
      const got: boolean[] = [];
      const a = approvals.createApprover({
        policy: "ask",
        ask: (_q, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(null))),
        resolve: (_i, _s, v) => { got.push(v); return true; },
        out: () => {},
      });
      const t0 = Date.now();
      a.onApprovalRequired(req("slow", { timeoutMs: 60 }));
      await a.idle();
      ok("an unanswered question is aborted at its deadline and read as NO", got.length === 1 && got[0] === false && Date.now() - t0 < 2_000);
    }

    // One question at a time, in order.
    {
      let open = 0;
      let maxOpen = 0;
      const order: string[] = [];
      const a = approvals.createApprover({
        policy: "ask",
        ask: async (q) => {
          open += 1; maxOpen = Math.max(maxOpen, open);
          order.push(q);
          await new Promise((r) => setTimeout(r, 20));
          open -= 1;
          return "y";
        },
        resolve: () => true,
        out: () => {},
      });
      a.onApprovalRequired(req("one"));
      a.onApprovalRequired(req("two"));
      await a.idle();
      ok("two requests are asked ONE AT A TIME", maxOpen === 1 && order.length === 2, `maxOpen=${maxOpen}`);
      ok("in the order they arrived", order[0]!.includes("cmd-one") && order[1]!.includes("cmd-two"));
    }

    // A request whose time ran out in the queue is not asked late.
    {
      let clock = 0;
      const asked: string[] = [];
      const got: boolean[] = [];
      const a = approvals.createApprover({
        policy: "ask",
        now: () => clock,
        ask: async (q) => { asked.push(q); clock += 5_000; return "y"; },
        resolve: (_i, _s, v) => { got.push(v); return true; },
        out: () => {},
      });
      a.onApprovalRequired(req("first", { timeoutMs: 10_000 }));
      a.onApprovalRequired(req("second", { timeoutMs: 1_000 }));
      await a.idle();
      ok("a request that expired while queued is denied without being asked",
        asked.length === 1 && JSON.stringify(got) === JSON.stringify([true, false]), JSON.stringify({ asked, got }));
    }

    // The answer arrived after the tool gave up.
    {
      const lines: string[] = [];
      const a = approvals.createApprover({ policy: "ask", ask: async () => "y", resolve: () => false, out: (l) => lines.push(l) });
      a.onApprovalRequired(req("late"));
      await a.idle();
      ok("a yes that arrives after the request expired says the command was NOT run",
        lines.some((l) => /too late/.test(l) && /did not run `cmd-late`/.test(l)), lines.join("\n"));
    }

    // Unanswerable requests approve nothing.
    {
      let resolved = 0;
      const lines: string[] = [];
      const a = approvals.createApprover({ policy: "allow", ask: async () => "y", resolve: () => { resolved += 1; return true; }, out: (l) => lines.push(l) });
      a.onApprovalRequired({ toolName: "shell" });
      await a.idle();
      ok("a request with no id is answered by nobody, even under --yes", resolved === 0 && lines.some((l) => /cannot be answered/.test(l)));
    }

    // A failing ask is a NO, not a crash.
    {
      const got: boolean[] = [];
      const a = approvals.createApprover({ policy: "ask", ask: async () => { throw new Error("tty gone"); }, resolve: (_i, _s, v) => { got.push(v); return true; }, out: () => {} });
      a.onApprovalRequired(req("boom"));
      await a.idle();
      ok("an ask that throws is a denial", JSON.stringify(got) === "[false]");
    }

    // The reporter hands the request on AFTER printing it.
    {
      const seq: string[] = [];
      const r = new TerminalReporter({ write: (l) => seq.push(`line:${l}`), onApprovalRequired: () => seq.push("approver") });
      r.emitToRoom("s", "build:write_action_approval_required", req("r"));
      ok("the reporter prints the request, then hands it to the approver",
        seq.length === 2 && seq[0]!.startsWith("line:? approval needed") && seq[1] === "approver", JSON.stringify(seq));
      const quiet: string[] = [];
      new TerminalReporter({ write: (l) => quiet.push(l), onApprovalRequired: () => quiet.push("approver") })
        .emitToRoom("s", "build:progress", { message: "x" });
      ok("and only for approval requests", !quiet.includes("approver"));

      const withApprover: string[] = [];
      new TerminalReporter({ write: (l) => withApprover.push(l), onApprovalRequired: () => {} })
        .emitToRoom("s", "build:write_action_denied", { toolName: "shell" });
      const alone: string[] = [];
      new TerminalReporter({ write: (l) => alone.push(l) }).emitToRoom("s", "build:write_action_denied", { toolName: "shell" });
      ok("with an approver, the bare denial line is not printed a second time", withApprover.length === 0, JSON.stringify(withApprover));
      ok("without one, the denial is still printed — it is then the only record", alone.length === 1 && /not done/.test(alone[0]!));
    }

    // The decision lines read as sentences: the command once, in backticks once.
    {
      const lines: string[] = [];
      const a = approvals.createApprover({ policy: "ask", ask: async () => "n", resolve: () => true, out: (l) => lines.push(l) });
      a.onApprovalRequired(req("w"));
      await a.idle();
      ok("a declined line names the command once, without doubled backticks",
        lines.length === 1 && lines[0]!.includes("did not run `cmd-w`") && !lines[0]!.includes("``"), lines.join("\n"));
    }
  }

  // ════ C. The CLI wiring ════════════════════════════════════════════════════
  {
    const a = parseArgs(["undo"]);
    ok("`lampcode undo` parses", a.command === "undo" && a.prompt === "");
    ok("`lampcode undo force` parses", parseArgs(["undo", "force"]).prompt === "force");
    let threw: unknown = null;
    try { parseArgs(["undo", "everything"]); } catch (e) { threw = e; }
    ok("`lampcode undo <anything else>` is refused by name", threw instanceof ArgumentError && String(threw).includes("everything"));

    for (const [line, want] of [["/undo", [false]], ["/undo force", [true]], ["/undo all", []]] as const) {
      const undos: boolean[] = [];
      const out: string[] = [];
      const err: string[] = [];
      const script = [line];
      let i = 0;
      let built = 0;
      await runSession({
        io: { out: (l) => out.push(l), err: (l) => err.push(l) },
        banner: [],
        readLine: async () => (i < script.length ? script[i++]! : null),
        runBuild: async () => { built += 1; return 0; },
        showConfig: () => {},
        runDoctor: async () => 0,
        describeWhere: () => [],
        undo: async (force) => { undos.push(force); return ["UNDONE"]; },
        memory: async () => ["MEMORY-LINE"],
        forget: async () => ["FORGET-LINE"],
        mcp: async () => ["MCP-LINE"],
        skills: async () => ["SKILLS-LINE"],
      });
      ok(`session ${line} → undo(${JSON.stringify(want)})`, JSON.stringify(undos) === JSON.stringify(want) && built === 0,
        JSON.stringify({ undos, err }));
      if (want.length === 0) ok(`and ${line} is refused aloud, not built`, err.some((l) => /nothing was undone/.test(l)));
      else ok(`and ${line} prints what undo said`, out.includes("UNDONE"));
    }

    const main = stripComments(await readFile(new URL("../src/cli/main.ts", import.meta.url), "utf8"));
    const sessionFn = sliceFn(main, "async function session(");
    const runBuildAt = sessionFn.indexOf("runBuild: async");
    const cooked = sessionFn.indexOf("setRawMode?.(false)", runBuildAt);
    const runTurnAt = sessionFn.indexOf("await runTurn(", runBuildAt);
    ok("the session's build hands the terminal back COOKED", runBuildAt > 0 && cooked > 0);
    ok("before the turn runs, so Ctrl-C during it is a signal", cooked > 0 && runTurnAt > 0 && cooked < runTurnAt);
    const finallyAt = sessionFn.indexOf("finally", runTurnAt);
    ok("and raw again before readline resumes", finallyAt > 0 &&
      sessionFn.indexOf("setRawMode?.(true)", finallyAt) > 0 &&
      sessionFn.indexOf("setRawMode?.(true)", finallyAt) < sessionFn.indexOf("rl.resume()", finallyAt));
    const approverFn = sliceFn(main, "async function terminalApprover(");
    ok("a Ctrl-C at an approval question is forwarded as SIGINT", /\.once\("SIGINT"/.test(approverFn) &&
      /process\.kill\(process\.pid, "SIGINT"\)/.test(approverFn));
    ok("the approver decides from --yes and whether stdin is a terminal",
      /approvalPolicy\(\{ assumeYes: ctx\.assumeYes, interactive \}\)/.test(approverFn) && /process\.stdin\.isTTY === true/.test(approverFn));
    const buildFn = sliceFn(main, "async function buildInner(");
    ok("a one-shot build answers approvals too", /terminalApprover\(ctx, null\)/.test(buildFn) &&
      /onApprovalRequired: approver\.onApprovalRequired/.test(buildFn));
    ok("and the session does", /terminalApprover\(ctx, rl\)/.test(sessionFn) && /onApprovalRequired: approver\.onApprovalRequired/.test(sessionFn));
    ok("`lampcode undo` is dispatched", /args\.command === "undo"/.test(main) && /undo\(io, projectDir, args\.prompt === "force"\)/.test(main));

    const agent = stripComments(await readFile(new URL("../src/build/run-local-agent.ts", import.meta.url), "utf8"));
    const attachAt = agent.indexOf("await attachUserWorkspace(projectId)");
    const beginAt = agent.indexOf("beginWorkspaceTurn(projectId, sessionId, prompt)");
    const dispatchAt = agent.indexOf(".dispatch(");
    ok("the local agent begins the turn's record after attaching", attachAt > 0 && beginAt > attachAt);
    ok("and before the model can change anything", beginAt > 0 && dispatchAt > beginAt);
    const finAt = agent.lastIndexOf("finally");
    ok("and always ends it", finAt > 0 && agent.indexOf("endWorkspaceTurn(projectId)", finAt) > finAt);

    const svc = stripComments(await readFile(new URL("../src/preview/e2b-service.ts", import.meta.url), "utf8"));
    const writeFn = sliceFn(svc, "async function writeUserWorkspace(");
    const recAt = writeFn.indexOf("recordChanges(");
    const wrAt = writeFn.indexOf("handle.files.write(");
    ok("in the write door, the record comes BEFORE the first write", recAt > 0 && wrAt > 0 && recAt < wrAt);
    const delFn = sliceFn(svc, "export async function deleteProjectFileFromSandbox(");
    const dRec = delFn.indexOf("recordChanges(");
    const dRm = delFn.indexOf("sandbox.files.remove(");
    ok("in the delete door, the record comes BEFORE the removal", dRec > 0 && dRm > 0 && dRec < dRm);
    const shell = stripComments(await readFile(new URL("../src/agents/tools/shell.ts", import.meta.url), "utf8"));
    const noteAt = shell.indexOf("noteWorkspaceCommand(");
    const runAt = shell.indexOf("runShellCommand(projectId");
    ok("in the shell tool, the command is recorded BEFORE it runs", noteAt > 0 && runAt > 0 && noteAt < runAt);
  }
} finally {
  for (const d of tmp) await rm(d, { recursive: true, force: true }).catch(() => {});
}

console.log(failures === 0 ? "\nTurn undo and approval tests passed." : `\n${failures} turn-undo check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
