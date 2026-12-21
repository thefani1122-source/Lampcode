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
  if (parts[0] === ".lampcode") return "it holds Lampcode's own records for this project";
  if ((base === ".env" || base.startsWith(".env.")) && !ENV_DOCUMENTATION.test(base)) {
    return "it holds the project's secrets, which are yours to edit — write .env.example to document a variable instead";
  }
  return null;
}

