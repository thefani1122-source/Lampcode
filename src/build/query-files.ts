/**
 * Which files a QUESTION (the query path) can read when no sandbox is running.
 *
 * The query path never starts a sandbox: a question should not boot a VM. Its
 * reads therefore came from `existingFiles`, which `loadProjectFiles` caps at
 * 60,000 characters because it was written as a BUILD's edit context — and an
 * ordinary Next.js project is larger than that. Every file past the cap fell
 * through to the sandbox, found none, and the model was told the sandbox was
 * "still starting". Reported from the product on 2026-12-24 as the model
 * saying it could not read files at all.
 *
 * The project's files are already synced to Supabase Storage on every write,
 * so a question reads that saved copy WHOLE. It is the user's own project,
 * read by the server that already holds it, so no new kind of request leaves
 * anything. Nothing here is used for a build: a build has a sandbox and its
 * own, deliberately bounded, edit context.
 */

export interface QueryFiles {
  files: Record<string, string>;
  /** True when `files` includes the saved copy, so the tools can say so. */
  savedCopy: boolean;
  /** Why the saved copy was not used, when it was wanted and failed. */
  unavailable?: string;
}

export async function queryProjectFiles(args: {
  projectId: string;
  inUserFolder: boolean;
  liveSandbox: boolean;
  existing: Record<string, string>;
  download: (projectId: string) => Promise<Record<string, string>>;
}): Promise<QueryFiles> {
  // The user's own folder IS the project, and a live sandbox serves every
  // read itself; neither needs a second copy.
  if (args.inUserFolder || args.liveSandbox) return { files: args.existing, savedCopy: false };
  try {
    const stored = await args.download(args.projectId);
    if (Object.keys(stored).length === 0) return { files: args.existing, savedCopy: false };
    // Storage is written on every change, so where both hold a path the saved
    // copy is the newer one.
    return { files: { ...args.existing, ...stored }, savedCopy: true };
  } catch (err) {
    return {
      files: args.existing,
      savedCopy: false,
      unavailable: err instanceof Error ? err.message : String(err),
    };
  }
}
