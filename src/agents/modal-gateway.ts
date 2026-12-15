/**
 * Modal-hosted open-weight model gateway (GLM-5.3 on a Modal Shared Endpoint,
 * OpenAI-compatible Chat Completions API) — routed to free-tier builds only.
 * Verified live against the real deployed endpoint (2026-09-08): a request
 * with `tools` set returns `choices[0].message.tool_calls[].function.{name,
 * arguments}` and `finish_reason: "tool_calls"`, matching OpenAI's standard
 * streaming tool-call shape. Not a guess.
 *
 * Kept as a fully separate gateway (own file, own stream() shape) rather than
 * a branch inside ModelGateway.stream() — the AWS_ACCESS_KEY_ID branch that
 * used to live there silently dropped tool-calling with only a logger.warn
 * when Bedrock was active; provider selection now happens once, explicitly,
 * at the dispatcher level (see dispatcher.ts), not as a hidden internal path.
 */

import { noteImageRejection } from "./vision.js";
// The budget and the error mapping describe the PROVIDER, which both
// transports share — see gateway-shared.ts for why they are not in here any
// more. Re-exported below so existing importers of this module are unchanged.
import { estimateRequestTokens, mapModalError, parseRetryAfter, sharedTokenBudget } from "./gateway-shared.js";

export { estimateRequestTokens, mapModalError, parseRetryAfter, sharedTokenBudget };
import { ResponsesUnsupported, responsesStream } from "./responses-gateway.js";

/**
 * Which name this model wants for the output-token cap.
 *
 * OpenAI's reasoning models REJECT `max_tokens` outright — Azure answers
 * HTTP 400 `{"param":"max_tokens","code":"unsupported_parameter"}` with the
 * message "Use 'max_completion_tokens' instead." Measured 2026-11-29 against
 * `gpt-6-astra`: every dispatch failed this way, five in a row, and the build
 * died without the model ever seeing the request.
 *
 * Not decided from the model NAME. Name-matching is the drift this codebase
 * keeps getting bitten by, and the provider already tells us the answer in a
 * machine-readable form. So: try the portable spelling, and if the provider
 * objects, remember its preference and send that from then on.
 *
 * Same shape as noteImageRejection above — one corrected request per process,
 * not one per build, and nothing to configure wrongly.
 */
type MaxTokensParam = "max_tokens" | "max_completion_tokens";
const MAX_TOKENS_PARAM = new Map<string, MaxTokensParam>();

/** True when a 400 body is the provider asking for the other spelling. */
export function wantsMaxCompletionTokens(body: string): boolean {
  return /max_completion_tokens/.test(body) && /max_tokens/.test(body);
}

/**
 * Models that refuse function tools while any reasoning effort is in force.
 *
 * Measured 2026-11-29 against `gpt-6-astra`: HTTP 400 "Function tools with
 * reasoning_effort are not supported for gpt-6-astra in /v1/chat/completions.
 * To function tools, use /v1/responses or set reasoning_effort to 'none'."
 *
 * Two remedies offered and only one is ours to take — this harness is
 * /chat/completions end to end — so we take the provider's second suggestion
 * literally and send "none". Note that is NOT the same as omitting the field:
 * omitting leaves the model's own default effort in force, which is what was
 * being refused.
 */
const FORCE_REASONING_NONE = new Set<string>();

/** True when a 400 body is the provider refusing tools because of reasoning. */
export function rejectsToolsWithReasoning(body: string): boolean {
  return /reasoning_effort/.test(body) && /\btools?\b/i.test(body) && /not supported/i.test(body);
}

/**
 * True when the model rejects `none` itself — the end of the road on this API.
 *
 * Azure's two refusals contradict each other: the first says *"set
 * reasoning_effort to 'none'"*, and on these models the second answers
 * *"'reasoning_effort' does not support 'none' with this model"*. Microsoft's
 * reasoning page confirms it is not a bug — for `gpt-6-astra`, `gpt-6.1-sol`,
 * `gpt-6.2-astra` and `gpt-6.2-sol` the Responses API is the ONLY way to use
 * function tools, and "the error message suggests `none`, but these models
 * reject it".
 *
 * So this is a capability wall, not something to retry. Detected only to
 * replace a baffling 400 with a sentence that names the cause and the fix.
 */
export function rejectsReasoningNone(body: string): boolean {
  return /reasoning_effort/.test(body) && /does not support/i.test(body) && /'none'|"none"/.test(body);
}

/** Models documented to call tools on /chat/completions with effort "none". */
const TOOLS_ON_CHAT_COMPLETIONS = "gpt-6-sol, gpt-6-luna, gpt-6.1-terra or the gpt-5.6 family";
import { config } from "../server/config.js";
import { recordDispatch } from "./dispatch-record.js";
import { logger } from "../server/logger.js";
import {
  GatewayError,
  type GatewayRequest,
  type StreamChunk,
  type ChatMessage,
  type MessageContentBlock,
  type ToolDefinition,
} from "./model-gateway.js";

// ── OpenAI Chat Completions wire types (minimal — only fields we read) ─────

interface OpenAiToolCallDelta {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAiStreamDelta {
  content?: string | null;
  reasoning_content?: string | null;
  // Bedrock Mantle's OpenAI-compatible endpoint names the field `reasoning`,
  // while other OpenAI-compatible providers use `reasoning_content`. Read both
  // so reasoning from either shape is picked up (confirmed via live raw-stream
  // capture against bedrock-mantle + MiniMax M2.5).
  reasoning?: string | null;
  tool_calls?: OpenAiToolCallDelta[];
}

interface OpenAiStreamChoice {
  delta: OpenAiStreamDelta;
  finish_reason?: string | null;
}

interface OpenAiStreamEvent {
  choices?: OpenAiStreamChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    // OpenAI-compatible providers report the part of the prompt they
    // served from cache here. It was never read, so every resent round of
    // an agentic build was billed as if it were new.
    prompt_tokens_details?: { cached_tokens?: number } | null;
  } | null;
}

/**
 * A WHOLE Chat Completion in one object — what a server returns when it does
 * not honour `stream: true`. Same fields as the deltas above, assembled.
 */
interface OpenAiCompletionResponse {
  choices?: {
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
    } | null;
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
  } | null;
}

// ── Message / tool translation ──────────────────────────────────────────────

/** Anthropic ToolDefinition.input_schema and OpenAI's function.parameters are
 * the same JSON-schema shape — only the key name differs. */
function toOpenAiTools(tools: ToolDefinition[]): unknown[] {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

/**
 * Translate our internal ChatMessage[] (Anthropic-shaped: assistant turns
 * carry tool_use blocks, user turns carry tool_result blocks) into OpenAI's
 * flat role-per-message shape (assistant.tool_calls[], role:"tool" messages).
 * Mirrors exactly the message construction dispatcher.ts's tool round-trip
 * loop does (assistantBlocks/resultBlocks — see dispatcher.ts:429-473).
 */
/** True when an outgoing OpenAI-shaped message carries an image part. */
function hasImagePart(message: unknown): boolean {
  const content = (message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) => (part as { type?: unknown } | null)?.type === "image_url",
  );
}

function toOpenAiMessages(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];

  for (const m of messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }

    const blocks = m.content as MessageContentBlock[];

    if (m.role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: unknown[] = [];
      for (const b of blocks) {
        // A reasoning item belongs to the Responses API and only to it. This
        // endpoint has nowhere to put it, and forwarding the object raw is a
        // 400 on every round — so it is skipped EXPLICITLY, with the reason
        // written down, rather than falling off the end of an if-chain where
        // the next reader has to work out whether the omission was meant.
        if (b.type === "reasoning_item") continue;
        if (b.type === "text") textParts.push(b.text);
        else if (b.type === "tool_use") {
          toolCalls.push({
            id: b.id,
            type: "function",
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          });
        }
      }
      out.push({
        role: "assistant",
        content: textParts.length > 0 ? textParts.join("") : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    // user turn: tool_result blocks become one "tool" message each; any text
    // blocks (not produced by dispatcher.ts today, handled defensively) become
    // a plain user message appended after.
    const textParts: string[] = [];
    const imageParts: unknown[] = [];
    for (const b of blocks) {
      if (b.type === "tool_result") {
        out.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.content });
      } else if (b.type === "text") {
        textParts.push(b.text);
      } else if (b.type === "image") {
        // The OpenAI-compatible vision shape: a data URI in an image_url part.
        // Dropping this silently is what the function used to do, and a
        // screenshot the model never received would have looked exactly like a
        // model that could not see anything wrong with the page.
        imageParts.push({
          type: "image_url",
          image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` },
        });
      }
    }
    if (imageParts.length > 0) {
      // A multi-part user message: the images plus whatever text came with
      // them. Both are needed — an image with no instruction is not a question.
      out.push({
        role: "user",
        content: [
          ...imageParts,
          ...(textParts.length > 0 ? [{ type: "text", text: textParts.join("") }] : []),
        ],
      });
    } else if (textParts.length > 0) {
      out.push({ role: "user", content: textParts.join("") });
    }
  }

  return out;
}

/**
 * Translate OpenAI's `finish_reason` vocabulary into the Anthropic `stop_reason`
 * vocabulary the rest of the codebase is written against.
 *
 * Everything downstream compares against Anthropic's words — dispatcher.ts's
 * tool loop tests `stopReason === "tool_use"` to decide whether to execute
 * tools and continue, and stream-handler.ts tests `"max_tokens"` to detect a
 * truncated response. An OpenAI-compatible endpoint says "tool_calls" and
 * "length" for those same two states, so passing the raw value through meant
 * neither check ever fired on this path: the model could ask for a tool and
 * the loop would just stop, and a cut-off response looked like a clean finish.
 *
 * Mapping here, at the boundary, keeps the one vocabulary everywhere else
 * rather than teaching every call site to know which provider it came from.
 */
function toAnthropicStopReason(finishReason: string | undefined): string | undefined {
  if (finishReason === "tool_calls") return "tool_use";
  if (finishReason === "length") return "max_tokens";
  if (finishReason === "stop") return "end_turn";
  return finishReason; // unknown / provider-specific — pass through unchanged
}

/** Yield parsed chunks from a Modal (OpenAI-compatible) streaming completion. */
/**
 * The reasoning field for this model, honouring anything learned at runtime.
 *
 * `off` omits it; `none` sends it explicitly.
 *
 * **The pin is TOOLS-shaped, so it only applies to a request carrying tools.**
 * A model that refused tools-with-reasoning is pinned to "none", because the
 * alternative is a build that cannot call a single tool. But the provider's own
 * refusal names its cause — *"Function tools with reasoning_effort are not
 * supported"* — and a request with NO tools was never what it objected to.
 *
 * This mattered: the pin is per-model and per-process, so one refusal inside the
 * agent loop also silenced the PLANNING pass, which deliberately sends no tools
 * (`build-planner.ts`) and is the single most reasoning-dependent step in the
 * system. Measured live on 2026-12-05: every dispatch logged
 * `[reasoning] via=none chunks=0` — the planner included. Turning reasoning
 * back on for the planner is now a one-variable change
 * (`MODAL_REASONING_EFFORT`) instead of a code change, which is the point.
 */
function reasoningField(modelName: string, hasTools: boolean): Record<string, string> {
  const effort = effectiveReasoningEffort(modelName, hasTools);
  return effort === null ? {} : { reasoning_effort: effort };
}

/**
 * The effort this request will actually carry, or `null` for "no field sent".
 *
 * Split out of `reasoningField` on 2026-12-14 so the recorded value is the one
 * that left the building rather than the one in the environment. Those differ
 * BY DESIGN on this transport: production is set to `medium`, and a
 * tool-carrying request to a model the provider has refused is overwritten to
 * `none` from that refusal, not from config. A build that cannot say which of
 * the two happened cannot answer "did it reason", which is the question build
 * 9275a67b could not be asked. `null` is deliberately not `"none"` — bite 16.
 */
export function effectiveReasoningEffort(
  modelName: string,
  hasTools: boolean,
  /** The configured value, defaulted from config for the same reason as the
   *  Responses twin: the branch worth proving is the one where the provider's
   *  refusal overrides the environment, and that cannot be reached from a
   *  process configured to a single value. */
  configured: string = config.MODAL_REASONING_EFFORT,
): string | null {
  if (hasTools && FORCE_REASONING_NONE.has(modelName)) return "none";
  if (configured === "off") return null;
  return configured;
}

/**
 * Models whose endpoint turned out not to serve /v1/responses at all.
 *
 * Remembered per model for the process, exactly like the max_tokens spelling
 * above: the fallback costs ONE wasted request, not one per dispatch. Nothing
 * configures it, and nothing can configure it wrongly — it is only ever
 * written from the provider's own 404.
 */
const NO_RESPONSES_API = new Set<string>();

/**
 * Remember that this model refuses function tools while any reasoning effort is
 * in force on `/v1/chat/completions`.
 *
 * A function rather than a bare `.add`, so the precedence it creates can be
 * driven in a case: `FORCE_REASONING_NONE` is only ever written from the
 * provider's own 400, which no test can produce without a live endpoint, and
 * the branch it guards is the one that makes a configured `medium` a lie. Still
 * the single writer — nothing configures this set.
 */
export function noteToolReasoningRefusal(modelName: string): void {
  FORCE_REASONING_NONE.add(modelName);
}

/** Which transport this dispatch should try first. */
export function transportFor(modelName: string, mode: string): "chat" | "responses" {
  if (mode === "chat") return "chat";
  if (mode === "responses") return "responses";
  // "auto". Try the Responses API unless this endpoint has already said it has
  // none. It is the default because on THIS deployment the other transport is
  // measurably degraded, not merely different: `gpt-6-sol` refuses function
  // tools with any reasoning effort on /chat/completions (Railway logs,
  // 2026-12-06 through 12-11), so every tool-carrying dispatch this product
  // has made ran with reasoning off, and no setting there can change it.
  // Falling back on a 404 means a provider without the Responses API keeps
  // today's behaviour, and LLM_TRANSPORT=chat turns this off with one
  // environment variable and no deploy.
  return NO_RESPONSES_API.has(modelName) ? "chat" : "responses";
}

/**
 * The OpenAI-compatible provider, whichever of its two dialects answers.
 *
 * The caller sees one generator and one chunk contract either way — the
 * dispatcher, the stream handler and the cost accounting do not know which
 * transport ran, which is the point: this is a transport choice inside one
 * provider (same endpoint host, same key, same deployment), not the provider
 * selection that deliberately happens once in `dispatcher.ts`.
 *
 * **The fallback is only legal before the first chunk.** A generator that has
 * already emitted content cannot be replaced by another one without the user
 * seeing the answer twice, so `emitted` is checked rather than assumed: a
 * ResponsesUnsupported arriving late is re-thrown as the failure it then is.
 */
export async function* modalStream(req: GatewayRequest, overrideTimeoutMs?: number): AsyncGenerator<StreamChunk> {
  const model = req.modelOverride ?? config.LLM_MODEL_NAME ?? config.MODAL_MODEL_NAME ?? "";

  if (transportFor(model, config.LLM_TRANSPORT) === "responses") {
    let emitted = false;
    try {
      for await (const chunk of responsesStream(req, overrideTimeoutMs)) {
        emitted = true;
        yield chunk;
      }
      return;
    } catch (err) {
      if (emitted || !(err instanceof ResponsesUnsupported)) throw err;
      NO_RESPONSES_API.add(model);
      logger.warn(
        { model, detail: err.detail },
        "This endpoint has no /v1/responses — falling back to /v1/chat/completions for the rest of the process, where this model may refuse tools with reasoning",
      );
    }
  }

  yield* chatCompletionsStream(req, overrideTimeoutMs);
}

async function* chatCompletionsStream(req: GatewayRequest, overrideTimeoutMs?: number): AsyncGenerator<StreamChunk> {
  // LLM_* is the preferred spelling; MODAL_* is the original name and still
  // works, so an existing deployment keeps running untouched.
  const endpointUrl = config.LLM_ENDPOINT_URL ?? config.MODAL_ENDPOINT_URL;
  const apiKey = config.LLM_API_KEY ?? config.MODAL_PROXY_TOKEN;
  // The override already carries whatever routing decided, so every
  // model-keyed correction below (max_tokens spelling, forced reasoning) and
  // the cost the dispatcher records all describe the model that actually ran.
  const modelName = req.modelOverride ?? config.LLM_MODEL_NAME ?? config.MODAL_MODEL_NAME;

  if (!endpointUrl || !apiKey || !modelName) {
    throw new GatewayError(
      "UNKNOWN",
      "OpenAI-compatible gateway called without LLM_ENDPOINT_URL/LLM_API_KEY/LLM_MODEL_NAME (or the legacy MODAL_* equivalents) configured",
    );
  }

  logger.debug({ model: modelName }, "OpenAI-compatible stream");

  const maxOutputTokens = req.maxTokens ?? config.LLM_MAX_OUTPUT_TOKENS;
  let maxTokensParam: MaxTokensParam = MAX_TOKENS_PARAM.get(modelName) ?? "max_tokens";
  // Read once: this decides both whether tools are sent AND whether the
  // tools-shaped reasoning pin applies. Deriving it twice is how the two
  // drifted apart in the first place.
  const hasTools = (req.tools?.length ?? 0) > 0;

  const body: Record<string, unknown> & { messages?: unknown[] } = {
    model: modelName,
    messages: toOpenAiMessages(req.messages),
    stream: true,
    stream_options: { include_usage: true },
    [maxTokensParam]: maxOutputTokens,
    // GLM-5.3 forces reasoning on and cannot disable it (confirmed against
    // Z.ai's own docs) — reasoning_effort defaults to "max" when omitted,
    // and Z.ai's own benchmarks show max-effort reasoning alone can run
    // ~75K output tokens on a real coding task. Left at default, a real
    // build exhausted our whole max_tokens budget on reasoning_content and
    // never reached actual code (stopReason: "length", zero content chunks
    // — confirmed via live logs, not a guess). "low" trades some reasoning
    // depth for actually leaving room to produce the file content within
    // this budget, and reduces latency too (the same live test also hit
    // our 5-minute per-request timeout with max effort).
    // ...but "reasoning_effort" is not a standard OpenAI-compatible field, and
    // what a server does with an unknown one differs — most ignore it, some
    // reject the request. Baking a GLM-tuned value in meant every future model
    // swap carried it. Configurable now, still "low" by default so the GLM
    // behaviour above is unchanged; set MODAL_REASONING_EFFORT=off to send no
    // reasoning field at all.
    ...reasoningField(modelName, hasTools),
    ...(hasTools ? { tools: toOpenAiTools(req.tools!) } : {}),
  };

  // Recorded HERE, from the body that is about to be sent, because this is the
  // only place where the configured effort and the effort actually carried are
  // both known. One line per dispatch, and the tallies reach `build_outcome`.
  const effort = effectiveReasoningEffort(modelName, hasTools);
  recordDispatch(req.sessionId, {
    transport: "chat",
    model: modelName,
    reasoningEffort: effort,
    withTools: hasTools,
  });
  logger.info(
    { sessionId: req.sessionId, transport: "chat", model: modelName, reasoningEffort: effort ?? "(none sent)", withTools: hasTools },
    "[gateway] dispatching on /v1/chat/completions",
  );

  // Pace, don't react. A 429 arrives only once the window is already spent,
  // so the budget is consulted BEFORE the request rather than after it fails.
  if (sharedTokenBudget.enabled) {
    const estimated = estimateRequestTokens(body.messages, maxOutputTokens);
    const wait = sharedTokenBudget.reserve(estimated, Date.now());
    if (wait > 0) {
      logger.info(
        { model: modelName, estimated, waitMs: wait, budget: sharedTokenBudget.budget },
        "Pacing to stay inside the token-per-minute budget",
      );
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  const timeoutMs = overrideTimeoutMs ?? 180_000;
  let response!: Response;
  let timeout!: ReturnType<typeof setTimeout>;

  // Attempts here exist ONLY to apply the corrections the provider itself
  // asked for, each at most once. This is NOT a retry for load or failure —
  // those belong to the dispatcher, which can wait and count attempts.
  //
  // Counted per correction rather than by attempt number, because one model
  // raises BOTH: gpt-6-astra refuses max_tokens, and then refuses tools with
  // reasoning_effort. Keying either on "first attempt only" meant the second
  // objection was never acted on and the build still died — caught before
  // shipping, 2026-11-29.
  let correctedMaxTokens = false;
  let correctedReasoning = false;

  for (;;) {
    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      response = await fetch(`${endpointUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      if (err instanceof Error && err.name === "AbortError") {
        throw new GatewayError("NETWORK", `Modal request timed out after ${timeoutMs}ms`);
      }
      throw mapModalError(undefined, err instanceof Error ? err.message : String(err));
    }

    if (response.ok && response.body) break;

    clearTimeout(timeout);
    const text = await response.text().catch(() => "");

    // OpenAI's reasoning models reject `max_tokens` and name their preferred
    // spelling in the refusal. Take them at their word once, remember it for
    // the process, and send the corrected request immediately — the build
    // continues instead of dying on a parameter name. Measured 2026-11-29
    // against gpt-6-astra, which failed five dispatches this way.
    if (
      !correctedMaxTokens &&
      response.status === 400 &&
      maxTokensParam === "max_tokens" &&
      wantsMaxCompletionTokens(text)
    ) {
      correctedMaxTokens = true;
      maxTokensParam = "max_completion_tokens";
      MAX_TOKENS_PARAM.set(modelName, maxTokensParam);
      delete body["max_tokens"];
      body[maxTokensParam] = maxOutputTokens;
      logger.warn(
        { model: modelName },
        "Provider rejected max_tokens — resending as max_completion_tokens and remembering it",
      );
      continue;
    }

    // The wall. Reached only after we already tried "none" at the provider's
    // own suggestion. Retrying cannot help and the raw 400 reads like a
    // config mistake, so say what is actually true.
    if (response.status === 400 && rejectsReasoningNone(text)) {
      throw new GatewayError(
        "UNKNOWN",
        `${modelName} cannot use function tools on /chat/completions: it refuses them while ` +
          `reasoning is on, and it also rejects reasoning_effort "none". Microsoft documents ` +
          `this for gpt-6-astra, gpt-6.1-sol, gpt-6.2-astra and gpt-6.2-sol — for those the ` +
          `Responses API is the only route for tools. This harness is tool-calling throughout, ` +
          `so switch LLM_MODEL_NAME to ${TOOLS_ON_CHAT_COMPLETIONS}, or port the gateway to ` +
          `/v1/responses. Provider said: ${text.slice(0, 200)}`,
      );
    }

    // The same deal for reasoning: the provider names the remedy, so take it.
    // Only one of its two suggestions is available to us — this harness is
    // /chat/completions end to end — so pin the model to reasoning_effort
    // "none" and resend. Measured 2026-11-29 against gpt-6-astra, which
    // refused every tool-carrying request until it got this.
    if (
      !correctedReasoning &&
      response.status === 400 &&
      rejectsToolsWithReasoning(text)
    ) {
      correctedReasoning = true;
      noteToolReasoningRefusal(modelName);
      delete body["reasoning_effort"];
      Object.assign(body, reasoningField(modelName, hasTools));
      logger.warn(
        { model: modelName },
        "Provider refused function tools with reasoning_effort — resending with 'none' and remembering it",
      );
      continue;
    }

    // A model that cannot see refuses the whole request rather than ignoring
    // the image — measured 2026-10-18: HTTP 400 "Model does not support image
    // modality". Remembering it here means one failed request per process
    // instead of one per build, and the next `visionSupported()` says no.
    if (response.status === 400 && body.messages?.some?.(hasImagePart)) {
      noteImageRejection(text || response.statusText);
    }
    throw mapModalError(
      response.status,
      text || response.statusText,
      response.headers.get("retry-after"),
    );
  }

  // NOT every OpenAI-compatible server honours `stream: true`. One that does
  // not answers with a single JSON completion, and the SSE loop below reads
  // ONLY lines beginning "data:" — so such a body yields nothing at all, and
  // the build fails with an empty reply and no stated reason. Measured against
  // Amazon Bedrock's OpenAI-compatible endpoint on 2026-10-08: every dispatch
  // logged `totalChunks=2 contentChunks=0 stopReason=undefined`, the 2 being
  // this generator's own trailing usage/done. It read as "the model does not
  // support tool calling" when the model had in fact answered normally.
  //
  // This is the same failure as discarding the body on an error status (see
  // mapModalError): the provider replied, and we threw the reply away. Handle
  // the non-streamed shape rather than requiring every provider to stream.
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    clearTimeout(timeout);
    const raw = await response.text().catch(() => "");
    let whole: OpenAiCompletionResponse;
    try {
      whole = JSON.parse(raw) as OpenAiCompletionResponse;
    } catch {
      // Keep the body. A 200 we cannot read is still the provider telling us
      // something, and the previous behaviour was to say nothing at all.
      throw new GatewayError(
        "UNKNOWN",
        `Endpoint returned a non-SSE body (content-type: ${contentType || "none"}) that is not JSON: ${raw.slice(0, 300)}`,
      );
    }

    const only = whole.choices?.[0];
    const message = only?.message;
    if (message?.content) {
      yield { type: "content", content: message.content };
    }
    const providerReasoning = message?.reasoning_content ?? message?.reasoning;
    if (providerReasoning) {
      yield { type: "reasoning", reasoning: providerReasoning };
    }

    let emitted = false;
    for (const tc of message?.tool_calls ?? []) {
      if (tc.id && tc.function?.name) {
        emitted = true;
        yield {
          type: "tool_call",
          toolCall: { id: tc.id, name: tc.function.name, arguments: tc.function.arguments ?? "" },
        };
      }
    }

    if (!message?.content && !emitted) {
      logger.warn(
        { contentType, body: raw.slice(0, 500) },
        "Non-streamed reply carried neither content nor tool calls — body kept so this is diagnosable",
      );
    }

    yield {
      type: "usage",
      usage: {
        promptTokens: whole.usage?.prompt_tokens ?? 0,
        completionTokens: whole.usage?.completion_tokens ?? 0,
        cachedPromptTokens: whole.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        cachedPromptTokensReported: whole.usage?.prompt_tokens_details != null,
      },
    };
    // Same reasoning as the streamed path: real tool calls on the wire beat
    // whatever finish_reason the server reports.
    yield {
      type: "done",
      stopReason: emitted ? "tool_use" : toAnthropicStopReason(only?.finish_reason ?? undefined),
    };
    return;
  }

  // Per-index tool-call accumulation (OpenAI streams tool_calls as deltas
  // keyed by index; id/name arrive on the first delta for that index, args
  // arrive incrementally) — same accumulation pattern model-gateway.ts uses
  // for Anthropic's content_block_start/delta/stop tool-call buffering.
  const toolBuffers = new Map<number, { id: string; name: string; args: string }>();
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheFigureReported = false;
  let stopReason: string | undefined;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // A stream that parses to nothing is indistinguishable from a model that
  // said nothing, and the two call for opposite fixes. Keep enough of the raw
  // body to tell them apart, bounded so a long stream cannot grow it.
  let sawEvent = false;
  let rawPrefix = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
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

        let event: OpenAiStreamEvent;
        try {
          event = JSON.parse(payload);
        } catch {
          continue; // malformed/partial line — skip rather than crash the stream
        }

        if (event.usage) {
          inputTokens = event.usage.prompt_tokens ?? inputTokens;
          outputTokens = event.usage.completion_tokens ?? outputTokens;
          cachedInputTokens =
            event.usage.prompt_tokens_details?.cached_tokens ?? cachedInputTokens;
          // Presence of the object, not the value: a provider that reports
          // "0 cached" has answered the question, one that omits the field
          // has not.
          if (event.usage.prompt_tokens_details != null) cacheFigureReported = true;
        }

        sawEvent = true;

        const choice = event.choices?.[0];
        if (!choice) continue;


        const providerReasoning = choice.delta.reasoning_content ?? choice.delta.reasoning;
        if (providerReasoning) {
          yield { type: "reasoning", reasoning: providerReasoning };
        }
        // The answer itself: content deltas are the model's actual reply — the
        // prose outside reasoning and the file text inside fences. This yield
        // went missing when reasoning support landed on this path (found in
        // production 2026-11-04: queries streamed their thinking and their tool
        // calls, but every written answer was dropped, so the chat fell back to
        // a bare "Done."). Reasoning-only here is how that reads in logs:
        // reasoningChunks > 0, contentChunks = 0, stopReason fine.
        if (choice.delta?.content) {
          yield { type: "content", content: choice.delta.content };
        }
        for (const tc of choice.delta.tool_calls ?? []) {
          const buf = toolBuffers.get(tc.index) ?? { id: "", name: "", args: "" };
          if (tc.id) buf.id = tc.id;
          if (tc.function?.name) buf.name = tc.function.name;
          if (tc.function?.arguments) buf.args += tc.function.arguments;
          toolBuffers.set(tc.index, buf);
        }
        if (choice.finish_reason) stopReason = choice.finish_reason;
      }
    }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new GatewayError("NETWORK", `Modal stream timed out after ${timeoutMs}ms`);
    }
    throw mapModalError(undefined, err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timeout);
  }

  if (!sawEvent) {
    logger.warn(
      { contentType, body: rawPrefix },
      "Stream declared itself SSE but no event parsed out of it — body kept so this is diagnosable",
    );
  }

  // Flush accumulated tool calls once the stream ends — mirrors
  // model-gateway.ts's content_block_stop flush, just batched at stream end
  // since OpenAI's delta shape (unlike Anthropic's) has no per-call stop event.
  let emittedToolCall = false;
  for (const buf of toolBuffers.values()) {
    if (buf.id && buf.name) {
      emittedToolCall = true;
      yield { type: "tool_call", toolCall: { id: buf.id, name: buf.name, arguments: buf.args } };
    }
  }

  // Some OpenAI-compatible servers report finish_reason "stop" on a turn that
  // did request tools. The caller's loop only continues when it sees BOTH a
  // tool-use stop reason and at least one tool call, so trusting the server's
  // word there would drop the tools it just asked us to run. Actual tool calls
  // on the wire are the stronger signal — believe those.
  const finalStopReason = emittedToolCall ? "tool_use" : toAnthropicStopReason(stopReason);

  yield {
    type: "usage",
    usage: {
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      cachedPromptTokens: cachedInputTokens,
      cachedPromptTokensReported: cacheFigureReported,
    },
  };
  yield { type: "done", stopReason: finalStopReason };
}
