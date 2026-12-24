/**
 * What changed in the user's folder during a turn, whoever changed it —
 * 2026-12-22.
 *
 * The turn journal records every change made through write_files, edit_file
 * and delete_file. A change made by a COMMAND (`sed -i`, a code generator, a
 * formatter, `cargo new`) was invisible to it, so a turn that changed code that
 * way ran no checks and could be recorded `success` with nothing measured. A
 * snapshot taken before the turn — size and mtime of every project file, from
 * the same list the repository map uses, so ignored build output and caches are
 * not in it — and compared afterwards closes that, without asking the command
 * what it did.
 *
 * It is a DETECTOR, not a record: it cannot say what a file held before, so
 * these changes are reported as not reversible by undo (the journal already
 * names the command). Artefacts a test run leaves behind outside the ignore
 * rules (`.coverage`, `*.pyc`, logs) are not counted, so running the tests in
 * a question turn does not turn it into a change.
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { listProjectPaths } from "./repo-map.js";

export interface FolderSnapshot {
  readonly files: ReadonlyMap<string, string>;
  /** False when the listing was cut off: a diff then cannot see past the cap. */
  readonly complete: boolean;
}

/** Leftovers of running a project, not changes to it. */
const ARTEFACT = /(?:^|\/)(?:\.coverage(?:\..*)?|coverage\.xml|\.DS_Store|Thumbs\.db|npm-debug\.log.*|yarn-error\.log)$|\.(?:pyc|pyo|log|tsbuildinfo)$/;

export async function snapshotFolder(dir: string): Promise<FolderSnapshot> {
  const listed = await listProjectPaths(dir);
  const files = new Map<string, string>();
  await Promise.all(
    listed.paths
      .filter((p) => !ARTEFACT.test(p))
      .map(async (p) => {
        try {
          const st = await stat(join(dir, p));
          if (st.isFile()) files.set(p, `${st.size}:${st.mtimeMs}`);
        } catch {
          // Listed and gone (a tracked file deleted before the turn): absent.
        }
      }),
  );
  return { files, complete: !listed.floor };
}

/** Paths added, changed or removed since `before`, sorted. */
/**
 * Whether `path` was absent when `before` was taken, as far as can be KNOWN.
 *
 * A snapshot lists only what the project listing shows, which leaves out
 * ignored files, so "not in the snapshot" alone does not mean "did not
 * exist". It is read as absence only when the snapshot was complete AND the
 * path is listed NOW — which means the listing does not ignore it, so it
 * would have been in the snapshot had it existed then.
 */
export function absentInSnapshot(dir: string, before: FolderSnapshot): (path: string) => Promise<boolean> {
  return async (path) => {
    if (!before.complete || before.files.has(path) || ARTEFACT.test(path)) return false;
    const now = await snapshotFolder(dir);
    return now.complete && now.files.has(path);
  };
}

export async function changedSince(dir: string, before: FolderSnapshot): Promise<string[]> {
  const now = await snapshotFolder(dir);
  const out = new Set<string>();
  for (const [p, sig] of now.files) if (before.files.get(p) !== sig) out.add(p);
  for (const p of before.files.keys()) if (!now.files.has(p)) out.add(p);
  return [...out].sort();
}
