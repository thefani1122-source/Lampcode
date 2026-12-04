import { templatePath, type Exchange } from "./http-shape.js";

/**
 * Whether one account's data stayed in one account.
 *
 * `authz-probe.ts` answers "is this endpoint open to anonymous callers". It
 * deliberately refuses the harder question, and says so in its own doc: with
 * one identity, a row that comes back may genuinely belong to that identity.
 * Proving cross-tenant read looked like it needed a second seeded account,
 * which this harness does not have.
 *
 * It does not, for the most common case. The evidence is already in the
 * response the app itself received. A listing that answers an authenticated
 * user with rows carrying MORE THAN ONE owner id is a server that never
 * filtered by owner — and that is the whole bug. No second account, no probe,
 * no extra request: the body the app got back states it.
 *
 * This is the failure a generated app arrives at by omission. The model writes
 * `select * from orders` instead of `select * from orders where user_id = ?`,
 * or leaves RLS off the table, and nothing else here notices: the types
 * compile, the page renders showing the first ten rows, the tests pass against
 * a single-user fixture, and the app ships leaking every customer's orders to
 * every customer.
 *
 * TWO INDEPENDENT SIGNALS, and the confidence depends on having both:
 *
 *  1. RUNTIME — one authenticated 2xx response carried rows whose owner field
 *     held more than one distinct value.
 *  2. STATIC — the handler that serves that path contains no owner-scoping
 *     expression (no `eq("user_id", …)`, no `where user_id =`, no
 *     `auth.uid()`).
 *
 * Both → `exact`: the server returned other people's rows AND there is no code
 * that would have stopped it. One alone → `likely`, because more than one
 * owner is legitimate on a genuinely shared collection (a public feed, posts
 * by many authors, an admin screen) and a scoping expression can live
 * somewhere this does not read.
 *
 * WHAT IS STILL NOT PROVEN, and the report says it every time: an app whose
 * LISTING correctly returns only your own rows can still serve someone else's
 * row by id. That one needs a second identity, and nothing here invents one.
 *
 * Values are never reported — only how many distinct ones there were. An owner
 * id is a user identifier, and a finding that printed them would put real
 * users' ids into the conversation, the chat and build_messages at once, which
 * is the same rule the traffic recorder follows for credentials.
 */

export type TenantKind =
  /** One authenticated response carried rows owned by more than one account. */
  | "multi-owner-collection"
  /** A collection endpoint whose handler has no owner filter at all. */
  | "unscoped-collection-query";

export interface TenantFinding {
  kind: TenantKind;
  endpoint: string;
  detail: string;
  confidence: "exact" | "likely";
}

/** Reported endpoints, so a wide app cannot bury its own worst finding. */
const MAX_FINDINGS = 8;

/**
 * Fields that name an owner. Ordered so the most specific wins when a row
 * carries several — `user_id` beside a denormalised `org_id` is about the user.
 */
const OWNER_FIELDS = [
  "user_id", "userId",
  "owner_id", "ownerId",
  "customer_id", "customerId",
  "account_id", "accountId",
  "tenant_id", "tenantId",
  "organization_id", "organizationId", "org_id", "orgId",
  "created_by", "createdBy",
  "author_id", "authorId",
] as const;

/** Properties a wrapped collection hides behind. */
const COLLECTION_KEYS = ["data", "items", "results", "rows", "records", "list", "edges", "nodes"] as const;

/**
 * Owner scoping, as it is actually written. A Supabase filter, a Drizzle or
 * Prisma where, raw SQL, or an RLS policy using the session's own id.
 *
 * Exported because payment-rules.ts asks the same question of a refund
 * handler — "does this code limit itself to the caller's own rows" — and two
 * copies of this list would drift apart within a month.
 *
 * Regex here on purpose, and it is the one place in this file that is not
 * reading structured data. This is a CORROBORATING signal, not the finding:
 * its job is to decide between "likely" and "exact", and for that a window
 * search for the expression is enough. A missed match costs a downgrade, never
 * a false alarm.
 */
export const OWNER_SCOPE_RE = new RegExp(
  [
    // supabase-js: .eq("user_id", …) / .match({ user_id })
    String.raw`\.\s*(?:eq|match|filter)\s*\(\s*["'\x60](?:user_id|userId|owner_id|ownerId|customer_id|tenant_id|account_id|org_id|created_by|author_id)["'\x60]`,
    // drizzle / prisma / typeorm object filters
    String.raw`\b(?:eq|equals)\s*\(\s*\w+\s*\.\s*(?:user_?[Ii]d|owner_?[Ii]d|tenant_?[Ii]d|account_?[Ii]d|created_?[Bb]y)\b`,
    String.raw`\bwhere\s*:\s*\{[^}]{0,200}?(?:user_?[Ii]d|owner_?[Ii]d|tenant_?[Ii]d|account_?[Ii]d|created_?[Bb]y)\s*:`,
    // raw SQL
    String.raw`\bWHERE\b[^;]{0,200}?\b(?:user_id|owner_id|customer_id|tenant_id|account_id|org_id|created_by|author_id)\s*=`,
    // RLS, and the session identity a policy is built from
    String.raw`\bauth\s*\.\s*uid\s*\(\s*\)`,
    String.raw`\bcurrent_setting\s*\(\s*["']request\.jwt`,
  ].join("|"),
  "i",
);

/** Python's spelling of the same thing, kept separate so it reads. */
const PY_OWNER_SCOPE_RE = new RegExp(
  [
    String.raw`\.\s*(?:eq|match|filter)\s*\(\s*["'](?:user_id|owner_id|customer_id|tenant_id|account_id|org_id|created_by)["']`,
    String.raw`\bfilter(?:_by)?\s*\([^)]{0,200}?(?:user_id|owner_id|tenant_id|account_id|created_by)\s*==?`,
    String.raw`\bWHERE\b[^;]{0,200}?\b(?:user_id|owner_id|tenant_id|account_id|created_by)\s*=`,
  ].join("|"),
  "i",
);

/**
 * The rows inside a response, wherever the app's framework put them.
 *
 * Only arrays of OBJECTS count: an array of ids or strings carries no owner
 * field to compare, and treating it as rows would read a list of names as a
 * tenancy leak.
 */
function rowsOf(body: unknown): Record<string, unknown>[] | null {
  const asRows = (value: unknown): Record<string, unknown>[] | null => {
    if (!Array.isArray(value) || value.length === 0) return null;
    const objects = value.filter(
      (entry): entry is Record<string, unknown> =>
        typeof entry === "object" && entry !== null && !Array.isArray(entry),
    );
    return objects.length === value.length ? objects : null;
  };
  const direct = asRows(body);
  if (direct) return direct;
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  for (const key of COLLECTION_KEYS) {
    const nested = asRows(record[key]);
    if (nested) return nested;
  }
  // A single wrapper with one array property, whatever it is called.
  const arrays = Object.keys(record).filter((k) => Array.isArray(record[k]));
  if (arrays.length === 1) return asRows(record[arrays[0] as string]);
  return null;
}

/**
 * The owner field these rows agree on, and how many distinct owners it held.
 *
 * The field has to be present on EVERY row. A field on some rows and not
 * others is a mixed response, and counting distinct values across it would
 * compare things that are not comparable.
 */
export function ownerSpread(
  rows: readonly Record<string, unknown>[],
): { field: string; distinct: number } | null {
  for (const field of OWNER_FIELDS) {
    if (!rows.every((row) => row[field] !== undefined && row[field] !== null)) continue;
    const values = new Set(rows.map((row) => String(row[field])));
    return { field, distinct: values.size };
  }
  return null;
}

/**
 * Does the code that serves this path scope by owner?
 *
 * Returns `null` when no handler for the path could be found at all — which is
 * NOT the same as "no scoping", and the caller must not treat it as such. An
 * endpoint served by a file this never saw is unknown, not unscoped.
 */
export function handlerScopesByOwner(
  endpoint: string,
  files: Record<string, string>,
): boolean | null {
  // The last literal segment is the most distinctive thing to search for:
  // "/api/orders/:id" is written in the code as "/orders/:id", "/orders" or
  // "/:id" depending on where the router was mounted.
  const segments = endpoint.split("/").filter((s) => s !== "" && !s.startsWith(":"));
  const noun = segments[segments.length - 1];
  if (noun === undefined || noun.length < 3) return null;

  let found = false;
  for (const [path, content] of Object.entries(files)) {
    const isPython = /\.py$/i.test(path);
    if (!isPython && !/\.[cm]?[tj]sx?$/i.test(path)) continue;
    // Client code calls endpoints; it never serves them. Searching it would
    // find the fetch and read the component's own filtering as server scoping.
    if (/(?:^|\/)(?:src\/)?(?:components|pages|app|hooks|lib)\//i.test(path) && !/route\.[cm]?tsx?$/i.test(path)) {
      if (!/\b(?:route|api|server|handler)\b/i.test(path)) continue;
    }
    const re = new RegExp(String.raw`["'\x60][^"'\x60\n]*\b${noun}\b[^"'\x60\n]*["'\x60]`);
    if (!re.test(content)) {
      // The path may not appear as a literal at all: a router mounted at
      // /projects elsewhere declares its own routes as "/" and "/:id", and a
      // Next.js Route Handler carries the path in the FILE name. Fall back to
      // the file's own path.
      if (!new RegExp(String.raw`(?:^|/)${noun}(?:/|\b)`).test(path)) continue;
    }
    found = true;
    // The WHOLE file, not a window around the match. A window was tried first
    // and was wrong on this repo's own src/server/routes/projects.ts: that
    // file contains no "projects" literal, so the match was the filename, and
    // the scoping expression it does have sits 3,260 characters in — outside
    // any window anchored at the top. It reported correctly scoped code as
    // unscoped, which is the one error this signal must not make. Scanning the
    // file can go the other way (a file serving five routes, only one of them
    // scoped, reads as scoped) and that is the right trade: a missed match
    // costs a downgrade from exact to likely, a false match costs a false
    // accusation about someone's security.
    if ((isPython ? PY_OWNER_SCOPE_RE : OWNER_SCOPE_RE).test(content)) return true;
  }
  return found ? false : null;
}

/**
 * The findings, from traffic the app already made plus the code that served it.
 *
 * `files` is optional: without it the static half cannot run and every finding
 * stays `likely`. That is the honest degradation — a missing corroboration
 * lowers confidence, it never raises it.
 */
export function findTenantLeaks(
  exchanges: readonly Exchange[],
  files: Record<string, string> = {},
): TenantFinding[] {
  const out: TenantFinding[] = [];
  const seen = new Set<string>();
  const hasFiles = Object.keys(files).length > 0;

  for (const exchange of exchanges) {
    if (out.length >= MAX_FINDINGS) break;
    if (exchange.method.toUpperCase() !== "GET") continue;
    // An anonymous call proves nothing about tenancy: the data may be public
    // by design, and authz-probe already owns the "is it open at all" question.
    if (exchange.hadAuth !== true) continue;
    if (exchange.status < 200 || exchange.status >= 300) continue;
    if (exchange.responseBody === undefined) continue;

    const rows = rowsOf(exchange.responseBody);
    if (rows === null || rows.length < 2) continue;
    const spread = ownerSpread(rows);
    if (spread === null) continue;

    const endpoint = templatePath(exchange.path);
    if (seen.has(endpoint)) continue;
    seen.add(endpoint);

    const scoped = hasFiles ? handlerScopesByOwner(endpoint, files) : null;

    if (spread.distinct > 1) {
      // The response itself carried other accounts' rows.
      const corroborated = scoped === false;
      out.push({
        kind: "multi-owner-collection",
        endpoint,
        confidence: corroborated ? "exact" : "likely",
        detail:
          `answered one logged-in user with ${rows.length} rows carrying ${spread.distinct} ` +
          `DIFFERENT \`${spread.field}\` values` +
          (corroborated
            ? ", and the code that serves it has no owner filter — this account is being shown " +
              "other accounts' rows"
            : scoped === true
              ? ", though an owner filter does exist in the handler; check whether it applies to " +
                "THIS query, or whether this collection is shared on purpose"
              : ". If this collection is not shared on purpose, the server is not filtering by owner"),
      });
      continue;
    }

    // One owner in the response, but nothing in the code that would have
    // limited it. On this account's data the two are indistinguishable — which
    // is exactly why it is reported as the weaker finding rather than not at
    // all.
    if (scoped === false) {
      out.push({
        kind: "unscoped-collection-query",
        endpoint,
        confidence: "likely",
        detail:
          `returned only one \`${spread.field}\` this time, but the code that serves it contains ` +
          `no owner filter. With one account that looks identical to a correctly scoped query — ` +
          `a second user's rows would have come back too`,
      });
    }
  }
  return out;
}

export function tallyTenantLeaks(findings: readonly TenantFinding[]): Record<string, number> {
  const tally: Record<string, number> = {};
  for (const f of findings) tally[f.kind] = (tally[f.kind] ?? 0) + 1;
  return tally;
}

/**
 * The report. The limit is printed whether or not anything was found, because
 * "isolation checks passed" is heard as "users cannot see each other's data",
 * and that is not what a clean result here means.
 */
export function formatTenantLeaks(findings: readonly TenantFinding[]): string {
  const limit =
    "LIMIT: this reads the rows the app itself received. It can prove that a listing returned " +
    "more than one owner's data; it CANNOT prove the opposite. An app whose listing correctly " +
    "returns only your own rows may still serve another user's row by id — that needs a second " +
    "real account, and there is none here. Do not report cross-user isolation as verified.";

  if (findings.length === 0) {
    return `TENANT ISOLATION: no authenticated listing was seen carrying more than one owner.\n${limit}`;
  }
  const lines = findings.map(
    (f) => `- [${f.confidence}] ${f.kind} — \`${f.endpoint}\` ${f.detail}.`,
  );
  return (
    `TENANT ISOLATION — ${findings.length} finding(s):\n${lines.join("\n")}\n` +
    `Fix: scope the query to the caller (an owner filter in the handler, or RLS on the table), ` +
    `not the component that renders it — filtering in the browser still sends every row.\n${limit}`
  );
}
