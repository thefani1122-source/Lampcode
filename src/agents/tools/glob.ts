import { runShellCommand, isUserWorkspace } from "../../preview/e2b-service.js";
import { globMatcher, normalizePath } from "../../verify/search.js";
import { analysisFiles, inRepoMode } from "../analysis-files.js";
import { REPO_DIR } from "../../ingest/clone.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * Find files by name pattern, against the sandbox's real filesystem.
 *
 * This replaces `list_files`, and the difference is not cosmetic.
 * `list_files` took no arguments and returned EVERY path in the project, read
 * from an in-memory snapshot of what this build had written. Two failures came
 * out of that shape:
 *
 *  - **It answered the wrong question.** A model that wants "the route files"
 *    had to be handed the whole tree and pick them out, which costs a tool
 *    result the size of the project on a question whose answer is four lines.
 *    On a project of any size that is most of a round's context spent on a
 *    directory listing.
 *  - **It could be stale.** The snapshot holds what the BUILD wrote. The
 *    template bakes files nobody here wrote (`vite.config.ts`, `lib/utils.ts`,
 *    the shadcn wrappers), a dependency install adds more, and a `shell`
 *    command can write anything. Those were invisible — so the model could be
 *    told a file does not exist while it sits on disk, which is the same class
 *    of lie as bite 21's `@/` alias.
 *
 * So this reads the disk, every time. The in-memory set is used ONLY when
 * there is no sandbox at all (an analysis task on a stored project), and the
 * result says which of the two it is — because "no files matched" and "I could
 * not look" are opposite findings and a model that cannot tell them apart
 * guesses (bite 25).
 *
 * Results are newest-first by modification time. That ordering is doing real
 * work on an edit: the files this build just touched sort to the top, so
 * `glob("src/**\/*.tsx")` opens with the ones most likely to be the subject of
 * the next question.
 */

/** Directories whose contents are never the project's own source. */
const PRUNE = [
  "node_modules", ".git", ".next", "dist", "build", "out",
  ".turbo", "coverage", ".vercel", ".cache", "__pycache__", ".venv",
  // Lampcode's own records in the user's folder: the undo journal keeps COPIES
  // of the user's files there, and a search that returned them handed the model
  // stale twins of real code beside the real thing (found 2026-12-22).
  ".lampcode",
];

const MAX_RESULTS = 200;

/** A `find` that prunes build output and prints "<mtime> <path>" per file. */
function findCommand(): string {
  const prune = PRUNE.map((d) => `-name ${d}`).join(" -o ");
  return `find . \\( ${prune} \\) -prune -o -type f -printf '%T@ %p\\n' 2>/dev/null`;
}

/** The same walk without GNU `find`'s -printf, for a build image that lacks it. */
function findCommandPortable(): string {
  const prune = PRUNE.map((d) => `-name ${d}`).join(" -o ");
  return `find . \\( ${prune} \\) -prune -o -type f -print 2>/dev/null`;
}

interface Found {
  path: string;
  mtime: number;
}

function parseFindOutput(stdout: string, withMtime: boolean): Found[] {
  const out: Found[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (withMtime) {
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      const mtime = Number(line.slice(0, space));
      const path = normalizePath(line.slice(space + 1));
      if (!path || !Number.isFinite(mtime)) continue;
      out.push({ path, mtime });
    } else {
      const path = normalizePath(line);
      if (path) out.push({ path, mtime: 0 });
    }
  }
  return out;
}

/**
 * Which tree a filesystem search should actually walk.
 *
 * `runShellCommand` prefixes `cd ${PROJECT_DIR}`, so without this both of these
 * tools search the project the build is WRITING. That is right on an ordinary
 * build and wrong after `ingest_repo`: there the user's question is about the
 * clone at `REPO_DIR`, every other read tool answers about it (they all go
 * through `analysisFiles(ctx)`, which layers the repository over the project),
 * and `ingest_repo`'s own result text promises that `glob` and `grep` do too.
 *
 * Found 2026-12-09 by `repo-mode.test.ts`, which exists for exactly this: it
 * asserts the read/write boundary tool by tool, and it is the reason the gap was
 * caught the same hour the tools were written rather than by a user asking why a
 * grep of their repository found nothing.
 *
 * A second `cd` inside the command wins over the prefix, so this needs no change
 * to `runShellCommand` — and deliberately does not get one. That prefix is what
 * keeps a model-authored `shell` command inside the project directory, and
 * loosening it to pass a root through would widen the one boundary
 * `shell-policy` depends on.
 */
function searchRoot(ctx: ToolExecutionContext): { cd: string; label: string } {
  return inRepoMode(ctx)
    ? { cd: `cd ${REPO_DIR} && `, label: "the ingested repository" }
    : { cd: "", label: ctx.projectId && isUserWorkspace(ctx.projectId) ? "your project folder" : "the sandbox filesystem" };
}

export const globHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => {
  const pattern = typeof args["pattern"] === "string" ? args["pattern"].trim() : "";
  if (!pattern) {
    return 'Error: `pattern` is required — for example "src/**/*.tsx" or "**/route.ts".';
  }

  const scope = typeof args["path"] === "string" ? normalizePath(args["path"].trim()) : "";
  // A bare "*.ts" reads to a person as "TypeScript files anywhere", and a
  // matcher that takes it literally answers "none" on every nested project.
  // Anchoring it is what the person meant; a pattern that already names a
  // directory is left exactly as written.
  const anchored = pattern.includes("/") ? pattern : `**/${pattern}`;
  const full = scope ? `${scope.replace(/\/$/, "")}/${anchored.replace(/^\*\*\//, "")}` : anchored;
  let matcher: RegExp;
  try {
    matcher = globMatcher(full);
  } catch {
    return `Error: "${pattern}" is not a usable pattern.`;
  }

  const projectId = ctx.projectId;
  let candidates: Found[] | null = null;
  let source = "";

  if (projectId) {
    const root = searchRoot(ctx);
    let r = await runShellCommand(projectId, root.cd + findCommand(), 30_000);
    let withMtime = true;
    // -printf is GNU; an image without it exits non-zero and prints nothing.
    if (!r.ran || (r.exitCode !== 0 && r.stdout.trim() === "")) {
      r = await runShellCommand(projectId, root.cd + findCommandPortable(), 30_000);
      withMtime = false;
    }
    if (r.ran) {
      candidates = parseFindOutput(r.stdout, withMtime);
      source = root.label;
    }
  }

  if (candidates === null) {
    // No live sandbox. Say so rather than reporting an empty project: the two
    // read identically to a model and lead to opposite next moves.
    const known = Object.keys(analysisFiles(ctx));
    if (known.length === 0) {
      return (
        "No sandbox is attached and this build holds no files in memory, so nothing could be " +
        "searched. This is not the same as the project being empty — nothing was looked at."
      );
    }
    candidates = known.map((p) => ({ path: normalizePath(p), mtime: 0 }));
    source = ctx.projectFilesAreSavedCopy && !inRepoMode(ctx)
      ? "the project's saved copy (no sandbox is running; this is the project as saved after its last change)"
      : "this build's own file set (no live sandbox — files written outside this build are not listed)";
  }

  const hits = candidates
    .filter((f) => matcher.test(f.path))
    .sort((a, b) => (b.mtime - a.mtime) || a.path.localeCompare(b.path));

  if (hits.length === 0) {
    return (
      `No file matches "${pattern}"${scope ? ` under ${scope}` : ""}. ` +
      `Searched ${candidates.length} file(s) in ${source}.`
    );
  }

  const shown = hits.slice(0, MAX_RESULTS);
  const more = hits.length > shown.length
    ? `\n… and ${hits.length - shown.length} more. Narrow the pattern to see them.`
    : "";
  return (
    `${hits.length} file(s) matching "${pattern}", newest first, from ${source}:\n` +
    shown.map((f) => f.path).join("\n") + more
  );
};
