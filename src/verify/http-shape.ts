/**
 * The contract a running app actually has, inferred from the traffic it made.
 *
 * WHY SHAPES AND NOT BODIES. The bug this exists for is the one every other
 * gate is blind to: the frontend reads `res.data.items`, the backend answers
 * `{ results: [...] }`. The page renders. check_types passes, because the
 * backend's type never crosses into the frontend. The tests pass, because a
 * test imports its module DIRECTLY and never goes over HTTP — wiring.ts's own
 * doc says so. Three gates green, app broken.
 *
 * Research backs the shape of the problem rather than the fix: agent-written
 * code characteristically "runs, passes the tests created alongside it, and
 * appears plausible when examined in isolation" (Spec-Driven PBT, 2611.15920).
 * Presence evidence — a screenshot, a 200, an absent error log — cannot catch
 * that class. Only comparing what was SENT against what was RECEIVED can.
 *
 * Bodies are never carried out of the sandbox. A shape is:
 *
 *   - tiny, so a contract for a whole app fits inside a tool result;
 *   - free of values, so a response full of a user's email addresses or the
 *     preview anon key cannot leak into the conversation, the chat and
 *     build_messages at once — which is where redaction usually has to be
 *     bolted on and sometimes is not;
 *   - exactly what a contract comparison needs.
 *
 * Nothing here touches the network or the sandbox. It is a pure function over
 * JSON, which is why it can be tested on its own.
 */

export type ScalarType = "string" | "number" | "boolean" | "null";

export type Shape =
  | { kind: "scalar"; types: ScalarType[] }
  | { kind: "array"; items: Shape | null }
  | { kind: "object"; samples: number; fields: Record<string, FieldShape> }
  | { kind: "union"; options: Shape[] };

export interface FieldShape {
  shape: Shape;
  /** How many of the object's samples carried this key. Fewer means optional. */
  present: number;
}

/** Depth beyond which nesting is not described. Deeper is noise in a report. */
const MAX_DEPTH = 5;
/** Object keys kept. A response with hundreds of keys is a blob, not a contract. */
const MAX_FIELDS = 40;

function scalarTypeOf(value: unknown): ScalarType | null {
  if (value === null) return "null";
  switch (typeof value) {
    case "string": return "string";
    case "number": return "number";
    case "boolean": return "boolean";
    default: return null;
  }
}

/** The shape of ONE observed value. */
export function shapeOf(value: unknown, depth = 0): Shape {
  const scalar = scalarTypeOf(value);
  if (scalar) return { kind: "scalar", types: [scalar] };

  if (depth >= MAX_DEPTH) return { kind: "scalar", types: [] };

  if (Array.isArray(value)) {
    // Every element merged, not just the first: a list whose second row has a
    // null where the first had a string is the contract fact worth having.
    let items: Shape | null = null;
    for (const element of value) {
      const next = shapeOf(element, depth + 1);
      items = items === null ? next : mergeShapes(items, next);
    }
    return { kind: "array", items };
  }

  if (typeof value === "object") {
    const fields: Record<string, FieldShape> = {};
    let count = 0;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_FIELDS) break;
      fields[key] = { shape: shapeOf(item, depth + 1), present: 1 };
      count++;
    }
    return { kind: "object", samples: 1, fields };
  }

  // undefined, a function, a symbol: not JSON, so nothing was observed.
  return { kind: "scalar", types: [] };
}

function unionOf(options: Shape[]): Shape {
  const flat: Shape[] = [];
  for (const option of options) {
    if (option.kind === "union") flat.push(...option.options);
    else flat.push(option);
  }
  // Scalars collapse into one entry; everything else is deduped by its own text.
  const scalars = new Set<ScalarType>();
  const rest: Shape[] = [];
  const seen = new Set<string>();
  for (const option of flat) {
    if (option.kind === "scalar") {
      for (const t of option.types) scalars.add(t);
      continue;
    }
    const key = formatShape(option);
    if (seen.has(key)) continue;
    seen.add(key);
    rest.push(option);
  }
  const parts: Shape[] = [];
  if (scalars.size > 0) parts.push({ kind: "scalar", types: [...scalars].sort() });
  parts.push(...rest);
  if (parts.length === 0) return { kind: "scalar", types: [] };
  return parts.length === 1 ? parts[0]! : { kind: "union", options: parts };
}

/**
 * Merge two observations of the same thing.
 *
 * Object merging is where the useful facts come from: `samples` counts how many
 * times the object was seen and each field's `present` how many of those
 * carried it, so a key that appears in four responses out of five is reported
 * as optional rather than silently averaged away. An endpoint that sometimes
 * omits a field the frontend reads unconditionally is a real defect and this is
 * the only place it becomes visible.
 */
export function mergeShapes(a: Shape, b: Shape): Shape {
  if (a.kind === "scalar" && b.kind === "scalar") {
    return { kind: "scalar", types: [...new Set([...a.types, ...b.types])].sort() };
  }
  if (a.kind === "array" && b.kind === "array") {
    const items =
      a.items === null ? b.items : b.items === null ? a.items : mergeShapes(a.items, b.items);
    return { kind: "array", items };
  }
  if (a.kind === "object" && b.kind === "object") {
    const fields: Record<string, FieldShape> = {};
    for (const key of new Set([...Object.keys(a.fields), ...Object.keys(b.fields)])) {
      const left = a.fields[key];
      const right = b.fields[key];
      if (left && right) {
        fields[key] = { shape: mergeShapes(left.shape, right.shape), present: left.present + right.present };
      } else {
        const only = (left ?? right)!;
        fields[key] = { shape: only.shape, present: only.present };
      }
    }
    return { kind: "object", samples: a.samples + b.samples, fields };
  }
  return unionOf([a, b]);
}

/** A shape as one readable line. */
export function formatShape(shape: Shape): string {
  switch (shape.kind) {
    case "scalar":
      return shape.types.length === 0 ? "unknown" : shape.types.join("|");
    case "array":
      return shape.items === null ? "[]" : `${formatShape(shape.items)}[]`;
    case "union":
      return shape.options.map(formatShape).join(" | ");
    case "object": {
      const keys = Object.keys(shape.fields).sort();
      if (keys.length === 0) return "{}";
      const parts = keys.map((key) => {
        const field = shape.fields[key]!;
        // `?` is earned: the key was missing from at least one sample.
        const optional = field.present < shape.samples ? "?" : "";
        return `${key}${optional}: ${formatShape(field.shape)}`;
      });
      return `{ ${parts.join(", ")} }`;
    }
  }
}

/** One request/response pair the browser actually made. */
export interface Exchange {
  method: string;
  /** Path only. A query string is recorded separately so it cannot explode the key. */
  path: string;
  status: number;
  requestBody?: unknown;
  responseBody?: unknown;
  /** True when a body was present but not JSON — HTML, a redirect, an empty 204. */
  responseNotJson?: boolean;
  /**
   * Whether the request carried credentials — an Authorization header, a
   * cookie or an API key. NEVER the credential itself.
   *
   * This is what makes an authorization probe possible: an endpoint the app
   * called WITH credentials, which still answers with data WITHOUT them, has
   * no authentication at all.
   */
  hadAuth?: boolean;
  /**
   * Whether the request carried a query string — NEVER what was in it.
   *
   * The path alone cannot tell a full list from a filtered or paginated one,
   * and a rule that reads a list to decide whether a row is missing has to
   * know the difference: a `?status=active` list legitimately leaves out a
   * row that was just created as pending. A boolean is enough to decline.
   */
  hadQuery?: boolean;
  /**
   * The order this response arrived in, counted by the recorder as it saw it.
   *
   * NOT the position in this array. Bodies are awaited after the run, so the
   * recorder appends each record when its body resolves — a small GET can land
   * ahead of a large POST that was sent before it. Any rule that depends on
   * "this happened after that" has to read `seq`, and must decline to answer
   * when it is missing rather than fall back to array order.
   */
  seq?: number;
}

export interface ObservedEndpoint {
  method: string;
  /** Path with row identifiers replaced, so one endpoint is one entry. */
  path: string;
  calls: number;
  statuses: Record<string, number>;
  request: Shape | null;
  /** Response shape PER STATUS: a 200 and a 422 are different contracts. */
  responses: Record<string, Shape>;
  /** Statuses whose body was not JSON at all. */
  nonJsonStatuses: string[];
}

/**
 * Replace the parts of a path that identify a row.
 *
 * Without this, `/api/shifts/41` and `/api/shifts/42` are two endpoints and a
 * contract for a list page becomes one entry per record — useless, and it would
 * blow the report's size budget on the first run.
 *
 * Only shapes that cannot be a route name are replaced: a number, a UUID, a
 * long hex or base64-ish token. A word stays a word, so `/api/users/me` keeps
 * its `me` and is not confused with `/api/users/42`.
 */
export function templatePath(path: string): string {
  const NUMERIC = /^\d+$/;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const HEXISH = /^[0-9a-f]{16,}$/i;
  const TOKENISH = /^[A-Za-z0-9_-]{22,}$/;
  return path
    .split("/")
    .map((segment) => {
      if (segment === "") return segment;
      if (NUMERIC.test(segment)) return ":id";
      if (UUID.test(segment)) return ":uuid";
      if (HEXISH.test(segment) || TOKENISH.test(segment)) return ":token";
      return segment;
    })
    .join("/");
}

/** Fold raw exchanges into one entry per endpoint. */
export function buildContract(exchanges: Exchange[]): ObservedEndpoint[] {
  const byKey = new Map<string, ObservedEndpoint>();
  for (const exchange of exchanges) {
    const method = exchange.method.toUpperCase();
    const path = templatePath(exchange.path);
    const key = `${method} ${path}`;
    let endpoint = byKey.get(key);
    if (!endpoint) {
      endpoint = {
        method, path, calls: 0, statuses: {},
        request: null, responses: {}, nonJsonStatuses: [],
      };
      byKey.set(key, endpoint);
    }
    endpoint.calls++;
    const status = String(exchange.status);
    endpoint.statuses[status] = (endpoint.statuses[status] ?? 0) + 1;

    if (exchange.requestBody !== undefined) {
      const shape = shapeOf(exchange.requestBody);
      endpoint.request = endpoint.request === null ? shape : mergeShapes(endpoint.request, shape);
    }
    if (exchange.responseNotJson === true) {
      if (!endpoint.nonJsonStatuses.includes(status)) endpoint.nonJsonStatuses.push(status);
    } else if (exchange.responseBody !== undefined) {
      const shape = shapeOf(exchange.responseBody);
      const existing = endpoint.responses[status];
      endpoint.responses[status] = existing ? mergeShapes(existing, shape) : shape;
    }
  }
  return [...byKey.values()].sort((a, b) =>
    a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}
