import { runShellCommand } from "../preview/e2b-service.js";
import { normalizePath } from "../verify/search.js";
import { analysisFiles, inRepoMode } from "./analysis-files.js";
import { currentProjectFiles } from "./file-deletion.js";
import { logger } from "../server/logger.js";
import type { ToolExecutionContext } from "./tools.js";

/**
 * What a read-only analyser should actually analyse — read from DISK, and
 * stated.
 *
 * WHY THIS EXISTS. `analysisFiles(ctx)` returns the build's own RECORD of the
 * project: the stored map on an edit, plus whatever this build wrote. That is
 * not what is on the sandbox's filesystem. A `shell` command that scaffolds
 * components, a generator a dependency ships, anything the template baked —
 * none of it is in that map. So `find_dead_code` answering "no dead code" meant
 * "none in the part I happened to hold", and it said the first thing. That is
 * the same defect that got `list_files` and `search_code` deleted on 2026-12-09
 * (CLAUDE.md, "How a build runs"): they answered from an in-memory snapshot and
 * told the model code did not exist while it sat on disk. These three analysers
 * were left on exactly that snapshot.
 *
 * `glob` and `grep` already read the real filesystem. This gives the analysers
 * the same footing, through the same `runShellCommand` path.
 *
 * THE SCOPE SENTENCE IS NOT DECORATION. Every caller prints it. A finding count
 * with no denominator cannot be acted on, and "nothing found" is the one answer
 * a model is most likely to believe without asking what was searched — bite 25,
 * an absence has to say why it is there. So the sentence always names the file
 * count, where they came from, and what was left out.
 *
 * BOUNDED HERE, because the usual bound does not reach. `tool-result-limit.ts`
 * caps what enters the CONVERSATION (bite 20); this runs below that, inside the
 * handler, and a 50 MB read would be spent before any cap saw it. So the read
 * caps itself in three places — the file count, the per-file size, and the
 * total — and says so when it clips.
 *
 * FAILS SOFT, NEVER SILENTLY. No sandbox, a shell that cannot run, an image
 * without the `find` flags used — each falls back to the in-memory set and the
 * sentence says that is what happened. A wrong answer labelled correctly is
 * recoverable; this used to be the wrong answer labelled as the whole project.
 */

/** At most this many files are read off the sandbox in one analysis. */
export const ANALYSIS_MAX_FILES = 400;
/** And at most this many characters in total, across all of them. */
export const ANALYSIS_MAX_CHARS = 600_000;
/** Files larger than this are skipped by `find` itself, before any transfer. */
export const ANALYSIS_MAX_FILE_KB = 200;

const MARKER = "<<<LAMPCODE-FILE ";

export type AnalysisSource = {
  files: Record<string, string>;
  /**
   * One sentence naming what was analysed and what was not. Printed by every
   * caller, including — especially — when there are no findings.
   */
  scope: string;
  /** True only when the file set came off the sandbox's real filesystem. */
  fromDisk: boolean;
};

/**
 * The extensions an analyser can say anything about.
 *
 * Kept narrow on purpose: every path here is read in full, so an extension that
 * no rule looks at is pure transfer. `package.json` is in because the framework
 * pack reads dependencies from it; the lock files are named out because they
 * are large, machine-written and no rule reads them.
 */
const FIND_SOURCES =
  `\\( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' ` +
  `-o -name '*.mjs' -o -name '*.cjs' -o -name '*.css' -o -name '*.json' -o -name '*.py' \\)`;

const FIND_EXCLUDES =
  `-not -path './node_modules/*' -not -path './.next/*' -not -path './dist/*' ` +
  `-not -path './build/*' -not -path './.git/*' -not -path './.venv/*' ` +
  `-not -path './__pycache__/*' -not -path './.lampcode-tools/*' ` +
  `-not -name 'package-lock.json' -not -name 'bun.lock' -not -name 'bun.lockb'`;

export function readCommand(): string {
  // `printf` rather than `echo` for the marker: a path is interpolated into it
  // and `echo` would interpret a backslash in one. The paths come from `find`,
  // not from the model, but the shape of this command is the kind that gets
  // copied.
  return (
    `find . -type f ${FIND_SOURCES} ${FIND_EXCLUDES} -size -${ANALYSIS_MAX_FILE_KB}k ` +
    `| LC_ALL=C sort | head -${ANALYSIS_MAX_FILES} ` +
    `| while IFS= read -r f; do printf '\\n${MARKER}%s>>>\\n' "\${f#./}"; cat "$f"; done`
  );
}

/**
 * The project's code file PATHS on the sandbox, with no contents — for a check
 * that only needs to know a file exists. `null` when there is no sandbox or
 * the listing failed, which a caller must read as "unknown", never as "empty".
 */
export async function listProjectCodePaths(projectId: string): Promise<Set<string> | null> {
  try {
    const r = await runShellCommand(
      projectId,
      `find . -type f \\( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' ` +
        `-o -name '*.mjs' -o -name '*.mts' \\) ${FIND_EXCLUDES} | head -5000`,
      30_000,
    );
    if (!r.ran || r.exitCode !== 0) return null;
    const out = new Set<string>();
    for (const line of r.stdout.split("\n")) {
      const p = line.trim().replace(/^\.\//, "");
      if (p !== "") out.add(p);
    }
    return out;
  } catch (err) {
    logger.warn({ projectId, err }, "[analysis] project listing threw");
    return null;
  }
}

/**
 * Split the concatenated read back into a file map.
 *
 * Deliberately tolerant: a file whose own content contains the marker would
 * split in two, and the result is two odd-looking files rather than a thrown
 * analysis. The marker is long and specific enough that this has no realistic
 * path in generated code, and the alternative — refusing the whole read — is
 * worse than one mangled entry.
 */
export function parseConcatenatedFiles(
  stdout: string,
  maxChars: number = ANALYSIS_MAX_CHARS,
): { files: Record<string, string>; clipped: number } {
  const files: Record<string, string> = {};
  const chunks = stdout.split(MARKER);
  let used = 0;
  let clipped = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i] ?? "";
    const end = chunk.indexOf(">>>\n");
    if (end === -1) continue;
    const path = normalizePath(chunk.slice(0, end).trim());
    if (!path) continue;
    // The newline `printf` writes BEFORE the next marker belongs to the marker,
    // so it comes off — and only then. Stripping unconditionally would eat the
    // real trailing newline of the LAST file, which has no marker after it, and
    // leave one file in the map subtly unlike every other.
    const raw = chunk.slice(end + 4);
    const body = i < chunks.length - 1 ? raw.replace(/\n$/, "") : raw;
    if (used + body.length > maxChars) {
      clipped += 1;
      continue;
    }
    files[path] = body;
    used += body.length;
  }
  return { files, clipped };
}

/** The honest sentence for a set that did not come off disk. */
function memoryScope(count: number, reason: string): string {
  if (count === 0) {
    return (
      `No files could be analysed: ${reason}, and this build holds none in memory. ` +
      `Nothing was looked at — this is not the same as the project being empty.`
    );
  }
  return (
    `${count} file(s) from this build's own record, NOT from disk: ${reason}. ` +
    `Files a shell command wrote, and anything the template baked, are missing from ` +
    `this set, so a finding here is real but an absence proves less than it looks. ` +
    `Use glob to see what is actually on disk.`
  );
}

export async function loadAnalysisSource(ctx: ToolExecutionContext): Promise<AnalysisSource> {
  // An ingested repository is already a complete file map, read from the clone
  // when it was ingested. Nothing to go and fetch, and `analysisFiles` is the
  // one place that decides repo-vs-project (`repo-mode.test.ts` guards it).
  if (inRepoMode(ctx)) {
    const files = analysisFiles(ctx);
    return {
      files,
      scope: `${Object.keys(files).length} file(s) from the ingested repository.`,
      fromDisk: true,
    };
  }

  const projectId = ctx.projectId;
  if (!projectId) {
    const files = analysisFiles(ctx);
    return {
      files,
      scope: memoryScope(Object.keys(files).length, "this turn has no project attached"),
      fromDisk: false,
    };
  }

  let r;
  try {
    r = await runShellCommand(projectId, readCommand(), 60_000);
  } catch (err) {
    logger.warn({ projectId, err }, "[analysis] project read threw");
    r = { ran: false, exitCode: null, stdout: "", stderr: "" };
  }

  if (!r.ran || r.stdout.trim() === "") {
    const files = analysisFiles(ctx);
    return {
      files,
      scope: memoryScope(
        Object.keys(files).length,
        r.ran ? "the sandbox returned no source files" : "no live sandbox is attached",
      ),
      fromDisk: false,
    };
  }

  const { files: onDisk, clipped } = parseConcatenatedFiles(r.stdout);

  // Disk is the truth, with two corrections layered on top. A file this build
  // wrote is on disk already (`write_files` writes through), so the overlay
  // normally changes nothing — but a write that reached the record and not the
  // filesystem would otherwise be invisible to the analyser that was asked
  // about it. A DELETION is the opposite case and is held only in memory, so
  // the tombstones are applied last or a deleted file comes back.
  const merged = { ...onDisk, ...currentProjectFiles(undefined, ctx.generatedFiles, ctx.deletedFiles) };
  for (const path of ctx.deletedFiles ?? []) delete merged[path];

  const count = Object.keys(merged).length;
  const notes = [
    `node_modules, build output and files over ${ANALYSIS_MAX_FILE_KB} KB excluded`,
  ];
  if (clipped > 0) {
    notes.push(
      `${clipped} further file(s) did not fit in ${ANALYSIS_MAX_CHARS} characters and were NOT analysed`,
    );
  }
  return {
    files: merged,
    scope: `${count} file(s) read from the sandbox's real filesystem (${notes.join("; ")}).`,
    fromDisk: true,
  };
}
