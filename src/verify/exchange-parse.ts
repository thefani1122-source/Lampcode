import type { Exchange } from "./http-shape.js";

/**
 * Read recorded traffic out of a sandbox script's report.
 *
 * Defensive to the point of paranoia, because this crosses a boundary: the
 * records come from a script running in a sandbox whose contents a MODEL wrote,
 * and `exchanges` is the one field here carrying arbitrary nested JSON from the
 * app's own responses. A malformed record is dropped rather than trusted, and
 * bodies are kept as `unknown` — the shape layer is the only thing that reads
 * into them, and it treats every value as data.
 */
export function parseExchangeList(raw: unknown): Exchange[] {
  if (!Array.isArray(raw)) return [];
  const out: Exchange[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const method = typeof e["method"] === "string" ? e["method"] : null;
    const path = typeof e["path"] === "string" ? e["path"] : null;
    const status = typeof e["status"] === "number" ? e["status"] : null;
    if (!method || !path || status === null) continue;
    out.push({
      method,
      path,
      status,
      ...("requestBody" in e ? { requestBody: e["requestBody"] } : {}),
      ...("responseBody" in e ? { responseBody: e["responseBody"] } : {}),
      ...(e["responseNotJson"] === true ? { responseNotJson: true } : {}),
      ...(typeof e["hadAuth"] === "boolean" ? { hadAuth: e["hadAuth"] } : {}),
      ...(typeof e["hadQuery"] === "boolean" ? { hadQuery: e["hadQuery"] } : {}),
      // Order as the recorder SAW it. Dropped when absent rather than
      // substituted with the array index, because the array is in body-
      // resolution order and a guessed sequence is worse than none.
      ...(typeof e["seq"] === "number" && Number.isFinite(e["seq"]) ? { seq: e["seq"] } : {}),
    });
  }
  return out;
}

