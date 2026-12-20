/**
 * THE LOCAL BUILD STORE ACTUALLY WRITES. Run by `npm test`.
 *
 * WHY THIS EXISTS, and why it is not `build-store.test.ts`. That file proved
 * the SEAM — twenty operations, a throw when nothing is registered, the
 * build loop reaching none of them directly. It proves all of that against a
 * hand-written fake, because there is no database in this process. So the one
 * property that matters most about a store could only be pinned at the SOURCE
 * there: that `failBuild` and `addRepairUsage` OMIT an absent outcome instead
 * of writing null over a measurement that already landed (bite #29).
 *
 * Here there is a real substrate — a temporary directory — so that property is
 * MEASURED: the record is written, read back off the disk, and the key has to
 * be absent. A source assertion that nobody can execute is the weaker of the
 * two, and this file is the first chance this codebase has had to run it.
 *
 * THE OTHER CASE THAT MATTERS is the damaged record. A store that reads a
 * half-written file as "no record yet" starts a build over the top of one that
 * already exists and reports both as fine. `LocalStoreCorruptError` is the
 * whole point of the unknown-vs-none doctrine applied to a file.
 */
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createLocalBuildStore,
  LocalStoreCorruptError,
  localStoreLimitations,
} from "../src/cli/local-build-store.js";
import { buildStore, setBuildStore } from "../src/server/build-store.js";
import type { BuildOutcome } from "../src/db/schema.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

/** A minimal outcome, enough to be recognisably present on a record. */
function outcome(tag: string): BuildOutcome {
  return { rounds: 3, notes: tag } as unknown as BuildOutcome;
}

async function readSessionFile(root: string, sessionId: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(root, "sessions", `${sessionId}.json`), "utf8")) as Record<string, unknown>;
}
async function readProjectFile(root: string, projectId: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(root, "projects", `${projectId}.json`), "utf8")) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "lampcode-local-store-"));
  try {
    const store = createLocalBuildStore({ root });

    // ── 1. nothing recorded is NULL, not an invented zero record ────────────
    ok("readSession on an unknown session is null", (await store.readSession("nope")) === null);
    ok("projectName on an unknown project is null", (await store.projectName("nope")) === null);
    ok("loadProjectContext on an unknown project is null",
      (await store.loadProjectContext("nope", "u1")) === null);
    ok("recentOutcomes with nothing stored is an empty list",
      (await store.recentOutcomes("nope", 6)).length === 0);
    ok("lastRecoverableOutputDir with nothing stored is null",
      (await store.lastRecoverableOutputDir("nope", "u1")) === null);

    // ── 2. the lifecycle pairs write BOTH rows ─────────────────────────────
    // A pair that half-lands is a project reading "live" with a failed build
    // under it, or the reverse. Both halves are checked on the disk.
    await store.markBuildStarted("p1", "s1", "first prompt");
    ok("markBuildStarted marks the project building",
      (await readProjectFile(root, "p1"))["status"] === "building");
    {
      const s = await readSessionFile(root, "s1");
      ok("markBuildStarted marks the session running at phase 1",
        s["status"] === "running" && s["phase"] === 1 && typeof s["startedAt"] === "string",
        JSON.stringify(s));
    }

    await store.markBuildFailed("p1", "s1", "the preview never answered");
    {
      const s = await readSessionFile(root, "s1");
      const p = await readProjectFile(root, "p1");
      ok("markBuildFailed writes the session's failure WITH the reason",
        s["status"] === "failed" && s["error"] === "the preview never answered",
        JSON.stringify(s));
      ok("markBuildFailed writes the project's failure too", p["status"] === "failed");
    }

    await store.finishBuild("p2", "s2", {
      status: "success",
      phase: 7,
      outputDir: "/tmp/out-s2",
      creditsUsed: 4,
      usageUsd: 1.25,
      buildOutcome: outcome("finished"),
    });
    {
      const s = await readSessionFile(root, "s2");
      const p = await readProjectFile(root, "p2");
      ok("finishBuild records status, phase, dir, credits and usage",
        s["status"] === "success" && s["phase"] === 7 && s["outputDir"] === "/tmp/out-s2"
          && s["creditsUsed"] === 4 && s["usageUsd"] === 1.25,
        JSON.stringify(s));
      ok("finishBuild records the outcome", (s["buildOutcome"] as Record<string, unknown>)["notes"] === "finished");
      ok("finishBuild marks the project live", p["status"] === "live");
    }

    // ── 3. THE CASE THE POSTGRES STORE COULD ONLY PIN AT SOURCE ────────────
    // `addRepairUsage` and `patchOutcome` write an outcome DURING a build. If
    // the final `failBuild` then wrote `buildOutcome: null` because it was
    // handed none, it would erase a measurement that had already landed.
    await store.addRepairUsage("s3", { usageUsd: 0.4, buildOutcome: outcome("measured-mid-build") });
    await store.failBuild("p3", "s3", { error: "gave up" });
    {
      const s = await readSessionFile(root, "s3");
      ok("failBuild with no outcome leaves the mid-build measurement INTACT",
        (s["buildOutcome"] as Record<string, unknown> | undefined)?.["notes"] === "measured-mid-build",
        JSON.stringify(s));
      ok("and it still records the failure", s["status"] === "failed" && s["error"] === "gave up");
      ok("failBuild marks the project failed too",
        (await readProjectFile(root, "p3"))["status"] === "failed");
    }
    // The same property for addRepairUsage itself: a repair that measured
    // nothing must not blank what an earlier one measured.
    await store.addRepairUsage("s3", { usageUsd: 0.9 });
    {
      const s = await readSessionFile(root, "s3");
      ok("addRepairUsage with no outcome keeps the earlier one",
        (s["buildOutcome"] as Record<string, unknown> | undefined)?.["notes"] === "measured-mid-build"
          && s["usageUsd"] === 0.9,
        JSON.stringify(s));
    }
    // And an outcome that IS handed over must land.
    await store.failBuild("p3", "s3", { error: "gave up again", buildOutcome: outcome("final") });
    ok("failBuild WITH an outcome overwrites it",
      ((await readSessionFile(root, "s3"))["buildOutcome"] as Record<string, unknown>)["notes"] === "final");

    // ── 4. a damaged record THROWS; it is never read as an absence ─────────
    await mkdir(join(root, "sessions"), { recursive: true });
    await writeFile(join(root, "sessions", "broken.json"), "{ not json at all", "utf8");
    let corrupt: unknown = null;
    try {
      await store.readSession("broken");
    } catch (err) {
      corrupt = err;
    }
    ok("a damaged session file throws rather than reading as null",
      corrupt instanceof LocalStoreCorruptError, String(corrupt));
    {
      const msg = corrupt instanceof Error ? corrupt.message : "";
      ok("and the error names the path, says damaged-not-missing, and says nothing was overwritten",
        msg.includes("broken.json") && /damaged rather than missing/.test(msg)
          && /Nothing has been overwritten/.test(msg),
        msg.slice(0, 220));
    }
    await rm(join(root, "sessions", "broken.json"));

    // ── 5. recovery is owner-scoped and status-scoped ─────────────────────
    await store.finishBuild("p4", "s4-old", {
      status: "success", phase: 7, outputDir: "/tmp/old", creditsUsed: 1, usageUsd: 0.1,
      buildOutcome: outcome("old"),
    });
    await store.attachOutputDir("s4-old", "owner", "/tmp/old");
    await new Promise((r) => setTimeout(r, 5));
    await store.finishBuild("p4", "s4-new", {
      status: "success", phase: 7, outputDir: "/tmp/new", creditsUsed: 1, usageUsd: 0.1,
      buildOutcome: outcome("new"),
    });
    await store.attachOutputDir("s4-new", "owner", "/tmp/new");
    ok("lastRecoverableOutputDir returns the NEWEST recoverable dir",
      (await store.lastRecoverableOutputDir("p4", "owner")) === "/tmp/new",
      String(await store.lastRecoverableOutputDir("p4", "owner")));
    ok("another user gets nothing back, even for the same project",
      (await store.lastRecoverableOutputDir("p4", "someone-else")) === null);
    // A session still running has no recoverable tree.
    await store.markBuildStarted("p5", "s5", "fifth prompt");
    await store.attachOutputDir("s5", "owner", "/tmp/running");
    ok("a running session's directory is not offered for recovery",
      (await store.lastRecoverableOutputDir("p5", "owner")) === null);

    // ── 6. attachOutputDir refuses to repoint another owner's session ──────
    let wrongOwner = "";
    try {
      await store.attachOutputDir("s4-new", "not-the-owner", "/tmp/hijack");
    } catch (err) {
      wrongOwner = err instanceof Error ? err.message : String(err);
    }
    ok("attachOutputDir refuses a session recorded against another user", wrongOwner !== "",
      wrongOwner);
    ok("and the refusal names the session", wrongOwner.includes("s4-new"), wrongOwner);
    ok("and the directory is unchanged on disk",
      (await readSessionFile(root, "s4-new"))["outputDir"] === "/tmp/new");

    // ── 7. the remaining single-row writes ────────────────────────────────
    await store.finishQueryTurn("s6", { status: "completed", usageUsd: 0.22 });
    {
      const s = await readSessionFile(root, "s6");
      ok("finishQueryTurn records the status and the usage",
        s["status"] === "completed" && s["usageUsd"] === 0.22, JSON.stringify(s));
    }
    await store.setPreviewUrl("s6", "http://localhost:5173");
    ok("setPreviewUrl records the url",
      (await readSessionFile(root, "s6"))["previewUrl"] === "http://localhost:5173");
    await store.patchOutcome("s6", outcome("patched"));
    ok("patchOutcome records the outcome",
      ((await readSessionFile(root, "s6"))["buildOutcome"] as Record<string, unknown>)["notes"] === "patched");
    await store.markProjectLive("p6");
    ok("markProjectLive records the project live",
      (await readProjectFile(root, "p6"))["status"] === "live");
    await store.saveProjectMemory("p6", "the memory", "the manifest");
    {
      const p = await readProjectFile(root, "p6");
      ok("saveProjectMemory records both the memory and the manifest",
        p["projectMemory"] === "the memory" && p["projectManifest"] === "the manifest",
        JSON.stringify(p));
    }
    await store.setProjectPreviewImage("p6", "previews/p6.png");
    ok("setProjectPreviewImage records the path",
      (await readProjectFile(root, "p6"))["previewImage"] === "previews/p6.png");
    ok("projectName reads back a name that was never set as null",
      (await store.projectName("p6")) === null);
    ok("loadProjectContext on a known project is non-null",
      (await store.loadProjectContext("p6", "u1")) !== null);
    ok("readSession reads usage and outcome back through the interface",
      (await store.readSession("s6"))?.usageUsd === 0.22
        && (await store.readSession("s6"))?.buildOutcome !== null);
    ok("readSession reports a missing outcome as null, not undefined",
      (await store.readSession("s1"))?.buildOutcome === null);

    // ── 8. recentOutcomes is newest-first and bounded ─────────────────────
    {
      const rows = await store.recentOutcomes("p4", 1);
      ok("recentOutcomes honours its limit", rows.length === 1, JSON.stringify(rows));
      ok("and returns the newest first", rows[0]?.id === "s4-new", JSON.stringify(rows));
    }

    // ── 9. a write leaves NO temporary file behind ─────────────────────────
    // The temp-then-rename dance is what stops a reader seeing half a record.
    // A leftover `.tmp` beside the records is a file that looks like one.
    {
      const names = await readdir(join(root, "sessions"));
      ok("no temporary files are left beside the records",
        names.every((n) => n.endsWith(".json")), names.join(" "));
    }

    // ── 10. concurrent writes to one session do not lose an update ────────
    // Five of the operations are read-modify-write. Two racing on one file
    // would drop one of them silently.
    // Wrapped, because an unserialised store does not merely lose a field —
    // two writers choosing one temporary name make the loser's rename throw,
    // and a throw here would hide every case after it. A crash is a FAILURE of
    // this case, not the end of the run (the lesson from terminal-reporter's
    // first canary, 2026-12-17).
    try {
      await Promise.all([
        store.setPreviewUrl("s7", "http://a"),
        store.patchOutcome("s7", outcome("raced")),
        store.finishQueryTurn("s7", { status: "success", usageUsd: 0.05 }),
      ]);
      const s = await readSessionFile(root, "s7");
      ok("three concurrent writes to one session all survive",
        s["previewUrl"] === "http://a"
          && (s["buildOutcome"] as Record<string, unknown>)["notes"] === "raced"
          && s["status"] === "success" && s["usageUsd"] === 0.05,
        JSON.stringify(s));
    } catch (err) {
      ok("three concurrent writes to one session all survive", false,
        `a concurrent write threw: ${err instanceof Error ? err.message : String(err)}`);
    }

    // ── 11. it registers through the seam like any other store ────────────
    const restore = setBuildStore(store);
    ok("the local store registers through setBuildStore", buildStore() === store);
    restore();

    // ── 12. the limitations are stated, in words a user can act on ────────
    const limits = localStoreLimitations(root);
    ok("localStoreLimitations names the directory the records are in",
      limits.some((l) => l.includes(root)), limits.join(" | ").slice(0, 200));
    ok("it says credits are not checked or deducted",
      limits.some((l) => /credit/i.test(l) && /deduct/i.test(l)), limits.join(" | "));
    ok("it says the web app does not show these builds",
      limits.some((l) => /web app/i.test(l)), limits.join(" | "));
    ok("it says history is not shared across machines",
      limits.some((l) => /another machine/i.test(l)), limits.join(" | "));
    ok("it says concurrent builds in one directory are not serialised",
      limits.some((l) => /one build per project directory/i.test(l)), limits.join(" | "));
    ok("every limitation is a sentence, not a flag name",
      limits.every((l) => l.length > 40 && l.includes(" ")), JSON.stringify(limits));

    // ── 13. source properties ─────────────────────────────────────────────
    const src = await readFile("src/cli/local-build-store.ts", "utf8");
    const code = src
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
      })
      .join("\n");
    ok("the comment stripper works and keeps the file roughly intact",
      !code.includes("THE RULE THAT DECIDED EVERY LINE")
        && code.includes("export function createLocalBuildStore")
        && code.length > src.length * 0.3,
      `${src.length} → ${code.length}`);

    // Import safety (bite #9): a CLI must load this without Drizzle or Redis.
    const imports = [...code.matchAll(/^import\s+(?:type\s+)?.*?from\s+"([^"]+)";/gm)]
      .map((m) => ({ line: m[0]!, from: m[1]! }));
    // One value import is allowed, and only from the seam's own module:
    // `build-store.ts` is pinned to type-only imports itself
    // (build-store.test.ts §7), so a value from it cannot bring Drizzle in.
    // It carries `conversationFromRows`, shared so the two stores cannot
    // disagree about what counts as a reply or a finding.
    const SEAM = "../server/build-store.js";
    ok("every non-node import is `import type`, bar the seam's own module",
      imports.every((i) => i.from.startsWith("node:") || i.line.startsWith("import type") || i.from === SEAM),
      imports.map((i) => i.line).join("\n"));
    ok("the value import from the seam is the shared conversation helper and nothing else",
      imports.filter((i) => i.from === SEAM && !i.line.startsWith("import type"))
        .every((i) => /^import \{ conversationFromRows \} from/.test(i.line)),
      imports.filter((i) => i.from === SEAM).map((i) => i.line).join("\n"));
    ok("it does not import the database client",
      !/from "\.\.\/db\/(index|client)/.test(code), "importing db here would pull Drizzle into a CLI");

    // The atomicity mechanism itself, pinned where the reason is written down.
    ok("a record is written to a temporary file and renamed into place",
      /await rename\(tmp, path\)/.test(code) && /\.tmp`/.test(code),
      "a plain writeFile interrupted halfway leaves a record that parses and is wrong");
    ok("the bytes are flushed BEFORE the rename",
      code.indexOf("handle.sync()") < code.indexOf("await rename(tmp, path)")
        && code.includes("handle.sync()"),
      "a rename that lands before the bytes leaves a correctly-named empty record");
    ok("a failed rename removes the temporary file",
      /await unlink\(tmp\)/.test(code),
      "a leftover .tmp beside the records is a file that looks like one");
    ok("a missing file is distinguished from an unreadable one by ENOENT",
      /code === "ENOENT"/.test(code) && /LocalStoreCorruptError/.test(code));
    ok("the owner checks compare rather than ignore the userId",
      /row\.userId !== undefined && row\.userId !== userId/.test(code)
        && /existing\?\.userId !== undefined && existing\.userId !== userId/.test(code),
      "a scope parameter accepted and dropped is a scope that stops existing");
    ok("neither no-outcome write can put a null over a measurement",
      (code.match(/\.\.\.\(args\.buildOutcome \? \{ buildOutcome: args\.buildOutcome \} : \{\}\)/g) ?? []).length === 2,
      "failBuild and addRepairUsage each spread the outcome in only when there is one");

    // ── 13b. the conversation, read back off the disk ─────────────────────
    // Added 2026-12-20. Before it the recorder wrote straight to Postgres, so
    // on the terminal every turn was a first turn. Behavioural, because the
    // only witness to "the second turn can see the first" is the file.
    {
      ok("markBuildStarted records the session's prompt",
        (await readSessionFile(root, "s1"))["prompt"] === "first prompt",
        "without it a follow-up remembers the replies and not the questions");
      ok("sessionProjectId names the session's project",
        (await store.sessionProjectId("s1")) === "p1");
      ok("sessionProjectId is null for a session that does not exist",
        (await store.sessionProjectId("never-was")) === null);

      await store.markBuildStarted("conv", "c1", "what does this repo do");
      // Written out of order on purpose: writes are fire-and-forget and may
      // land in any order, so the reader must sort by seq.
      await Promise.all([
        store.appendMessage({ sessionId: "c1", projectId: "conv", seq: 2, role: "assistant", content: "second half", metadata: {} }),
        store.appendMessage({ sessionId: "c1", projectId: "conv", seq: 0, role: "tool", content: "grep", metadata: { resultText: "found 3 routes" } }),
        store.appendMessage({ sessionId: "c1", projectId: "conv", seq: 1, role: "assistant", content: "first half", metadata: {} }),
        store.appendMessage({ sessionId: "c1", projectId: "conv", seq: 3, role: "tool", content: "read_file", metadata: {} }),
      ]);
      const onDisk = JSON.parse(await readFile(join(root, "messages", "c1.json"), "utf8")) as unknown[];
      ok("concurrent appends all land — none is lost to a lost update",
        onDisk.length === 4, `${onDisk.length} rows`);

      // A tiny pause so the second session STARTS later than the first.
      await new Promise((r) => setTimeout(r, 5));
      await store.markBuildStarted("conv", "c2", "ok try again");
      await store.markBuildStarted("other-project", "x1", "unrelated");

      const sources = await store.conversationSources("conv", 7);
      ok("conversationSources returns only this project's sessions",
        sources.length === 2 && sources.every((x) => x.id === "c1" || x.id === "c2"),
        JSON.stringify(sources.map((x) => x.id)));
      ok("conversationSources is NEWEST first",
        sources[0]?.id === "c2" && sources[1]?.id === "c1",
        JSON.stringify(sources.map((x) => x.id)));
      const c1 = sources.find((x) => x.id === "c1");
      ok("a turn carries its own prompt", c1?.prompt === "what does this repo do", c1?.prompt);
      ok("its replies are joined in seq order, not arrival order",
        c1?.assistant === "first half\nsecond half", JSON.stringify(c1?.assistant));
      ok("a tool row with what it found becomes a finding; one with only a name does not",
        c1?.toolFindings?.length === 1 && c1.toolFindings[0]?.text === "found 3 routes",
        JSON.stringify(c1?.toolFindings));
      ok("the limit is honoured",
        (await store.conversationSources("conv", 1)).length === 1);
      ok("an unknown project has no conversation",
        (await store.conversationSources("nobody", 5)).length === 0);

      await writeFile(join(root, "messages", "c2.json"), "{ half a reco", "utf8");
      let damaged: unknown = null;
      try {
        await store.conversationSources("conv", 7);
      } catch (err) {
        damaged = err;
      }
      ok("a damaged conversation file is REPORTED as damaged, not read as empty",
        damaged instanceof LocalStoreCorruptError, String(damaged));
    }

    // ── 14. all twenty operations exist and are driven above ───────────
    const names = [
      "loadProjectContext", "projectName", "lastRecoverableOutputDir", "readSession",
      "recentOutcomes", "markBuildStarted", "markBuildFailed", "finishBuild", "failBuild",
      "finishQueryTurn", "markProjectLive", "attachOutputDir", "setPreviewUrl",
      "addRepairUsage", "patchOutcome", "saveProjectMemory", "setProjectPreviewImage",
      "sessionProjectId", "appendMessage", "conversationSources",
    ];
    for (const n of names) {
      ok(`the local store implements ${n}()`,
        typeof (store as unknown as Record<string, unknown>)[n] === "function");
    }
    ok("it implements exactly twenty operations and no more",
      Object.keys(store).length === 20, Object.keys(store).join(" "));
    const thisFile = await readFile("scripts/build-store-local.test.ts", "utf8");
    const undriven = names.filter((n) => !thisFile.includes(`store.${n}(`));
    ok("every one of the twenty is actually CALLED by this file",
      undriven.length === 0, `never driven: ${undriven.join(", ")}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().then(() => {
  console.log(failures === 0
    ? "\nAll local build-store cases passed."
    : `\n${failures} local build-store case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("local build-store test crashed:", err);
  process.exit(1);
});
