/**
 * Does what the app saved actually come back?
 *
 * The loop this closes is the one every founder interviewed about agentic
 * coding described in the same words: the agent says Save works, Save returns
 * 200, and the row is not there. A 400 on Save was already caught — the API
 * contract compares what the client reads against what the server sent, and a
 * failing status is a failing status. A 200 that persisted NOTHING looked
 * identical to a 200 that worked.
 *
 * This reads only traffic that was already recorded, so it costs nothing at
 * run time and adds no new sandbox pass. The shape of the evidence is:
 *
 *     POST /api/riders  {name:"Ali"}  → 201
 *     GET  /api/riders                → 200  [ ... ]      ← is "Ali" in here?
 *
 * Three answers, and the difference between them is the whole module:
 *
 *  - the list came back EMPTY right after a successful create → the write did
 *    not persist. The strongest evidence available without a database.
 *  - the list has rows but nothing from the request is in any of them → very
 *    probably not persisted, but a filter, a page boundary or a field the
 *    server rewrote could explain it, so this is reported as `likely`.
 *  - nothing ever read the collection back → NOTHING IS KNOWN. That is a gap
 *    in the checking, never a finding about the app, and it is counted
 *    separately so it can never be added to a count of faults.
 *
 * The rule this module must not break is the one the tenancy rule already
 * broke once: a missed match costs a downgrade, never a false alarm. Every
 * guard below exists because a legitimate app would otherwise be accused.
 */

import { TRAFFIC_MAX_EXCHANGES } from "./traffic-recorder.js";
import type { Exchange } from "./http-shape.js";

export type PersistenceKind = "list-empty-after-write" | "write-not-readable";

export interface PersistenceFinding {
  kind: PersistenceKind;
  /** The write that was not confirmed. */
  method: string;
  endpoint: string;
  /** The GET whose answer was read to check it. */
  readBack: string;
  detail: string;
  confidence: "exact" | "likely";
}

export interface PersistenceReport {
  findings: PersistenceFinding[];
  /** Successful writes whose collection nothing ever read back afterwards. */
  neverReadBack: string[];
  /** Successful writes that were found again in a later read. */
  confirmed: number;
  /**
   * The recording filled up, so a read-back that did happen may simply not be
   * here. Nothing is reported at all in that case: absence stops being
   * evidence the moment the record is known to be incomplete.
   */
  recordingTruncated: boolean;
}

const MAX_FINDINGS = 6;
const MAX_NEVER_READ = 6;
/** Enough to identify a row without turning one rewritten field into a fault. */
const MAX_IDENTIFYING = 4;

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH"]);

/**
 * Values a server legitimately never echoes back, or rewrites on the way in.
 *
 * Every entry here is a false alarm that would otherwise be reported: a
 * password is hashed, a token is replaced, a date is normalised to ISO, a
 * phone number is reformatted, money arrives as a string and comes back as a
 * number. Searching a response for any of them and not finding it says
 * nothing about whether the row was saved.
 */
const UNSTABLE_FIELD_RE =
  /pass|secret|token|key$|_key|apikey|hash|salt|otp|pin$|cvv|card|ssn|iban|signature|nonce|captcha|date|_at$|At$|time|timestamp|amount|price|total|phone|tel|mobile|avatar|image|url|slug/i;

const DATEISH_RE = /^\d{4}-\d{2}-\d{2}([T ]|$)|^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$|^\d{10,13}$/;

/** Row identifiers, so a collection path is one path however the row is keyed. */
const ID_SEGMENT_RE =
  /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24}|c[a-z0-9]{20,}|[A-Za-z0-9_-]{21})$/i;

const COLLECTION_KEYS = ["data", "items", "results", "rows", "records", "list", "edges", "nodes"] as const;

/** `/api/riders/7` → `/api/riders`; a path with no row id is already one. */
export function collectionOf(path: string): string {
  const segments = path.split("/").filter((s) => s !== "");
  const last = segments[segments.length - 1];
  if (last !== undefined && segments.length > 1 && ID_SEGMENT_RE.test(last)) {
    return `/${segments.slice(0, -1).join("/")}`;
  }
  return `/${segments.join("/")}`;
}

/**
 * The list in a response, where `[]` and "no list here" are different answers.
 *
 * tenant-isolation's `rowsOf` returns null for an empty array, which is right
 * for its question — an empty list cannot leak anyone's data. Here the empty
 * list IS the finding, so it needs its own reader rather than a flag bolted
 * onto that one.
 */
export function listOf(body: unknown): Record<string, unknown>[] | null {
  const asList = (value: unknown): Record<string, unknown>[] | null => {
    if (!Array.isArray(value)) return null;
    if (value.length === 0) return [];
    const objects = value.filter(
      (entry): entry is Record<string, unknown> =>
        typeof entry === "object" && entry !== null && !Array.isArray(entry),
    );
    return objects.length === value.length ? objects : null;
  };
  const direct = asList(body);
  if (direct !== null) return direct;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  for (const key of COLLECTION_KEYS) {
    const nested = asList(record[key]);
    if (nested !== null) return nested;
  }
  return null;
}

/**
 * Strings from the request that a saved row should still carry.
 *
 * Only strings, and only ones the server has no ordinary reason to change.
 * Numbers are excluded on purpose: `1` appears somewhere in almost any
 * response, so a number match proves nothing and a number miss is noise.
 */
export function identifyingValues(body: unknown, depth = 0): string[] {
  if (depth > 4 || typeof body !== "object" || body === null) return [];
  const out: string[] = [];
  const entries = Array.isArray(body)
    ? body.map((v, i) => [String(i), v] as const)
    : Object.entries(body as Record<string, unknown>);
  for (const [key, value] of entries) {
    if (out.length >= MAX_IDENTIFYING) break;
    if (typeof value === "object" && value !== null) {
      out.push(...identifyingValues(value, depth + 1));
      continue;
    }
    if (typeof value !== "string") continue;
    if (UNSTABLE_FIELD_RE.test(key)) continue;
    const trimmed = value.trim();
    if (trimmed.length < 3 || trimmed.length > 120) continue;
    if (DATEISH_RE.test(trimmed)) continue;
    if (/^(?:true|false|null|undefined)$/i.test(trimmed)) continue;
    out.push(trimmed);
  }
  return out.slice(0, MAX_IDENTIFYING);
}

/** Case-insensitive search of every string in a response for one value. */
export function bodyContains(body: unknown, needle: string, depth = 0): boolean {
  if (depth > 8) return false;
  const want = needle.toLowerCase();
  if (typeof body === "string") return body.trim().toLowerCase() === want || body.toLowerCase().includes(want);
  if (typeof body !== "object" || body === null) return false;
  const values = Array.isArray(body) ? body : Object.values(body as Record<string, unknown>);
  return values.some((value) => bodyContains(value, needle, depth + 1));
}

/**
 * Compare every successful write against the reads that followed it.
 *
 * `seq` is required on both sides. The recorder appends a record when its body
 * resolves, not when the response arrived, so the array order is not time
 * order — and "a read AFTER this write" is the entire premise. An exchange
 * without `seq` is left out rather than assumed.
 */
export function checkPersistence(exchanges: readonly Exchange[]): PersistenceReport {
  const empty: PersistenceReport = {
    findings: [],
    neverReadBack: [],
    confirmed: 0,
    recordingTruncated: false,
  };
  if (exchanges.length >= TRAFFIC_MAX_EXCHANGES) {
    return { ...empty, recordingTruncated: true };
  }

  const ok = (e: Exchange): boolean => e.status >= 200 && e.status < 300;
  const writes = exchanges.filter(
    (e) =>
      WRITE_METHODS.has(e.method.toUpperCase()) &&
      ok(e) &&
      typeof e.seq === "number" &&
      e.requestBody !== undefined,
  );
  if (writes.length === 0) return empty;

  // A read is usable only with no query string: the recorder keeps whether
  // there was one but never what it said, so a filtered or paginated list
  // cannot be told from a full one, and a row missing from a filtered list is
  // not a missing row.
  const reads = exchanges.filter(
    (e) =>
      e.method.toUpperCase() === "GET" &&
      ok(e) &&
      typeof e.seq === "number" &&
      e.hadQuery !== true &&
      e.responseBody !== undefined,
  );

  const findings: PersistenceFinding[] = [];
  const neverReadBack: string[] = [];
  let confirmed = 0;

  for (const write of writes) {
    const collection = collectionOf(write.path);
    const after = reads.filter(
      (r) => r.seq! > write.seq! && (r.path === collection || r.path === write.path),
    );
    if (after.length === 0) {
      neverReadBack.push(`${write.method.toUpperCase()} ${write.path}`);
      continue;
    }

    const wanted = identifyingValues(write.requestBody);
    // The newest read wins: an earlier one may predate a later repair.
    const latest = after.reduce((a, b) => (b.seq! > a.seq! ? b : a));
    const rows = listOf(latest.responseBody);

    if (rows !== null && rows.length === 0) {
      findings.push({
        kind: "list-empty-after-write",
        method: write.method.toUpperCase(),
        endpoint: write.path,
        readBack: latest.path,
        detail:
          `${write.method.toUpperCase()} ${write.path} answered ${write.status}, then GET ${latest.path} came back with an empty list. ` +
          `The app reported the save as done and its own list has nothing in it.`,
        confidence: "exact",
      });
      continue;
    }

    if (wanted.length === 0) {
      // Everything sent was a password, a date, an amount — a field the server
      // may rewrite. There is nothing here that could be searched for, so this
      // write is neither confirmed nor accused.
      neverReadBack.push(`${write.method.toUpperCase()} ${write.path}`);
      continue;
    }

    if (wanted.some((value) => bodyContains(latest.responseBody, value))) {
      confirmed += 1;
      continue;
    }

    findings.push({
      kind: "write-not-readable",
      method: write.method.toUpperCase(),
      endpoint: write.path,
      readBack: latest.path,
      detail:
        `${write.method.toUpperCase()} ${write.path} answered ${write.status} with ${JSON.stringify(wanted[0])} in it, ` +
        `and the later GET ${latest.path} returned ${rows === null ? "a body" : `${rows.length} row(s)`} containing none of it. ` +
        `A filter, a page boundary or a field the server rewrites could explain it — but so could a save that did nothing.`,
      confidence: "likely",
    });
  }

  return {
    findings: findings
      .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "list-empty-after-write" ? -1 : 1))
      .slice(0, MAX_FINDINGS),
    neverReadBack: neverReadBack.slice(0, MAX_NEVER_READ),
    confirmed,
    recordingTruncated: false,
  };
}

export function tallyPersistence(report: PersistenceReport): Record<string, number> {
  const out: Record<string, number> = {};
  for (const finding of report.findings) out[finding.kind] = (out[finding.kind] ?? 0) + 1;
  return out;
}

/** Always prints what it could not establish. Silence reads as coverage. */
export function formatPersistenceReport(report: PersistenceReport): string {
  const lines: string[] = ["SAVED DATA READ BACK:"];

  if (report.recordingTruncated) {
    lines.push(
      `  The traffic recording filled up at ${TRAFFIC_MAX_EXCHANGES} calls, so a read that happened may be missing from it.`,
      "  NOTHING here says whether saved data comes back. Do not report persistence as verified.",
    );
    return lines.join("\n");
  }

  if (report.findings.length === 0 && report.confirmed === 0 && report.neverReadBack.length === 0) {
    lines.push("  No successful writes were recorded, so there was nothing to read back.");
    return lines.join("\n");
  }

  for (const finding of report.findings) {
    lines.push(`  [${finding.confidence}] ${finding.detail}`);
  }
  if (report.confirmed > 0) {
    lines.push(`  ${report.confirmed} write(s) were found again in a later read of the same collection.`);
  }
  if (report.neverReadBack.length > 0) {
    lines.push(
      `  Nothing read these back, so nothing is known about whether they saved: ${report.neverReadBack.join(", ")}.`,
    );
  }

  lines.push(
    "  LIMIT: this reads the app's own recorded traffic, not the database. It can show that a list",
    "  the app itself fetched did not contain what was just written; it CANNOT confirm a row is in",
    "  the database, and a write nothing read back is unknown, not fine.",
  );
  return lines.join("\n");
}
