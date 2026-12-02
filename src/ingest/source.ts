import { parseGitHubSkillSourceUrl } from "../agents/github-skill-source.js";

/**
 * Turn what a user typed into a repository this server is willing to fetch.
 *
 * Deliberately GitHub-only, and that is a security property rather than a
 * limitation to apologise for. The server fetches a user-supplied reference, so
 * an arbitrary host would make this a server-side request forgery surface:
 * `http://169.254.169.254/`, `https://localhost:6379/`, an internal hostname
 * that only this container can reach. Guarding that properly means resolving
 * DNS, rejecting every private and link-local range, and re-checking after
 * redirects — which is real work to get right and worth nothing until someone
 * asks for a non-GitHub host.
 *
 * So URL parsing is delegated to `parseGitHubSkillSourceUrl`, which is already
 * in this codebase and already host-locked: HTTPS only, no userinfo, no port,
 * only github.com and raw.githubusercontent.com, and path traversal rejected
 * before canonicalisation hides it. Writing a second parser beside it would be
 * a second place to get those rules wrong.
 *
 * Every rejection carries a reason, because the caller is either a person or a
 * model and "invalid" tells neither of them what to do next.
 */

export interface RepoRef {
  owner: string;
  repo: string;
  /** Branch, tag or commit. Absent means the repository's default branch. */
  ref?: string;
}

export type ParsedSource =
  | { ok: true; repo: RepoRef }
  | { ok: false; reason: string };

/** GitHub's own rules: owners are alphanumeric with hyphens, repos add . and _ */
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

function validated(owner: string, repo: string, ref?: string): ParsedSource {
  if (!OWNER_RE.test(owner)) {
    return { ok: false, reason: `"${owner}" is not a valid GitHub owner name` };
  }
  // A trailing .git is how git remotes are written and how people paste them.
  const name = repo.endsWith(".git") ? repo.slice(0, -4) : repo;
  if (!REPO_RE.test(name) || name === "." || name === "..") {
    return { ok: false, reason: `"${repo}" is not a valid GitHub repository name` };
  }
  return { ok: true, repo: { owner, repo: name, ...(ref ? { ref } : {}) } };
}

export function parseRepoReference(raw: unknown): ParsedSource {
  if (typeof raw !== "string") return { ok: false, reason: "no repository was given" };
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: false, reason: "no repository was given" };
  if (trimmed.length > 2_048) return { ok: false, reason: "that reference is too long to be a repository" };

  // SSH and git protocol: no key is available to this server, and accepting the
  // shape would only produce a confusing failure later.
  if (/^(?:git@|ssh:|git:)/i.test(trimmed)) {
    return {
      ok: false,
      reason: "an SSH or git:// remote cannot be used here — paste the https://github.com/... URL instead",
    };
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    if (!/^https:\/\//i.test(trimmed)) {
      return { ok: false, reason: "only https:// URLs are accepted" };
    }
    const parsed = parseGitHubSkillSourceUrl(trimmed);
    if (!parsed) {
      // Name the host so the answer is actionable, but only after confirming it
      // parses as a URL at all.
      let host = "that host";
      try { host = new URL(trimmed).hostname; } catch { /* keep the generic word */ }
      return {
        ok: false,
        reason:
          host === "github.com" || host === "raw.githubusercontent.com"
            ? "that GitHub URL could not be read as a repository — it should look like https://github.com/owner/repo"
            : `only GitHub repositories are supported right now, and that URL points at ${host}`,
      };
    }
    return validated(parsed.owner, parsed.repo, parsed.ref);
  }

  // Shorthand. `owner/repo`, optionally `owner/repo@ref`, which is how a person
  // names a branch without reaching for a URL.
  const at = trimmed.lastIndexOf("@");
  const body = at > 0 ? trimmed.slice(0, at) : trimmed;
  const ref = at > 0 ? trimmed.slice(at + 1) : "";
  if (at > 0 && !/^[A-Za-z0-9._/-]{1,200}$/.test(ref)) {
    return { ok: false, reason: `"${ref}" is not a valid branch, tag or commit` };
  }
  const parts = body.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      ok: false,
      reason: `"${trimmed}" is not a repository — give it as owner/repo or as an https://github.com/... URL`,
    };
  }
  return validated(parts[0], parts[1], ref || undefined);
}

/** The one-request tarball endpoint for a reference. */
export function tarballUrl(repo: RepoRef): string {
  const base = `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/tarball`;
  return repo.ref ? `${base}/${encodeURIComponent(repo.ref)}` : base;
}

/** The public clone URL, for the unauthenticated path. */
export function cloneUrl(repo: RepoRef): string {
  return `https://github.com/${repo.owner}/${repo.repo}.git`;
}
