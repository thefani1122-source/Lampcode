/**
 * The user's own folder is the workspace — phase 2, M1 (2026-12-21).
 *
 * Before this, on the local driver the user's folder was only the PREVIEW
 * mirror: `write_files` failed with "No live E2B sandbox" until a dev server
 * was up, every write rewrote the whole in-memory project over the user's
 * files, the template's shims landed in their repo, and the model's commands
 * inherited Lampcode's own model key.
 *
 * Proved against a REAL temp directory through the REAL tool handlers, because
 * "it did not overwrite my file" has no witness except the file:
 *
 *   1. the folder attaches as a workspace with no preview and no dev server;
 *   2. a new file is written; an existing file the model never read is
 *      REFUSED, and so is one that changed on disk since it was read;
 *   3. only this turn's files are written — nothing else in the folder moves,
 *      and no template file, shim or `components/` appears;
 *   4. `.env`, `.git/` and `.lampcode/` are refused at the tool AND at the
 *      driver; `.env.example` is allowed;
 *   5. a refused write leaves no trace in the build's record;
 *   6. delete needs a prior read; a directory holding a secret is not removed;
 *   7. the model's commands do not see Lampcode's own settings;
 *   8. E2B is untouched: with no user workspace the old path is taken.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

delete process.env["E2B_API_KEY"];

const service = await import("../src/preview/e2b-service.js");
const { setSandboxDriver } = await import("../src/preview/sandbox-driver.js");
const { createLocalDriver, commandEnvironment, ProtectedPathError, DEFAULT_HIDDEN_ENV } = await import(
  "../src/preview/local-driver.js"
);
const { protectedPathReason } = await import("../src/preview/user-paths.js");
const { writeFilesHandler } = await import("../src/agents/tools/write-files.js");
const { editFileHandler } = await import("../src/agents/tools/edit-file.js");
const { deleteFileHandler } = await import("../src/agents/tools/delete-file.js");
const { SETTING_NAMES } = await import("../src/server/config.js");
const { hiddenFromCommands } = await import("../src/cli/main.js");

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

function listTree(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).map((p) => p.replace(/\\/g, "/")).sort();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctx = any;
function freshCtx(projectId: string): Ctx {
  return {
    projectId,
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

const dir = await mkdtemp(join(tmpdir(), "lampcode-ws-"));
// The user's existing project, before any build.
writeFileSync(join(dir, "package.json"), '{"name":"theirs","scripts":{"test":"echo ok"}}\n');
mkdirSync(join(dir, "src"));
writeFileSync(join(dir, "src", "existing.ts"), "export const a = 1;\n");
writeFileSync(join(dir, "src", "other.ts"), "export const untouched = true;\n");
writeFileSync(join(dir, ".env"), "SECRET=theirs\n");
mkdirSync(join(dir, ".git"));
writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
mkdirSync(join(dir, "config"));
writeFileSync(join(dir, "config", ".env.local"), "TOKEN=theirs\n");
const before = listTree(dir);

const restore = setSandboxDriver(createLocalDriver(dir));
const projectId = "ws-project";
let ctx = freshCtx(projectId);

try {
  // ── 1. attaches with no preview ─────────────────────────────────────────
  ok("nothing is attached before the build asks", !service.isUserWorkspace(projectId));
  const attached = await service.attachUserWorkspace(projectId);
  ok("the local driver attaches the user's folder as the workspace", attached === true);
  ok("and it is now a user workspace", service.isUserWorkspace(projectId));
  ok("attaching started no process and wrote nothing", JSON.stringify(listTree(dir)) === JSON.stringify(before),
    `${JSON.stringify(listTree(dir))}`);

  // ── 2. a new file is written, and ONLY it ───────────────────────────────
  const r1 = await call(writeFilesHandler, { files: [{ path: "src/new.ts", content: "export const n = 2;\n" }] }, ctx);
  ok("write_files writes a new file into the user's folder",
    existsSync(join(dir, "src", "new.ts")) && readFileSync(join(dir, "src", "new.ts"), "utf8") === "export const n = 2;\n", r1);
  ok("and says so without claiming a preview checked it",
    /project folder/.test(r1) && !/running at/.test(r1) && /no preview/.test(r1), r1);
  const afterNew = listTree(dir);
  ok("exactly one path appeared — no template files, no shims, no components/",
    JSON.stringify(afterNew) === JSON.stringify([...before, "src/new.ts"].sort()),
    JSON.stringify(afterNew.filter((p) => !before.includes(p))));
  ok("files the build never touched are byte-for-byte unchanged",
    readFileSync(join(dir, "src", "other.ts"), "utf8") === "export const untouched = true;\n"
      && readFileSync(join(dir, "package.json"), "utf8").includes('"theirs"'));

  // A later write in the same build writes ONLY its own files. Rewriting
  // everything the build holds would push the model's earlier copy of
  // src/new.ts over the user's edit — or, with the ledger, refuse an
  // unrelated write because of a file the call never named.
  writeFileSync(join(dir, "src", "new.ts"), "export const n = 2; // the user's edit\n");
  const r1b = await call(writeFilesHandler, { files: [{ path: "src/third.ts", content: "export const t = 3;\n" }] }, ctx);
  ok("a second write in the same build writes only its own file",
    existsSync(join(dir, "src", "third.ts")) && /Wrote 1 file/.test(r1b), r1b);
  ok("and leaves the user's edit to an earlier file alone",
    readFileSync(join(dir, "src", "new.ts"), "utf8") === "export const n = 2; // the user's edit\n");
  writeFileSync(join(dir, "src", "new.ts"), "export const n = 2;\n");

  // ── 3. an existing file the model never read is refused ─────────────────
  const r2 = await call(writeFilesHandler, { files: [{ path: "src/existing.ts", content: "BLIND\n" }] }, ctx);
  ok("overwriting an existing file the model never read is REFUSED",
    readFileSync(join(dir, "src", "existing.ts"), "utf8") === "export const a = 1;\n", r2);
  ok("the refusal says it was never read — not that it changed",
    /has not been read/.test(r2) && /read_file/.test(r2) && /Nothing was written/.test(r2) && !/changed on disk/.test(r2), r2);
  ok("a refused write leaves no trace in the build's record",
    ctx.generatedFiles["src/existing.ts"] === undefined, JSON.stringify(ctx.generatedFiles));

  // A mixed batch is all-or-nothing: the new file must not land either.
  await call(writeFilesHandler, {
    files: [{ path: "src/mixed-new.ts", content: "x\n" }, { path: "src/existing.ts", content: "BLIND\n" }],
  }, ctx);
  ok("a batch with one refused file writes NONE of it", !existsSync(join(dir, "src", "mixed-new.ts")));

  // ── 4. once read, it may be replaced ────────────────────────────────────
  const seenContent = await service.readProjectFile(projectId, "src/existing.ts");
  ok("read_file's path reads the disk", seenContent === "export const a = 1;\n");
  const r3 = await call(writeFilesHandler, { files: [{ path: "src/existing.ts", content: "export const a = 3;\n" }] }, ctx);
  ok("after a read, the file is replaced",
    readFileSync(join(dir, "src", "existing.ts"), "utf8") === "export const a = 3;\n", r3);

  // ── 5. changed on disk since it was read: refused ───────────────────────
  writeFileSync(join(dir, "src", "existing.ts"), "export const a = 99; // the user edited this\n");
  const r4 = await call(writeFilesHandler, { files: [{ path: "src/existing.ts", content: "export const a = 4;\n" }] }, ctx);
  ok("a file the user changed since the model read it is REFUSED",
    readFileSync(join(dir, "src", "existing.ts"), "utf8").includes("99"), r4);
  ok("and the refusal says it changed on disk", /changed on disk/.test(r4), r4);

  // ── 6. edit_file reads the disk first, so an exact edit is safe ─────────
  ctx = freshCtx(projectId); // a new turn: the record starts empty
  const r5 = await call(editFileHandler, { path: "src/other.ts", old_string: "true", new_string: "false" }, ctx);
  ok("edit_file edits the file as it is on disk",
    readFileSync(join(dir, "src", "other.ts"), "utf8") === "export const untouched = false;\n", r5);
  ok("and writes only that file",
    readFileSync(join(dir, "src", "new.ts"), "utf8") === "export const n = 2;\n");
  ok("edit_file reports no preview either", /no preview/.test(r5) && !/running at/.test(r5), r5);
  const r5b = await call(editFileHandler, { path: "package.json", old_string: '"theirs"', new_string: '"renamed"' }, ctx);
  ok("package.json is the user's to change — no template owns it here",
    readFileSync(join(dir, "package.json"), "utf8").includes('"renamed"'), r5b);

  // ── 7. protected paths: tool, service and driver ────────────────────────
  for (const p of [".env", "config/.env.local", ".git/HEAD", ".lampcode/notes.md"]) {
    const r = await call(writeFilesHandler, { files: [{ path: p, content: "OWNED\n" }] }, ctx);
    ok(`write_files refuses ${p}`, /Nothing was written/.test(r), r);
  }
  ok(".env is untouched", readFileSync(join(dir, ".env"), "utf8") === "SECRET=theirs\n");
  ok("a nested .env.local is untouched", readFileSync(join(dir, "config", ".env.local"), "utf8") === "TOKEN=theirs\n");
  ok(".git is untouched", readFileSync(join(dir, ".git", "HEAD"), "utf8") === "ref: refs/heads/main\n");
  ok("no .lampcode was created by the refused write", !existsSync(join(dir, ".lampcode")));
  const r6 = await call(writeFilesHandler, { files: [{ path: ".env.example", content: "SECRET=\n" }] }, ctx);
  ok(".env.example is documentation and IS written", existsSync(join(dir, ".env.example")), r6);

  ok("the rule: .env is protected", protectedPathReason(".env") !== null);
  ok("the rule: .env.production is protected", protectedPathReason("apps/web/.env.production") !== null);
  ok("the rule: .env.example / .sample / .template are not",
    [".env.example", ".env.sample", "x/.env.template"].every((p) => protectedPathReason(p) === null));
  ok("the rule: any .git segment", protectedPathReason("sub/.git/config") !== null);
  ok("the rule: .lampcode only at the top", protectedPathReason(".lampcode/x") !== null
    && protectedPathReason("docs/.lampcode-guide.md") === null);
  ok("the rule: an ordinary file is not", protectedPathReason("src/env.ts") === null);

  // The driver refuses on its own, so a caller that skips the service cannot write a secret.
  const handle = await createLocalDriver(dir).create("direct", {} as never);
  let driverWrite: unknown = null;
  try {
    await handle.files.write(`${dir}/.env`, "OWNED\n");
  } catch (err) {
    driverWrite = err;
  }
  ok("the DRIVER refuses .env even when the service is bypassed",
    driverWrite instanceof ProtectedPathError && readFileSync(join(dir, ".env"), "utf8") === "SECRET=theirs\n",
    String(driverWrite));
  let driverRemoveEnv: unknown = null;
  try {
    await handle.files.remove(`${dir}/.env`);
  } catch (err) {
    driverRemoveEnv = err;
  }
  ok("the DRIVER refuses to remove .env when the service is bypassed",
    driverRemoveEnv instanceof ProtectedPathError && existsSync(join(dir, ".env")), String(driverRemoveEnv));
  let driverRemoveDir: unknown = null;
  try {
    await handle.files.remove(`${dir}/config`);
  } catch (err) {
    driverRemoveDir = err;
  }
  ok("the driver refuses to remove a directory that holds a secret",
    driverRemoveDir instanceof ProtectedPathError && existsSync(join(dir, "config", ".env.local")), String(driverRemoveDir));
  let driverRemoveRoot: unknown = null;
  try {
    await handle.files.remove(dir);
  } catch (err) {
    driverRemoveRoot = err;
  }
  ok("the driver refuses to remove the project itself", driverRemoveRoot instanceof ProtectedPathError && existsSync(dir));

  // ── 8. delete needs a read ──────────────────────────────────────────────
  writeFileSync(join(dir, "src", "doomed.ts"), "export {};\n");
  ctx = freshCtx(projectId);
  const r7 = await call(deleteFileHandler, { paths: ["src/doomed.ts"] }, ctx);
  ok("delete_file refuses a file the model never read", existsSync(join(dir, "src", "doomed.ts")), r7);
  await service.readProjectFile(projectId, "src/doomed.ts");
  const r8 = await call(deleteFileHandler, { paths: ["src/doomed.ts"] }, ctx);
  ok("after a read, delete_file removes it from the user's folder", !existsSync(join(dir, "src", "doomed.ts")), r8);
  ok("and says where", /your project folder/.test(r8), r8);
  const r9 = await call(deleteFileHandler, { paths: [".env"] }, ctx);
  ok("delete_file never removes .env", existsSync(join(dir, ".env")), r9);

  // ── 9. the model's commands do not see Lampcode's settings ──────────────
  const env = commandEnvironment(
    { PATH: "/bin", LLM_API_KEY: "sk-lampcode", DATABASE_URL: "pg://x", HOME: "/h", PROJECT_VAR: "keep" },
    { PORT: "5173" },
    new Set([...DEFAULT_HIDDEN_ENV, "DATABASE_URL"]),
  );
  ok("the model key is hidden from commands", env["LLM_API_KEY"] === undefined);
  ok("as is any other named setting", env["DATABASE_URL"] === undefined);
  ok("the rest of the user's environment is kept", env["PATH"] === "/bin" && env["PROJECT_VAR"] === "keep" && env["HOME"] === "/h");
  ok("and the command's own variables are added", env["PORT"] === "5173");

  const prior = process.env["LLM_API_KEY"];
  process.env["LLM_API_KEY"] = "sk-must-not-leak";
  process.env["LAMPCODE_TEST_KEEP"] = "visible";
  try {
    const live = await createLocalDriver(dir, { hiddenEnv: ["LAMPCODE_TEST_HIDE"] }).create("env", {} as never);
    process.env["LAMPCODE_TEST_HIDE"] = "nope";
    const out = await live.commands.run("printenv", { cwd: dir, timeoutMs: 10_000 });
    ok("a REAL command does not see LLM_API_KEY", !out.stdout.includes("sk-must-not-leak"));
    ok("nor a name the caller asked to hide", !out.stdout.includes("LAMPCODE_TEST_HIDE"));
    ok("but does see the user's own variables", out.stdout.includes("LAMPCODE_TEST_KEEP=visible"));
  } finally {
    if (prior === undefined) delete process.env["LLM_API_KEY"];
    else process.env["LLM_API_KEY"] = prior;
    delete process.env["LAMPCODE_TEST_KEEP"];
    delete process.env["LAMPCODE_TEST_HIDE"];
  }
  ok("every Lampcode setting is in the hidden set",
    SETTING_NAMES.length > 40 && ["LLM_API_KEY", "DATABASE_URL", "SUPABASE_SERVICE_KEY", "ENCRYPTION_KEY"].every((n) => SETTING_NAMES.includes(n)),
    `${SETTING_NAMES.length} names`);
  const hidden = await hiddenFromCommands({
    sources: new Map([
      ["MY_PROVIDER_KEY", "user-config"],
      ["PROJECT_ONLY", "project-env"],
    ]),
  } as never);
  ok("names from ~/.lampcode/config.json are hidden too", hidden.includes("MY_PROVIDER_KEY"));
  ok("names from the project's own .env are NOT hidden — they are the project's", !hidden.includes("PROJECT_ONLY"));

  // ── 10. detach, and E2B untouched ───────────────────────────────────────
  await service.killSandbox(projectId).catch(() => undefined);
  ok("killing the project detaches the workspace", !service.isUserWorkspace(projectId));
  ok("and the folder is still there", existsSync(join(dir, "src", "new.ts")));
} finally {
  restore();
}

// E2B: attach is refused, so every write takes the old path.
const e2bLike = {
  name: "e2b-fake",
  requiresApiKey: true,
  usesTemplates: true,
  userOwnsDirectory: false,
  create: async () => {
    throw new Error("must not be called");
  },
  connect: async () => {
    throw new Error("must not be called");
  },
};
const restoreE2b = setSandboxDriver(e2bLike as never);
try {
  ok("a driver that does not own the directory attaches NOTHING", (await service.attachUserWorkspace("e2b-p")) === false);
  ok("so it is not a user workspace", !service.isUserWorkspace("e2b-p"));
  let e2bErr = "";
  try {
    await service.writeFilesToSandbox("e2b-p", { "a.ts": "x" });
  } catch (err) {
    e2bErr = String(err);
  }
  ok("and a write with no sandbox fails exactly as it did before", /No live E2B sandbox/.test(e2bErr), e2bErr);
  ok("the ledger has no opinion about a project with no user workspace",
    (await service.refusedWorkspaceChanges("e2b-p", { ".env": "x" })).length === 0);
} finally {
  restoreE2b();
}

// ── 11. source: the loop skips the stale copy and the prewarm ─────────────
const loop = stripComments(readFileSync("src/build/run-fast-build.ts", "utf8"));
ok("the loop's comment stripper left the file whole", loop.length > 200_000, `${loop.length}`);
ok("the build attaches the user's folder", /const inUserFolder = await attachUserWorkspace\(projectId\)/.test(loop));
ok("and does not recover the stale outputDir copy there",
  /inUserFolder \? null : await buildStore\(\)\.lastRecoverableOutputDir/.test(loop));
const prewarms = [...loop.matchAll(/prewarmSandbox\(/g)].length;
const guarded = [...loop.matchAll(/if \(!inUserFolder\)[^\n]*\n?[^\n]*prewarmSandbox\(/g)].length;
ok("every prewarm is guarded off in the user's folder", prewarms > 0 && prewarms === guarded, `${guarded}/${prewarms}`);

ok("the template preview is not started in the user's folder",
  /const wantsE2BPreview = !inUserFolder;/.test(loop));
ok("and no preview is announced there either",
  /if \(!inUserFolder\) \{\s*server\?\.emitPreviewLoading\(sessionId, \{ sessionId, timeoutMs: previewTimeoutMs\(fullstackFramework\) \}\);/.test(loop));

const writeSrc = stripComments(readFileSync("src/agents/tools/write-files.ts", "utf8"));
ok("write_files asks the ledger BEFORE recording",
  writeSrc.indexOf("refusedWorkspaceChanges(") > 0
    && writeSrc.indexOf("refusedWorkspaceChanges(") < writeSrc.indexOf("recordProjectFileWrite("));
ok("and does not upload to storage in the user's folder", /if \(!inUserFolder\) await persistFilesAsWritten/.test(writeSrc));

await rm(dir, { recursive: true, force: true });
console.log(failures === 0 ? "\nall user-workspace cases passed" : `\n${failures} user-workspace case(s) failed`);
process.exit(failures === 0 ? 0 : 1);
