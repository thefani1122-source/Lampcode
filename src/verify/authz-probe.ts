import { templatePath, type Exchange } from "./http-shape.js";

/**
 * Whether the app's endpoints check who is asking.
 *
 * Broken Object-Level Authorization has been OWASP API #1 since the list was
 * first published in 2019, and it is invisible to everything else in this
 * harness for a structural reason: a BOLA request is byte-for-byte
 * indistinguishable from a legitimate one (AuthProbe, arXiv 2607.20574). It
 * carries a valid session, a well-formed path, no injection string. The page
 * renders, the types compile, the tests pass, the traffic looks clean.
 *
 * WHAT THIS DOES NOT CLAIM. Proving that user A can read user B's row needs
 * two identities, and this harness has no seeded second account — so that
 * claim is never made. The report says so rather than implying the question
 * was answered.
 *
 * WHAT IT DOES PROVE, with one identity and response differencing:
 *
 *  1. An endpoint the app called WITH credentials that still answers 2xx with
 *     data WITHOUT them has no authentication at all. Unambiguous.
 *  2. The same endpoint answering for NEIGHBOURING ids, anonymously, is the
 *     McDonald's failure exactly: an endpoint taking a sequential identifier
 *     with no check on who is asking. Sixty-four million applicant records.
 *
 * Enumerability where authentication IS enforced is deliberately NOT reported
 * as a finding: with one account, a row that comes back may genuinely be that
 * account's. Saying so is worth more than a guess.
 *
 * GET ONLY. A replayed POST, PUT or DELETE would change the app's data, and a
 * probe that mutates what it is measuring is not a probe. Everything runs
 * inside the sandbox against localhost.
 */

export interface AuthzCandidate {
  method: "GET";
  /** The concrete path as called, so an id can be varied. */
  path: string;
  /** Templated, for reporting one entry per endpoint. */
  endpoint: string;
  /** A stable digest of the body the app itself received, to compare against. */
  fingerprint: string;
  /** Neighbouring identifiers to try. Empty when the path carries none. */
  variants: string[];
}

/** Endpoints probed, so a large app cannot turn this into a load test. */
const MAX_CANDIDATES = 12;

/**
 * A stable digest of a response body.
 *
 * Keys are sorted so two equal bodies digest equally whatever order they
 * arrived in, and it is a SHAPE-and-size digest rather than a hash of the
 * values: what matters is "is this a different row", and a digest that changed
 * with every timestamp would answer that wrongly.
 */
export function bodyFingerprint(value: unknown): string {
  const walk = (node: unknown, depth: number): string => {
    if (depth > 4) return "…";
    if (node === null) return "null";
    if (Array.isArray(node)) return `[${node.length}:${node.length ? walk(node[0], depth + 1) : ""}]`;
    if (typeof node === "object") {
      return `{${Object.keys(node as Record<string, unknown>).sort().map(
        (k) => `${k}:${walk((node as Record<string, unknown>)[k], depth + 1)}`,
      ).join(",")}}`;
    }
    if (typeof node === "string") return `s${node.length}`;
    return String(typeof node);
  };
  return walk(value, 0);
}

/**
 * Neighbouring identifiers to try, for the enumeration half.
 *
 * Only a numeric segment is varied, and only the LAST one: a path like
 * /api/teams/3/members/7 identifies the member, and walking the team id would
 * be a different question. A far-away id is included because 1 and 2 often
 * exist for anyone while 999999 should not.
 */
export function idVariants(path: string): string[] {
  const parts = path.split("/");
  let at = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^\d+$/.test(parts[i] ?? "")) { at = i; break; }
  }
  if (at === -1) return [];
  const original = Number(parts[at]);
  const candidates = new Set<number>();
  if (original > 1) candidates.add(original - 1);
  candidates.add(original + 1);
  candidates.add(1);
  candidates.add(999_999);
  candidates.delete(original);
  return [...candidates].map((id) => {
    const copy = [...parts];
    copy[at] = String(id);
    return copy.join("/");
  });
}

/**
 * Which observed calls are worth replaying.
 *
 * Only GETs the app made WITH credentials and got a 2xx body for. A call the
 * app itself makes anonymously tells us nothing — the data may be public by
 * design — and a call that already failed has no contract to compare against.
 */
export function planAuthzProbe(exchanges: Exchange[]): AuthzCandidate[] {
  const seen = new Set<string>();
  const out: AuthzCandidate[] = [];
  for (const exchange of exchanges) {
    if (out.length >= MAX_CANDIDATES) break;
    if (exchange.method.toUpperCase() !== "GET") continue;
    if (exchange.hadAuth !== true) continue;
    if (exchange.status < 200 || exchange.status >= 300) continue;
    if (exchange.responseNotJson === true) continue;
    if (exchange.responseBody === undefined) continue;
    const endpoint = templatePath(exchange.path);
    if (seen.has(endpoint)) continue;
    seen.add(endpoint);
    out.push({
      method: "GET",
      path: exchange.path,
      endpoint,
      fingerprint: bodyFingerprint(exchange.responseBody),
      variants: idVariants(exchange.path),
    });
  }
  return out;
}

/**
 * The probe, run in the sandbox.
 *
 * No credentials are sent, which is the whole point: `fetch` in Node sends no
 * cookies and no Authorization header unless told to, so an unauthenticated
 * request is the default rather than something to arrange.
 *
 * No backticks: interpolated into a String.raw literal.
 */
export const AUTHZ_PROBE_SCRIPT = String.raw`import { readFile } from "node:fs/promises"
import http from "node:http"

const out = { results: [] }
let base = "http://localhost:5173"

function fingerprint(node, depth) {
  if (depth > 4) return "…"
  if (node === null) return "null"
  if (Array.isArray(node)) return "[" + node.length + ":" + (node.length ? fingerprint(node[0], depth + 1) : "") + "]"
  if (typeof node === "object") {
    return "{" + Object.keys(node).sort().map((k) => k + ":" + fingerprint(node[k], depth + 1)).join(",") + "}"
  }
  if (typeof node === "string") return "s" + node.length
  return String(typeof node)
}

// node:http and NOT fetch, deliberately. Node's fetch honours HTTP_PROXY and
// HTTPS_PROXY in recent versions (by default from Node 24), and a proxy in the
// environment sends a request for 127.0.0.1 to the proxy, which blackholes it
// — the probe then reports a timeout for every endpoint and finds nothing,
// which looks exactly like a clean result. Measured here while writing the
// end-to-end cases: the server logged no request at all. node:http talks
// straight to the socket and cannot be redirected by an environment variable.
function anonymous(path) {
  return new Promise((resolve) => {
    let url
    try { url = new URL(base + path) } catch (err) { resolve({ status: 0, json: false, empty: true, fingerprint: "", error: "bad url" }); return }
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: "GET",
        // No Authorization, no Cookie. That absence is the whole measurement.
        headers: { Accept: "application/json" },
      },
      (res) => {
        let text = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => { if (text.length < 262144) text += chunk })
        res.on("end", () => {
          let body
          let json = true
          try { body = JSON.parse(text) } catch { json = false }
          resolve({
            status: res.statusCode || 0,
            json,
            empty: text.trim() === "" || (json && Array.isArray(body) && body.length === 0),
            fingerprint: json ? fingerprint(body, 0) : "",
          })
        })
      },
    )
    req.setTimeout(6000, () => { req.destroy(new Error("timed out")) })
    req.on("error", (err) => {
      resolve({ status: 0, json: false, empty: true, fingerprint: "", error: String(err && err.message ? err.message : err).slice(0, 120) })
    })
    req.end()
  })
}

try {
  const input = JSON.parse(await readFile(process.argv[2], "utf8"))
  if (typeof input.base === "string") base = input.base
  const candidates = Array.isArray(input.candidates) ? input.candidates : []
  for (const candidate of candidates) {
    const withoutAuth = await anonymous(candidate.path)
    const variants = []
    // Ids are only walked when the endpoint answered anonymously at all.
    // Walking them while authentication is enforced measures nothing, and
    // every request costs the build time.
    if (withoutAuth.status >= 200 && withoutAuth.status < 300 && !withoutAuth.empty) {
      for (const variant of (candidate.variants || []).slice(0, 3)) {
        const probed = await anonymous(variant)
        variants.push({ path: variant, status: probed.status, empty: probed.empty, fingerprint: probed.fingerprint })
      }
    }
    out.results.push({
      endpoint: candidate.endpoint,
      path: candidate.path,
      expected: candidate.fingerprint,
      withoutAuth,
      variants,
    })
  }
} catch (err) {
  out.fatal = String(err && err.message ? err.message : err).slice(0, 200)
}

console.log("LAMPCODE_AUTHZ:" + JSON.stringify(out))
`;

export type AuthzFindingKind =
  | "missing-auth"
  | "anonymous-enumeration";

export interface AuthzFinding {
  kind: AuthzFindingKind;
  endpoint: string;
  detail: string;
}

export interface AuthzReport {
  findings: AuthzFinding[];
  /** Endpoints that correctly refused an unauthenticated request. */
  enforced: string[];
  /** Endpoints probed at all. */
  probed: number;
  /** Why nothing could be concluded, when that is the case. */
  reason?: string;
}

const AUTHZ_MARKER = "LAMPCODE_AUTHZ:";

/** Read the probe's one marked line. Returns null when it printed none. */
export function parseAuthzReport(stdout: string): AuthzReport | null {
  const line = stdout.split("\n").reverse().find((l) => l.includes(AUTHZ_MARKER));
  if (!line) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line.slice(line.indexOf(AUTHZ_MARKER) + AUTHZ_MARKER.length).trim());
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o["fatal"] === "string") {
    return { findings: [], enforced: [], probed: 0, reason: `the probe failed: ${o["fatal"]}` };
  }

  const results = Array.isArray(o["results"]) ? o["results"] : [];
  const findings: AuthzFinding[] = [];
  const enforced: string[] = [];

  for (const entry of results) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const endpoint = typeof e["endpoint"] === "string" ? e["endpoint"] : null;
    const without = e["withoutAuth"] as Record<string, unknown> | undefined;
    if (!endpoint || !without) continue;
    const status = typeof without["status"] === "number" ? without["status"] : 0;
    const empty = without["empty"] === true;

    if (status === 401 || status === 403) { enforced.push(endpoint); continue; }
    if (status < 200 || status >= 300) continue; // a 404 or a network error proves nothing
    if (empty) {
      // 2xx with nothing in it. Could be row-level security filtering by user,
      // which is correct, so this is not a finding.
      continue;
    }

    findings.push({
      kind: "missing-auth",
      endpoint,
      detail:
        `the app calls this WITH credentials, and it answered ${status} with data WITHOUT them. ` +
        `Anyone who knows the URL can read it — require an authenticated user in the handler`,
    });

    const variants = Array.isArray(e["variants"]) ? e["variants"] : [];
    const expected = typeof e["expected"] === "string" ? e["expected"] : "";
    const others = variants.filter((v) => {
      if (typeof v !== "object" || v === null) return false;
      const variant = v as Record<string, unknown>;
      const vStatus = typeof variant["status"] === "number" ? variant["status"] : 0;
      return (
        vStatus >= 200 && vStatus < 300 &&
        variant["empty"] !== true &&
        typeof variant["fingerprint"] === "string" &&
        variant["fingerprint"] !== "" &&
        variant["fingerprint"] !== expected
      );
    });
    if (others.length > 0) {
      findings.push({
        kind: "anonymous-enumeration",
        endpoint,
        detail:
          `and changing the id returned DIFFERENT records, still without credentials ` +
          `(${others.length} of ${variants.length} tried). This is the exact shape of the ` +
          `largest API breaches: a sequential identifier with no check on who is asking. ` +
          `Check the row belongs to the authenticated user before returning it`,
      });
    }
  }
  return { findings, enforced, probed: results.length };
}

/** The probe's result, written for the model that has to act. */
export function formatAuthzReport(report: AuthzReport | null): string {
  if (!report) {
    return (
      "The authorization probe produced no parseable report, so NOTHING was checked about who " +
      "can read this app's data. That is not a pass."
    );
  }
  if (report.reason) return `The authorization probe could not run: ${report.reason}. Nothing was checked.`;
  if (report.probed === 0) {
    return (
      "No endpoint could be probed. The probe replays GETs the app itself made WITH credentials, " +
      "and none were recorded — so either this app has no authenticated reads, or nothing " +
      "exercised them. It is not evidence that authorization works."
    );
  }

  const lines: string[] = [];
  if (report.findings.length > 0) {
    const severe = report.findings.filter((f) => f.kind === "anonymous-enumeration").length;
    lines.push(
      `AUTHORIZATION (${report.findings.length} finding(s)${severe ? `, ${severe} severe` : ""}):`,
    );
    for (const finding of report.findings) lines.push(`- ${finding.endpoint} ${finding.detail}.`);
  } else {
    lines.push(`Every one of the ${report.probed} endpoint(s) probed refused an unauthenticated request.`);
  }

  if (report.enforced.length > 0 && report.findings.length > 0) {
    lines.push("", `Correctly refused anonymous access: ${report.enforced.join(", ")}.`);
  }

  // The honest limit, stated every time. Without it a clean result reads as
  // "authorization is fine", which is a stronger claim than this can make.
  lines.push(
    "",
    "WHAT THIS DID NOT CHECK: whether one signed-in user can read another's rows. Proving that " +
    "needs two accounts, and this probe has one — so an endpoint that correctly requires a login " +
    "may still return any user's data to any logged-in caller. That remains UNVERIFIED.",
  );
  return lines.join("\n");
}
