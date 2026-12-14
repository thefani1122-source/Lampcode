/**
 * The network half of the Responses API transport.
 *
 * Same contract as `modalStream` — an `AsyncGenerator<StreamChunk>` — so the
 * dispatcher, the stream handler and the cost accounting are untouched by
 * which transport ran. Everything protocol-shaped lives in
 * `responses-transport.ts` and is tested without a server; what is left here
 * is the request body, the corrections the provider asks for, and the SSE
 * read.
 *
 * Endpoint: `POST {LLM_ENDPOINT_URL}/v1/responses`. Verified against
 * Microsoft's own page on 2026-12-11: the v1 route takes `Authorization:
 * Bearer` and needs **no `api-version`**, which is the one thing about Azure's
 * older `/openai/deployments/...` routes that would have broken this.
 * `LLM_ENDPOINT_URL` ends at `/openai` for the Chat Completions path already
 * (see bite 16), and the same value is correct here.
 */

import { config } from "../server/config.js";
import { recordDispatch } from "./dispatch-record.js";
import { logger } from "../server/logger.js";
import { GatewayError, type GatewayRequest, type StreamChunk } from "./model-gateway.js";
// From gateway-shared, NOT from modal-gateway, even though that module
// re-exports both: the routing imports this file, so reaching back the other
// way makes a cycle and `sharedTokenBudget` is a module-load const — the one
// thing a cycle resolves to undefined.
import { estimateRequestTokens, mapModalError, sharedTokenBudget } from "./gateway-shared.js";
import { ResponsesStreamReader, toResponsesInput, toResponsesTools } from "./responses-transport.js";

/**
 * Thrown BEFORE anything is yielded when this endpoint has no Responses API at
 * all, so `modalStream` can fall back to Chat Completions without the user
 * seeing a failed build.
 *
 * It is deliberately not a GatewayError: a GatewayError is a real failure that
 * the dispatcher counts attempts against, and "this provider speaks the other
 * dialect" is a routing fact. The fallback is only sound while nothing has
 * been emitted — once a chunk is out, a second transport would duplicate it —
 * which is why this is raised from the request phase only.
 */
export class ResponsesUnsupported extends Error {
  constructor(readonly detail: string) {
    super(`This endpoint does not serve /v1/responses: ${detail}`);
    this.name = "ResponsesUnsupported";
  }
}

/** A 404, or a 400 that names the route rather than our parameters. */
export function looksLikeNoResponsesApi(status: number, body: string): boolean {
  if (status === 404) return true;
  if (status !== 400 && status !== 405) return false;
  return /unknown|unsupported|not supported|no such|invalid url|unrecognized/i.test(body) &&
    /\/?v1\/responses|responses api|\bendpoint\b|\bpath\b|\broute\b/i.test(body);
}

/** True when the refusal is about `include` — the one optional field here. */
export function rejectsInclude(body: string): boolean {
  return /\binclude\b/.test(body) && /unsupported|unknown|invalid|not supported/i.test(body);
}

/** True when the refusal is about the reasoning SUMMARY rather than reasoning. */
export function rejectsReasoningSummary(body: string): boolean {
  return /summary/i.test(body) && /reasoning/i.test(body) &&
    /unsupported|unknown|invalid|not supported|must be verified|verification/i.test(body);
}

/** Models whose summariser this organisation is not cleared for. Azure
 *  documents that some organisations must be verified before a reasoning
 *  summary is returned, and the refusal is per model, so it is remembered the
 *  same way the max_tokens spelling is — one corrected request per process. */
const NO_REASONING_SUMMARY = new Set<string>();
/** Models whose endpoint refused `include`. Same one-correction rule. */
const NO_INCLUDE = new Set<string>();

/**
 * What reasoning to ask for.
 *
 * This is the whole point of the transport, so "off" is honoured but is not
 * the interesting case: on `/v1/responses` the provider does NOT refuse tools
 * with reasoning, which is the refusal `gpt-6-sol` has been answering with on
 * every tool-carrying request since 2026-12-06.
 *
 * `summary` is what makes the thinking READABLE. Without it the response still
 * reasons and still bills for it, but the reasoning item carries no summary
 * text, so the user's thinking panel stays empty and the only evidence the
 * work happened is the token count. "auto" is the fullest setting the docs
 * offer and degrades by itself where a model has no summariser.
 */
function reasoningBlock(modelName: string): Record<string, unknown> {
  const effort = responsesReasoningEffort();
  if (effort === null) return {};
  const summary = NO_REASONING_SUMMARY.has(modelName) ? {} : { summary: "auto" };
  return { reasoning: { effort, ...summary } };
}

/**
 * The effort this transport will actually ask for, or `null` for "no reasoning
 * field".
 *
 * Split out on 2026-12-14 so the value can be RECORDED, not only sent. It is
 * not simply `config.MODAL_REASONING_EFFORT`: `"none"` is a Chat Completions
 * escape hatch for models that refuse tools with reasoning, and sending it here
 * would ask this transport to do the one thing it exists to avoid, so it is
 * read as the default effort instead. A row that stored the configured value
 * would therefore be wrong on exactly the deployment this was built for.
 */
export function responsesReasoningEffort(
  /** The configured value. A parameter, defaulted from config, so the mapping
   *  can be driven in a case: a suite that can only read whatever this
   *  deployment happens to be set to cannot prove the mapping at all — the
   *  `"none"` branch is unreachable from a process configured to anything
   *  else, which is exactly the branch that matters. */
  configured: string = config.MODAL_REASONING_EFFORT,
): string | null {
  if (configured === "off") return null;
  return configured === "none" ? "medium" : configured;
}

export async function* responsesStream(
  req: GatewayRequest,
  overrideTimeoutMs?: number,
): AsyncGenerator<StreamChunk> {
  const endpointUrl = config.LLM_ENDPOINT_URL ?? config.MODAL_ENDPOINT_URL;
  const apiKey = config.LLM_API_KEY ?? config.MODAL_PROXY_TOKEN;
  const modelName = req.modelOverride ?? config.LLM_MODEL_NAME ?? config.MODAL_MODEL_NAME;

  if (!endpointUrl || !apiKey || !modelName) {
    throw new GatewayError(
      "UNKNOWN",
      "The Responses transport was called without LLM_ENDPOINT_URL/LLM_API_KEY/LLM_MODEL_NAME (or the legacy MODAL_* equivalents) configured",
    );
  }

  const maxOutputTokens = req.maxTokens ?? config.LLM_MAX_OUTPUT_TOKENS;
  const hasTools = (req.tools?.length ?? 0) > 0;
  const input = toResponsesInput(req.messages);

  const body: Record<string, unknown> = {
    model: modelName,
    input,
    stream: true,
    // Azure's default is `store: true`, which keeps the request and the
    // response on their side for at least 30 days. Every one of these carries
    // the user's prompt and the code generated for them, so the default is
    // wrong for this product and is overridden explicitly rather than left to
    // whatever the API decides next.
    store: false,
    max_output_tokens: Math.max(16, maxOutputTokens),
    ...reasoningBlock(modelName),
    ...(hasTools ? { tools: toResponsesTools(req.tools!) } : {}),
    // With `store: false` the reasoning item's content is only returned
    // encrypted, and only when asked for. Without this the round-trip would
    // post items back with nothing in them — present on the wire, empty of
    // thinking, and impossible to tell apart from a model that did not think.
    ...(NO_INCLUDE.has(modelName) ? {} : { include: ["reasoning.encrypted_content"] }),
  };

  // Recorded before the request, from the body about to be sent. A dispatch
  // that then fails still happened on this transport with this effort, and a
  // build whose last round died is exactly the one somebody asks about.
  const recordedEffort = responsesReasoningEffort();
  recordDispatch(req.sessionId, {
    transport: "responses",
    model: modelName,
    reasoningEffort: recordedEffort,
    withTools: hasTools,
  });
  logger.info(
    { sessionId: req.sessionId, transport: "responses", model: modelName, reasoningEffort: recordedEffort ?? "(none sent)", withTools: hasTools },
    "[gateway] dispatching on /v1/responses",
  );

  // Pace before the request, not after a 429 — the window is already spent by
  // the time one arrives. Shared with the Chat Completions path because the
  // limit is per DEPLOYMENT and both transports hit the same deployment.
  if (sharedTokenBudget.enabled) {
    const estimated = estimateRequestTokens(input, maxOutputTokens);
    const wait = sharedTokenBudget.reserve(estimated, Date.now());
    if (wait > 0) {
      logger.info(
        { model: modelName, estimated, waitMs: wait, budget: sharedTokenBudget.budget, transport: "responses" },
        "Pacing to stay inside the token-per-minute budget",
      );
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  const timeoutMs = overrideTimeoutMs ?? 180_000;
  let response!: Response;
  let timeout!: ReturnType<typeof setTimeout>;

  // One corrected request per refusal, each at most once — the same rule the
  // Chat Completions path follows, and for the same reason: a model raises
  // more than one objection, so keying on "first attempt only" means the
  // second is never acted on.
  let correctedInclude = false;
  let correctedSummary = false;

  for (;;) {
    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      response = await fetch(`${endpointUrl}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      if (err instanceof Error && err.name === "AbortError") {
        throw new GatewayError("NETWORK", `Responses request timed out after ${timeoutMs}ms`);
      }
      throw mapModalError(undefined, err instanceof Error ? err.message : String(err));
    }

    if (response.ok && response.body) break;

    clearTimeout(timeout);
    const text = await response.text().catch(() => "");

    // No Responses API here at all. Raised before a single chunk is yielded,
    // which is what makes the caller's fallback to Chat Completions safe.
    if (looksLikeNoResponsesApi(response.status, text)) {
      throw new ResponsesUnsupported(`HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    if (!correctedInclude && response.status === 400 && rejectsInclude(text)) {
      correctedInclude = true;
      NO_INCLUDE.add(modelName);
      delete body["include"];
      logger.warn(
        { model: modelName },
        "Provider refused include[reasoning.encrypted_content] — resending without it; reasoning will not survive the round-trip on this model",
      );
      continue;
    }

    if (!correctedSummary && response.status === 400 && rejectsReasoningSummary(text)) {
      correctedSummary = true;
      NO_REASONING_SUMMARY.add(modelName);
      Object.assign(body, reasoningBlock(modelName));
      logger.warn(
        { model: modelName },
        "Provider refused the reasoning summary — resending without it; reasoning still runs but the thinking panel will be empty",
      );
      continue;
    }

    throw mapModalError(response.status, text || response.statusText, response.headers.get("retry-after"));
  }

  // A provider that ignores `stream: true` answers one whole JSON response.
  // The SSE loop below reads only `data:` lines, so such a body would yield
  // nothing and read in the logs as a model that said nothing — the exact
  // failure the Chat Completions path hit against Bedrock on 2026-10-08. Feed
  // the whole response's own output items through the same reader instead.
  const reader = new ResponsesStreamReader();
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    clearTimeout(timeout);
    const raw = await response.text().catch(() => "");
    let whole: { output?: unknown[] } & Record<string, unknown>;
    try {
      whole = JSON.parse(raw);
    } catch {
      throw new GatewayError(
        "UNKNOWN",
        `The Responses endpoint returned a non-SSE body (content-type: ${contentType || "none"}) that is not JSON: ${raw.slice(0, 300)}`,
      );
    }
    // Replayed as the events it would have streamed, so one reader covers
    // both shapes and neither can drift away from the other.
    for (const chunk of reader.push({ type: "response.completed", response: whole })) yield chunk;
    for (const item of Array.isArray(whole.output) ? whole.output : []) {
      for (const chunk of reader.push({ type: "response.output_item.done", item })) yield chunk;
      const text = itemText(item);
      if (text) yield { type: "content", content: text };
    }
    for (const chunk of reader.finish()) yield chunk;
    reportTransformations(reader, modelName);
    return;
  }

  const bodyReader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let rawPrefix = "";

  try {
    for (;;) {
      const { done, value } = await bodyReader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (rawPrefix.length < 500) rawPrefix += text.slice(0, 500 - rawPrefix.length);
      buffer += text;

      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        let event: unknown;
        try {
          event = JSON.parse(payload);
        } catch {
          continue; // partial or malformed line — skip rather than kill the stream
        }
        for (const chunk of reader.push(event)) yield chunk;
      }
    }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new GatewayError("NETWORK", `Responses stream timed out after ${timeoutMs}ms`);
    }
    throw mapModalError(undefined, err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timeout);
  }

  if (!reader.sawEvent) {
    logger.warn(
      { contentType, body: rawPrefix, transport: "responses" },
      "Responses stream declared itself SSE but no event parsed out of it — body kept so this is diagnosable",
    );
  }

  for (const chunk of reader.finish()) yield chunk;
  reportTransformations(reader, modelName);
}

/** The readable text of one output item, for the non-streamed shape. */
function itemText(raw: unknown): string {
  const item = raw as Record<string, unknown> | null;
  if (item?.["type"] !== "message") return "";
  const content = Array.isArray(item["content"]) ? (item["content"] as unknown[]) : [];
  return content
    .map((c) => (c as { text?: unknown } | null)?.["text"])
    .filter((t): t is string => typeof t === "string")
    .join("");
}

/**
 * Say whether the reasoning round-trip worked.
 *
 * `input_transformations` is the only thing that reports it, and an unread
 * field is a field the product does not have (bite 25). Logged at `warn` when
 * items were dropped, because every reason is actionable and silence here
 * looks exactly like a model that chose not to think.
 */
function reportTransformations(reader: ResponsesStreamReader, modelName: string): void {
  const dropped = reader.droppedReasoning;
  if (dropped.length === 0) return;
  logger.warn(
    {
      model: modelName,
      dropped: dropped.length,
      reasons: [...new Set(dropped.map((d) => d.reason ?? "no-reason-given"))],
    },
    "The provider discarded reasoning items from this request — the model began this round without that thinking",
  );
}
