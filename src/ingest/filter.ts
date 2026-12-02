/**
 * What of a repository is worth holding, and how much of it fits.
 *
 * Filtering is what makes ingestion possible at all: a checked-out repository
 * is mostly not source. node_modules, a build output, a lockfile and a few
 * images routinely outweigh the code by an order of magnitude, and none of it
 * answers a question about the code.
 *
 * The caps are derived from measurement, not taste. On real TypeScript, RSS
 * grows roughly 37 MB per megabyte of source:
 *
 *      source    files    RSS
 *      2.2 MB      189    230 MB
 *      8.8 MB      756    511 MB
 *     17.6 MB     1512    790 MB
 *
 * and the Railway container reports MEMORY_LIMIT_GB 1, with the server already
 * at 143 MB idle and 377 MB at peak. 10 MB of source is therefore about 370 MB
 * of analysis state, which fits beside the server and one other warm project.
 * Raising it is a hosting decision — more memory — not a code change.
 */

export interface IngestCaps {
  /** Most files to hold. */
  maxFiles: number;
  /** Most total bytes to hold. */
  maxBytes: number;
  /** Largest single file to hold. A generated bundle is not worth 4 MB of budget. */
  maxFileBytes: number;
}

export const DEFAULT_CAPS: IngestCaps = {
  maxFiles: 1_500,
  maxBytes: 10 * 1024 * 1024,
  maxFileBytes: 512 * 1024,
};

/** Directories that are never source, wherever they appear in the tree. */
const EXCLUDED_DIRS = new Set([
  ".git", ".hg", ".svn",
  "node_modules", "bower_components", "vendor",
  "dist", "build", "out", "output", "public/build",
  ".next", ".nuxt", ".svelte-kit", ".astro", ".output", ".vercel", ".netlify",
  "coverage", ".nyc_output",
  "target", "bin", "obj",
  "__pycache__", ".venv", "venv", ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache",
  ".gradle", ".idea", ".vscode", ".cache", ".turbo", ".parcel-cache",
  "Pods", "DerivedData",
]);

/** Extensions whose contents no text analysis can use. */
const EXCLUDED_EXT = new Set([
  // images
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp", "avif", "tiff", "psd", "ai",
  // fonts
  "woff", "woff2", "ttf", "otf", "eot",
  // media
  "mp3", "mp4", "wav", "ogg", "webm", "mov", "avi", "mkv", "flac", "m4a",
  // archives and binaries
  "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar",
  "exe", "dll", "so", "dylib", "bin", "o", "a", "class", "jar", "wasm",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  // databases and model weights
  "db", "sqlite", "sqlite3", "mdb", "pack", "idx", "onnx", "pt", "pth", "safetensors",
  // maps and compiled artefacts
  "map", "pyc", "pyo", "lock",
]);

/** Files that are never worth the budget, matched on the whole basename. */
const EXCLUDED_NAMES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock",
  "poetry.lock", "Pipfile.lock", "Gemfile.lock", "composer.lock", "Cargo.lock",
  "go.sum", "npm-shrinkwrap.json",
  ".ds_store", "thumbs.db",
]);

/** A bundle, however it is named. */
const MINIFIED_RE = /\.(?:min|bundle|chunk)\.[a-z0-9]+$/i;

/**
 * An environment file may hold live credentials, so it is never ingested —
 * regardless of whether it would be useful. `.env.example` is fine and
 * deliberately allowed: it documents the NAMES, which is what a reader needs.
 */
const ENV_FILE_RE = /(?:^|\/)\.env(?!\.example$|\.sample$|\.template$)(?:\.|$)/i;

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function extension(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** Whether this path's CONTENT is worth holding for analysis. */
export function isAnalyzablePath(rawPath: string): boolean {
  const path = rawPath.replace(/\\/g, "/").replace(/^\.?\//, "");
  if (path === "" || path.endsWith("/")) return false;
  // A path that climbs out of the tree is a bug or an attack, never a source file.
  if (path.split("/").some((part) => part === "." || part === "..")) return false;

  for (const part of path.split("/").slice(0, -1)) {
    if (EXCLUDED_DIRS.has(part)) return false;
    // A dotted directory is tooling state. `.github` is the exception worth
    // keeping: its workflows say how the project builds and tests.
    if (part.startsWith(".") && part !== ".github" && !EXCLUDED_DIRS.has(part)) return false;
  }

  const name = basename(path);
  if (EXCLUDED_NAMES.has(name) || EXCLUDED_NAMES.has(name.toLowerCase())) return false;
  if (ENV_FILE_RE.test(path)) return false;
  if (MINIFIED_RE.test(name)) return false;
  if (EXCLUDED_EXT.has(extension(path))) return false;
  return true;
}

export interface IngestEntry {
  path: string;
  bytes: number;
}

export interface IngestPlan {
  /** Paths to hold, in a deterministic order. */
  include: string[];
  /** Bytes the included paths account for. */
  bytes: number;
  /** Paths left out, with the reason, bounded so a report stays readable. */
  excluded: Array<{ path: string; reason: string }>;
  /** How many were left out in total, including those not listed. */
  excludedCount: number;
  /**
   * True when the REPOSITORY budget ran out — the file count or the total
   * bytes — so an arbitrary part of the tree is absent and a reference into it
   * is missing wholesale.
   *
   * Deliberately NOT set by the per-file cap: one oversized bundle being
   * skipped is a named, listed exclusion, not a budget running dry, and
   * conflating them would make this flag mean nothing. (Said explicitly
   * because a first draft of the test for it assumed the opposite.)
   */
  truncated: boolean;
  /** One sentence a caller can show, or undefined when nothing was left out. */
  summary?: string;
}

const MAX_LISTED_EXCLUSIONS = 20;

/**
 * Decide what to hold, deterministically, and say what was left out.
 *
 * Shallower paths come first when a cap bites, because a repository's own
 * source sits above its examples, fixtures and docs far more often than not.
 * It is a heuristic and it is stated as one: choosing by RELEVANCE needs a
 * question to be relevant to, which belongs to whatever asks, not here.
 */
export function planIngest(entries: IngestEntry[], caps: IngestCaps = DEFAULT_CAPS): IngestPlan {
  const excluded: Array<{ path: string; reason: string }> = [];
  let excludedCount = 0;
  const note = (path: string, reason: string): void => {
    excludedCount++;
    if (excluded.length < MAX_LISTED_EXCLUSIONS) excluded.push({ path, reason });
  };

  const eligible: IngestEntry[] = [];
  for (const entry of entries) {
    if (!isAnalyzablePath(entry.path)) {
      note(entry.path, "not source, or in a directory that never is");
      continue;
    }
    if (entry.bytes > caps.maxFileBytes) {
      note(entry.path, `${Math.round(entry.bytes / 1024)} KB, over the ${Math.round(caps.maxFileBytes / 1024)} KB per-file cap`);
      continue;
    }
    eligible.push(entry);
  }

  eligible.sort((a, b) => {
    const depth = a.path.split("/").length - b.path.split("/").length;
    return depth !== 0 ? depth : a.path.localeCompare(b.path);
  });

  const include: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const entry of eligible) {
    if (include.length >= caps.maxFiles || bytes + entry.bytes > caps.maxBytes) {
      truncated = true;
      note(entry.path, "over the repository budget");
      continue;
    }
    include.push(entry.path);
    bytes += entry.bytes;
  }

  const plan: IngestPlan = { include, bytes, excluded, excludedCount, truncated };
  if (excludedCount > 0) {
    plan.summary = truncated
      ? `Holding ${include.length} file(s), ${Math.round(bytes / 1024)} KB. This repository is larger than the ` +
        `${Math.round(caps.maxBytes / 1024 / 1024)} MB budget, so ${excludedCount} file(s) were left out and ` +
        `anything depending on them cannot be resolved. Say so rather than concluding a symbol is unused.`
      : `Holding ${include.length} file(s), ${Math.round(bytes / 1024)} KB. ${excludedCount} file(s) were skipped ` +
        `as non-source (build output, dependencies, binaries, lockfiles).`;
  }
  return plan;
}
