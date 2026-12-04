import type { ToolDefinition } from "./../model-gateway.js";
import type { ToolExecutionContext } from "../tools.js";
import type { WriteMcpMeta } from "../mcp-tool-classifier.js";
import type { Tier } from "../../mcp/tiers.js";
import { truncate } from "./rest-queries.js";

/**
 * Write tools for GitHub over the stored PAT — the counterpart of the
 * read-only lookups in github-query.ts. These are never registered in the
 * static handler registry: the ONLY path to them runs through the shared write
 * approval gate (build:write_action_approval_required) in executeTool, so a
 * user always sees and approves what will happen before it happens.
 *
 * This mirrors what the hosted GitHub MCP write proxies offer when that
 * integration is connected; with only a PAT stored, these keep issues, PRs,
 * branches, commits and merges working. Reversible creates are "approval";
 * merging a pull request changes the default history and is "strong-approval".
 * Deletion (issues, branches, repos) is deliberately NOT offered here.
 *
 * `commit_files` is what makes the rest of this useful. Without it the chain
 * ended one step short: the agent could ingest a repository, find the bug and
 * write the fix, then create an EMPTY branch and open an EMPTY pull request on
 * it, because nothing could put the changed files on GitHub. The fix stayed in
 * the sandbox. It commits through the Git Data API — blobs, then ONE tree and
 * ONE commit — rather than the contents API, which writes a separate commit
 * per file and can leave a multi-file fix half applied in someone's repo.
 */

const API = "https://api.github.com";

async function ghSend(
  url: string,
  method: "POST" | "PATCH" | "PUT",
  headers: Record<string, string>,
  payload?: unknown,
): Promise<{ status: number; body: unknown }> {
  try {
    const res = await fetch(url, {
      method,
      headers: { ...headers, "Content-Type": "application/json", Accept: "application/vnd.github+json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const text = await res.text();
    let body: unknown = text;
    try { body = JSON.parse(text) as unknown; } catch { /* keep raw text */ }
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

function str(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === "string" ? (args[key] as string).trim() : "";
}

function num(args: Record<string, unknown>, key: string): number {
  return Number(args[key] ?? 0);
}

function repoOf(args: Record<string, unknown>): string {
  const repo = str(args, "repo");
  return repo.includes("/") ? repo : "";
}

function headersFor(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "User-Agent": "Lampcode-Agent/1.0",
  };
}

/** Caps on a single commit. A model that has misread its task should fail
 *  here, not push five hundred files into someone's repository. */
const MAX_COMMIT_FILES = 50;
const MAX_COMMIT_BYTES = 1_000_000;

type CommitFile = { path: string; content: string };

/** Paths GitHub would accept and a reviewer would not. A leading slash or a
 *  `..` segment writes somewhere other than where the caller thinks. */
function badPath(path: string): string {
  if (path === "") return "a `files` entry has an empty `path`";
  if (path.startsWith("/")) return `\`${path}\` starts with a slash — paths are relative to the repository root`;
  if (path.includes("\\")) return `\`${path}\` uses backslashes — GitHub paths use forward slashes`;
  if (path.split("/").some((seg) => seg === "." || seg === "..")) return `\`${path}\` contains a "." or ".." segment`;
  return "";
}

/** Reads and VALIDATES the files argument. Exported for its own cases: every
 *  rejection here is one that would otherwise reach a real repository. */
export function readCommitFiles(args: Record<string, unknown>): { files: CommitFile[]; error: string } {
  const raw = args["files"];
  if (!Array.isArray(raw)) {
    return { files: [], error: "Error: `files` must be an array of { path, content } objects." };
  }
  const files: CommitFile[] = [];
  let bytes = 0;
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) {
      return { files: [], error: "Error: every `files` entry must be an object with `path` and `content`." };
    }
    const rec = entry as Record<string, unknown>;
    const path = typeof rec["path"] === "string" ? rec["path"].trim() : "";
    if (typeof rec["content"] !== "string") {
      return { files: [], error: `Error: \`content\` for \`${path || "(no path)"}\` must be a string.` };
    }
    const content = rec["content"];
    const why = badPath(path);
    if (why) return { files: [], error: `Error: ${why}.` };
    if (files.some((f) => f.path === path)) {
      return { files: [], error: `Error: \`${path}\` appears twice in \`files\` — one commit cannot set the same path twice.` };
    }
    bytes += Buffer.byteLength(content, "utf8");
    files.push({ path, content });
  }
  if (files.length === 0) {
    return { files: [], error: "Error: `files` is empty — there is nothing to commit." };
  }
  if (files.length > MAX_COMMIT_FILES) {
    return { files: [], error: `Error: ${files.length} files in one commit is over the limit of ${MAX_COMMIT_FILES}. Split the change, or ask the user to make it themselves.` };
  }
  if (bytes > MAX_COMMIT_BYTES) {
    return { files: [], error: `Error: ${bytes} bytes in one commit is over the limit of ${MAX_COMMIT_BYTES}. Commit fewer files at a time.` };
  }
  return { files, error: "" };
}

export const githubWriteHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<string> => {
  const token = ctx.gitHubToken;
  if (!token) return "GitHub is not connected. Please tell the user to connect GitHub in the Integrations store first.";
  const headers = headersFor(token);

  const action = str(args, "action") || "create_issue";
  const target = repoOf(args);
  if (!target) return "Error: a `repo` name in 'owner/repo' form is required.";
  const enc = encodeURIComponent;

  if (action === "create_issue") {
    const title = str(args, "title");
    if (!title) return "Error: a `title` is required to create an issue.";
    const labels = Array.isArray(args["labels"]) ? (args["labels"] as unknown[]).filter((l): l is string => typeof l === "string") : [];
    const { status, body } = await ghSend(`${API}/repos/${enc(target)}/issues`, "POST", headers, {
      title,
      ...(str(args, "body") ? { body: str(args, "body") } : {}),
      ...(labels.length > 0 ? { labels } : {}),
    });
    if (status !== 201) return `GitHub API error (${status}): ${truncate(body)}`;
    const issue = body as Record<string, unknown>;
    return `Created issue #${issue["number"]} **${title}** on ${target}: ${issue["html_url"]}`;
  }

  if (action === "comment_on_issue") {
    const number = num(args, "issue_number");
    const comment = str(args, "comment");
    if (!number) return "Error: an `issue_number` is required to comment.";
    if (!comment) return "Error: a `comment` is required to comment.";
    const { status, body } = await ghSend(`${API}/repos/${enc(target)}/issues/${number}/comments`, "POST", headers, { body: comment });
    if (status !== 201) return `GitHub API error (${status}): ${truncate(body)}`;
    const created = body as Record<string, unknown>;
    return `Commented on issue #${number} on ${target}: ${created["html_url"]}`;
  }

  if (action === "close_issue") {
    const number = num(args, "issue_number");
    if (!number) return "Error: an `issue_number` is required to close an issue.";
    if (str(args, "comment")) {
      const comment = await ghSend(`${API}/repos/${enc(target)}/issues/${number}/comments`, "POST", headers, { body: str(args, "comment") });
      if (comment.status !== 201) return `GitHub API error (${comment.status}): ${truncate(comment.body)}`;
    }
    const { status, body } = await ghSend(`${API}/repos/${enc(target)}/issues/${number}`, "PATCH", headers, { state: "closed" });
    if (status !== 200) return `GitHub API error (${status}): ${truncate(body)}`;
    const issue = body as Record<string, unknown>;
    return `Closed issue #${issue["number"]} on ${target} (state: ${issue["state"]}).`;
  }

  if (action === "create_branch") {
    const branch = str(args, "branch");
    if (!branch) return "Error: a `branch` name is required to create a branch.";
    const from = str(args, "from_branch");

    // Resolve the source ref: a named branch when given, otherwise the
    // repository's default branch (two reads — nothing here writes yet).
    let sha = "";
    if (from) {
      const refRes = await fetch(`${API}/repos/${enc(target)}/git/ref/heads/${enc(from)}`, {
        headers: { ...headersFor(token), Accept: "application/vnd.github+json" },
      });
      if (!refRes.ok) return `Could not resolve source branch \`${from}\` on ${target}: GitHub API error (${refRes.status}).`;
      const refBody = (await refRes.json()) as Record<string, unknown>;
      sha = String((refBody["object"] as Record<string, unknown> | undefined)?.["sha"] ?? "");
    } else {
      const repoRes = await fetch(`${API}/repos/${enc(target)}`, {
        headers: { ...headersFor(token), Accept: "application/vnd.github+json" },
      });
      if (!repoRes.ok) return `Could not read ${target}: GitHub API error (${repoRes.status}).`;
      const repo = (await repoRes.json()) as Record<string, unknown>;
      const defaultBranch = String(repo["default_branch"] ?? "");
      const refRes = await fetch(`${API}/repos/${enc(target)}/git/ref/heads/${enc(defaultBranch)}`, {
        headers: { ...headersFor(token), Accept: "application/vnd.github+json" },
      });
      if (!refRes.ok) return `Could not resolve the default branch on ${target}: GitHub API error (${refRes.status}).`;
      const refBody = (await refRes.json()) as Record<string, unknown>;
      sha = String((refBody["object"] as Record<string, unknown> | undefined)?.["sha"] ?? "");
    }
    if (!sha) return "Could not resolve a source commit SHA for the new branch.";

    const created = await ghSend(`${API}/repos/${enc(target)}/git/refs`, "POST", headers, { ref: `refs/heads/${branch}`, sha });
    if (created.status !== 201) return `GitHub API error (${created.status}): ${truncate(created.body)}`;
    return `Created branch \`${branch}\` on ${target} from \`${from || "the default branch"}\` (${sha.slice(0, 7)}).`;
  }

  if (action === "commit_files") {
    const branch = str(args, "branch");
    const message = str(args, "message");
    if (!branch) {
      return "Error: a `branch` is required. Create one with action 'create_branch' first — this never commits to the default branch.";
    }
    if (!message) return "Error: a `message` is required for the commit.";
    const { files, error } = readCommitFiles(args);
    if (error) return error;

    // The default branch is refused outright. A wrong commit on main is the
    // expensive mistake here, and the two calls that make it unnecessary
    // already exist: create_branch, then create_pull_request. A user who
    // genuinely wants a commit straight on main can make it themselves.
    const repoRes = await fetch(`${API}/repos/${enc(target)}`, {
      headers: { ...headers, Accept: "application/vnd.github+json" },
    });
    if (!repoRes.ok) return `Could not read ${target}: GitHub API error (${repoRes.status}).`;
    const defaultBranch = String(((await repoRes.json()) as Record<string, unknown>)["default_branch"] ?? "");
    if (branch === defaultBranch) {
      return (
        `Refused: \`${branch}\` is the default branch of ${target}. Create a branch with action ` +
        `'create_branch', commit the fix there, then open a pull request with 'create_pull_request'. ` +
        `If the user wants this straight on \`${branch}\`, they should do it themselves.`
      );
    }

    // Base commit, then its tree. A missing ref is the common mistake — the
    // branch was never created — so it gets its own sentence rather than a
    // bare 404 the model has to interpret.
    const refRes = await fetch(`${API}/repos/${enc(target)}/git/ref/heads/${enc(branch)}`, {
      headers: { ...headers, Accept: "application/vnd.github+json" },
    });
    if (refRes.status === 404) {
      return `Branch \`${branch}\` does not exist on ${target}. Create it first with action 'create_branch'.`;
    }
    if (!refRes.ok) return `Could not resolve branch \`${branch}\` on ${target}: GitHub API error (${refRes.status}).`;
    const refObj = (await refRes.json()) as Record<string, unknown>;
    const baseSha = String((refObj["object"] as Record<string, unknown> | undefined)?.["sha"] ?? "");
    if (!baseSha) return `Could not read the head commit of \`${branch}\` on ${target}.`;

    const baseCommitRes = await fetch(`${API}/repos/${enc(target)}/git/commits/${baseSha}`, {
      headers: { ...headers, Accept: "application/vnd.github+json" },
    });
    if (!baseCommitRes.ok) {
      return `Could not read commit ${baseSha.slice(0, 7)} on ${target}: GitHub API error (${baseCommitRes.status}).`;
    }
    const baseCommit = (await baseCommitRes.json()) as Record<string, unknown>;
    const baseTree = String((baseCommit["tree"] as Record<string, unknown> | undefined)?.["sha"] ?? "");
    if (!baseTree) return `Could not read the tree of commit ${baseSha.slice(0, 7)} on ${target}.`;

    // Preserve the executable bit. Writing every blob as 100644 silently
    // de-executes a committed script, and that is a bug nobody looks for in a
    // diff that shows no content change. One recursive read covers the whole
    // tree; if GitHub truncates it, fall back to the regular mode rather than
    // guess at one.
    const modes = new Map<string, string>();
    const treeRes = await fetch(`${API}/repos/${enc(target)}/git/trees/${baseTree}?recursive=1`, {
      headers: { ...headers, Accept: "application/vnd.github+json" },
    });
    if (treeRes.ok) {
      const treeBody = (await treeRes.json()) as Record<string, unknown>;
      const entries = Array.isArray(treeBody["tree"]) ? (treeBody["tree"] as unknown[]) : [];
      for (const entry of entries) {
        const rec = entry as Record<string, unknown>;
        if (rec["type"] !== "blob") continue;
        const path = String(rec["path"] ?? "");
        const mode = String(rec["mode"] ?? "");
        if (path && mode) modes.set(path, mode);
      }
    }

    // One blob per file, then ONE tree and ONE commit, so the change lands
    // whole or not at all.
    const tree: Array<{ path: string; mode: string; type: "blob"; sha: string }> = [];
    for (const file of files) {
      const blob = await ghSend(`${API}/repos/${enc(target)}/git/blobs`, "POST", headers, {
        content: file.content,
        encoding: "utf-8",
      });
      if (blob.status !== 201) {
        return `GitHub API error creating a blob for \`${file.path}\` (${blob.status}): ${truncate(blob.body)}`;
      }
      const sha = String((blob.body as Record<string, unknown>)["sha"] ?? "");
      if (!sha) return `GitHub returned no SHA for the blob of \`${file.path}\`.`;
      tree.push({
        path: file.path,
        mode: modes.get(file.path) === "100755" ? "100755" : "100644",
        type: "blob",
        sha,
      });
    }

    const newTree = await ghSend(`${API}/repos/${enc(target)}/git/trees`, "POST", headers, {
      base_tree: baseTree,
      tree,
    });
    if (newTree.status !== 201) return `GitHub API error creating the tree (${newTree.status}): ${truncate(newTree.body)}`;
    const treeSha = String((newTree.body as Record<string, unknown>)["sha"] ?? "");
    if (!treeSha) return "GitHub returned no SHA for the new tree.";

    const commit = await ghSend(`${API}/repos/${enc(target)}/git/commits`, "POST", headers, {
      message,
      tree: treeSha,
      parents: [baseSha],
    });
    if (commit.status !== 201) return `GitHub API error creating the commit (${commit.status}): ${truncate(commit.body)}`;
    const commitSha = String((commit.body as Record<string, unknown>)["sha"] ?? "");
    if (!commitSha) return "GitHub returned no SHA for the new commit.";

    // Non-force, on purpose. If the branch moved while this ran, GitHub
    // refuses the update and nobody's commit is lost — the alternative would
    // overwrite someone else's push with no way back.
    const moved = await ghSend(`${API}/repos/${enc(target)}/git/refs/heads/${enc(branch)}`, "PATCH", headers, {
      sha: commitSha,
    });
    if (moved.status === 422) {
      return (
        `The commit was created but \`${branch}\` could NOT be moved to it: GitHub refused a ` +
        `non-fast-forward update, which means the branch changed while this ran. NOTHING was ` +
        `overwritten. Re-read the branch and commit again. (${truncate(moved.body)})`
      );
    }
    if (moved.status !== 200) return `GitHub API error updating \`${branch}\` (${moved.status}): ${truncate(moved.body)}`;

    return (
      `Committed ${files.length} file(s) to \`${branch}\` on ${target} as ${commitSha.slice(0, 7)}: ` +
      `${files.map((f) => f.path).join(", ")}.\n` +
      `This is on that branch ONLY. Nothing is merged and nothing on the default branch changed — ` +
      `open a pull request with action 'create_pull_request' if the user wants it reviewed.`
    );
  }

  if (action === "create_pull_request") {
    const head = str(args, "head");
    const base = str(args, "base");
    const title = str(args, "title");
    if (!head || !base) return "Error: both `head` (source branch) and `base` (target branch) are required.";
    if (!title) return "Error: a `title` is required to open a pull request.";
    const { status, body } = await ghSend(`${API}/repos/${enc(target)}/pulls`, "POST", headers, {
      title,
      head,
      base,
      ...(str(args, "body") ? { body: str(args, "body") } : {}),
      draft: args["draft"] === true,
    });
    if (status !== 201) return `GitHub API error (${status}): ${truncate(body)}`;
    const pr = body as Record<string, unknown>;
    return `Opened pull request #${pr["number"]} **${title}** (\`${head}\` → \`${base}\`) on ${target}: ${pr["html_url"]}`;
  }

  return `Unknown action. Supported github_write actions: create_issue, comment_on_issue, close_issue, create_branch, commit_files, create_pull_request.`;
};

export const githubMergeHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<string> => {
  const token = ctx.gitHubToken;
  if (!token) return "GitHub is not connected. Please tell the user to connect GitHub in the Integrations store first.";
  const target = repoOf(args);
  if (!target) return "Error: a `repo` name in 'owner/repo' form is required.";
  const number = num(args, "pull_number");
  if (!number) return "Error: a `pull_number` is required to merge a pull request.";
  const method = str(args, "merge_method") || "merge";
  if (!["merge", "squash", "rebase"].includes(method)) {
    return "Error: `merge_method` must be one of merge, squash, rebase.";
  }
  const { status, body } = await ghSend(
    `${API}/repos/${encodeURIComponent(target)}/pulls/${number}/merge`,
    "PUT",
    headersFor(token),
    { merge_method: method },
  );
  if (status !== 200) return `GitHub API error (${status}): ${truncate(body)}`;
  const merged = body as Record<string, unknown>;
  return `Merged pull request #${number} on ${target} (${method}). Merge commit: ${merged["sha"] ? String(merged["sha"]).slice(0, 7) : "n/a"}.`;
};

// ── Definitions + approval-gate registry ────────────────────────────────────

const DEFINE = (name: string, description: string, properties: Record<string, unknown>): ToolDefinition => ({
  name,
  description,
  input_schema: { type: "object", properties, required: [] },
});

export const GITHUB_WRITE_DEFS: ToolDefinition[] = [
  DEFINE(
    "github_write",
    "Create or change things in the user's connected GitHub repository. WRITE actions: the user " +
      "is asked to approve first. Actions: create_issue (opens a new issue), comment_on_issue, " +
      "close_issue (optionally with a closing comment), create_branch (from an existing branch), " +
      "commit_files (puts changed files on a branch as ONE commit), create_pull_request (opens a " +
      "PR between two branches). Deleting issues or branches is NOT offered — tell the user to do " +
      "deletions themselves.\n" +
      "To fix a bug in the user's own repository the order is: create_branch, then commit_files " +
      "with the full new content of each file, then create_pull_request. commit_files REFUSES the " +
      "default branch by design, so there is no path here that changes main without a PR. It " +
      "sends whole files, never a diff or a patch, and it cannot delete a file or move one.",
    {
      action: { type: "string", enum: ["create_issue", "comment_on_issue", "close_issue", "create_branch", "commit_files", "create_pull_request"], description: "Which write to perform. Default 'create_issue'." },
      repo: { type: "string", description: "Repository in 'owner/repo' form (use github_query to find it)." },
      title: { type: "string", description: "Title ('create_issue', 'create_pull_request')." },
      body: { type: "string", description: "Body text ('create_issue', 'create_pull_request'), optional." },
      labels: { type: "array", items: { type: "string" }, description: "Label names for 'create_issue', optional." },
      issue_number: { type: "string", description: "Issue number ('comment_on_issue', 'close_issue')." },
      comment: { type: "string", description: "Comment text ('comment_on_issue') or closing comment ('close_issue'), optional." },
      branch: { type: "string", description: "Branch name — the new branch for 'create_branch', or the branch to commit on for 'commit_files'." },
      message: { type: "string", description: "Commit message ('commit_files')." },
      files: {
        type: "array",
        description:
          "Files to commit ('commit_files'), each { path, content }. `path` is relative to the " +
          "repository root; `content` is the COMPLETE new text of the file, not a diff. At most 50 " +
          "files and 1 MB per commit.",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path from the repository root, e.g. \"src/lib/api.ts\"." },
            content: { type: "string", description: "The complete new content of the file." },
          },
          required: ["path", "content"],
        },
      },
      from_branch: { type: "string", description: "Source branch for 'create_branch'; defaults to the repository default branch." },
      head: { type: "string", description: "Source branch ('create_pull_request')." },
      base: { type: "string", description: "Target branch ('create_pull_request')." },
      draft: { type: "string", description: "Set to 'true' to open the pull request as a draft." },
    },
  ),
  DEFINE(
    "github_merge",
    "Merge a pull request in the user's connected GitHub repository. This is a POSSIBLY " +
      "IRREVERSIBLE write: it changes the repository's history and the user is asked to explicitly " +
      "approve it. Say what will be merged and into which branch before you call it.",
    {
      repo: { type: "string", description: "Repository in 'owner/repo' form." },
      pull_number: { type: "string", description: "Pull request number (use github_query to find it)." },
      merge_method: { type: "string", enum: ["merge", "squash", "rebase"], description: "Defaults to 'merge'." },
    },
  ),
];

export function buildGithubWriteRegistry(gitHubToken?: string): Map<string, WriteMcpMeta> {
  const registry = new Map<string, WriteMcpMeta>();
  if (!gitHubToken) return registry; // fail closed: no token → no write tools offered
  const tierFor = (name: string): Tier => (name === "github_merge" ? "strong-approval" : "approval");
  const handlers: Record<string, (args: Record<string, unknown>, ctx: ToolExecutionContext) => Promise<string>> = {
    github_write: githubWriteHandler,
    github_merge: githubMergeHandler,
  };
  for (const def of GITHUB_WRITE_DEFS) {
    const handler = handlers[def.name];
    if (!handler) continue;
    registry.set(def.name, {
      serverSlug: "github",
      serverUrl: "",
      authToken: null,
      mcpToolName: def.name,
      tier: tierFor(def.name),
      capability: null,
      localExecute: handler,
    });
  }
  return registry;
}
