/**
 * EVERY SUITE IN scripts/ IS ACTUALLY RUN. Run by `npm test`.
 *
 * `scripts/vercel-write.test.ts` was written on 2026-11-04 (commit 655e62c),
 * passes all twelve of its checks, and was referenced by NOTHING — not
 * `package.json`, not CI. So twelve guarantees about the write-approval gate on
 * a tool that can roll back a user's deployment were being carried as evidence
 * while never once being measured. A suite that exists and does not run reads
 * exactly like a suite that passes, which is the same disease as a vitest
 * collection failure reporting `none` (CLAUDE.md, "How a build runs") and as a
 * verdict recorded without its evidence (bite 25).
 *
 * The chain is `&&`-joined in one npm script, so registration is a single line
 * someone has to remember. This is the thing that remembers.
 *
 * ON THE CIRCULARITY: this suite is itself registered the same way, so deleting
 * its own line would silence it. That hole is closed OUTSIDE this file — CI runs
 * it as its own step (`.github/workflows/ci.yml`, "Every suite is registered")
 * in addition to running it inside `npm test`. Case 6 below pins its presence in
 * the chain; the workflow pins the step. Neither alone is enough and both are
 * cheap.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

let failures = 0;
function ok(name: string, value: boolean, detail?: string): void {
  if (value) {
    console.log(`✔ ${name}`);
  } else {
    failures++;
    console.log(`✘ ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};
const chain = manifest.scripts["test"] ?? "";

// Every `scripts/<name>.test.ts(x)` the chain names, in order, including repeats.
const referenced = chain.match(/scripts\/[A-Za-z0-9._-]+\.test\.tsx?/g) ?? [];
// Every suite file actually on disk.
const onDisk = readdirSync(join(ROOT, "scripts"))
  .filter((f) => /\.test\.tsx?$/.test(f))
  .map((f) => `scripts/${f}`)
  .sort();

// --- anti-vacuity -----------------------------------------------------------
// The cheap way to pass every case below is to find nothing at all: an empty
// `referenced` makes "every reference resolves" trivially true, and an empty
// `onDisk` makes "every file is registered" trivially true. Both are floors,
// not exact counts, because pinning the count would be pinning HOW (bite 35) and
// would go red on every suite added.
ok("the chain really was parsed", referenced.length >= 100, `${referenced.length} references`);
ok("the suite files really were listed", onDisk.length >= 100, `${onDisk.length} files`);

// --- the property itself -----------------------------------------------------
const referencedSet = new Set(referenced);
const unregistered = onDisk.filter((f) => !referencedSet.has(f));
ok(
  "every suite file in scripts/ is named in the npm test chain",
  unregistered.length === 0,
  `not run: ${unregistered.join(", ")}`,
);

const diskSet = new Set(onDisk);
const dangling = [...referencedSet].filter((f) => !diskSet.has(f));
ok(
  "every suite the chain names exists on disk",
  dangling.length === 0,
  `named but absent: ${dangling.join(", ")}`,
);

// A suite listed twice costs its whole runtime twice and, worse, reads as two
// gates when there is one.
const seen = new Map<string, number>();
for (const r of referenced) seen.set(r, (seen.get(r) ?? 0) + 1);
const duplicated = [...seen.entries()].filter(([, n]) => n > 1).map(([f, n]) => `${f} x${n}`);
ok("no suite is named twice in the chain", duplicated.length === 0, duplicated.join(", "));

// Case 6: see ON THE CIRCULARITY above.
ok(
  "this suite is itself in the chain",
  referencedSet.has("scripts/test-registration.test.ts"),
  "removing this line would silence the guard inside npm test; CI still runs it as its own step",
);

// The suites are `&&`-joined on purpose: a `;` would let a red suite be followed
// by a green one and the run would exit 0. Checked here because this is the file
// that already holds the chain in a string.
ok(
  "the chain is &&-joined, so a failure stops the run",
  !/\.test\.tsx?\s*;/.test(chain),
  "a `;` between suites lets a failing suite be overwritten by a later exit code",
);

if (failures > 0) {
  console.log(`\n${failures} test-registration checks FAILED`);
  process.exit(1);
}
console.log("\nAll test-registration checks passed.");
