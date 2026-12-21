/**
 * `lampcode build` exits non-zero when the build FAILED.
 *
 * Measured 2026-12-20: every CLI build exited 0 — after "✗ build failed in
 * BUILD: …", after a preview that never came up, after anything — because
 * `runFastBuild` reports a failure through the reporter and returns normally,
 * and the command read "it did not throw" as success. A script or CI job had
 * no way to tell.
 */

import { readFileSync } from "node:fs";
import { TerminalReporter } from "../src/cli/terminal-reporter.js";
import { exitCodeForBuild } from "../src/cli/main.js";

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
const quiet = { write: (_l: string) => undefined };
const errs: string[] = [];
const io = { out: (_l: string) => undefined, err: (l: string) => void errs.push(l) };

const complete = { sessionId: "s", files: {}, backendFiles: {}, backendFileCount: 0, previewUrl: null, totalFiles: 1 };
const failed = { sessionId: "s", phase: "BUILD", reason: "x" } as unknown as Parameters<TerminalReporter["buildFailed"]>[1];

// ── What the reporter remembers ──────────────────────────────────────────────
{
  const r = new TerminalReporter(quiet);
  ok("a session that reported nothing has no outcome", r.outcomeFor("a") === null);
  r.buildComplete("a", complete);
  ok("a completed build is recorded as completed", r.outcomeFor("a") === "completed");
  r.buildFailed("b", failed);
  ok("a failed build is recorded as failed", r.outcomeFor("b") === "failed");
  r.buildComplete("b", complete);
  ok("a later build:complete does not turn a failure into success", r.outcomeFor("b") === "failed");
  r.buildCancelled("c");
  r.buildComplete("c", complete);
  ok("a cancellation is sticky too", r.outcomeFor("c") === "cancelled");
  ok("outcomes are kept per session", r.outcomeFor("a") === "completed");
}

// ── The exit code ────────────────────────────────────────────────────────────
{
  const r = new TerminalReporter(quiet);
  r.buildComplete("ok", complete);
  r.buildFailed("bad", failed);
  r.buildCancelled("stop");
  ok("completed → exit 0", exitCodeForBuild(r, "ok", io) === 0);
  ok("failed → exit 1", exitCodeForBuild(r, "bad", io) === 1);
  ok("cancelled → exit 1", exitCodeForBuild(r, "stop", io) === 1);
  errs.length = 0;
  ok("reported nothing → exit 1 (unknown is not success)", exitCodeForBuild(r, "silent", io) === 1);
  ok("…and it says why", errs.some((l) => l.includes("without reporting")), errs.join(" | "));
}

// ── Both build paths use it ──────────────────────────────────────────────────
// Comments stripped line by line (CLAUDE.md bite 27).
const main = readFileSync("src/cli/main.ts", "utf8")
  .split("\n")
  .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
  .join("\n");
const after = (needle: string): string => {
  const i = main.indexOf(needle);
  return i < 0 ? "" : main.slice(i, i + needle.length + 320);
};
// Since phase 2 (M2) both call sites go through `runTurn`, the loop the
// driver picked — the property is what follows the call, not the loop's name.
const single = after("await runTurn(identity.sessionId, identity.projectId, ctx.prompt, identity.userId);");
ok("`lampcode build` runs the build", single.length > 0);
ok("`lampcode build` returns the reported outcome", /const code = exitCodeForBuild\(pieces\.reporter, identity\.sessionId, io\);[^}]*\n\s*return code;/.test(single), single);
const turn = after("await runTurn(turn.sessionId, base.projectId, prompt, base.userId);");
ok("a session turn runs the build", turn.length > 0);
ok("a session turn returns the reported outcome", /const code = exitCodeForBuild\(pieces\.reporter, turn\.sessionId, io\);[^}]*\n\s*return code;/.test(turn), turn);

// The answer is printed a whole line at a time, so a build whose stream ended
// without `done` would lose its last line unless the CLI flushes on return.
ok("`lampcode build` flushes the reporter before deciding the exit code", single.includes("pieces.reporter.flush();"), single);
ok("a session turn flushes the reporter before deciding the exit code", turn.includes("pieces.reporter.flush();"), turn);

if (failures > 0) {
  console.log(`\n${failures} exit-code case(s) failed`);
  process.exit(1);
}
console.log("\nCLI exit-code tests passed.");
process.exit(0);
