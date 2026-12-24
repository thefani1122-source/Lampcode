/**
 * The terminal's skill and plugin library (2026-12-24) — the SkillLibrary the
 * web keeps in Postgres, kept here as one file per item:
 *
 *   ~/.lampcode/skills/<id>.json    an installed skill (SKILL.md + references)
 *   ~/.lampcode/plugins/<id>.json   an installed plugin package snapshot
 *
 * Per user across projects, like ~/.lampcode/tools. The rules this file keeps:
 *
 * - A write goes to a temp file and is renamed into place, mode 600, so a
 *   reader never sees half a record.
 * - A record that cannot be parsed, has the wrong shape, or whose content no
 *   longer matches its stored hash is DAMAGED, never absent: reading it throws
 *   LocalLibraryDamagedError naming the file, a listing names it, and nothing
 *   overwrites it. A file a person or a program edited by hand is the case the
 *   hash is there for — the content handed to a model is the content installed.
 * - `userId` is honoured: a record saved for another user is not returned.
 * - An id reaches the disk only after it is checked to be a UUID, so a model-
 *   supplied id cannot name a path.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseUserSkillPackage } from "../agents/user-skills.js";
import { pluginContentHash } from "../agents/user-plugins.js";
import type { LibraryListing, LibraryPlugin, LibrarySkill, SkillLibrary } from "../agents/skill-library.js";

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class LocalLibraryDamagedError extends Error {
  constructor(readonly path: string, detail: string) {
    super(`the record at ${path} is damaged (${detail}). Nothing was loaded or overwritten; remove that file to install it again.`);
    this.name = "LocalLibraryDamagedError";
  }
}

export function libraryRoots(home: string = homedir()): { skills: string; plugins: string } {
  return { skills: join(home, ".lampcode", "skills"), plugins: join(home, ".lampcode", "plugins") };
}

let writeCounter = 0;
async function writeAtomic(path: string, text: string): Promise<void> {
  writeCounter += 1;
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${writeCounter}`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, path);
}

type Stored<T> = { userId: string; record: T };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrMap = (v: unknown): v is Record<string, string> => isObj(v) && Object.values(v).every((x) => typeof x === "string");

function checkSkill(path: string, raw: unknown): Stored<LibrarySkill> {
  if (!isObj(raw) || typeof raw["userId"] !== "string" || !isObj(raw["record"])) throw new LocalLibraryDamagedError(path, "not a skill record");
  const r = raw["record"];
  for (const k of ["id", "slug", "name", "description", "version", "content", "contentHash", "source", "createdAt", "updatedAt"]) {
    if (typeof r[k] !== "string") throw new LocalLibraryDamagedError(path, `field ${k} is missing`);
  }
  if (typeof r["revision"] !== "number" || typeof r["enabled"] !== "boolean" || !isStrMap(r["resources"]) || !Array.isArray(r["resourcePaths"])) {
    throw new LocalLibraryDamagedError(path, "fields have the wrong type");
  }
  let hash: string;
  try {
    hash = parseUserSkillPackage(r["content"] as string, r["resources"]).contentHash;
  } catch (err) {
    throw new LocalLibraryDamagedError(path, `its SKILL.md no longer parses: ${(err as Error).message}`);
  }
  if (hash !== r["contentHash"]) throw new LocalLibraryDamagedError(path, "its content does not match the hash saved at install");
  return raw as unknown as Stored<LibrarySkill>;
}

function checkPlugin(path: string, raw: unknown): Stored<LibraryPlugin> {
  if (!isObj(raw) || typeof raw["userId"] !== "string" || !isObj(raw["record"])) throw new LocalLibraryDamagedError(path, "not a plugin record");
  const r = raw["record"];
  for (const k of ["id", "pluginId", "name", "description", "version", "publisher", "license", "repository", "sourceCommit", "contentHash", "installedAt", "updatedAt"]) {
    if (typeof r[k] !== "string") throw new LocalLibraryDamagedError(path, `field ${k} is missing`);
  }
  if (typeof r["revision"] !== "number" || typeof r["enabled"] !== "boolean" || !isObj(r["manifest"]) || !isStrMap(r["files"]) ||
      !Array.isArray(r["capabilities"]) || !Array.isArray(r["previousVersions"])) {
    throw new LocalLibraryDamagedError(path, "fields have the wrong type");
  }
  if (pluginContentHash(r["manifest"], r["files"]) !== r["contentHash"]) {
    throw new LocalLibraryDamagedError(path, "its files do not match the hash saved at install");
  }
  return raw as unknown as Stored<LibraryPlugin>;
}

async function readRecord<T>(path: string, check: (p: string, raw: unknown) => Stored<T>): Promise<Stored<T> | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new LocalLibraryDamagedError(path, `it could not be read: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LocalLibraryDamagedError(path, "it is not valid JSON");
  }
  return check(path, parsed);
}

async function listRecords<T>(dir: string, userId: string, check: (p: string, raw: unknown) => Stored<T>): Promise<LibraryListing<T>> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { items: [], damaged: [] };
    return { items: [], damaged: [`${dir} could not be read: ${(err as Error).message}`] };
  }
  const items: T[] = [];
  const damaged: string[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json") || !ID_RE.test(name.slice(0, -5))) continue;
    try {
      const stored = await readRecord(join(dir, name), check);
      if (stored && stored.userId === userId) items.push(stored.record);
    } catch (err) {
      damaged.push(err instanceof LocalLibraryDamagedError ? err.message : `${join(dir, name)}: ${(err as Error).message}`);
    }
  }
  return { items, damaged };
}

export interface LocalSkillLibraryOptions {
  home?: string;
}

export function createLocalSkillLibrary(options: LocalSkillLibraryOptions = {}): SkillLibrary {
  const roots = libraryRoots(options.home ?? homedir());
  const pathFor = (dir: string, id: string): string | null => (ID_RE.test(id) ? join(dir, `${id}.json`) : null);

  const save = async <T extends { id: string }>(dir: string, userId: string, record: T): Promise<void> => {
    const path = pathFor(dir, record.id);
    if (!path) throw new Error("a library record id must be a UUID");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeAtomic(path, JSON.stringify({ userId, record } satisfies Stored<T>, null, 2));
  };
  const get = async <T>(dir: string, userId: string, id: string, check: (p: string, raw: unknown) => Stored<T>): Promise<T | null> => {
    const path = pathFor(dir, id);
    if (!path) return null;
    const stored = await readRecord(path, check);
    return stored && stored.userId === userId ? stored.record : null;
  };
  // Removal checks OWNERSHIP, not integrity: a damaged record's own message
  // names uninstall as the remedy, so a hash mismatch must not block it. A file
  // too broken to say whose it is stays put, for the person to remove by hand.
  const remove = async (dir: string, userId: string, id: string): Promise<boolean> => {
    const path = pathFor(dir, id);
    if (!path) return false;
    let owner: unknown;
    try {
      owner = (JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>)["userId"];
    } catch {
      return false;
    }
    if (owner !== userId) return false;
    await rm(path, { force: true });
    return true;
  };

  return {
    where: "machine",
    location: roots,
    listSkills: (userId) => listRecords(roots.skills, userId, checkSkill),
    getSkill: (userId, id) => get(roots.skills, userId, id, checkSkill),
    findSkillBySlug: async (userId, slug) => {
      const { items } = await listRecords(roots.skills, userId, checkSkill);
      return items.find((s) => s.slug === slug) ?? null;
    },
    saveSkill: (userId, skill) => save(roots.skills, userId, skill),
    removeSkill: (userId, id) => remove(roots.skills, userId, id),
    listPlugins: (userId) => listRecords(roots.plugins, userId, checkPlugin),
    getPlugin: (userId, id) => get(roots.plugins, userId, id, checkPlugin),
    findPluginByPluginId: async (userId, pluginId) => {
      const { items } = await listRecords(roots.plugins, userId, checkPlugin);
      return items.find((p) => p.pluginId === pluginId) ?? null;
    },
    savePlugin: (userId, plugin) => save(roots.plugins, userId, plugin),
    removePlugin: (userId, id) => remove(roots.plugins, userId, id),
  };
}

/** A fresh record id. */
export const newLibraryId = (): string => randomUUID();
