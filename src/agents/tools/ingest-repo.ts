import { ingestRepo, loadIngestedRepo } from "../../preview/e2b-service.js";
import { parseRepoReference } from "../../ingest/source.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * Put a user's EXISTING repository in front of the analysers.
 *
 * Until this existed, every analyser read files this build had generated
 * itself, and a repository could only be reached one file per GitHub API call
 * through a 20,000 character cap — which runs out of turns at about forty files
 * against AGENTIC_MAX_TURNS. So "look at my project" and "review this PR" were
 * questions the harness could not answer however good its AST layer got.
 *
 * The repository lands on the sandbox's DISK, so `shell` can grep it, type-check
 * it and run its tests, and the files worth holding are read back into memory so
 * `code_intel`, `impact_analysis`, `find_dead_code`, `find_wiring_gaps`,
 * `search_code` and `review_code` all work on the user's code instead of the
 * generated app. Writes are deliberately NOT redirected — see `analysisFiles`.
 *
 * PUBLIC IS TRIED FIRST, on purpose. A public clone runs inside the sandbox:
 * no credential exists, and the bytes never pass through this process or its
 * 1 GB memory limit. Only when git says the repository is missing or needs
 * authentication is the connected token used, and then the server downloads the
 * archive so the token never reaches a shell the model can use.
 */
export const ingestRepoHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => {
  const projectId = ctx.projectId;
  if (!projectId) return "Error: no project sandbox is attached to this turn.";

  const asked = typeof args["repo"] === "string" ? args["repo"].trim() : "";
  const log = (line: string): void => ctx.onLog?.(line);

  // An UPLOADED archive arrives through an HTTP route, which has no agent turn
  // to put files into, and a resumed sandbox still holds an earlier checkout.
  // So "load what is already on disk" is a separate question from "go and get
  // it", and the model reaches it by naming no repository.
  if (asked === "" || /^upload(ed)?$/i.test(asked)) {
    const loaded = await loadIngestedRepo(projectId);
    if (!loaded.ok) {
      return (
        `Nothing is loaded: ${loaded.reason ?? "no reason was reported"}. ` +
        `Name a repository as owner/repo to fetch one, or ask the user to upload an archive first.`
      );
    }
    ctx.repoFiles = loaded.files;
    ctx.repoLabel = "the uploaded project";
    const kb = Math.round(Object.values(loaded.files).reduce((n, t) => n + t.length, 0) / 1024);
    return [
      `Loaded the project already in this sandbox: ${Object.keys(loaded.files).length} file(s), ${kb} KB.`,
      ...(loaded.plan?.summary ? [loaded.plan.summary] : []),
      "code_intel, impact_analysis, find_dead_code, find_wiring_gaps, search_code, review_code, " +
      "read_file and list_files now answer about it, and shell can reach the whole tree at /home/user/repo.",
    ].join("\n");
  }

  const parsed = parseRepoReference(asked);
  if (!parsed.ok) return `Cannot read that repository: ${parsed.reason}`;
  const repo = parsed.repo;
  const label = `${repo.owner}/${repo.repo}${repo.ref ? `@${repo.ref}` : ""}`;

  let { outcome, files } = await ingestRepo(projectId, repo, undefined, log);

  // A private repository fails the public clone with one of two shapes, and
  // source.ts already words that reason to say so. Retry authenticated rather
  // than handing the model a dead end it cannot act on.
  const needsAuth =
    !outcome.ok &&
    /connect GitHub|authentication|not found|could not be cloned/i.test(outcome.reason ?? "");
  if (needsAuth && ctx.gitHubToken) {
    log(`${label} is not public — retrying with the connected GitHub account.`);
    ({ outcome, files } = await ingestRepo(projectId, repo, ctx.gitHubToken, log));
  }

  if (!outcome.ok) {
    const hint =
      needsAuth && !ctx.gitHubToken
        ? " If it is private, connect GitHub in the integrations settings and ask again."
        : "";
    return `Could not ingest ${label}: ${outcome.reason ?? "no reason was reported"}.${hint}`;
  }

  // The fetch succeeded but the read came back empty, which is not success:
  // analysing a repository that is not actually held would answer from the
  // generated app instead and look like a result.
  if (Object.keys(files).length === 0) {
    return (
      `${label} was fetched into the sandbox but none of its files could be read back, so ` +
      `nothing is loaded for analysis. \`shell\` can still reach it on disk at /home/user/repo.`
    );
  }

  ctx.repoFiles = files;
  ctx.repoLabel = label;

  const held = Object.keys(files).length;
  const kb = Math.round(Object.values(files).reduce((n, text) => n + text.length, 0) / 1024);
  const lines = [
    `Ingested ${label}${outcome.commit ? ` at ${outcome.commit.slice(0, 8)}` : ""}.`,
    `${held} file(s), ${kb} KB are loaded for analysis.`,
  ];
  if (outcome.plan?.summary) lines.push(outcome.plan.summary);
  lines.push(
    "code_intel, impact_analysis, find_dead_code, find_wiring_gaps, search_code, review_code, " +
    "read_file and list_files now answer about THIS repository. The whole checkout is also on " +
    "disk at /home/user/repo, so shell can grep it, type-check it and run its tests — one grep " +
    "across the tree costs one call, where reading files one at a time does not finish.",
  );
  if (outcome.plan?.truncated) {
    lines.push(
      "Because it was truncated, a symbol with no references may simply be defined in a file " +
      "that was not held. Say that rather than reporting it as unused.",
    );
  }
  return lines.join("\n");
};
