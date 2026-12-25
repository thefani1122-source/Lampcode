/**
 * A real record store for a suite: the folder's PGlite database, opened the
 * way the terminal and the window open it (src/cli/project-records.ts), under
 * a temporary HOME so nothing lands in the real ~/.lampcode.
 *
 * Not a suite itself, so it is not in the test chain.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Points HOME (and USERPROFILE) at a fresh temporary directory and returns it.
 *  Call it before anything reads the home directory. */
export function isolateHome(label = "lampcode-test-home-"): string {
  const home = mkdtempSync(join(tmpdir(), label));
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  return home;
}

export interface TempRecords {
  readonly identity: { readonly userId: string; readonly projectId: string };
  close(): Promise<void>;
}

/** Opens `projectDir`'s records and installs the web store over them. */
export async function openTempRecords(projectDir: string): Promise<TempRecords> {
  const { openProjectRecords } = await import("../../src/cli/project-records.js");
  const { setBuildStore } = await import("../../src/server/build-store.js");
  const { postgresBuildStore } = await import("../../src/server/build-store-postgres.js");
  const records = await openProjectRecords(projectDir, () => undefined);
  const restoreStore = setBuildStore(postgresBuildStore);
  return {
    identity: records.identity,
    close: async () => {
      restoreStore();
      await records.close();
    },
  };
}
