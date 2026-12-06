/**
 * The user's own inventory of self-authored tools, as a page can show it.
 *
 * WHY THIS IS SEPARATE FROM SKILLS. A self-authored tool is stored in the
 * `user_skills` table with `source = "self-authored"`, because it is the same
 * per-user library and the same ownership rules. It is NOT a skill:
 *
 *   - a skill is prose the model READS;
 *   - a tool is code the model RUNS, pinned by a content hash that is checked
 *     before every run (`self-tools.ts`, rule 2).
 *
 * That difference is the reason this module exists. `PUT /api/skills/:id`
 * rewrites a row's `content`, `resources` and `contentHash` from a SKILL.md
 * body. Pointed at a tool row, it would replace the tool's manifest, entry and
 * test files with skill references and re-pin the hash over them — so the tool
 * would be gone, and the thing left behind would carry its name and its
 * "passed its self-test" history. Tools are therefore shown and managed
 * somewhere else, and the skills routes refuse these rows.
 *
 * Everything here is pure: no database, no sandbox, no e2b import (CLAUDE.md
 * bite #9), so it has cases.
 *
 * THE RULE THIS FILE KEEPS. An empty `hosts` list is a STRONG claim — the
 * manifest says this tool gets no outbound network at all. A tool whose
 * manifest cannot be read has made no such claim. The two must never look the
 * same on screen, so an unreadable manifest yields `null`, not `[]`, and says
 * why. A capability that was never established is not a capability denied.
 */
import {
  MANIFEST_FILE,
  parseToolManifest,
  sanitiseDescription,
  sanitiseName,
  SELF_TOOL_SOURCE,
  type ToolRuntime,
  type WriteScope,
} from "./tool-manifest.js";

/** A row as the database holds it. Dates are left to the caller to format. */
export interface ToolInventoryRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  revision: number;
  enabled: boolean;
  contentHash: string;
  resources: Record<string, string> | null;
  resourcePaths: string[] | null;
}

/** A row as a page shows it. */
export interface ToolInventoryItem {
  id: string;
  slug: string;
  name: string;
  description: string;
  revision: number;
  enabled: boolean;
  /** The files that make up the tool. */
  files: string[];
  /** Enough of the hash to recognise a change, not enough to retype. */
  fingerprint: string;
  /** `null` when the manifest could not be read — never `[]`, see above. */
  hosts: string[] | null;
  /** Secret NAMES the runner injects. Never values. `null` as above. */
  secrets: string[] | null;
  runtime: ToolRuntime | null;
  writes: WriteScope | null;
  /** Set when the manifest could not be read, with the reason. */
  manifestProblem: string | null;
}

export function isSelfAuthored(source: string | null | undefined): boolean {
  return source === SELF_TOOL_SOURCE;
}

/**
 * Why a skill route turns a tool row away.
 *
 * It names the row's kind and where the row can be managed, because the
 * alternative — a bare 404 for a row the user can see — reads as data loss.
 */
export const TOOL_NOT_A_SKILL =
  "This is a tool the agent wrote and tested, not a skill document. " +
  "Editing it as a skill would overwrite its code and re-pin its verified hash. " +
  "Manage it on the Tools page instead.";

/**
 * Turn a stored row into what a page shows.
 *
 * The description is sanitised again on the way out even though it was
 * sanitised on the way in. It is third-party text that reaches two audiences —
 * the model's catalogue and a human's screen — and a row could have been
 * written by an older or a different path. Sanitising twice costs nothing;
 * trusting the column costs the one case this protects against.
 */
export function toToolInventoryItem(row: ToolInventoryRow): ToolInventoryItem {
  const resources = row.resources ?? {};
  const declared = row.resourcePaths ?? [];
  const files = (declared.length > 0 ? declared : Object.keys(resources)).slice().sort();

  const base = {
    id: row.id,
    slug: row.slug,
    name: sanitiseName(row.name) || row.slug,
    description: sanitiseDescription(row.description),
    revision: row.revision,
    enabled: row.enabled,
    files,
    fingerprint: row.contentHash.slice(0, 12),
  };

  const raw = resources[MANIFEST_FILE];
  if (typeof raw !== "string" || raw.trim() === "") {
    return {
      ...base,
      hosts: null, secrets: null, runtime: null, writes: null,
      manifestProblem: `no ${MANIFEST_FILE} is stored with this tool, so what it may reach is unknown`,
    };
  }

  const parsed = parseToolManifest(raw);
  if (!parsed.ok) {
    return {
      ...base,
      hosts: null, secrets: null, runtime: null, writes: null,
      manifestProblem: `its ${MANIFEST_FILE} could not be read: ${parsed.error}`,
    };
  }

  const m = parsed.manifest;
  return {
    ...base,
    // The manifest is the authority on what the tool IS, so its own name and
    // description win over the columns when both exist.
    name: m.name,
    description: m.description,
    hosts: m.capabilities.network.slice().sort(),
    secrets: m.capabilities.secrets.slice().sort(),
    runtime: m.runtime,
    writes: m.capabilities.writes,
    manifestProblem: null,
  };
}
