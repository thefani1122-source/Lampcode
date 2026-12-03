import { templatePath, type Exchange } from "./http-shape.js";

/**
 * What this app does when the input is wrong.
 *
 * The question behind "missing API validation" and "500 errors", and it cannot
 * be answered by looking at traffic that already happened: every recorded call
 * was one the app itself made, with values it chose. The interesting inputs are
 * the ones nobody sent.
 *
 * RESTler (ICSE 2019) builds a grammar from an OpenAPI document and walks it.
 * There is no such document here, and a model-written one would be one more
 * thing that can be wrong — so the grammar comes from the observed contract
 * instead: the paths the app really called, with their real ids and query
 * parameters, mutated.
 *
 * READ-ONLY, deliberately, and this is a product decision rather than a
 * limitation of the method. A POST fuzz against a generated app could fire an
 * email, call a webhook or start a payment; a PUT or DELETE would destroy the
 * rows a later check depends on. So nothing but GET is ever replayed, and the
 * report says outright that POST and PUT validation is UNVERIFIED rather than
 * implying the question was answered.
 *
 * What it still catches, which is most of what was asked for:
 *
 *   - a 500 on a malformed id or query parameter. Always a bug, and usually a
 *     stack trace in the response as well.
 *   - a 2xx for input that cannot be meaningful — a non-numeric id where the
 *     app only ever sent numbers, a negative page size — which means nothing
 *     is validating it.
 *   - an error body that carries the exception, the query or a file path.
 */

/** Endpoints fuzzed, so this cannot become a load test. */
const MAX_TARGETS = 8;
/** Mutations per endpoint. */
const MAX_CASES_PER_TARGET = 6;

export interface FuzzCase {
  /** What is being tried, for the report. */
  label: string;
  path: string;
}

export interface FuzzTarget {
  endpoint: string;
  /** The path the app really called, for comparison. */
  original: string;
  cases: FuzzCase[];
}

/**
 * Values that are wrong in a way no caller could mean.
 *
 * Chosen to be unambiguous rather than exotic: each one is something a real
 * client would never send, so a 2xx in reply means nothing checked it. No
 * injection payloads — this is a correctness probe, and a tool that posts SQL
 * at an app it does not own is a different thing with different rules.
 */
const ID_MUTATIONS: Array<{ label: string; value: string }> = [
  { label: "a non-numeric id", value: "not-a-number" },
  { label: "a negative id", value: "-1" },
  { label: "a zero id", value: "0" },
  { label: "an enormous id", value: "99999999999999999999" },
  { label: "an empty id", value: "" },
];

const QUERY_MUTATIONS: Array<{ label: string; value: string }> = [
  { label: "a non-numeric value", value: "abc" },
  { label: "a negative value", value: "-1" },
  { label: "an enormous value", value: "999999999" },
  { label: "an empty value", value: "" },
];

function lastNumericIndex(parts: string[]): number {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^\d+$/.test(parts[i] ?? "")) return i;
  }
  return -1;
}

/**
 * Build the mutations for one observed path.
 *
 * Only the LAST numeric segment is varied, for the same reason the
 * authorization probe does it: in /api/teams/3/members/7 the member is the
 * subject, and changing the team would be asking a different question.
 */
export function fuzzCasesFor(path: string): FuzzCase[] {
  const [rawPath, rawQuery] = path.split("?");
  const parts = (rawPath ?? "").split("/");
  const cases: FuzzCase[] = [];

  const at = lastNumericIndex(parts);
  if (at !== -1) {
    for (const mutation of ID_MUTATIONS) {
      const copy = [...parts];
      copy[at] = mutation.value;
      cases.push({
        label: mutation.label,
        path: copy.join("/") + (rawQuery ? `?${rawQuery}` : ""),
      });
    }
  }

  // Query parameters the app itself sent, each made wrong in turn. A parameter
  // nobody sent is not evidence about anything.
  if (rawQuery) {
    const params = new URLSearchParams(rawQuery);
    const names = [...params.keys()];
    for (const name of names.slice(0, 2)) {
      for (const mutation of QUERY_MUTATIONS) {
        const copy = new URLSearchParams(rawQuery);
        copy.set(name, mutation.value);
        cases.push({
          label: `${name}=${mutation.label}`,
          path: `${rawPath}?${copy.toString()}`,
        });
      }
    }
  }

  return cases.slice(0, MAX_CASES_PER_TARGET);
}

/**
 * Which observed calls are worth mutating.
 *
 * GET only, 2xx only, and only those with something to mutate — an id or a
 * query parameter. A path with neither has no input to get wrong.
 */
export function planInputFuzz(exchanges: Exchange[]): FuzzTarget[] {
  const seen = new Set<string>();
  const out: FuzzTarget[] = [];
  for (const exchange of exchanges) {
    if (out.length >= MAX_TARGETS) break;
    if (exchange.method.toUpperCase() !== "GET") continue;
    if (exchange.status < 200 || exchange.status >= 300) continue;
    const endpoint = templatePath(exchange.path);
    if (seen.has(endpoint)) continue;
    const cases = fuzzCasesFor(exchange.path);
    if (cases.length === 0) continue;
    seen.add(endpoint);
    out.push({ endpoint, original: exchange.path, cases });
  }
  return out;
}

/**
 * The fuzzer, run in the sandbox.
 *
 * node:http and not fetch, for the reason the authorization probe records:
 * Node's fetch honours proxy environment variables in recent versions, and a
 * proxy would swallow a request to localhost and make every case look like a
 * timeout — which reads as a clean result.
 *
 * No backticks: interpolated into a String.raw literal.
 */
export const INPUT_FUZZ_SCRIPT = String.raw`import { readFile } from "node:fs/promises"
import http from "node:http"

const out = { results: [] }
let base = "http://localhost:5173"

function get(path, auth) {
  return new Promise((resolve) => {
    let url
    try { url = new URL(base + path) } catch { resolve({ status: 0, body: "", error: "bad url" }); return }
    const headers = { Accept: "application/json" }
    // The app's own credentials are NOT replayed: this probe does not have
    // them and does not need them. A 401 is simply reported as such.
    const req = http.request(
      { hostname: url.hostname, port: url.port || 80, path: url.pathname + url.search, method: "GET", headers },
      (res) => {
        let text = ""
        res.setEncoding("utf8")
        res.on("data", (c) => { if (text.length < 8192) text += c })
        res.on("end", () => resolve({ status: res.statusCode || 0, body: text.slice(0, 2000) }))
      },
    )
    req.setTimeout(6000, () => { req.destroy(new Error("timed out")) })
    req.on("error", (err) => resolve({ status: 0, body: "", error: String(err && err.message ? err.message : err).slice(0, 120) }))
    req.end()
  })
}

try {
  const input = JSON.parse(await readFile(process.argv[2], "utf8"))
  if (typeof input.base === "string") base = input.base
  const targets = Array.isArray(input.targets) ? input.targets : []
  for (const target of targets) {
    // The unmutated path first, so a case can be compared against what this
    // probe itself gets rather than against what the browser got with
    // credentials the probe does not have.
    const baseline = await get(target.original)
    const cases = []
    for (const probe of (target.cases || []).slice(0, 6)) {
      const got = await get(probe.path)
      cases.push({ label: probe.label, path: probe.path, status: got.status, body: got.body })
    }
    out.results.push({ endpoint: target.endpoint, baseline: { status: baseline.status }, cases })
  }
} catch (err) {
  out.fatal = String(err && err.message ? err.message : err).slice(0, 200)
}

console.log("LAMPCODE_FUZZ:" + JSON.stringify(out))
`;

export type FuzzFindingKind = "crash-on-input" | "accepts-nonsense" | "leaks-internals";

export interface FuzzFinding {
  kind: FuzzFindingKind;
  endpoint: string;
  detail: string;
}

export interface FuzzReport {
  findings: FuzzFinding[];
  /** Endpoints that rejected every bad input with a 4xx. */
  validated: string[];
  probed: number;
  reason?: string;
}

/**
 * Phrases that should never reach a client.
 *
 * Each one is a thing a framework prints when nobody caught the error: a stack
 * frame, a driver message, a path on the server's disk. An error body carrying
 * one tells an attacker what to aim at, and tells the model it has an
 * unhandled path.
 */
const INTERNALS_RE =
  /\b(?:at\s+\w+\s+\(|Traceback \(most recent call last\)|SQLSTATE|SequelizeDatabaseError|PrismaClientKnownRequestError|psycopg2|ECONNREFUSED|node_modules\/|\/home\/\w+\/|\/usr\/src\/)/;

const FUZZ_MARKER = "LAMPCODE_FUZZ:";

/** Read the fuzzer's one marked line. Returns null when it printed none. */
export function parseFuzzReport(stdout: string): FuzzReport | null {
  const line = stdout.split("\n").reverse().find((l) => l.includes(FUZZ_MARKER));
  if (!line) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line.slice(line.indexOf(FUZZ_MARKER) + FUZZ_MARKER.length).trim());
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o["fatal"] === "string") {
    return { findings: [], validated: [], probed: 0, reason: `the fuzzer failed: ${o["fatal"]}` };
  }

  const results = Array.isArray(o["results"]) ? o["results"] : [];
  const findings: FuzzFinding[] = [];
  const validated: string[] = [];

  for (const entry of results) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const endpoint = typeof e["endpoint"] === "string" ? e["endpoint"] : null;
    if (!endpoint) continue;
    const baseline = e["baseline"] as Record<string, unknown> | undefined;
    const baselineStatus = typeof baseline?.["status"] === "number" ? baseline["status"] : 0;
    const cases = Array.isArray(e["cases"]) ? e["cases"] : [];

    const crashes: string[] = [];
    const accepted: string[] = [];
    let leaked: string | null = null;
    let rejected = 0;

    for (const probe of cases) {
      if (typeof probe !== "object" || probe === null) continue;
      const c = probe as Record<string, unknown>;
      const status = typeof c["status"] === "number" ? c["status"] : 0;
      const label = typeof c["label"] === "string" ? c["label"] : "a bad input";
      const body = typeof c["body"] === "string" ? c["body"] : "";

      if (status >= 500) { crashes.push(label); if (!leaked && INTERNALS_RE.test(body)) leaked = label; continue; }
      if (status >= 400) { rejected++; continue; }
      if (status >= 200 && status < 300) {
        // Only meaningful when the UNMUTATED path also succeeded for this
        // probe. If the baseline was a 401, every 2xx here would be noise
        // about an endpoint the probe cannot reach anyway.
        if (baselineStatus >= 200 && baselineStatus < 300) accepted.push(label);
      }
    }

    if (crashes.length > 0) {
      findings.push({
        kind: "crash-on-input",
        endpoint,
        detail:
          `returned a 5xx for ${crashes.length} malformed input(s) (${crashes.slice(0, 3).join(", ")}) — ` +
          `the handler threw instead of rejecting them. Validate the input and answer 400`,
      });
    }
    if (leaked) {
      findings.push({
        kind: "leaks-internals",
        endpoint,
        detail:
          `and its error body for ${leaked} contains a stack trace, a database message or a ` +
          `server path. That tells a caller what to aim at — return a plain message instead`,
      });
    }
    if (accepted.length > 0) {
      findings.push({
        kind: "accepts-nonsense",
        endpoint,
        detail:
          `answered 2xx for ${accepted.length} input(s) that cannot be meaningful ` +
          `(${accepted.slice(0, 3).join(", ")}) — nothing is validating them, so the handler is ` +
          `working with whatever it was given`,
      });
    }
    if (crashes.length === 0 && accepted.length === 0 && rejected > 0) validated.push(endpoint);
  }
  return { findings, validated, probed: results.length };
}

/** The fuzzer's result, written for the model that has to act. */
export function formatFuzzReport(report: FuzzReport | null): string {
  const limit =
    "WHAT THIS DID NOT CHECK: anything that writes. No POST, PUT, PATCH or DELETE was replayed, " +
    "because in a generated app that could fire an email, call a webhook or start a payment, and " +
    "a probe that changes what it measures is not a probe. Whether those handlers validate their " +
    "bodies is UNVERIFIED.";

  if (!report) {
    return `The input probe produced no parseable report, so nothing was checked. That is not a pass.\n${limit}`;
  }
  if (report.reason) return `The input probe could not run: ${report.reason}. Nothing was checked.\n${limit}`;
  if (report.probed === 0) {
    return (
      "No endpoint had an input to get wrong — the probe mutates ids and query parameters the app " +
      "itself sent, and none were recorded. That is not evidence that validation works.\n" + limit
    );
  }

  const lines: string[] = [];
  if (report.findings.length > 0) {
    lines.push(`INPUT HANDLING (${report.findings.length} finding(s)):`);
    for (const finding of report.findings) lines.push(`- ${finding.endpoint} ${finding.detail}.`);
  } else {
    lines.push(
      `All ${report.probed} endpoint(s) rejected every malformed id and query value with a 4xx.`,
    );
  }
  if (report.validated.length > 0 && report.findings.length > 0) {
    lines.push("", `Rejected bad input correctly: ${report.validated.join(", ")}.`);
  }
  lines.push("", limit);
  return lines.join("\n");
}
