/**
 * Repo mode: an ingested repository answers the analysis, and never the writes.
 * Run by `npm test`.
 *
 * Two properties, and the second is the one that could do damage. Analysis has
 * to follow the question — if a user asks about their own project, every
 * analyser must read THAT. Writes must not follow it anywhere: an `edit_file`
 * aimed at the preview landing on a clone of someone's repository, or
 * `write_files` recording a generated file into an ingested project's map, is
 * a different class of mistake from a wrong answer.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analysisFiles, inRepoMode } from "../src/agents/analysis-files.js";
import {
  ARCHIVE_EXTRACT_SCRIPT,
  extractUploadCommand,
  parseExtractReport,
} from "../src/ingest/clone.js";
import type { ToolExecutionContext } from "../src/agents/tools.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

// ── which files an analysis reads ─────────────────────────────────────────
{
  const project = { "src/app.tsx": "export const App = 1;\n" };
  const repo = { "lib/their.ts": "export const theirs = 2;\n" };

  ok("with no repository, analysis reads the generated app",
     JSON.stringify(analysisFiles({ projectFiles: project })) === JSON.stringify(project));
  ok("with a repository, analysis reads the repository",
     JSON.stringify(analysisFiles({ projectFiles: project, repoFiles: repo })) === JSON.stringify(repo));
  ok("an EMPTY repository map falls through rather than blanking the analysis",
     JSON.stringify(analysisFiles({ projectFiles: project, repoFiles: {} })) === JSON.stringify(project),
     "an ingest that loaded nothing must not make every analyser see nothing");
  ok("generated files still layer over the project snapshot",
     analysisFiles({ projectFiles: project, generatedFiles: { "src/new.ts": "x" } })["src/new.ts"] === "x");
  ok("and a deletion still applies",
     analysisFiles({ projectFiles: project, deletedFiles: new Set(["src/app.tsx"]) })["src/app.tsx"] === undefined);
  ok("repo mode is reported honestly", inRepoMode({ repoFiles: repo }) === true);
  ok("and an empty map is not repo mode", inRepoMode({ repoFiles: {} }) === false);
  ok("nor is no map at all", inRepoMode({} as ToolExecutionContext) === false);
}

// ── THE BOUNDARY: reads follow the repository, writes never do ────────────
const toolSrc = (name: string): string =>
  readFileSync(new URL(`../src/agents/tools/${name}.ts`, import.meta.url), "utf8");

for (const name of ["code-intel", "impact-analysis", "read-file"]) {
  const src = toolSrc(name);
  ok(`${name} reads the analysed files`, /analysisFiles\(ctx\)/.test(src));
  ok(`${name} no longer reaches past it`, !/currentProjectFiles\(ctx\./.test(src),
     "a read that bypasses analysisFiles answers about the wrong project");
}

// ── the three analysers moved to DISK on 2026-12-10 ───────────────────────
//
// `find-dead-code`, `find-wiring-gaps` and `review-code` were in the list above
// until then. They answered from the build's own RECORD of the project, so a
// file a shell command wrote was invisible and "no dead code" meant "none in
// the part I held" — the same defect that got `search_code` and `list_files`
// deleted the day before, left behind in the three tools that analyse.
//
// They go through `loadAnalysisSource` now, and the boundary still has to hold:
// that function is the one place that chooses disk-vs-repo, so the case is that
// they call it, that it honours `inRepoMode`, and that neither they nor it
// reach past the decision.
for (const name of ["find-dead-code", "find-wiring-gaps", "review-code"]) {
  const src = toolSrc(name);
  ok(`${name} reads the disk-backed analysis source`, /loadAnalysisSource\(ctx\)/.test(src));
  ok(`${name} no longer reads the in-memory map itself`, !/analysisFiles\(/.test(src),
     "the record of what this build wrote is not the project");
  ok(`${name} does not reach past the decision`, !/currentProjectFiles\(ctx\./.test(src));
}
{
  const src = readFileSync(new URL("../src/agents/analysis-source.ts", import.meta.url), "utf8");
  ok("the analysis source asks whether a repository is ingested", /inRepoMode\(ctx\)/.test(src),
     "without this the three analysers would answer about the generated app after ingest_repo");
  ok("an ingested repository short-circuits the disk read",
     /if \(inRepoMode\(ctx\)\)[\s\S]{0,400}?return \{/.test(src),
     "a clone is already a complete file map; going to the sandbox for it would answer about the wrong project");
  ok("and its own fallback goes through analysisFiles", /analysisFiles\(ctx\)/.test(src));
}

// ── the two tools that read the DISK have to follow the repository too ──────
//
// `search-code` and `list-files` were on the list above until 2026-12-09, when
// they were replaced by `grep` and `glob` (the note in `tools.ts`). The new pair
// is the stronger tool precisely because it does NOT read `analysisFiles` first:
// it walks the real filesystem, so it sees the template's own files and anything
// a shell command wrote, which is what the old pair was blind to.
//
// That strength is what makes this case necessary. `runShellCommand` prefixes
// `cd ${sandbox.projectDir}`, so a disk search goes to the project the build is
// writing — right on an ordinary build, wrong after `ingest_repo`, where every
// other read answers about the clone and `ingest_repo`'s own result text
// promises that these two do as well. Without the `cd`, that text is a lie the
// user only finds out about when a grep of their repository finds nothing.
//
// So the boundary holds for them in a different shape: pick the root from
// `inRepoMode`, and use `analysisFiles` for the no-sandbox fallback so the
// fallback follows the repository as well.
for (const name of ["glob", "grep"]) {
  const src = toolSrc(name);
  ok(`${name} asks whether a repository is ingested`, /inRepoMode\(ctx\)/.test(src),
     "without this a disk search answers about the project while every other read answers about the repo");
  ok(`${name} searches the checkout when one is`, /REPO_DIR/.test(src));
  ok(`${name} falls back through analysisFiles, which follows the repository`,
     /analysisFiles\(ctx\)/.test(src));
  ok(`${name} does not reach past it in the fallback`, !/currentProjectFiles\(ctx\./.test(src));
}
for (const name of [
  "write-files", "edit-file", "delete-file", "checkpoint", "revert", "diff-since", "deploy-app",
]) {
  const src = toolSrc(name);
  ok(`${name} does NOT follow an ingested repository`, !/analysisFiles\(/.test(src),
     "a write redirected at a clone of someone's repo is worse than a wrong answer");
}

// ── the upload command ───────────────────────────────────────────────────
{
  const cmd = extractUploadCommand("/home/user/.lampcode-tools/x.py");
  ok("extraction runs the validating python script", cmd.includes("python3 '/home/user/.lampcode-tools/x.py'"));
  ok("the upload is deleted UNCONDITIONALLY, not only on success",
     /rc=\$\?/.test(cmd) && /rm -f '[^']*'; exit \$rc/.test(cmd),
     cmd);
  ok("and the target is cleared first", /^rm -rf '[^']+' && mkdir -p/.test(cmd));
  let threw = false;
  try { extractUploadCommand("/ok.py", "/tmp/a;id"); } catch { threw = true; }
  ok("an unsafe directory cannot build the command", threw);
}
{
  ok("a report parses", parseExtractReport('{"written":3,"refused":["a"],"refusedCount":1}')?.written === 3);
  ok("trailing noise before the JSON line is tolerated",
     parseExtractReport('warning: whatever\n{"written":1,"refused":[],"refusedCount":0}')?.written === 1);
  ok("garbage is not a report", parseExtractReport("not json") === null);
  ok("and neither is JSON of the wrong shape", parseExtractReport('{"ok":true}') === null);
}

// ── ZIP-SLIP: the real thing, against real archives ──────────────────────
// This is the one case that cannot be argued from the source. If python3 is
// missing the case SKIPS LOUDLY rather than passing quietly — a security check
// that silently does not run is worse than no check.
{
  let python: string | null = null;
  for (const candidate of ["python3", "python"]) {
    try { execFileSync(candidate, ["-c", "print(1)"], { stdio: "pipe" }); python = candidate; break; } catch { /* try next */ }
  }
  if (!python) {
    failures++;
    console.log("✘ SKIPPED: no python3 on this machine, so zip-slip containment was NOT verified");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "lampcode-zipslip-"));
    try {
      const script = join(dir, "extract.py");
      writeFileSync(script, ARCHIVE_EXTRACT_SCRIPT);
      const build = join(dir, "build.py");
      writeFileSync(build, [
        "import zipfile, tarfile, io, os, sys",
        "d = sys.argv[1]",
        "z = zipfile.ZipFile(os.path.join(d,'evil.zip'),'w')",
        "z.writestr('src/good.ts','export const ok = 1;')",
        "z.writestr('../../escaped.txt','PWNED')",
        "z.writestr('/abs.txt','PWNED')",
        "z.writestr('a/../../also.txt','PWNED')",
        "z.close()",
        "t = tarfile.open(os.path.join(d,'evil.tar.gz'),'w:gz')",
        "i = tarfile.TarInfo('src/good.ts'); b=b'export const ok = 1;'; i.size=len(b)",
        "t.addfile(i, io.BytesIO(b))",
        "for n in ['../../tar-escaped.txt','/tar-abs.txt']:",
        "    i=tarfile.TarInfo(n); b=b'PWNED'; i.size=len(b); t.addfile(i, io.BytesIO(b))",
        "l=tarfile.TarInfo('link-out'); l.type=tarfile.SYMTYPE; l.linkname='/etc/passwd'; t.addfile(l)",
        "t.close()",
      ].join("\n"));
      execFileSync(python, ["-I", build, dir], { stdio: "pipe" });

      for (const archive of ["evil.zip", "evil.tar.gz"]) {
        const out = join(dir, `out-${archive}`);
        const stdout = execFileSync(python, ["-I", script, join(dir, archive), out], { encoding: "utf8" });
        const report = parseExtractReport(stdout);
        ok(`${archive}: the extractor reported`, report !== null, stdout);
        ok(`${archive}: only the safe member was written`, report?.written === 1, JSON.stringify(report));
        ok(`${archive}: every escaping member was refused`, (report?.refusedCount ?? 0) === 3, JSON.stringify(report));
        ok(`${archive}: the good file landed inside the destination`,
           existsSync(join(out, "src", "good.ts")));
        // The destination must hold exactly one file and nothing else.
        const walk = (p: string): string[] =>
          readdirSync(p, { withFileTypes: true }).flatMap((e) =>
            e.isDirectory() ? walk(join(p, e.name)) : [join(p, e.name)]);
        ok(`${archive}: nothing else was written inside it`, walk(out).length === 1, JSON.stringify(walk(out)));
        for (const leak of ["escaped.txt", "also.txt", "abs.txt", "tar-escaped.txt", "tar-abs.txt", "link-out"]) {
          ok(`${archive}: ${leak} did not escape to the parent`, !existsSync(join(dir, leak)));
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

console.log(failures === 0 ? "\nAll repo-mode cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
