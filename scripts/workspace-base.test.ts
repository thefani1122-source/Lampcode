/**
 * Where build scratch goes. Run by `npm test`.
 *
 * Measured 2026-11-29: both call sites hard-coded join(process.cwd(),
 * "workspace"), which is fine on a VM and fatal on Railway, where the app runs
 * from a read-only /app — `EACCES: permission denied, mkdir '/app/workspace'`.
 * The build had already called the model and spent real money by then, so it
 * failed late. The rule is exercised here with writability injected, so the
 * cases do not depend on the machine running them.
 */
import { join } from "node:path";
import { pickWorkspaceBase } from "../src/server/workspace-base.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (got === want) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}

check(
  "a writable cwd is used, as it always was",
  pickWorkspaceBase(undefined, "/srv/app", true, "/tmp"),
  join("/srv/app", "workspace"),
);
check(
  "a read-only cwd falls back to tmp instead of throwing EACCES later",
  pickWorkspaceBase(undefined, "/app", false, "/tmp"),
  join("/tmp", "lampcode-workspace"),
);
check(
  "an explicit setting wins over both",
  pickWorkspaceBase("/mnt/disk/work", "/app", false, "/tmp"),
  "/mnt/disk/work",
);
check(
  "and wins even when cwd would have worked",
  pickWorkspaceBase("/mnt/disk/work", "/srv/app", true, "/tmp"),
  "/mnt/disk/work",
);
// An empty or whitespace variable is not a choice; it is an unset variable.
check(
  "an empty setting is ignored",
  pickWorkspaceBase("", "/app", false, "/tmp"),
  join("/tmp", "lampcode-workspace"),
);
check(
  "whitespace is ignored too",
  pickWorkspaceBase("   ", "/srv/app", true, "/tmp"),
  join("/srv/app", "workspace"),
);

console.log(failures === 0 ? "\nAll workspace-base cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
