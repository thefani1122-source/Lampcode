import { cloneUrl, tarballUrl, type RepoRef } from "./source.js";
import { DEFAULT_CAPS, planIngest, type IngestCaps, type IngestEntry, type IngestPlan } from "./filter.js";

/**
 * Put a repository on disk INSIDE the sandbox, where the model can use a shell
 * on it.
 *
 * Why the sandbox and not the server: the analysers read files from server
 * memory, and RSS there grows ~37 MB per MB of source against a 1 GB container
 * limit. Put a user's repository in that process and the ceiling is about 10 MB
 * of source. Put it on the sandbox's disk and the ceiling is the disk, while
 * `grep`, `tsc` and the test suite all run where the files are — which is the
 * whole reason one `grep -rn` call can answer what 200 single-file reads could
 * not. The sandbox already exists for every build, already has `git` baked in
 * (e2b-template/template.ts) and already has a policy that refuses the model
 * its own network access.
 *
 * TWO PATHS, and the split is about where a credential may go:
 *
 *  - PUBLIC: `git clone` runs in the sandbox. No credential exists, the bytes
 *    never touch this process, and nothing is spent on server memory.
 *  - PRIVATE: this server fetches the tarball with the token in a header and
 *    writes the bytes in. The token never enters the sandbox, because the model
 *    runs shell commands there and a token on a command line is readable from
 *    the process list whatever the output redaction does.
 *
 * A clone with the token embedded in the URL would be one code path instead of
 * two. It is not worth it: that URL is visible in the sandbox's shell history
 * and in `ps`, which hands the model a credential it was never meant to hold.
 */

/**
 * Where an ingested repository lives.
 *
 * MUST NOT collide with the sandbox's other two directories, because the
 * commands below begin with `rm -rf` on it: PROJECT_DIR is `/home/user/app`,
 * the generated app Vite serves, and TOOLS_DIR is
 * `/home/user/.lampcode-tools`, which holds the baked check scripts and their
 * own Playwright. A collision would not merely confuse the analysis, it would
 * delete a build. ingest.test.ts asserts the three stay distinct by reading
 * e2b-service.ts as text, since that module cannot be imported outside the
 * server process (CLAUDE.md #9).
 */
export const REPO_DIR = "/home/user/repo";

/** Where the private path drops its archive before extracting it. */
const ARCHIVE_PATH = "/tmp/lampcode-repo.tar.gz";

/**
 * Only these characters may reach a shell command, and every producer already
 * guarantees it: owner and repo are charset-validated in source.ts, and a ref
 * is validated there and in github-skill-source.ts. This is the belt to that
 * pair of braces — a single assertion at the boundary, so a future caller that
 * builds a RepoRef some other way cannot turn it into a shell injection.
 */
const SHELL_SAFE_RE = /^[A-Za-z0-9._/-]+$/;

export function assertShellSafe(value: string, what: string): void {
  if (!SHELL_SAFE_RE.test(value)) {
    throw new Error(`refusing to build a command with an unsafe ${what}: ${JSON.stringify(value)}`);
  }
}

/**
 * A ref that is a raw commit, which `git clone --branch` cannot take.
 *
 * `--branch` accepts a branch or a tag and nothing else, so
 * `git clone --depth 1 --branch <sha>` fails with "Remote branch <sha> not
 * found in upstream origin". A commit is reachable here — `owner/repo@<sha>`
 * parses, and so does a /tree/<sha> URL — so the public path needs the other
 * sequence for it. Seven characters is git's own shorthand minimum.
 */
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export function isCommitSha(ref: string): boolean {
  return COMMIT_SHA_RE.test(ref);
}

/**
 * `git clone` for the public path.
 *
 * `--depth 1` because history answers no question this is for and costs the
 * whole download. `--single-branch` so a ref does not drag every other branch
 * in. The directory is removed first so a re-ingest is idempotent rather than
 * failing on a non-empty target.
 *
 * A commit ref takes the fetch-by-SHA form instead, which GitHub supports
 * (`uploadpack.allowAnySHA1InWant`) and `--branch` does not.
 */
export function cloneCommand(repo: RepoRef, dir = REPO_DIR): string {
  assertShellSafe(repo.owner, "owner");
  assertShellSafe(repo.repo, "repository name");
  if (repo.ref !== undefined) assertShellSafe(repo.ref, "ref");
  assertShellSafe(dir, "directory");
  const reset = `rm -rf '${dir}' && mkdir -p '${dir}'`;
  const url = cloneUrl(repo);

  if (repo.ref !== undefined && isCommitSha(repo.ref)) {
    return (
      `${reset} && git -C '${dir}' init -q && ` +
      `git -C '${dir}' remote add origin '${url}' && ` +
      `git -C '${dir}' fetch --depth 1 -q origin '${repo.ref}' && ` +
      `git -C '${dir}' checkout -q FETCH_HEAD`
    );
  }
  const branch = repo.ref ? ` --branch '${repo.ref}'` : "";
  return `${reset} && git clone --depth 1 --single-branch${branch} '${url}' '${dir}'`;
}

/**
 * Extraction for the private path.
 *
 * `--strip-components=1` because a GitHub tarball wraps everything in one
 * `owner-repo-sha/` directory.
 *
 * The archive is deleted UNCONDITIONALLY, and the exit status of `tar` is what
 * the command returns. The first version chained the cleanup with `&&`, which
 * reads as though it always runs and does not: a failed extraction skipped it
 * and left a copy of a PRIVATE repository in the sandbox's /tmp, where the
 * model has a shell. The comment above it even claimed the opposite, which is
 * how a leak survives review.
 */
export function extractCommand(dir = REPO_DIR, archive = ARCHIVE_PATH): string {
  assertShellSafe(dir, "directory");
  assertShellSafe(archive, "archive path");
  return (
    `rm -rf '${dir}' && mkdir -p '${dir}' && ` +
    `{ tar -xzf '${archive}' --strip-components=1 -C '${dir}'; rc=$?; ` +
    `rm -f '${archive}'; exit $rc; }`
  );
}

/**
 * Extract an UPLOADED archive, refusing any member that would escape.
 *
 * This is the one path where the archive's contents are chosen by whoever
 * uploads it, so the classic failure is zip-slip: a member named
 * `../../etc/passwd`, or an absolute path, or a symlink pointing out of the
 * tree. Written as an explicit member-by-member check rather than relying on
 * the extractor's defaults, because those differ by tool and by version —
 * `tarfile.extractall(filter="data")` only exists from Python 3.11.4, GNU
 * tar's own refusal of `..` members has changed across releases, and "it is
 * probably safe on this image" is not a thing to find out in production.
 *
 * Python rather than node because the sandbox image ships python3
 * (e2b-template/template.ts) and node has no archive reader in its standard
 * library, so this needs no dependency on either side.
 *
 * It prints one JSON line: how many members were written and which were
 * refused, so the caller can say so instead of silently extracting less than
 * was uploaded.
 */
export const ARCHIVE_EXTRACT_SCRIPT = String.raw`import json, os, sys, tarfile, zipfile

archive, dest = sys.argv[1], sys.argv[2]
written, refused = 0, []

def safe(name):
    # A member is safe only if, resolved against the destination, it STAYS
    # inside it. Checking the string for ".." is not enough on its own, and
    # checking the resolved path is not enough either if the string is
    # absolute, so both are tested.
    if not name or name.startswith("/") or name.startswith("\\"):
        return False
    if os.path.isabs(name) or ".." in name.replace("\\", "/").split("/"):
        return False
    target = os.path.realpath(os.path.join(dest, name))
    return target == os.path.realpath(dest) or target.startswith(os.path.realpath(dest) + os.sep)

os.makedirs(dest, exist_ok=True)

if zipfile.is_zipfile(archive):
    with zipfile.ZipFile(archive) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            if not safe(info.filename):
                refused.append(info.filename)
                continue
            out = os.path.join(dest, info.filename)
            os.makedirs(os.path.dirname(out), exist_ok=True)
            with z.open(info) as src, open(out, "wb") as dst:
                dst.write(src.read())
            written += 1
else:
    with tarfile.open(archive) as t:
        for member in t.getmembers():
            # A symlink or a hard link can point anywhere, and a device or a
            # fifo is not source. Only regular files are taken.
            if not member.isfile():
                if member.issym() or member.islnk():
                    refused.append(member.name)
                continue
            if not safe(member.name):
                refused.append(member.name)
                continue
            src = t.extractfile(member)
            if src is None:
                continue
            out = os.path.join(dest, member.name)
            os.makedirs(os.path.dirname(out), exist_ok=True)
            with open(out, "wb") as dst:
                dst.write(src.read())
            written += 1

print(json.dumps({"written": written, "refused": refused[:50], "refusedCount": len(refused)}))
`;

/** Where an uploaded archive is dropped before extraction. */
export const UPLOAD_PATH = "/tmp/lampcode-upload.archive";

/**
 * Run the extractor, then delete the upload unconditionally — same reason as
 * extractCommand: a failure must not leave a copy of someone's source in a
 * sandbox where the model has a shell.
 */
export function extractUploadCommand(
  scriptPath: string,
  dir = REPO_DIR,
  archive = UPLOAD_PATH,
): string {
  assertShellSafe(dir, "directory");
  assertShellSafe(archive, "archive path");
  assertShellSafe(scriptPath, "script path");
  return (
    `rm -rf '${dir}' && mkdir -p '${dir}' && ` +
    `{ python3 '${scriptPath}' '${archive}' '${dir}'; rc=$?; ` +
    `rm -f '${archive}'; exit $rc; }`
  );
}

export interface ArchiveExtractReport {
  written: number;
  refused: string[];
  refusedCount: number;
}

/** Read what the extractor printed. Unparseable output means it did not run. */
export function parseExtractReport(stdout: string): ArchiveExtractReport | null {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    const parsed = JSON.parse(line) as Partial<ArchiveExtractReport>;
    if (typeof parsed.written !== "number") return null;
    return {
      written: parsed.written,
      refused: Array.isArray(parsed.refused) ? parsed.refused.filter((r): r is string => typeof r === "string") : [],
      refusedCount: typeof parsed.refusedCount === "number" ? parsed.refusedCount : 0,
    };
  } catch {
    return null;
  }
}

/** How many records the listing will read before calling the tree too large. */
export const MAX_LISTED_FILES = 200_000;

/**
 * List every file with its size, NUL-separated.
 *
 * NUL rather than newlines because a path may legitimately contain a newline or
 * a tab, and a line-based listing of one would be parsed as two files with
 * nonsense sizes. `%P` is the path relative to the search root, which is what
 * every caller wants.
 */
export function listCommand(dir = REPO_DIR): string {
  assertShellSafe(dir, "directory");
  return `find '${dir}' -type f -printf '%s\\t%P\\0' | head -z -n ${MAX_LISTED_FILES}`;
}

/** Parse what `listCommand` prints. Tolerant: a malformed record is skipped, not fatal. */
export function parseListing(stdout: string): IngestEntry[] {
  const out: IngestEntry[] = [];
  for (const record of stdout.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab <= 0) continue;
    const bytes = Number(record.slice(0, tab));
    const path = record.slice(tab + 1);
    if (!Number.isFinite(bytes) || bytes < 0 || path === "") continue;
    out.push({ path, bytes });
  }
  return out;
}

/** The commit actually checked out, so every later answer can name its revision. */
export function headCommitCommand(dir = REPO_DIR): string {
  assertShellSafe(dir, "directory");
  return `git -C '${dir}' rev-parse HEAD 2>/dev/null || true`;
}

export interface IngestOutcome {
  ok: boolean;
  repo: RepoRef;
  /** Resolved commit, when the path that ran can report one. */
  commit?: string;
  plan?: IngestPlan;
  /** Why it did not work, in words the caller can show or act on. */
  reason?: string;
}

export interface IngestDeps {
  /** Runs a command in the sandbox. `runShellCommand` from e2b-service. */
  run(command: string, timeoutMs?: number): Promise<{ ran: boolean; exitCode: number | null; stdout: string; stderr: string }>;
  /** Writes bytes into the sandbox. `sandbox.files.write`. */
  write(path: string, contents: Uint8Array): Promise<void>;
  /** Fetches a URL from the SERVER, with headers. Injected so it is testable. */
  fetchArchive(url: string, headers: Record<string, string>): Promise<{ ok: boolean; status: number; bytes?: Uint8Array; reason?: string }>;
  onLog?(line: string): void;
}

/**
 * Hard ceiling on a downloaded archive, so a huge repository cannot exhaust
 * server memory on the private path. Overridable per call, which is not a knob
 * for production but a testability requirement: asserting the ceiling by
 * allocating one byte past it meant a 256 MB buffer inside `npm test`, on a
 * container with 1 GB.
 */
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

/**
 * Fetch a repository into the sandbox and decide what of it to hold.
 *
 * Dependencies are injected rather than imported because e2b-service cannot be
 * loaded outside the server process (CLAUDE.md #9), and a function that cannot
 * be loaded cannot be tested.
 */
export async function ingestRepository(opts: {
  repo: RepoRef;
  /** A GitHub token for a private repository. Omit for the public path. */
  token?: string;
  caps?: IngestCaps;
  deps: IngestDeps;
  dir?: string;
  /** See MAX_ARCHIVE_BYTES. Lowered only by tests. */
  maxArchiveBytes?: number;
}): Promise<IngestOutcome> {
  const { repo, token, deps } = opts;
  const dir = opts.dir ?? REPO_DIR;
  const caps = opts.caps ?? DEFAULT_CAPS;
  const maxArchive = opts.maxArchiveBytes ?? MAX_ARCHIVE_BYTES;
  const log = (line: string): void => deps.onLog?.(line);

  try {
    if (token) {
      log(`Fetching ${repo.owner}/${repo.repo} as a private repository…`);
      const fetched = await deps.fetchArchive(tarballUrl(repo), {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      });
      if (!fetched.ok || !fetched.bytes) {
        return {
          ok: false,
          repo,
          reason:
            fetched.reason ??
            (fetched.status === 404
              ? "GitHub returned 404 — the repository does not exist, or the connected account cannot see it"
              : fetched.status === 401 || fetched.status === 403
                ? "GitHub refused the connected credential for this repository"
                : `GitHub answered ${fetched.status} for the archive`),
        };
      }
      if (fetched.bytes.byteLength > maxArchive) {
        return {
          ok: false,
          repo,
          reason: `the archive is ${fetched.bytes.byteLength} bytes, over the ` +
            `${maxArchive} byte download ceiling`,
        };
      }
      await deps.write(ARCHIVE_PATH, fetched.bytes);
      const extracted = await deps.run(extractCommand(dir), 180_000);
      if (!extracted.ran || extracted.exitCode !== 0) {
        return { ok: false, repo, reason: `the archive could not be extracted: ${extracted.stderr.slice(0, 400) || "no output"}` };
      }
    } else {
      log(`Cloning ${repo.owner}/${repo.repo}…`);
      const cloned = await deps.run(cloneCommand(repo, dir), 300_000);
      if (!cloned.ran) {
        return { ok: false, repo, reason: "there is no sandbox to clone into" };
      }
      if (cloned.exitCode !== 0) {
        const err = (cloned.stderr || cloned.stdout).slice(0, 400);
        return {
          ok: false,
          repo,
          reason:
            /not found|could not read|authentication/i.test(err)
              ? `the repository could not be cloned — if it is private, connect GitHub first. git said: ${err}`
              : `the clone failed: ${err || "no output"}`,
        };
      }
    }

    const listed = await deps.run(listCommand(dir), 120_000);
    if (!listed.ran || listed.exitCode !== 0) {
      return { ok: false, repo, reason: `the repository was fetched but could not be listed: ${listed.stderr.slice(0, 300)}` };
    }
    const entries = parseListing(listed.stdout);
    if (entries.length === 0) {
      return { ok: false, repo, reason: "the repository was fetched but appears to contain no files" };
    }
    const plan = planIngest(entries, caps);
    if (plan.include.length === 0) {
      return {
        ok: false,
        repo,
        plan,
        reason: `nothing in ${repo.owner}/${repo.repo} looked like source — ${entries.length} file(s) were all build output, dependencies or binaries`,
      };
    }

    const head = await deps.run(headCommitCommand(dir), 30_000);
    const commit = head.ran ? head.stdout.trim().slice(0, 40) : "";
    if (plan.summary) log(plan.summary);

    return { ok: true, repo, plan, ...(commit ? { commit } : {}) };
  } catch (err) {
    // Never throws: ingestion failing must report, not take a build down.
    return { ok: false, repo, reason: err instanceof Error ? err.message : String(err) };
  }
}
