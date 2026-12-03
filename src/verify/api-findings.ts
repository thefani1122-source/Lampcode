import {
  buildContract,
  formatShape,
  type Exchange,
  type ObservedEndpoint,
  type Shape,
} from "./http-shape.js";

/**
 * What the traffic a running app made says about whether its API is wired.
 *
 * Judgement, kept apart from the inference in http-shape.ts for the same reason
 * wiring.ts keeps extraction apart from its rules: one is a fact about bytes,
 * the other is an opinion about them, and mixing the two makes both hard to
 * argue with.
 *
 * Every finding here is derivable from the traffic ALONE. Nothing needs an
 * OpenAPI document, which matters because a model-written spec is one more
 * thing that can be wrong — and a spec that disagrees with the code tells you
 * nothing about which of the two is at fault. Observed traffic has no such
 * problem: it is what the app did.
 */

export type ApiFindingKind =
  | "server-error"
  | "html-for-json"
  | "rejected-request"
  | "never-succeeded"
  | "unstable-shape"
  | "sometimes-missing-field"
  | "empty-only";

export interface ApiFinding {
  kind: ApiFindingKind;
  endpoint: string;
  detail: string;
}

/** Fields whose absence from some responses is worth naming, at most. */
const MAX_OPTIONAL_REPORTED = 6;

function statusesOf(endpoint: ObservedEndpoint): number[] {
  return Object.keys(endpoint.statuses).map(Number).sort((a, b) => a - b);
}

function isApiPath(path: string): boolean {
  return /(^|\/)(api|graphql|rest|v\d+)(\/|$)/i.test(path);
}

/** Top-level keys present in some samples of an object but not all. */
function sometimesMissing(shape: Shape): string[] {
  if (shape.kind === "array" && shape.items) return sometimesMissing(shape.items);
  if (shape.kind !== "object") return [];
  return Object.entries(shape.fields)
    .filter(([, field]) => field.present < shape.samples)
    .map(([key]) => key)
    .sort();
}

/** True when a shape is a union of genuinely different structures. */
function isUnstable(shape: Shape): boolean {
  if (shape.kind === "union") {
    // A scalar union (string|null) is ordinary. Two different OBJECT shapes
    // from one endpoint and one status is a contract that changes under the
    // caller's feet.
    return shape.options.filter((option) => option.kind !== "scalar").length > 1;
  }
  if (shape.kind === "array" && shape.items) return isUnstable(shape.items);
  return false;
}

function onlyEmptyArray(shape: Shape): boolean {
  return shape.kind === "array" && shape.items === null;
}

export function findApiProblems(endpoints: ObservedEndpoint[]): ApiFinding[] {
  const findings: ApiFinding[] = [];
  for (const endpoint of endpoints) {
    const name = `${endpoint.method} ${endpoint.path}`;
    const statuses = statusesOf(endpoint);

    // ── a 5xx is never acceptable, whatever the page looked like ───────────
    for (const status of statuses.filter((s) => s >= 500)) {
      findings.push({
        kind: "server-error",
        endpoint: name,
        detail:
          `answered ${status} ${endpoint.statuses[String(status)]} time(s) — the handler threw. ` +
          `read_logs shows what; the page may still have rendered, which is why no other check saw this`,
      });
    }

    // ── 200 with HTML where JSON was expected ─────────────────────────────
    // The single most common wiring failure in a generated app, and the most
    // deceptive: the dev server's SPA fallback serves index.html with status
    // 200 for a path the backend never defined. Every status check passes, the
    // network tab looks clean, and the frontend's response.json() throws.
    if (isApiPath(endpoint.path) && endpoint.nonJsonStatuses.some((s) => Number(s) < 300)) {
      findings.push({
        kind: "html-for-json",
        endpoint: name,
        detail:
          `returned a 2xx whose body is NOT JSON. On an /api path that almost always means the ` +
          `backend never defined this route and the dev server's SPA fallback answered with ` +
          `index.html instead — a 200 that the frontend cannot parse. Define the route, or correct ` +
          `the path the frontend calls`,
      });
    }

    // ── the frontend sent something the backend refused ───────────────────
    for (const status of statuses.filter((s) => s === 400 || s === 422)) {
      findings.push({
        kind: "rejected-request",
        endpoint: name,
        detail:
          `answered ${status} to a request the app itself made${
            endpoint.request ? `, sending ${formatShape(endpoint.request)}` : ""
          } — the two sides disagree about the body, so compare this against what the handler validates`,
      });
    }

    // ── it was called and never once worked ───────────────────────────────
    if (!statuses.some((s) => s >= 200 && s < 300)) {
      findings.push({
        kind: "never-succeeded",
        endpoint: name,
        detail:
          `was called ${endpoint.calls} time(s) and never returned a 2xx (saw ${statuses.join(", ")}) — ` +
          `whatever this endpoint feeds is not working, however the page looks`,
      });
    }

    // ── the same endpoint and status, two different shapes ────────────────
    for (const [status, shape] of Object.entries(endpoint.responses)) {
      if (isUnstable(shape)) {
        findings.push({
          kind: "unstable-shape",
          endpoint: name,
          detail:
            `returned ${status} with two different structures across calls: ${formatShape(shape)}. ` +
            `A caller cannot be written against both`,
        });
      }
      const missing = sometimesMissing(shape);
      if (missing.length > 0) {
        findings.push({
          kind: "sometimes-missing-field",
          endpoint: name,
          detail:
            `returned ${status} without ${missing.slice(0, MAX_OPTIONAL_REPORTED).join(", ")}` +
            `${missing.length > MAX_OPTIONAL_REPORTED ? ` and ${missing.length - MAX_OPTIONAL_REPORTED} more` : ""} ` +
            `in some responses but not others. Code that reads those fields unconditionally breaks on the ones that lack them`,
        });
      }
      if (onlyEmptyArray(shape)) {
        findings.push({
          kind: "empty-only",
          endpoint: name,
          detail:
            `only ever returned an empty list, so the shape of a row is UNKNOWN and nothing here ` +
            `confirms the frontend reads it correctly. Create a record and exercise it again`,
        });
      }
    }
  }
  return findings;
}

/** Endpoints kept in the report, so a large app cannot fill the result. */
const MAX_REPORTED_ENDPOINTS = 25;

/**
 * The contract and its problems, written for the model that has to act.
 *
 * Problems come FIRST and the contract second: a report whose findings are
 * buried under thirty endpoints of correct schema is a report nobody reads to
 * the end, and this one is read by a model with a bounded context.
 */
export function formatApiContract(exchanges: Exchange[]): string {
  if (exchanges.length === 0) {
    return (
      "No API traffic was recorded. Either the app makes no requests of its own backend, or " +
      "nothing exercised the pages that do — which is NOT evidence that its API works."
    );
  }
  const endpoints = buildContract(exchanges);
  const findings = findApiProblems(endpoints);
  const lines: string[] = [];

  lines.push(
    `Observed ${exchanges.length} request(s) across ${endpoints.length} endpoint(s) while the app ran.`,
  );

  if (findings.length > 0) {
    lines.push("", `PROBLEMS (${findings.length}):`);
    for (const finding of findings) lines.push(`- ${finding.endpoint} ${finding.detail}.`);
  } else {
    lines.push("", "No contract problems found in the traffic that actually happened.");
  }

  lines.push("", "THE CONTRACT, as the running app actually behaved:");
  for (const endpoint of endpoints.slice(0, MAX_REPORTED_ENDPOINTS)) {
    const statuses = Object.entries(endpoint.statuses)
      .map(([status, count]) => (count > 1 ? `${status}x${count}` : status))
      .join(" ");
    lines.push(`  ${endpoint.method} ${endpoint.path}  [${statuses}]`);
    if (endpoint.request) lines.push(`    sends    ${formatShape(endpoint.request)}`);
    for (const [status, shape] of Object.entries(endpoint.responses).sort()) {
      lines.push(`    ${status} →    ${formatShape(shape)}`);
    }
    for (const status of endpoint.nonJsonStatuses) {
      lines.push(`    ${status} →    (not JSON)`);
    }
  }
  if (endpoints.length > MAX_REPORTED_ENDPOINTS) {
    lines.push(`  … ${endpoints.length - MAX_REPORTED_ENDPOINTS} more endpoint(s) not shown.`);
  }

  lines.push(
    "",
    "This is what the app DID, not what it declares. An endpoint absent from this list was " +
    "never called, which says nothing about whether it works.",
  );
  return lines.join("\n");
}

/** Problems kept when they ride along with another check's output. */
const MAX_INLINE_PROBLEMS = 8;

/**
 * Only the problems, short enough to ride along with the render check.
 *
 * Why inline rather than waiting to be asked: a 5xx, or a 2xx carrying HTML
 * where the frontend expects JSON, is the kind of fact a build must not be
 * able to finish without having seen. Leaving it to a tool the model may or
 * may not call is how `check_page` came to report a page that rendered while
 * every one of its requests had failed. The FULL contract stays behind
 * check_api, because that one is a question and this one is a warning.
 *
 * Returns "" when there is nothing wrong, so a caller can append it blindly.
 */
export function formatApiProblems(exchanges: Exchange[]): string {
  if (exchanges.length === 0) return "";
  const findings = findApiProblems(buildContract(exchanges));
  if (findings.length === 0) return "";
  const shown = findings.slice(0, MAX_INLINE_PROBLEMS);
  const lines = [
    `The app made ${exchanges.length} API request(s) while those pages loaded, and ` +
    `${findings.length} of its endpoint(s) have a problem the page itself does not show:`,
  ];
  for (const finding of shown) lines.push(`- ${finding.endpoint} ${finding.detail}.`);
  if (findings.length > shown.length) {
    lines.push(`- … ${findings.length - shown.length} more; call check_api for all of them.`);
  }
  lines.push("Call check_api for the full observed contract, including the shapes.");
  return lines.join("\n");
}
