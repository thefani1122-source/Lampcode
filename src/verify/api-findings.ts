import type { DeclaredEndpoint } from "./declared-shape.js";
import {
  buildContract,
  formatShape,
  mergeShapes,
  templatePath,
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
/**
 * Endpoints the backend declares that no recorded call ever touched.
 *
 * This closes the one hole in everything else on this page: the observed
 * contract is built from traffic that really happened, which means it is silent
 * about every endpoint that did not. A silence reads as approval, and that is
 * the whole problem — "the API checks passed" is heard as "the API is fine",
 * when in fact three of its eight routes were never called once.
 *
 * Deliberately NOT the same question as `orphan-endpoint` in wiring.ts. That
 * one asks whether any frontend CODE calls the route, and a no means the route
 * is dead or a feature was never wired. This asks whether any REQUEST reached
 * it while the checks ran, and a no means only that nothing here knows anything
 * about it — the code may call it on a page the sweep never opened, behind a
 * login it could not pass, or in a branch nothing took.
 *
 * So the finding is not "this is broken". It is "this was not looked at", which
 * is a fact worth reporting precisely because it is otherwise invisible.
 */
export function neverExercised(
  declared: readonly string[],
  exchanges: readonly Exchange[],
): string[] {
  const touched = new Set<string>();
  for (const exchange of exchanges) {
    const norm = templatePath(exchange.path);
    touched.add(norm);
    // A backend mounting under a prefix declares "/todos" while the client
    // calls "/api/todos". Both spellings count as touched, the same allowance
    // wiring.ts makes, so a correct app is not reported.
    if (norm.startsWith("/api/")) touched.add(norm.slice(4));
    else touched.add(`/api${norm}`);
  }
  const out: string[] = [];
  for (const route of declared) {
    const norm = templatePath(route);
    if (touched.has(norm)) continue;
    if (norm.startsWith("/api/") && touched.has(norm.slice(4))) continue;
    if (!norm.startsWith("/api") && touched.has(`/api${norm}`)) continue;
    if (!out.includes(route)) out.push(route);
  }
  return out;
}

/**
 * Printed whether or not there are any, because the count IS the message. A
 * report that lists six exercised endpoints and says nothing about the two it
 * never reached is the report that gets misread.
 */
export function formatCoverage(
  declared: readonly string[],
  exchanges: readonly Exchange[],
): string {
  if (declared.length === 0) return "";
  const missed = neverExercised(declared, exchanges);
  const reached = declared.length - missed.length;
  if (missed.length === 0) {
    return `COVERAGE: all ${declared.length} declared endpoint(s) were called at least once, so everything above is about real traffic.`;
  }
  return [
    `COVERAGE: ${reached} of ${declared.length} declared endpoint(s) were called. Everything above ` +
    `is silent about the other ${missed.length}, which no recorded request ever reached:`,
    ...missed.map((route) => `  - ${route} — NOT EXERCISED, so nothing here says whether it works`),
    `To reach them, drive the UI that calls them (browser_interact), or read their handlers. Do ` +
    `not report the API as checked while this list is non-empty.`,
  ].join("\n");
}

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
    lines.push(
      "",
      "No problems in the traffic ITSELF — every call returned a success status, JSON, and the " +
      "same shape each time. That is a narrower claim than it looks: whether those shapes are " +
      "what the client expects is a separate question, answered above when it could be.",
    );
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

// ── what the CLIENT believes, against what the server sent ────────────────

export type MismatchKind =
  | "missing-field"
  | "wrong-structure"
  | "wrong-type"
  | "nullable-in-practice"
  | "never-exercised";

export interface ContractMismatch {
  kind: MismatchKind;
  endpoint: string;
  fn: string;
  /** Where in the body, as a path: "[].bike.make". "" means the body itself. */
  at: string;
  detail: string;
}

/** A shape about which nothing was claimed or observed. */
function isUnknown(shape: Shape): boolean {
  return shape.kind === "scalar" && shape.types.length === 0;
}

function keysOf(shape: Shape): string[] {
  return shape.kind === "object" ? Object.keys(shape.fields).sort() : [];
}

function describe(shape: Shape): string {
  switch (shape.kind) {
    case "array": return "a list";
    case "object": return `an object with ${keysOf(shape).join(", ") || "no keys"}`;
    case "union": return "several different structures";
    case "scalar": return shape.types.length ? shape.types.join("|") : "nothing knowable";
  }
}

/** Most mismatches reported for one endpoint, so one bad type cannot flood. */
const MAX_PER_ENDPOINT = 8;

/**
 * Walk a declared shape against an observed one.
 *
 * Silence is the default. Anything unknown on either side is skipped, an
 * optional declared field absent from the response is correct rather than
 * missing, and an empty observed list says nothing about its rows. The point
 * is a small number of findings a model can act on, not a diff.
 */
function diffShapes(
  declared: Shape,
  observed: Shape,
  at: string,
  push: (kind: MismatchKind, at: string, detail: string) => void,
): void {
  if (isUnknown(declared) || isUnknown(observed)) return;

  // A union on either side is not compared structurally: `A | B` against one
  // observed structure produces noise, not findings. Scalars still are.
  if (declared.kind === "union" || observed.kind === "union") {
    if (declared.kind === "scalar" && observed.kind === "union") {
      const scalars = observed.options.filter((o) => o.kind === "scalar");
      if (scalars.length === observed.options.length) {
        const types = new Set(scalars.flatMap((o) => (o as { types: string[] }).types));
        if (!declared.types.some((t) => types.has(t))) {
          push("wrong-type", at, `is declared ${declared.types.join("|")} and came back ${[...types].sort().join("|")}`);
        }
      }
    }
    return;
  }

  if (declared.kind === "array" && observed.kind === "array") {
    // An empty list tells us nothing about a row, which is honest silence and
    // is reported separately as `empty-only`.
    if (observed.items !== null && declared.items !== null) {
      diffShapes(declared.items, observed.items, `${at}[]`, push);
    }
    return;
  }

  if (declared.kind === "object" && observed.kind === "object") {
    for (const [name, field] of Object.entries(declared.fields)) {
      const optional = field.present < declared.samples;
      const got = observed.fields[name];
      if (!got) {
        if (!optional) {
          push(
            "missing-field",
            at ? `${at}.${name}` : name,
            `is read by the client and was NOT in the response (it has ${keysOf(observed).join(", ") || "no keys"})`,
          );
        }
        continue;
      }
      // Declared required, observed in only some samples: the client reads it
      // unconditionally and will find it undefined on the others.
      if (!optional && got.present < observed.samples) {
        push(
          "missing-field",
          at ? `${at}.${name}` : name,
          `is read unconditionally by the client but was absent from ${observed.samples - got.present} of ${observed.samples} response(s)`,
        );
      }
      diffShapes(field.shape, got.shape, at ? `${at}.${name}` : name, push);
    }
    return;
  }

  if (declared.kind === "scalar" && observed.kind === "scalar") {
    const declaredNullable = declared.types.includes("null");
    // `null` is compared on its own above, so it is excluded here: a field
    // declared `string` and observed `string|null` is a nullability finding,
    // not a type mismatch, and reporting both would say the same thing twice.
    const observedTypes: string[] = observed.types.filter((t) => t !== "null");
    const declaredTypes: string[] = declared.types.filter((t) => t !== "null");
    if (!declaredNullable && observed.types.includes("null")) {
      push("nullable-in-practice", at, "is not declared nullable and came back null");
    }
    if (
      declaredTypes.length > 0 && observedTypes.length > 0 &&
      !declaredTypes.some((t) => observedTypes.includes(t))
    ) {
      push("wrong-type", at, `is declared ${declaredTypes.join("|")} and came back ${observedTypes.join("|")}`);
    }
    return;
  }

  // Different KINDS entirely. This is the headline case: a client typed
  // `Promise<Rider[]>` against a backend answering `{ results: [...] }`.
  push(
    "wrong-structure",
    at,
    `the client expects ${describe(declared)} and the response was ${describe(observed)}`,
  );
}

/**
 * Compare every client wrapper against the traffic its endpoint produced.
 *
 * Matched on METHOD and templated path, which both sides produce in the same
 * form — the client's `${API_BASE}/api/riders/${id}` and the observed
 * `/api/riders/42` both become `/api/riders/:id`.
 */
export function compareDeclaredObserved(
  declared: DeclaredEndpoint[],
  endpoints: ObservedEndpoint[],
): ContractMismatch[] {
  const observedByKey = new Map<string, ObservedEndpoint>();
  for (const endpoint of endpoints) observedByKey.set(`${endpoint.method} ${endpoint.path}`, endpoint);

  const out: ContractMismatch[] = [];
  for (const client of declared) {
    const name = `${client.method} ${client.path}`;
    const observed = observedByKey.get(name);

    if (!observed) {
      out.push({
        kind: "never-exercised", endpoint: name, fn: client.fn, at: "",
        detail:
          `the client calls this and nothing in this build ever did, so its contract is ` +
          `UNVERIFIED — exercise the page or flow that uses it before trusting it`,
      });
      continue;
    }
    // No declared return type: nothing to compare, and guessing from the
    // call site would be the inference this avoids.
    if (client.shape === null) continue;

    const success = Object.entries(observed.responses)
      .filter(([status]) => Number(status) >= 200 && Number(status) < 300)
      .map(([, shape]) => shape);
    if (success.length === 0) continue; // never succeeded; reported on its own

    let merged = success[0]!;
    for (const shape of success.slice(1)) merged = mergeShapes(merged, shape);

    let count = 0;
    diffShapes(client.shape, merged, "", (kind, at, detail) => {
      if (count >= MAX_PER_ENDPOINT) return;
      count++;
      out.push({ kind, endpoint: name, fn: client.fn, at, detail });
    });
  }
  return out;
}

/** Most mismatches shown, so one broken type cannot fill the report. */
const MAX_REPORTED_MISMATCHES = 20;

/** The client-vs-server comparison, written for the model that has to act. */
export function formatContractMismatches(mismatches: ContractMismatch[]): string {
  if (mismatches.length === 0) return "";
  const real = mismatches.filter((m) => m.kind !== "never-exercised");
  const unexercised = mismatches.filter((m) => m.kind === "never-exercised");
  const lines: string[] = [];

  if (real.length > 0) {
    lines.push(
      `WHAT THE CLIENT EXPECTS AND THE SERVER DID NOT SEND (${real.length}):`,
      "These are the mismatches no other check can see: the page renders, the types compile" +
      " (client and server are separate programs) and the tests pass (they import their module" +
      " rather than going over HTTP).",
    );
    for (const m of real.slice(0, MAX_REPORTED_MISMATCHES)) {
      const where = m.at === "" ? "the body" : m.at;
      lines.push(`- ${m.endpoint} (${m.fn}): ${where} ${m.detail}.`);
    }
    if (real.length > MAX_REPORTED_MISMATCHES) {
      lines.push(`- … ${real.length - MAX_REPORTED_MISMATCHES} more.`);
    }
  }

  if (unexercised.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(
      `DECLARED BUT NEVER CALLED (${unexercised.length}) — unverified, not broken:`,
      ...unexercised.slice(0, MAX_REPORTED_MISMATCHES).map((m) => `- ${m.endpoint} (${m.fn})`),
    );
    if (unexercised.length > MAX_REPORTED_MISMATCHES) {
      lines.push(`- … ${unexercised.length - MAX_REPORTED_MISMATCHES} more.`);
    }
  }
  return lines.join("\n");
}

/** Client mismatches shown inline with the render check. */
const MAX_INLINE_MISMATCHES = 3;

/**
 * The client-versus-server summary that rides along with check_page.
 *
 * Short on purpose, and it names check_api rather than repeating it: a build
 * must not be able to finish without having seen that its frontend reads
 * fields its backend does not send, but the full comparison belongs behind a
 * tool the model calls when it wants to act on it.
 *
 * Returns "" when there is nothing to say, so a caller can append it blindly.
 */
export function formatClientMismatchWarning(mismatches: ContractMismatch[]): string {
  const real = mismatches.filter((m) => m.kind !== "never-exercised");
  if (real.length === 0) return "";
  const lines = [
    `The frontend's own types disagree with ${new Set(real.map((m) => m.endpoint)).size} of its ` +
    `endpoint(s) — it reads what the backend did not send:`,
  ];
  for (const m of real.slice(0, MAX_INLINE_MISMATCHES)) {
    lines.push(`- ${m.endpoint} (${m.fn}): ${m.at === "" ? "the body" : m.at} ${m.detail}.`);
  }
  if (real.length > MAX_INLINE_MISMATCHES) {
    lines.push(`- … ${real.length - MAX_INLINE_MISMATCHES} more.`);
  }
  lines.push("Call check_api for all of them with the shapes on both sides.");
  return lines.join("\n");
}
