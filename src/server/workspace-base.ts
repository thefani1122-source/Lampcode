import { accessSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Where build scratch directories live.
 *
 * WHY THIS EXISTS — measured 2026-11-29. Both call sites hard-coded
 * `join(process.cwd(), "workspace")`, which is fine on a VM and fatal on
 * Railway, where the app runs from a read-only `/app`:
 *
 *   build_failed  reason="EACCES: permission denied, mkdir '/app/workspace'"
 *
 * The build had already run the model, called tools and spent real money by
 * the time it hit this, so it failed late and expensively.
 *
 * Resolution order, decided once at startup:
 *   1. `WORKSPACE_BASE`, if set — an operator who mounts a disk gets to say so.
 *   2. `<cwd>/workspace`, but only if the working directory is actually
 *      writable. Checked, not assumed; that assumption is the bug.
 *   3. `<tmpdir>/lampcode-workspace`, which every container has.
 *
 * Falling back to tmp loses nothing: this directory was always ephemeral —
 * a redeploy wipes it either way — and project files are synced to Supabase
 * Storage, which exists for exactly that reason.
 */
function resolveWorkspaceBase(): string {
  const configured = process.env["WORKSPACE_BASE"]?.trim();
  if (configured) return configured;

  const cwdWorkspace = join(process.cwd(), "workspace");
  try {
    accessSync(process.cwd(), constants.W_OK);
    return cwdWorkspace;
  } catch {
    const fallback = join(tmpdir(), "lampcode-workspace");
    console.warn(
      `[workspace] ${process.cwd()} is not writable — using ${fallback}. ` +
        "Set WORKSPACE_BASE to choose somewhere else.",
    );
    return fallback;
  }
}

export const WORKSPACE_BASE = resolveWorkspaceBase();

/** The resolution rule on its own, so it can be exercised without the server. */
export function pickWorkspaceBase(
  configured: string | undefined,
  cwd: string,
  cwdWritable: boolean,
  tmp: string,
): string {
  const trimmed = configured?.trim();
  if (trimmed) return trimmed;
  return cwdWritable ? join(cwd, "workspace") : join(tmp, "lampcode-workspace");
}
