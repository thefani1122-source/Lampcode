/**
 * Resolve a branch or tag to the commit it points at, for both GitHub
 * installers (skills and plugins).
 *
 * Why this is its own module (2026-12-24, found by the first real-model
 * install): both installers asked `GET /repos/{o}/{r}/commits/{ref}` for
 * `application/vnd.github+json` and read the answer through a JSON reader
 * whose default limit is the 16 KB meant for ERROR bodies. That endpoint
 * returns the whole commit — author, stats and every changed file's patch —
 * so on any repository whose latest commit touched more than a few lines the
 * answer was larger than 16 KB, and every install from it was refused with
 * "larger than LampCode's import limit". Measured on this project's own repo:
 * 119,581 bytes for a 12-file commit. The suite's fake GitHub answered with
 * `{"sha":"…"}`, about 50 bytes, which is why no case could see it.
 *
 * GitHub's documented `application/vnd.github.sha` media type answers the
 * same request with the 40-character SHA and nothing else, so the size of
 * the answer no longer depends on what the commit changed. One copy here,
 * because two copies of one request are how this bug was in both installers.
 */

const GITHUB_API = "https://api.github.com";
/** A SHA is 40 hex characters; anything near this size is not one. */
const MAX_SHA_RESPONSE_BYTES = 256;
/** An error body is read only to be discarded, so a small bound is plenty. */
const MAX_ERROR_BYTES = 16 * 1024;

async function readAtMost(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * `repoEndpoint` is `/repos/{owner}/{repo}` built by the caller from validated
 * values; `ref` is a branch, tag or SHA. Returns the commit SHA, or throws an
 * Error whose message is safe to show the user.
 */
export async function resolveGitHubCommitSha(
  repoEndpoint: string,
  ref: string,
  token: string | undefined,
): Promise<string> {
  const response = await fetch(GITHUB_API + repoEndpoint + "/commits/" + encodeURIComponent(ref), {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
    headers: {
      Accept: "application/vnd.github.sha",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "LampCode-Skill-Importer/1.0",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
  });

  if (!response.ok) {
    await readAtMost(response, MAX_ERROR_BYTES).catch(() => null);
    if (response.status === 404 || response.status === 422) {
      throw new Error(
        `GitHub could not find the branch, tag or commit "${ref}" in this repository ` +
        "(or the connected account cannot access it).",
      );
    }
    if (response.status === 403 || response.status === 429) {
      throw new Error("GitHub denied this request (" + response.status + "). Check repository permissions or the GitHub API rate limit.");
    }
    throw new Error("GitHub API returned HTTP " + response.status + ".");
  }

  const text = await readAtMost(response, MAX_SHA_RESPONSE_BYTES);
  const sha = text?.trim() ?? "";
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error("GitHub did not resolve the requested branch or tag to an immutable commit.");
  }
  return sha.toLowerCase();
}
