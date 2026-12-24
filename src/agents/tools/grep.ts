import { runShellCommand, isUserWorkspace } from "../../preview/e2b-service.js";
import { redactShellOutput } from "../../verify/shell-policy.js";
import { normalizePath } from "../../verify/search.js";
import { analysisFiles, inRepoMode } from "../analysis-files.js";
import { REPO_DIR } from "../../ingest/clone.js";
import { formatSearchHits, searchFiles } from "../../verify/search.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * Search file CONTENTS across the project, against the sandbox's real files.
 *
 * This replaces `search_code`, which searched `analysisFiles(ctx)` — the
 * in-memory set of files THIS BUILD wrote. Everything the template baked, every
 * file a dependency install added and everything a `shell` command produced was
 * invisible to it. On a follow-up edit, where most of the project predates this
 * build, that is most of the codebase: the model asked "where is this defined"
 * and was told "nowhere" about code that was plainly on disk.
 *
 * Three deliberate differences from the tool it replaces.
 *
 *  - **It runs `grep` in the sandbox.** Same files the dev server is serving,
 *    including the edit made one tool call ago.
 *  - **It has output modes.** `files_with_matches` (the default) answers "which
 *    files" in a handful of lines; `content` answers "show me" and costs what
 *    that costs. A search tool with only one mode makes every question pay the
 *    expensive answer's price, which is how a round's context goes on a search.
 *  - **Everything that comes back is redacted** through the same function the
 *    `shell` tool uses. A grep for `SUPABASE` across a project whose `.env` is
 *    live would otherwise put real keys in the transcript, and `.env` itself is
 *    excluded from the walk on top of that.
 *
 * Without a live sandbox it falls back to the in-memory set and SAYS it did, so
 * "nothing matched" is never confused with "I searched a smaller project than
 * you think" (bite 25).
 */

const PRUNE = [
  "node_modules", ".git", ".next", "dist", "build", "out",
  ".turbo", "coverage", ".vercel", ".cache", "__pycache__", ".venv",
  // Lampcode's own records in the user's folder: the undo journal keeps COPIES
  // of the user's files there, and a search that returned them handed the model
  // stale twins of real code beside the real thing (found 2026-12-22).
  ".lampcode",
];

const MAX_OUTPUT_LINES = 120;

/** Wrap a value so the shell treats it as one literal argument. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

type OutputMode = "content" | "files_with_matches" | "count";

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

export const grepHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => {
  const pattern = typeof args["pattern"] === "string" ? args["pattern"] : "";
  if (!pattern.trim()) {
    return "Error: `pattern` is required — the text or regular expression to find.";
  }

  const mode: OutputMode =
    args["output_mode"] === "content" || args["output_mode"] === "count"
      ? args["output_mode"]
      : "files_with_matches";
  const caseInsensitive = args["case_insensitive"] === true;
  const glob = typeof args["glob"] === "string" ? args["glob"].trim() : "";
  const scope = typeof args["path"] === "string" ? normalizePath(args["path"].trim()) : "";
  const contextLines =
    typeof args["context"] === "number" && Number.isFinite(args["context"])
      ? Math.max(0, Math.min(5, Math.floor(args["context"] as number)))
      : 0;

  const projectId = ctx.projectId;

  if (projectId) {
    const flags: string[] = ["-r", "-E", "--binary-files=without-match"];
    if (caseInsensitive) flags.push("-i");
    if (mode === "content") {
      flags.push("-n");
      if (contextLines > 0) flags.push(`-C ${contextLines}`);
    } else if (mode === "files_with_matches") {
      flags.push("-l");
    } else {
      flags.push("-c");
    }
    for (const dir of PRUNE) flags.push(`--exclude-dir=${shQuote(dir)}`);
    // The sandbox's .env holds live database keys. shell-policy refuses a grep
    // that names it; this tool reaches the same files, so it refuses it here.
    flags.push("--exclude=.env", "--exclude=.env.*", "--exclude=*.pem", "--exclude=*.key");
    if (glob) flags.push(`--include=${shQuote(glob.replace(/^\*\*\//, ""))}`);

    const target = scope ? shQuote(`./${scope.replace(/^\.\//, "").replace(/\/$/, "")}`) : ".";
    const root = searchRoot(ctx);
    const command =
      root.cd +
      `grep ${flags.join(" ")} -e ${shQuote(pattern)} ${target} 2>/dev/null | head -n ${MAX_OUTPUT_LINES + 1}`;

    const r = await runShellCommand(projectId, command, 30_000);
    if (r.ran) {
      // grep exits 1 for "no match", which is an ANSWER, not a failure.
      const raw = r.stdout.trim();
      if (raw === "") {
        return (
          `No match for /${pattern}/${caseInsensitive ? "i" : ""} in ${root.label}` +
          `${scope ? ` under ${scope}` : ""}${glob ? ` (files matching ${glob})` : ""}. ` +
          `Build output, dependencies and .env were not searched.`
        );
      }
      const { text } = redactShellOutput(raw, r.secrets);
      const lines = text.split("\n");
      const truncated = lines.length > MAX_OUTPUT_LINES;
      const body = (truncated ? lines.slice(0, MAX_OUTPUT_LINES) : lines).join("\n");
      const head =
        mode === "files_with_matches"
          ? `Files containing /${pattern}/:`
          : mode === "count"
            ? `Match counts for /${pattern}/ per file:`
            : `Matches for /${pattern}/:`;
      return (
        `${head}\n${body}` +
        (truncated
          ? `\n… output stopped at ${MAX_OUTPUT_LINES} lines. Narrow it with \`glob\`, \`path\`, or a tighter pattern.`
          : "")
      );
    }
  }

  // No live sandbox: the in-memory set is all there is, and the answer says so.
  const files = analysisFiles(ctx);
  if (Object.keys(files).length === 0) {
    return (
      "No sandbox is attached and this build holds no files in memory, so nothing was searched. " +
      "This is not the same as finding no matches."
    );
  }
  const hits = searchFiles(files, {
    query: pattern,
    isRegex: true,
    ...(glob ? { pathGlob: glob } : {}),
  });
  return (
    (ctx.projectFilesAreSavedCopy && !inRepoMode(ctx)
      ? `No sandbox is running — searched the project's saved copy (${Object.keys(files).length} file(s), as saved after its last change).\n`
      : `No live sandbox — searched only the ${Object.keys(files).length} file(s) this build holds in ` +
        `memory, so anything written by the template or a shell command is not covered.\n`) +
    formatSearchHits(hits)
  );
};
