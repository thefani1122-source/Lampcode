/**
 * WHAT A PUBLISH WOULD SHIP. Run by `npm test`.
 *
 * Measured 2026-12-17, before the `files` field existed: `npm pack --dry-run`
 * produced **551 files, 3.1 MB packed / 10.3 MB unpacked**, and among them the
 * whole of `src/`, the whole of `scripts/`, `.claude/`'s skill files, a 16.9 kB
 * `.env.example`, a 101 kB `CLAUDE.md` and a **598 kB `HISTORY.md`**. No secret
 * was in it — `.env` is gitignored and npm honours that — but every internal
 * engineering note this project has would have gone to a public registry, and
 * a person installing a ~1 MB command-line tool would have downloaded all of
 * it. With `files` it is 20 files and 988 kB.
 *
 * TWO KINDS OF CASE HERE, and the split is deliberate.
 *
 *   - **The field invariants** need no build and are the real property: a `bin`
 *     or `main` path that is not under a `files` entry publishes a package
 *     whose command exists in the manifest and not on disk, so `lampcode`
 *     installs and then fails with "cannot find module". Checked by computing
 *     it, not by reading a literal.
 *
 *   - **The packer itself** is driven, because reasoning about npm's include
 *     rules is exactly the kind of thing that is wrong in a way nobody notices
 *     until a publish. The EXCLUSIONS hold whether or not `dist/` has been
 *     built, so they always run.
 *
 * AND ONE CASE IS HONESTLY NOT RUN SOMETIMES. CI's order is typecheck → test →
 * build, so `dist/` does not exist while this suite runs there. "The entry
 * point is in the tarball" therefore cannot be checked on a tree that has not
 * been built — and it is reported as NOT CHECKED rather than passed, because a
 * check that did not run is not a check that passed. That is the same
 * unknown-vs-none rule the build gates run on.
 */
import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { promisify } from "node:util";

import { compareVersions, NODE_FLOOR } from "../src/cli/toolchain.js";

const run = promisify(execFile);

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}
/** Visible, not counted, and never silent: a check that could not run. */
function notChecked(name: string, why: string): void {
  console.log(`· ${name} — NOT CHECKED: ${why}`);
}

interface Manifest {
  description?: string;
  files?: string[];
  bin?: Record<string, string>;
  main?: string;
  scripts?: Record<string, string>;
  engines?: Record<string, string>;
  private?: boolean;
}

/** Is `target` inside one of the `files` entries? Computed, not asserted. */
function coveredByFiles(target: string, files: readonly string[]): boolean {
  const norm = target.replace(/^\.\//, "");
  return files.some((entry) => {
    const e = entry.replace(/^\.\//, "").replace(/\/$/, "");
    return norm === e || norm.startsWith(`${e}/`);
  });
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

async function main(): Promise<void> {
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as Manifest;

  // ── The package PAGE ──────────────────────────────────────────────────────
  //
  // npm ships `README.md`, `LICENSE` and `package.json` whatever `files` says,
  // and those are the entire listing a person sees before they install. This
  // README was 10 BYTES ("# Lampcode") until 2026-12-17 and `description` was
  // the empty string, so the page said nothing at all — which is not a cosmetic
  // problem for a command that spends the installer's money on every prompt.
  //
  // What is asserted here is only what a reader has to be told and cannot find
  // out any other way: the real Node floor (bite 13 — below it the process dies
  // at boot with no useful message), the command's own name, and that a build
  // costs real money. Prose beyond that is not pinned; pinning wording is how a
  // case ends up testing an author's style instead of a property.

  const description = (pkg.description ?? "").trim();
  ok("package.json has a description", description.length > 10, `description: ${JSON.stringify(description)}`);

  let readme = "";
  try {
    readme = await readFile("README.md", "utf8");
  } catch {
    readme = "";
  }
  ok("there is a README at all", readme.length > 0, "npm shows it as the package page");
  ok(
    "the README says more than the project's name",
    readme.trim().length > 1_000,
    `README is ${readme.length} bytes; it was 10 before 2026-12-17`,
  );

  const binNames = Object.keys(pkg.bin ?? {});
  for (const name of binNames) {
    ok(
      `the README names the \`${name}\` command a reader would type`,
      new RegExp(`\\b${name}\\b`).test(readme),
      "a package page that never shows the command is a page nobody can act on",
    );
  }

  // The floor is READ from engines rather than written here twice, so moving
  // engines without the README goes red instead of the two drifting apart.
  const floor = (pkg.engines?.["node"] ?? "").replace(/[^\d.]/g, "");
  ok("engines declares a node floor", floor.length > 0, `engines.node: ${JSON.stringify(pkg.engines?.["node"])}`);
  if (floor.length > 0) {
    ok(
      `the README states the node floor (${floor})`,
      readme.includes(floor),
      "someone on an older node gets a process that dies at boot with no useful message (bite 13)",
    );
  }

  ok(
    "the README says a build spends real money",
    /real money/i.test(readme),
    "there is no free tier and no local model path; a page that does not say so is misleading",
  );

  // ── The field invariants ──────────────────────────────────────────────────

  const files = pkg.files ?? [];
  ok("package.json declares a files field", files.length > 0, "without it a publish ships the whole working tree");

  for (const unwanted of ["src", "scripts", "e2b-template", "docs", ".", "*"]) {
    ok(
      `files does not ship ${unwanted}`,
      !files.some((f) => f.replace(/^\.\//, "").replace(/\/$/, "") === unwanted),
      `files: ${JSON.stringify(files)}`,
    );
  }

  const bin = pkg.bin ?? {};
  ok("there is a bin entry to install", Object.keys(bin).length > 0);
  for (const [name, target] of Object.entries(bin)) {
    ok(
      `the \`${name}\` command's file is inside the published set`,
      coveredByFiles(target, files),
      `${target} is not under any of ${JSON.stringify(files)} — it would install a command that cannot be found`,
    );
  }
  ok(
    "and so is main, which `npm start` and the Dockerfile name",
    pkg.main !== undefined && coveredByFiles(pkg.main, files),
    `main: ${pkg.main}`,
  );

  ok(
    "a publish builds first, so a stale or missing dist cannot ship",
    (pkg.scripts?.["prepublishOnly"] ?? "").includes("build"),
    `prepublishOnly: ${pkg.scripts?.["prepublishOnly"]}`,
  );
  ok(
    "the Node floor is declared for whoever installs it (bite #13)",
    (pkg.engines?.["node"] ?? "").includes(NODE_FLOOR),
    `engines.node: ${pkg.engines?.["node"]}, NODE_FLOOR: ${NODE_FLOOR}`,
  );
  ok(
    "and it is never below the version that can boot at all (bite #13)",
    compareVersions(NODE_FLOOR, "20.19.0") >= 0,
    `NODE_FLOOR is ${NODE_FLOOR}; below 20.19.0 require(esm) is flagged and the process `
      + `exits before it can listen, so no floor under that one is installable`,
  );

  // ── The packer, driven ────────────────────────────────────────────────────

  let packed: string[] | null = null;
  let packedUnpackedBytes: number | null = null;
  try {
    const { stdout } = await run("npm", ["pack", "--dry-run", "--json"], {
      cwd: process.cwd(),
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as Array<{ files?: Array<{ path: string }> ; unpackedSize?: number }>;
    packed = (parsed[0]?.files ?? []).map((f) => f.path);
    packedUnpackedBytes = parsed[0]?.unpackedSize ?? null;
  } catch (err) {
    // Reported, not swallowed. If npm cannot be driven here the exclusions are
    // unverified, and that must be visible rather than look like a pass.
    notChecked("the tarball contents", `npm pack could not be run (${err instanceof Error ? err.message : String(err)})`);
  }

  if (packed !== null) {
    ok("npm pack produced a file list", packed.length > 0);

    const sources = packed.filter((p) => p.endsWith(".ts") && !p.endsWith(".d.ts"));
    ok("no TypeScript source is published", sources.length === 0, sources.slice(0, 5).join(", "));

    for (const internal of ["CLAUDE.md", "HISTORY.md", ".env.example", "DESIGN.md", "PLAN.md"]) {
      ok(`${internal} is not published`, !packed.includes(internal));
    }
    ok(
      "no .claude skill files are published",
      !packed.some((p) => p.startsWith(".claude/")),
      packed.filter((p) => p.startsWith(".claude/")).join(", "),
    );
    ok(
      "no .env of any kind is published",
      !packed.some((p) => p === ".env" || p.startsWith(".env.")),
      packed.filter((p) => p.startsWith(".env")).join(", "),
    );
    // SIZE and CONTENTS, not a file count. The count was `< 100` and went red
    // on 2026-12-18 at 164 files — correctly measuring something that had
    // changed and wrongly calling it a defect. Making the tool registry lazy
    // turned 48 static handler imports into 48 dynamic ones, so tsup
    // code-splits each into its own chunk, and `npm run build` is TWO passes
    // (server entry, CLI entry) that each emit their own copy: ~96 extra files
    // for the same code. The packed tarball went 988 kB → 905 kB in the
    // process, which is the tell that the count was never the thing worth
    // protecting. Bite 35 again: the count is HOW the bundler split the code,
    // the download size and what is in it is WHAT this case is for.
    ok(
      "the tarball is a tool-sized download, not a repository",
      packedUnpackedBytes !== null && packedUnpackedBytes < 12 * 1024 * 1024,
      `${packedUnpackedBytes === null ? "size not reported" : (packedUnpackedBytes / 1024 / 1024).toFixed(1) + " MB"} unpacked, ${packed.length} files`,
    );
    // And every one of those files has to be something a tool ships. A count
    // cannot tell a hashed chunk from a committed fixture; this can.
    {
      const stray = packed.filter(
        (f) => !f.startsWith("dist/") && !["package.json", "README.md", "LICENSE"].includes(f),
      );
      ok("and everything in it is dist/, the manifest or the readme", stray.length === 0, stray.slice(0, 6).join(", "));
    }

    // The inclusion half needs a built tree, which CI does not have at this
    // point in its order (typecheck → test → build).
    const binTargets = Object.values(bin);
    const built = await exists("dist/bin.js");
    if (!built) {
      notChecked(
        "the entry point is actually in the tarball",
        "dist/ is not built in this working tree, and a check that did not run is not a check that passed",
      );
    } else {
      for (const target of binTargets) {
        ok(`${target} is in the tarball`, packed.includes(target), `packed: ${packed.slice(0, 8).join(", ")}`);
      }
      ok(
        `${pkg.main} is in the tarball`,
        pkg.main !== undefined && packed.includes(pkg.main),
        `main ${pkg.main} missing from the tarball`,
      );
      const shebang = (await readFile("dist/bin.js", "utf8")).split("\n")[0] ?? "";
      ok(
        "the published entry point starts with a shebang, or the shell runs it as a shell script",
        shebang.startsWith("#!") && shebang.includes("node"),
        `first line: ${JSON.stringify(shebang)}`,
      );
    }
  }
}

main().then(() => {
  // The name `lampcode` on npm is someone else's package (checked 2026-12-19).
  // An install line for it hands the reader a different program; it may only
  // appear once this manifest is actually published under that name.
  {
    const readme = await readFile("README.md", "utf8");
    const installs = readme.split("\n").filter((l) => /^\s*npm\s+(i|install)\s+(-g|--global)\s+lampcode\s*$/.test(l));
    ok("the README never tells anyone to install the npm package called lampcode",
      installs.length === 0, installs.join(" | "));
    ok("…and says why, so the next edit does not put it back", /someone else's/.test(readme));
  }
  console.log(failures === 0 ? "\nAll package publish cases passed." : `\n${failures} package publish case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("package publish test crashed:", err);
  process.exit(1);
});
