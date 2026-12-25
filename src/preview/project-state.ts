/**
 * Where Lampcode keeps what it writes about one folder: NEVER inside it.
 *
 * Until 2026-12-25 every record lived in `<project>/.lampcode/` — a 40 MB
 * database, copies of the person's files for undo, findings, unfinished work,
 * build scratch — behind a `.gitignore` of `*`. Git did not see it; everything
 * else did: Dropbox and OneDrive synced it, a zip of the folder or a Docker
 * build context carried it, an editor's file tree showed it. Claude Code keeps
 * the same kind of state in `~/.claude/projects/`, and the person's folder holds
 * only what the person wrote. This module is that rule, in one place:
 *
 *     ~/.lampcode/projects/<folder name>-<hash of its path>/
 *         folder.json     which folder this is, for a person reading the directory
 *         db/             the record database (terminal and window share it)
 *         checkpoints/    undo records
 *         memory/         findings.json, unfinished.json
 *         workspace/      build scratch (the e2b driver)
 *         scratch/        the agent's throwaway files: screenshots and the like
 *
 * `<project>/.lampcode/` is now the person's own project configuration — skills
 * and a `LAMPCODE.md` — the way `.claude/` is Claude Code's. Records an older
 * Lampcode left there are moved out once by `migrateLegacyState`.
 *
 * Imports nothing but Node, so every surface and every test can use it.
 */

import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

/** `~/.lampcode`. Read at call time, so a test that points HOME elsewhere is honoured. */
export function lampcodeHome(home: string = homedir()): string {
  return join(home, ".lampcode");
}

/**
 * The folder's directory name under `projects/`: readable, and unique per path.
 * The hash is over the RESOLVED path — the same rule `localIdentity` uses — and
 * case-folded on Windows, where `C:\Work` and `c:\work` are one folder.
 */
export function projectStateKey(projectDir: string): string {
  const full = resolve(projectDir);
  const hashed = process.platform === "win32" ? full.toLowerCase() : full;
  const hash = createHash("sha256").update(hashed).digest("hex").slice(0, 12);
  const name = basename(full).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 40) || "folder";
  return `${name}-${hash}`;
}

export function projectStateDir(projectDir: string, home: string = homedir()): string {
  return join(lampcodeHome(home), "projects", projectStateKey(projectDir));
}

/** The pieces, so no caller spells a sub-path itself. */
export const stateDirs = {
  database: (projectDir: string): string => join(projectStateDir(projectDir), "db"),
  checkpoints: (projectDir: string): string => join(projectStateDir(projectDir), "checkpoints"),
  memory: (projectDir: string): string => join(projectStateDir(projectDir), "memory"),
  workspace: (projectDir: string): string => join(projectStateDir(projectDir), "workspace"),
  scratch: (projectDir: string): string => join(projectStateDir(projectDir), "scratch"),
};

/**
 * Creates the folder's state directory (owner-only) and its `folder.json`.
 * Called by every writer before it writes; cheap after the first time.
 */
export async function ensureProjectStateDir(projectDir: string): Promise<string> {
  const dir = projectStateDir(projectDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, "folder.json");
  try {
    await lstat(marker);
  } catch {
    await writeFile(marker, JSON.stringify({ version: 1, path: resolve(projectDir) }, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
  }
  return dir;
}

// ── Records an older Lampcode left inside the folder ─────────────────────────

/** The `.gitignore` older versions wrote into `<project>/.lampcode/`. */
export const LEGACY_GITIGNORE = "# Lampcode's records for this project, kept out of git.\n*\n";

/** What an older Lampcode wrote there, and where each one goes now. Anything
 *  not named here is the person's own and is left exactly where it is. */
const LEGACY_ENTRIES: ReadonlyArray<{ readonly test: (name: string) => boolean; readonly to: (name: string) => string }> = [
  { test: (n) => n === "db" || /^db-[0-9a-z-]+$/.test(n), to: (n) => n },
  { test: (n) => n === "checkpoints", to: (n) => n },
  { test: (n) => n === "memory", to: (n) => n },
  { test: (n) => n === "workspace", to: (n) => n },
  { test: (n) => n === "shots", to: () => join("scratch", "shots") },
  // The terminal's old JSON record store. Kept, not imported: the terminal and
  // the window now share the database, and these rows predate it.
  { test: (n) => n === "sessions" || n === "projects" || n === "messages", to: (n) => join("legacy-records", n) },
];

export interface LegacyMigration {
  /** Entries moved, as `from → to`. */
  readonly moved: readonly string[];
  /** Entries left in the folder, each with the reason. */
  readonly left: readonly string[];
  /** True when `<project>/.lampcode/` itself was removed (it held only records). */
  readonly removedFolder: boolean;
  /** Set when nothing was attempted, with the reason. */
  readonly skipped: string | null;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** rename, or copy-then-remove when the home directory is on another disk. */
async function move(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await cp(from, to, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
    await rm(from, { recursive: true, force: true });
  }
}

/**
 * Moves the records an older Lampcode wrote into `<project>/.lampcode/` to
 * the folder's state directory. Never overwrites: an entry whose destination
 * already exists stays where it is and is reported. Never touches anything it
 * does not recognise. Skips entirely while an older engine still holds the
 * database there, because moving a database out from under its process is how
 * a record gets corrupted.
 */
export async function migrateLegacyState(projectDir: string): Promise<LegacyMigration> {
  const legacy = join(resolve(projectDir), ".lampcode");
  let names: string[];
  try {
    names = await readdir(legacy);
  } catch {
    return { moved: [], left: [], removedFolder: false, skipped: null };
  }

  const lock = join(legacy, "db.lock");
  if (names.includes("db.lock")) {
    const holder = Number((await readFile(lock, "utf8").catch(() => "")).trim());
    if (processAlive(holder) && holder !== process.pid) {
      return {
        moved: [],
        left: [],
        removedFolder: false,
        skipped: `an older Lampcode (process ${holder}) still has ${legacy}/db open; close it and the records move on the next start`,
      };
    }
    await rm(lock, { force: true });
    names = names.filter((n) => n !== "db.lock");
  }

  const state = await ensureProjectStateDir(projectDir);
  const moved: string[] = [];
  const left: string[] = [];
  for (const name of names.sort()) {
    if (name === ".gitignore") continue;
    const rule = LEGACY_ENTRIES.find((r) => r.test(name));
    if (rule === undefined) {
      left.push(`${name} (not something Lampcode wrote)`);
      continue;
    }
    const target = join(state, rule.to(name));
    if (await exists(target)) {
      left.push(`${name} (${target} already exists, so nothing was overwritten)`);
      continue;
    }
    try {
      await mkdir(join(target, ".."), { recursive: true, mode: 0o700 });
      await move(join(legacy, name), target);
      moved.push(`${join(legacy, name)} → ${target}`);
    } catch (err) {
      left.push(`${name} (it could not be moved: ${err instanceof Error ? err.message : String(err)})`);
    }
  }

  // The folder goes only when what is left is exactly the `.gitignore` an
  // older Lampcode wrote. A `.gitignore` the person edited stays, and so does
  // the folder holding it.
  let removedFolder = false;
  if (left.length === 0) {
    const rest = await readdir(legacy).catch(() => ["?"]);
    const ignore = join(legacy, ".gitignore");
    const ours = rest.length === 1 && rest[0] === ".gitignore" && (await readFile(ignore, "utf8").catch(() => "")) === LEGACY_GITIGNORE;
    if (ours) await rm(ignore, { force: true });
    if (ours || rest.length === 0) {
      await rmdir(legacy).then(
        () => (removedFolder = true),
        () => undefined,
      );
    }
  }
  return { moved, left, removedFolder, skipped: null };
}

/** The lines a terminal prints about a migration; none when nothing happened. */
export function describeMigration(m: LegacyMigration, projectDir: string): string[] {
  if (m.skipped !== null) return [`Lampcode's older records in this folder were not moved: ${m.skipped}.`];
  if (m.moved.length === 0 && m.left.length === 0) return [];
  const out: string[] = [];
  if (m.moved.length > 0) {
    out.push(
      `Moved Lampcode's records for this folder out of it, to ${projectStateDir(projectDir)} ` +
        `(${m.moved.length} item(s)). Your files were not touched.`,
    );
  }
  if (m.left.length > 0) out.push(`Left in ${join(resolve(projectDir), ".lampcode")}: ${m.left.join("; ")}.`);
  return out;
}
