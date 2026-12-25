/**
 * The embedded Postgres the desktop window's engine runs the web's routes on.
 *
 * One database per project folder, at `<project>/.lampcode/db`, holding the
 * web product's own schema (`src/db/local-schema.ts`, generated from
 * `src/db/schema.ts`). So the routes, their queries and the Drizzle build store
 * are the web's, unchanged; only the driver underneath differs.
 *
 * Three rules, each from a way this goes wrong on a person's machine:
 *
 * - **One process at a time.** PGlite is single-process; two engines on one
 *   data directory corrupt it. A lock file holding the pid is taken with
 *   `wx`; a live holder is a REFUSAL naming it, a dead one is cleared.
 * - **Created whole or not at all.** The schema goes in inside one
 *   transaction, so a crash mid-creation leaves no half-made database that a
 *   later start would read as complete.
 * - **A schema this version did not write is set aside, never read as its
 *   own.** There is no migration path yet (the web's numbered SQL files do not
 *   apply in order — see the generator). Reading an older database with newer
 *   queries fails at the first changed column, mid-build. So it is renamed
 *   aside, kept, and named in what this returns — the folder's code is
 *   untouched, only the conversation records start fresh.
 */
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { LOCAL_SCHEMA_HASH, LOCAL_SCHEMA_SQL } from "../db/local-schema.js";
import { stateDirs } from "../preview/project-state.js";

export class LocalDatabaseBusyError extends Error {
  constructor(readonly dataDir: string, readonly pid: number) {
    super(
      `Another Lampcode engine (process ${pid}) has this folder's database open (${dataDir}). ` +
        `Close the other window for this folder, or stop that process, and try again.`,
    );
    this.name = "LocalDatabaseBusyError";
  }
}

export interface LocalDatabase {
  /** A Drizzle `PgDatabase` over the web's schema; install it with `setDatabase`. */
  readonly db: unknown;
  readonly dataDir: string;
  /** True when this start created the database. */
  readonly created: boolean;
  /** Where an older database was moved, when one was set aside. */
  readonly setAside: string | null;
  close(): Promise<void>;
}

const META_TABLE = "lampcode_local_meta";

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function takeLock(lockPath: string, dataDir: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(lockPath, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const holder = Number(readFileSync(lockPath, "utf8").trim());
      if (processAlive(holder) && holder !== process.pid) throw new LocalDatabaseBusyError(dataDir, holder);
      rmSync(lockPath, { force: true });
    }
  }
  throw new Error(`Could not take the lock on ${dataDir}.`);
}

/** Databases THIS process has open. The lock file cannot say so: it holds a
 *  pid, and a pid that is this process's own is also what a stale lock left by
 *  an earlier process with a recycled pid looks like. */
const openHere = new Set<string>();

export async function openLocalDatabase(dataDir: string): Promise<LocalDatabase> {
  mkdirSync(dirname(dataDir), { recursive: true, mode: 0o700 });
  // Another process first, so its refusal names THAT process; then this one.
  // A second open here must not release the lock: the first open owns it.
  const releaseLock = takeLock(`${dataDir}.lock`, dataDir);
  if (openHere.has(dataDir)) throw new LocalDatabaseBusyError(dataDir, process.pid);
  openHere.add(dataDir);
  const release = (): void => {
    openHere.delete(dataDir);
    releaseLock();
  };
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const schema = await import("../db/schema.js");

    let setAside: string | null = null;
    let pg = new PGlite(dataDir);
    const stored = await readSchemaHash(pg);
    if (stored !== null && stored !== LOCAL_SCHEMA_HASH) {
      await pg.close();
      setAside = `${dataDir}-${stored.slice(0, 8)}-${Date.now()}`;
      renameSync(dataDir, setAside);
      pg = new PGlite(dataDir);
    }
    const created = stored === null || setAside !== null;
    if (created) {
      await pg.transaction(async (tx) => {
        await tx.exec(LOCAL_SCHEMA_SQL);
        await tx.exec(`CREATE TABLE ${META_TABLE} (key text PRIMARY KEY, value text NOT NULL)`);
        await tx.query(`INSERT INTO ${META_TABLE} (key, value) VALUES ('schema_hash', $1)`, [LOCAL_SCHEMA_HASH]);
      });
    }
    const db = drizzle(pg, { schema });
    return {
      db,
      dataDir,
      created,
      setAside,
      close: async () => {
        try {
          await pg.close();
        } finally {
          release();
        }
      },
    };
  } catch (err) {
    release();
    throw err;
  }
}

async function readSchemaHash(pg: import("@electric-sql/pglite").PGlite): Promise<string | null> {
  const exists = await pg.query<{ present: boolean }>(
    `SELECT to_regclass('public.${META_TABLE}') IS NOT NULL AS present`,
  );
  if (!exists.rows[0]?.present) {
    // A database with tables but no meta row is not one this module made —
    // and not empty either. Treat it as foreign rather than as fresh.
    const tables = await pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'",
    );
    return (tables.rows[0]?.n ?? 0) > 0 ? "unknown-schema" : null;
  }
  const row = await pg.query<{ value: string }>(`SELECT value FROM ${META_TABLE} WHERE key = 'schema_hash'`);
  return row.rows[0]?.value ?? "unknown-schema";
}

export function localDatabaseDir(projectDir: string): string {
  return stateDirs.database(projectDir);
}


