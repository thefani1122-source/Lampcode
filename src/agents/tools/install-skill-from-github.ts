import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/client.js";
import { userSkills } from "../../db/schema.js";
import {
  parseUserSkillPackage,
  USER_SKILL_MAX_BYTES,
  USER_SKILL_MAX_REFERENCE_FILES,
  USER_SKILL_MAX_REFERENCE_FILE_BYTES,
  USER_SKILL_MAX_REFERENCE_TOTAL_BYTES,
} from "../user-skills.js";
import {
  findGitHubSkillPaths,
  parseGitHubSkillSourceUrl,
  skillFoldersIn,
  skillScopesToTry,
} from "../github-skill-source.js";
import type { ToolHandler } from "./registry.js";
import { skillLibrary } from "../skill-library.js";
import { localInstallSkill } from "./library-local.js";
import { formatInstalledSkill } from "./library-format.js";
import type { ToolExecutionContext } from "../tools.js";
import { resolveGitHubCommitSha } from "./github-commit-ref.js";

const GITHUB_API = "https://api.github.com";
const MAX_TREE_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FILE_RESPONSE_BYTES = 128 * 1024;
const MAX_ERROR_RESPONSE_BYTES = 16 * 1024;
const MAX_REFERENCE_CONCURRENCY = 4;

interface GitTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size?: number;
}

interface GitHubFilePayload {
  type?: string;
  encoding?: string;
  content?: string;
  size?: number;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error("GitHub returned a response larger than LampCode's import limit.");
  }

  const body = response.body;
  if (!body) return "";

  const buffer = new Uint8Array(maxBytes);
  const reader = body.getReader();
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (totalBytes + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("GitHub returned a response larger than LampCode's import limit.");
      }
      buffer.set(value, totalBytes);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, totalBytes));
}

async function githubJson(
  path: string,
  token: string | undefined,
  maxBytes = MAX_ERROR_RESPONSE_BYTES,
): Promise<Record<string, unknown>> {
  // All callers construct paths from validated owner/repo/ref/path values.
  // The host is fixed and redirects are disabled to prevent URL-based SSRF.
  const response = await fetch(GITHUB_API + path, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "LampCode-Skill-Importer/1.0",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
  });

  const text = await readBoundedText(response, response.ok ? maxBytes : MAX_ERROR_RESPONSE_BYTES);
  if (!response.ok) {
    if (response.status === 404) {
      throw new Error(
        "GitHub could not find this repository or the connected account cannot access it. " +
        "Public repositories work without a GitHub connection; private repositories require GitHub to be connected.",
      );
    }
    if (response.status === 403) {
      throw new Error("GitHub denied this request (403). Check repository permissions or the GitHub API rate limit.");
    }
    throw new Error("GitHub API returned HTTP " + response.status + ".");
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Unexpected GitHub API response.");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && error.message === "Unexpected GitHub API response.") throw error;
    throw new Error("GitHub returned an invalid JSON response.");
  }
}

async function readGitHubTextFile(
  owner: string,
  repo: string,
  commitSha: string,
  entry: GitTreeEntry,
  token: string | undefined,
  maxBytes: number,
): Promise<string> {
  if (entry.type !== "blob" || entry.mode !== "100644") {
    throw new Error("Only ordinary non-executable text files can be imported.");
  }
  if (typeof entry.size !== "number" || entry.size < 0 || entry.size > maxBytes) {
    throw new Error("File " + entry.path + " exceeds the supported size limit.");
  }

  const encodedPath = entry.path.split("/").map(encodeURIComponent).join("/");
  const endpoint =
    "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) +
    "/contents/" + encodedPath + "?ref=" + encodeURIComponent(commitSha);
  const payload = await githubJson(endpoint, token, MAX_FILE_RESPONSE_BYTES) as GitHubFilePayload;

  if (payload.type !== "file" || payload.encoding !== "base64" || typeof payload.content !== "string") {
    throw new Error("GitHub did not return a plain file for " + entry.path + ".");
  }

  const bytes = Buffer.from(payload.content.replace(/\s+/g, ""), "base64");
  if (bytes.byteLength !== entry.size || bytes.byteLength > maxBytes) {
    throw new Error("File " + entry.path + " did not match its declared size.");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("File " + entry.path + " is not valid UTF-8 text.");
  }
}

function isSupportedReferencePath(path: string): boolean {
  return /^references\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(path) &&
    path.length <= 240;
}


export const installSkillFromGitHubHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<string> => {
  if (!ctx.userId) {
    return "Error: a signed-in user context is required to install a skill into a personal library.";
  }

  const rawUrl = typeof args["url"] === "string" ? args["url"].trim() : "";
  const source = parseGitHubSkillSourceUrl(rawUrl);
  if (!source) {
    return "Error: provide an HTTPS GitHub repository URL, a GitHub tree URL for a skill folder, or a raw GitHub SKILL.md URL. Other hosts and arbitrary URLs are not accepted.";
  }

  // An empty skill_path is absent, and one is also tried relative to the URL's
  // own folder: see skillScopesToTry for the real-model refusals behind this.
  const scopes = skillScopesToTry(source.skillPath, args["skill_path"]);
  if (scopes === null) {
    return "Error: skill_path must be a safe repository-relative folder path containing a SKILL.md file.";
  }

  try {
    const token = ctx.gitHubToken;
    const repoEndpoint = "/repos/" + encodeURIComponent(source.owner) + "/" + encodeURIComponent(source.repo);
    const repository = await githubJson(repoEndpoint, token);
    const requestedRef = source.ref || String(repository["default_branch"] ?? "");
    if (!requestedRef) return "Error: GitHub did not report a default branch for this repository.";

    // The sha media type: the JSON form of this endpoint carries every patch
    // in the commit and overflowed the reader's limit (see github-commit-ref.ts).
    const commitSha = await resolveGitHubCommitSha(repoEndpoint, requestedRef, token);

    const treePayload = await githubJson(
      repoEndpoint + "/git/trees/" + commitSha + "?recursive=1",
      token,
      MAX_TREE_RESPONSE_BYTES,
    );
    if (treePayload["truncated"] === true) {
      return "Error: this repository's file tree is too large to inspect safely. Provide a direct GitHub tree URL for the skill's subdirectory.";
    }
    const rawTree = treePayload["tree"];
    if (!Array.isArray(rawTree)) return "Error: GitHub did not return a repository file tree.";

    const treeEntries = rawTree.filter((value): value is GitTreeEntry => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const entry = value as Record<string, unknown>;
      return typeof entry["path"] === "string" &&
        typeof entry["mode"] === "string" &&
        typeof entry["type"] === "string" &&
        typeof entry["sha"] === "string";
    });

    const regularFiles = treeEntries.filter((entry) => entry.type === "blob" && entry.mode === "100644");
    const treePaths = regularFiles.map((entry) => entry.path);
    let candidatePaths: string[] = [];
    let validatedScopePath: string | undefined;
    if (scopes === undefined) {
      candidatePaths = findGitHubSkillPaths(treePaths);
    } else {
      for (const scope of scopes) {
        candidatePaths = findGitHubSkillPaths(treePaths, scope);
        validatedScopePath = scope;
        if (candidatePaths.length > 0) break;
      }
    }
    if (candidatePaths.length === 0) {
      const hasPluginManifest = regularFiles.some((entry) =>
        entry.path === "plugin.json" || entry.path === ".claude-plugin/plugin.json",
      );
      if (hasPluginManifest) {
        return "Error: This GitHub repository contains a plugin manifest but no supported SKILL.md entry point at the selected path. LampCode can import standard skills from plugin repositories, but arbitrary plugin code, agents, commands, MCP server processes and hooks are not executable through the skill installer. Nothing was installed or executed.";
      }
      // Name where it looked and where the skills ARE, so the next call can be
      // right instead of another guess.
      const looked = scopes === undefined
        ? "anywhere in the repository"
        : "in " + scopes.map((scope) => (scope ? `"${scope}/"` : "the repository root")).join(" or ");
      const folders = skillFoldersIn(treePaths);
      return [
        "Error: no supported SKILL.md was found " + looked + ". Nothing was installed.",
        ...(folders.length > 0
          ? ["This repository's skill folders (pass one as skill_path, or use its tree URL alone):", ...folders.map((folder) => "- " + folder)]
          : ["This repository has no SKILL.md at all."]),
      ].join("\n");
    }

    let skillEntryPath: string;
    if (validatedScopePath !== undefined) {
      skillEntryPath = candidatePaths[0]!;
    } else if (candidatePaths.includes("SKILL.md")) {
      skillEntryPath = "SKILL.md";
    } else if (candidatePaths.length === 1) {
      skillEntryPath = candidatePaths[0]!;
    } else {
      return [
        "This repository contains " + candidatePaths.length + " standard Agent Skills. No files were installed yet.",
        "Choose the relevant skill by passing its folder as skill_path in a second call:",
        ...candidatePaths.slice(0, 30).map((path) => "- " + path.slice(0, -"/SKILL.md".length)),
        ...(candidatePaths.length > 30 ? ["- … and " + (candidatePaths.length - 30) + " more"] : []),
        "For a Claude-style plugin repository, these are its discoverable skill folders; commands, agents, MCP servers and hooks are not installed by this importer.",
      ].join("\n");
    }

    const skillEntry = regularFiles.find((entry) => entry.path === skillEntryPath);
    if (!skillEntry) return "Error: the selected SKILL.md is not a regular non-executable file.";
    const skillDir = skillEntryPath === "SKILL.md" ? "" : skillEntryPath.slice(0, -"/SKILL.md".length);

    const skillMd = await readGitHubTextFile(
      source.owner,
      source.repo,
      commitSha,
      skillEntry,
      token,
      USER_SKILL_MAX_BYTES,
    );

    const referencePrefix = skillDir ? skillDir + "/references/" : "references/";
    const referenceEntries = regularFiles
      .filter((entry) =>
        entry.path.startsWith(referencePrefix) &&
        isSupportedReferencePath(entry.path.slice(skillDir ? skillDir.length + 1 : 0)),
      )
      .sort((a, b) => a.path.localeCompare(b.path));

    if (referenceEntries.length > USER_SKILL_MAX_REFERENCE_FILES) {
      return "Error: this skill contains more than " + USER_SKILL_MAX_REFERENCE_FILES + " Markdown reference files.";
    }
    const totalReferenceBytes = referenceEntries.reduce((total, entry) => total + (entry.size ?? 0), 0);
    if (referenceEntries.some((entry) =>
      typeof entry.size !== "number" || entry.size > USER_SKILL_MAX_REFERENCE_FILE_BYTES,
    )) {
      return "Error: one of this skill's Markdown references exceeds the 32 KiB per-file limit.";
    }
    if (totalReferenceBytes > USER_SKILL_MAX_REFERENCE_TOTAL_BYTES) {
      return "Error: this skill's Markdown references exceed the 256 KiB combined limit.";
    }

    const resources: Record<string, string> = {};
    for (let index = 0; index < referenceEntries.length; index += MAX_REFERENCE_CONCURRENCY) {
      const batch = referenceEntries.slice(index, index + MAX_REFERENCE_CONCURRENCY);
      const loaded = await Promise.all(batch.map(async (entry) => ({
        path: entry.path.slice(skillDir ? skillDir.length + 1 : 0),
        content: await readGitHubTextFile(
          source.owner,
          source.repo,
          commitSha,
          entry,
          token,
          USER_SKILL_MAX_REFERENCE_FILE_BYTES,
        ),
      })));
      for (const item of loaded) resources[item.path] = item.content;
    }

    const parsed = parseUserSkillPackage(skillMd, resources);
    const pinnedSourceRef = "github:" + source.owner + "/" + source.repo + "@" + commitSha + ":" + (skillDir || ".");
    const sourceUrlRef = "https://github.com/" + source.owner + "/" + source.repo +
      "/tree/" + commitSha + (skillDir ? "/" + skillDir : "");
    // The terminal's library (skill-library.ts): the fetch, the limits and the
    // parse above are this file's; only where the result is kept differs.
    const library = skillLibrary();
    if (library) {
      return localInstallSkill(library, ctx, parsed, {
        pinnedSource: pinnedSourceRef,
        sourceUrl: sourceUrlRef,
        commitSha,
        pluginRepository: regularFiles.some((entry) => entry.path === "plugin.json" || entry.path === ".claude-plugin/plugin.json"),
      });
    }
    const existingRows = await db
      .select({ id: userSkills.id, contentHash: userSkills.contentHash })
      .from(userSkills)
      .where(and(eq(userSkills.userId, ctx.userId), eq(userSkills.slug, parsed.slug)))
      .limit(1);

    const pinnedSource = "github:" + source.owner + "/" + source.repo + "@" + commitSha + ":" + (skillDir || ".");
    const sourceUrl = "https://github.com/" + source.owner + "/" + source.repo +
      "/tree/" + commitSha + (skillDir ? "/" + skillDir : "");

    if (existingRows[0]) {
      if (existingRows[0].contentHash !== parsed.contentHash) {
        return "Error: A skill named " + JSON.stringify(parsed.name) + " is already installed with different content. LampCode did not overwrite it. Review/update the existing skill explicitly or choose a distinct skill name.";
      }
      return formatInstalledSkill(
        parsed.name,
        parsed.description,
        existingRows[0].id,
        parsed.version,
        sourceUrl,
        commitSha,
        parsed.body,
        Object.keys(parsed.resources),
        regularFiles.some((entry) => entry.path === "plugin.json" || entry.path === ".claude-plugin/plugin.json"),
      ).replace("Downloaded and installed", "This exact GitHub skill is already installed; no duplicate was created.");
    }

    const userRows = await db
      .select({ id: userSkills.id })
      .from(userSkills)
      .where(eq(userSkills.userId, ctx.userId))
      .limit(100);
    if (userRows.length >= 100) {
      return "Error: your personal Skills Library is limited to 100 installed skills.";
    }

    const inserted = await db
      .insert(userSkills)
      .values({
        id: randomUUID(),
        userId: ctx.userId,
        slug: parsed.slug,
        name: parsed.name,
        description: parsed.description,
        version: parsed.version,
        revision: 1,
        content: parsed.normalizedContent,
        resources: parsed.resources,
        resourcePaths: Object.keys(parsed.resources),
        contentHash: parsed.contentHash,
        source: pinnedSource,
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing({ target: [userSkills.userId, userSkills.slug] })
      .returning({ id: userSkills.id });

    const insertedId = inserted[0]?.id;
    if (!insertedId) {
      return "Error: another request installed a skill with this name at the same time. Refresh the Skills Library and retry.";
    }

    return formatInstalledSkill(
      parsed.name,
      parsed.description,
      insertedId,
      parsed.version,
      sourceUrl,
      commitSha,
      parsed.body,
      Object.keys(parsed.resources),
      regularFiles.some((entry) => entry.path === "plugin.json" || entry.path === ".claude-plugin/plugin.json"),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown GitHub import error.";
    return "Error: Could not install the GitHub skill: " + message +
      (message.includes("invalid SKILL.md") || message.includes("Skill name") || message.includes("Skill version")
        ? " Check the repository's SKILL.md frontmatter and supported Agent Skills format."
        : "");
  }
};
