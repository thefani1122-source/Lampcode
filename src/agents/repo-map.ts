/**
 * A map of the user's repository, handed to the terminal's agent before its
 * first round — phase 2, M2 (2026-12-21).
 *
 * Why it exists: the agent works in a repository it has never seen, and the
 * first rounds of every turn would otherwise go on `glob "**"` to learn what
 * any colleague would see at a glance — what the project is, how it is laid
 * out, and which commands it runs. The map is the glance. It is NOT a
 * substitute for reading: it carries names, never file contents.
 *
 * Three properties, each one a mistake this file exists to not make:
 *
 *  - **It respects the repository's own ignore rules.** In a git repository
 *    the list comes from `git ls-files`, so `node_modules`, build output and
 *    whatever the project ignores never appear. Outside git it walks the tree
 *    and skips the directories every toolchain generates.
 *  - **It says what it left out.** A capped list that does not say it was
 *    capped reads as the whole project — the same disease that got
 *    `list_files` deleted (CLAUDE.md, "How a build runs"). Every truncation is
 *    named with a count and the tool that sees the rest.
 *  - **It is bounded by construction.** A paths cap AND a character cap, so a
 *    monorepo of 40,000 files costs the same prompt as a small one.
 *
 * Imports only node builtins, so its cases run with no server, no config and
 * no network.
 */

import { INLINED_INSTRUCTION_FILES } from "./project-memory.js";
import { execFile } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/** Directories no toolchain wants walked, for a folder that is not a git repo. */
export const WALK_SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git", "node_modules", ".lampcode", "dist", "build", "out", ".next", ".nuxt",
  ".svelte-kit", ".turbo", ".cache", ".parcel-cache", "coverage", ".venv", "venv",
  "__pycache__", ".pytest_cache", ".mypy_cache", "target", ".gradle", ".idea", ".vscode",
]);

/** Files that tell an agent how this project wants to be worked on. */
export const INSTRUCTION_FILES = ["LAMPCODE.md", "AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"] as const;

/** Manifests that say what kind of project this is, besides package.json. */
const OTHER_MANIFESTS = [
  "pyproject.toml", "requirements.txt", "Pipfile", "Cargo.toml", "go.mod", "Gemfile",
  "composer.json", "pom.xml", "build.gradle", "Makefile", "Dockerfile", "deno.json",
] as const;

export interface RepoMapOptions {
  /** At most this many paths are listed. */
  readonly maxPaths?: number;
  /** The whole map's character budget. */
  readonly maxChars?: number;
  /** At most this many files are counted by the walk, so a huge tree cannot stall a turn. */
  readonly maxWalk?: number;
}

export interface RepoMap {
  /** The block that goes into the task. */
  readonly text: string;
  /** Files known to exist, after ignores. */
  readonly fileCount: number;
  /** How many of them are named in `text`. */
  readonly listed: number;
  /** Where the list came from. */
  readonly source: "git" | "walk";
  /** True when the walk hit `maxWalk` and `fileCount` is a floor, not a count. */
  readonly countIsFloor: boolean;
}

const DEFAULTS = { maxPaths: 300, maxChars: 14_000, maxWalk: 20_000 };

/** Paths from git, or null when this is not a git work tree (or git is absent). */
function gitPaths(dir: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", dir, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { timeout: 10_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        resolve(stdout.split("\0").filter((p) => p !== ""));
      },
    );
  });
}

async function walkPaths(dir: string, maxWalk: number): Promise<{ paths: string[]; floor: boolean }> {
  const out: string[] = [];
  const queue: string[] = [""];
  while (queue.length > 0) {
    const rel = queue.shift()!;
    let entries;
    try {
      entries = await readdir(join(dir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const path = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (!WALK_SKIP_DIRS.has(e.name)) queue.push(path);
      } else if (e.isFile()) {
        out.push(path);
        if (out.length >= maxWalk) return { paths: out, floor: true };
      }
    }
  }
  return { paths: out, floor: false };
}

/**
 * The project's files as the map sees them: git's list (tracked and untracked,
 * minus what .gitignore excludes) or, outside a work tree, a bounded walk that
 * skips the usual build and cache folders. Lampcode's own records are never in it.
 */
export async function listProjectPaths(
  dir: string,
  maxWalk: number = DEFAULTS.maxWalk,
): Promise<{ paths: string[]; source: "git" | "walk"; floor: boolean }> {
  const fromGit = await gitPaths(dir);
  if (fromGit !== null) return { paths: fromGit.filter((p) => !isOwnRecord(p)), source: "git", floor: false };
  const walked = await walkPaths(dir, maxWalk);
  return { paths: walked.paths.filter((p) => !isOwnRecord(p)), source: "walk", floor: walked.floor };
}

/** Lampcode's own records never belong in the map, git-tracked or not. */
function isOwnRecord(path: string): boolean {
  return path === ".lampcode" || path.startsWith(".lampcode/");
}

/** Shallow paths first, so a capped list still shows the whole layout. */
function byDepthThenName(a: string, b: string): number {
  const da = a.split("/").length;
  const db = b.split("/").length;
  return da !== db ? da - db : a.localeCompare(b);
}

async function readPackageJson(dir: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(join(dir, "package.json"), "utf8");
  } catch {
    return [];
  }
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    // Present and unparsable is a finding, not an absence (bite 25).
    return ["package.json exists but is not valid JSON — read it before relying on its scripts."];
  }
  const lines: string[] = [];
  if (typeof pkg["name"] === "string") lines.push(`name: ${pkg["name"]}`);
  if (typeof pkg["packageManager"] === "string") lines.push(`packageManager: ${pkg["packageManager"]}`);
  const scripts = pkg["scripts"];
  if (scripts && typeof scripts === "object") {
    const entries = Object.entries(scripts as Record<string, unknown>).filter(([, v]) => typeof v === "string");
    if (entries.length > 0) {
      lines.push("scripts (run with the project's package manager):");
      for (const [k, v] of entries.slice(0, 30)) lines.push(`  ${k}: ${String(v).slice(0, 160)}`);
      if (entries.length > 30) lines.push(`  …and ${entries.length - 30} more — read package.json for them`);
    } else {
      lines.push("scripts: none defined");
    }
  }
  for (const field of ["dependencies", "devDependencies"] as const) {
    const deps = pkg[field];
    if (deps && typeof deps === "object") {
      const names = Object.keys(deps as Record<string, unknown>);
      if (names.length > 0) {
        const shown = names.slice(0, 40).join(", ");
        lines.push(`${field}: ${shown}${names.length > 40 ? `, …and ${names.length - 40} more` : ""}`);
      }
    }
  }
  return lines;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Which lockfile is present names the package manager the project uses. */
const LOCKFILES: ReadonlyArray<[string, string]> = [
  ["package-lock.json", "npm"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
];

export async function buildRepoMap(dir: string, options: RepoMapOptions = {}): Promise<RepoMap> {
  const maxPaths = options.maxPaths ?? DEFAULTS.maxPaths;
  const maxChars = options.maxChars ?? DEFAULTS.maxChars;
  const maxWalk = options.maxWalk ?? DEFAULTS.maxWalk;

  const fromGit = await gitPaths(dir);
  const source: RepoMap["source"] = fromGit === null ? "walk" : "git";
  let countIsFloor = false;
  let all: string[];
  if (fromGit !== null) {
    all = fromGit;
  } else {
    const walked = await walkPaths(dir, maxWalk);
    all = walked.paths;
    countIsFloor = walked.floor;
  }
  all = all.filter((p) => !isOwnRecord(p)).sort(byDepthThenName);

  const lines: string[] = ["REPOSITORY MAP — names only, no contents. Read a file before relying on what it holds."];
  lines.push(`Folder: ${dir}`);

  if (all.length === 0) {
    lines.push(
      "The folder is EMPTY (nothing but files that are ignored or Lampcode's own records). " +
        "This is a new project: there is nothing to read first, and whatever you create is its start.",
    );
    return { text: lines.join("\n"), fileCount: 0, listed: 0, source, countIsFloor };
  }

  lines.push(
    `${countIsFloor ? `At least ${all.length}` : all.length} file(s), listed from ` +
      (source === "git"
        ? "git (tracked and untracked, minus what .gitignore excludes)."
        : `a walk of the folder (not a git repository; skipped ${[...WALK_SKIP_DIRS].filter((d) => d !== ".lampcode").join(", ")}).`),
  );

  const present = new Set(all);
  const instructions = INSTRUCTION_FILES.filter((f) => present.has(f));
  if (instructions.length > 0) {
    // LAMPCODE.md, AGENTS.md and CLAUDE.md are put in front of the model in
    // full by the task itself (project-memory.ts, M6), so telling it to go and
    // read them again would spend a round on text it already has.
    const inlined = instructions.filter((f) => (INLINED_INSTRUCTION_FILES as readonly string[]).includes(f));
    const toRead = instructions.filter((f) => !inlined.includes(f));
    lines.push(
      `Project instructions: ${instructions.join(", ")}.` +
        (inlined.length > 0 ? ` ${inlined.join(", ")} ${inlined.length === 1 ? "is" : "are"} shown under PROJECT INSTRUCTIONS above.` : "") +
        (toRead.length > 0
          ? ` Read ${toRead.join(", ")} before changing anything; ${toRead.length === 1 ? "it says" : "they say"} how this project wants to be worked on.`
          : ""),
    );
  }

  const lockfile = LOCKFILES.find(([f]) => present.has(f));
  if (lockfile) lines.push(`Package manager: ${lockfile[1]} (${lockfile[0]} is present).`);
  const pkg = present.has("package.json") ? await readPackageJson(dir) : [];
  if (pkg.length > 0) lines.push("package.json:", ...pkg.map((l) => `  ${l}`));
  const manifests = OTHER_MANIFESTS.filter((f) => present.has(f));
  if (manifests.length > 0) lines.push(`Other manifests: ${manifests.join(", ")}.`);

  // Per top-level directory, how many files it holds — the shape of the
  // project in a dozen lines, even when the path list below is capped.
  const perTop = new Map<string, number>();
  for (const p of all) {
    const slash = p.indexOf("/");
    if (slash > 0) perTop.set(p.slice(0, slash), (perTop.get(p.slice(0, slash)) ?? 0) + 1);
  }
  if (perTop.size > 0) {
    lines.push("Top-level directories (file counts):");
    for (const [d, n] of [...perTop.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)) {
      lines.push(`  ${d}/ ${n}`);
    }
    if (perTop.size > 25) lines.push(`  …and ${perTop.size - 25} more directories`);
  }

  lines.push("Files:");
  // The header has a budget too: a package.json with eighty scripts must not
  // push the map past its cap. Cut with a marker, and list no paths at all —
  // the header is the summary, and glob is one call away.
  let head = lines.join("\n");
  const headBudget = maxChars - 200;
  if (head.length > headBudget) {
    head = `${head.slice(0, Math.max(0, headBudget - 80))}\n  …(the map's summary was cut here to fit its budget)\nFiles:`;
  }
  let body = "";
  let listed = 0;
  for (const p of all) {
    if (listed >= maxPaths) break;
    const next = `  ${p}\n`;
    // Leave room for the closing sentence below.
    if (head.length + body.length + next.length > maxChars - 200) break;
    body += next;
    listed += 1;
  }
  const rest = all.length - listed;
  const tail =
    rest > 0
      ? `  …and ${countIsFloor ? "at least " : ""}${rest} more file(s) not listed here. Use glob or grep to find them — this list is a sample, not the project.`
      : "  (every file is listed)";
  return {
    text: `${head}\n${body}${tail}`,
    fileCount: all.length,
    listed,
    source,
    countIsFloor,
  };
}
