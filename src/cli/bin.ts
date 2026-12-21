#!/usr/bin/env node
/**
 * THE ENTRY POINT. It has NO static imports, and that is the whole file's job.
 *
 * In ESM every static import is resolved and its module body evaluated BEFORE
 * one line of this file runs. So a version check written below an import does
 * not run before that import: the process dies inside somebody else's module,
 * on a Node that cannot load it, with an error naming neither the version nor
 * the floor.
 *
 * That is not hypothetical. It is bite #13, and it cost a deploy: `e2b@2.55.0`
 * is CommonJS and requires ESM-only `chalk`, which Node only allowed from
 * 20.19.0, so on 20.18.1 the process exits with `ERR_REQUIRE_ESM` before it can
 * do anything — and the host reported it as a HEALTHCHECK failure, which reads
 * like a network problem and sent the investigation the wrong way for hours.
 *
 * The floor moved to 22.19.0 on 2026-12-18, when e2b was bumped to clear eight
 * npm advisories: every e2b from 2.56.0 onward declares `engines: node
 * >=22.19.0` and Node 20 is past end of life. The 20.19.0 reason above still
 * holds underneath it, which is why the floor can never go back below that.
 *
 * So: the comparison is inlined here with no imports at all, and only once it
 * has passed is anything else loaded. `src/cli/node-floor.ts` holds the same
 * decision in a testable form and `scripts/cli.test.ts` asserts the two floors
 * agree and that this file still imports nothing statically.
 *
 * The floor is duplicated as a literal for the same reason: importing the
 * constant would be an import.
 */

// A file with neither an import nor an export is not a module, and top-level
// `await` is only allowed in one — TS1375, raised by the compiler the first
// time this file was written. An empty export makes it a module and imports
// nothing, which is the property that matters here.
export {};

const FLOOR = [22, 19, 0];

function tooOld(version: string): boolean {
  const parts = version.replace(/^v/, "").split(/[-+]/)[0]!.split(".");
  for (let i = 0; i < FLOOR.length; i += 1) {
    const n = Number.parseInt(parts[i] ?? "0", 10);
    const have = Number.isFinite(n) ? n : 0;
    if (have !== FLOOR[i]!) return have < FLOOR[i]!;
  }
  return false;
}

const running = process.versions.node;

// An unreadable version is NOT refused. `process.versions.node` is always set
// in practice, so something unparsable means a stranger situation than an old
// Node, and refusing to start on a version we merely could not read would block
// a runtime that works. Not known to be too old is not the same as known to be
// fine, and the user is told which one they have.
if (/^\d+(\.\d+)*/.test(running) && tooOld(running)) {
  process.stderr.write(
    `Lampcode needs Node ${FLOOR.join(".")} or newer. This is Node ${running}.\n\n` +
      `The E2B client is CommonJS and requires an ESM-only dependency, which Node only allowed from ` +
      `${FLOOR.join(".")} — on 20.18.1 the process exits before it can do anything, and the error names ` +
      `neither package.\n\n` +
      `Install Node ${FLOOR.join(".")} or newer and run this again. Nothing has been started.\n`,
  );
  process.exit(1);
}

// Before main, because main's imports create the logger: the log file has to
// be chosen by the time `src/server/logger.ts` reads LAMPCODE_LOG_FILE.
// Phase 2, M5 — see log-file.ts.
const { setUpLogFile } = await import("./log-file.js");
setUpLogFile();

const { runCli } = await import("./main.js");
const code = await runCli(process.argv.slice(2));

// Explicit, because importing the build route pulls a Redis client that
// reconnects on a timer: without this the command prints its result and then
// appears to hang. `npm test`'s suites have the same rule for the same reason.
process.exit(code);
