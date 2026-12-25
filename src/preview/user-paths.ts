/**
 * Which paths in the USER'S OWN folder are not the model's to change.
 *
 * Its own module, importing nothing, because two layers need the same answer
 * and neither may import the other: the local driver enforces it on every
 * write (the door), and `e2b-service.ts` asks it BEFORE a write so a tool can
 * refuse cleanly instead of half-writing a batch (the sign on the door). The
 * service never imports a concrete driver — that is the seam's rule.
 *
 * Added 2026-12-21. See `ProtectedPathError` in `local-driver.ts` for why each
 * kind of path is here.
 */

const ENV_DOCUMENTATION = /^\.env\.(example|sample|template)$/;

/** Why `relPath` (relative to the project) may not be written, or null. */
export function protectedPathReason(relPath: string): string | null {
  const parts = relPath.split(/[\\/]+/).filter((p) => p !== "" && p !== ".");
  const base = parts[parts.length - 1] ?? "";
  if (parts.includes(".git")) return "it is inside the repository's .git directory";
  // Since 2026-12-25 Lampcode's records live outside the folder; `.lampcode/`
  // is the person's configuration for it (skills, LAMPCODE.md), which the
  // agent reads and the person edits — and records an older version left there.
  if (parts[0] === ".lampcode") return "it is the person's Lampcode configuration for this folder (skills, LAMPCODE.md), which is theirs to edit";
  if ((base === ".env" || base.startsWith(".env.")) && !ENV_DOCUMENTATION.test(base)) {
    return "it holds the project's secrets, which are yours to edit — write .env.example to document a variable instead";
  }
  return null;
}

