/**
 * The project folder in a shell line is ONE literal argument. Run by `npm test`.
 *
 * Found on a real Windows runner (2026-12-22): `runShellCommand` wrote
 * `cd C:\Users\…\project && …` unquoted, bash ate the backslashes, and every
 * command the agent or a project check ran exited 1 with no output. A folder
 * with a space in its name breaks the same way on macOS and Linux — which is
 * what this suite drives, with a REAL bash, since a Windows path cannot be cd'd
 * into here.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { shellQuote } from "../src/preview/shell-quote.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
function ok(name: string, value: boolean, detail = ""): void {
  if (value) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

const base = realpathSync(mkdtempSync(join(tmpdir(), "lampcode-quote-")));
for (const name of ["my app", "it's mine", "dollar $HOME and `tick`", "semi; rm -rf nothing &", "back\\slash"]) {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  const r = spawnSync("bash", ["-c", `cd ${shellQuote(dir)} && pwd`], { encoding: "utf8", cwd: base });
  ok(`bash cds into a folder named ${JSON.stringify(name)}`, r.status === 0 && r.stdout.trim() === dir, `exit ${r.status} ${r.stdout}${r.stderr}`);
}
const unquoted = spawnSync("bash", ["-c", `cd ${join(base, "my app")} && pwd`], { encoding: "utf8", cwd: base });
ok("and the same folder UNQUOTED fails — the bug this replaces (so the cases above are not vacuous)", unquoted.status !== 0);
ok("a Windows path stays one argument with its backslashes",
  shellQuote("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\p") === "'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\p'");

const strip = (src: string) => src.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
const service = strip(readFileSync(join(ROOT, "src", "preview", "e2b-service.ts"), "utf8"));
ok("runShellCommand quotes the project folder", /commands\.run\(`cd \$\{shellQuote\(sandbox\.projectDir\)\} && \$\{command\}`/.test(service));
ok("and no shell line anywhere in it cds into an unquoted project folder", !/cd \$\{sandbox\.projectDir\}/.test(service));

console.log(failures === 0 ? "\nAll shell-quote checks passed." : `\n${failures} shell-quote check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
