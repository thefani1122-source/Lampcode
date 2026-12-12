/**
 * Azure/OpenAI **Responses API** transport — translation and event parsing,
 * with no network and no config in it.
 *
 * Why this file exists at all: `gpt-6-sol`, the model this deployment runs,
 * refuses function tools on `/v1/chat/completions` while any reasoning effort
 * is in force. Measured from Railway's own logs on 2026-12-06, 12-08, 12-10
 * and 12-11 — *"Provider refused function tools with reasoning_effort —
 * resending with 'none' and remembering it"* — so every tool-carrying dispatch
 * this product has ever made ran with reasoning OFF. `MODAL_REASONING_EFFORT`
 * cannot change that; the provider overrides it one refusal at a time. The
 * refusal itself names the remedy: *"To function tools, use /v1/responses"*.
 * Bite 16's rule is to read the remedy rather than guess, and this is the
 * second of its two remedies, the one that had not been built.
 *
 * Split from the gateway deliberately. Everything here is a pure function or a
 * state machine fed one event at a time, so every path — a reasoning summary,
 * an in-stream error arriving under HTTP 200, a dropped reasoning item — has a
 * case without a live endpoint and without spending the owner's money. The
 * network half is `responses-gateway.ts`.
 *
 * Every wire shape below was read off Microsoft's Azure Responses page and
 * OpenAI's streaming / function-calling / reasoning references on 2026-12-11,
 * not recalled. The three that differ from Chat Completions and would silently
 * break if assumed:
 *
 *  1. **A tool definition is FLAT** — `{type, name, description, parameters}`,
 *     not nested under `function`. The nested shape is accepted by neither.
 *  2. **The conversation is `input`, a list of ITEMS**, not `messages`. A tool
 *     call is a `function_call` item and its answer is a separate
 *     `function_call_output` item keyed by `call_id` — there is no `role:
 *     "tool"` message.
 *  3. **Errors can arrive INSIDE a 200 stream** as `{"type":"error", ...}`.
 *     A transport that only inspects the HTTP status reads those as a model
 *     that said nothing.
 */

import {
  GatewayError,
  type ChatMessage,
  type MessageContentBlock,
  type StreamChunk,
  type ToolDefinition,
} from "./model-gateway.js";

// ── Tool definitions ────────────────────────────────────────────────────────

/**
 * Our Anthropic-shaped tools in the Responses API's FLAT function shape.
 *
 * `input_schema`, Chat Completions' `function.parameters` and this
 * `parameters` are the same JSON-schema object; only the nesting differs. That
 * one level is the whole difference between a working tool loop and
 * `HTTP 400: Missing required parameter: 'tools[0].name'`.
 */
export function toResponsesTools(tools: ToolDefinition[]): unknown[] {
  return tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.input_schema,
  }));
}

// ── Conversation ────────────────────────────────────────────────────────────

/**
 * Our ChatMessage[] as Responses API input ITEMS.
 *
 * Block order is preserved exactly rather than regrouped by kind, which
 * `toOpenAiMessages` is free to do and this is not. The API drops a reasoning
 * item whose surrounding items no longer match the turn that produced it and
 * reports the drop as `prefix_mismatch`, so the reasoning item has to stay
 * immediately before the call it was thinking about. Buffering text to the end
 * of the turn — the obvious tidy-up — moves a `function_call` ahead of the
 * assistant prose that introduced it and is exactly that mismatch.
 *
 * The system prompt stays an input item with `role: "system"` rather than
 * moving to the top-level `instructions` field. Both are accepted. The reason
 * to leave it alone is cache: 89.2% of this product's prompt tokens are served
 * from the provider's cache (measured 2026-12-08), that hit depends on the
 * prefix being byte-identical round to round, and moving ~17,000 tokens from
 * the body into a different field changes the prefix for no gain.
 */
export function toResponsesInput(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];

  for (const m of messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }

    const blocks = m.content as MessageContentBlock[];

    if (m.role === "assistant") {
      for (const b of blocks) {
        if (b.type === "reasoning_item") {
          // Sent back BYTE FOR BYTE, which is why the block carries the
          // provider's own object and not a parsed version of it. With
          // `store: false` the item's only readable part is
          // `encrypted_content`, and anything that re-serialises it
          // selectively throws the model's thinking away while appearing to
          // forward it.
          out.push(b.item);
        } else if (b.type === "text") {
          out.push({ role: "assistant", content: b.text });
        } else if (b.type === "tool_use") {
          // `call_id`, not `id`: the answer item references the CALL, and an
          // item id (`fc_…`) in that field is a call nothing can answer.
          out.push({
            type: "function_call",
            call_id: b.id,
            name: b.name,
            arguments: JSON.stringify(b.input ?? {}),
          });
        }
      }
      continue;
    }

    // A user turn carries this round's tool results plus, sometimes, a note
    // and a screenshot. Results are their own items; the note and the image
    // travel together as one message, because an image with no instruction is
    // not a question.
    const parts: unknown[] = [];
    for (const b of blocks) {
      if (b.type === "tool_result") {
        out.push({ type: "function_call_output", call_id: b.tool_use_id, output: b.content });
      } else if (b.type === "text") {
        parts.push({ type: "input_text", text: b.text });
      } else if (b.type === "image") {
        parts.push({
          type: "input_image",
          image_url: `data:${b.source.media_type};base64,${b.source.data}`,
        });
      }
    }
    if (parts.length > 0) out.push({ role: "user", content: parts });
  }

  return out;
}

// ── Event stream ────────────────────────────────────────────────────────────

/** The usage block, under either spelling the endpoint might answer with. */
interface ResponsesUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  input_tokens_details?: { cached_tokens?: number | null } | null;
  prompt_tokens_details?: { cached_tokens?: number | null } | null;
}

/** What the API did to the input it was handed — see `droppedReasoning`. */
export interface InputTransformation {
  id?: string;
  action?: string;
  reason?: string;
  type?: string;
}

/**
 * An in-stream error's provider type mapped onto our codes.
 *
 * These arrive with HTTP 200, so none of `mapModalError`'s status-based
 * branches ever sees them. A `too_many_requests` read as UNKNOWN is the worst
 * of the four: RATE_LIMIT is waited out and retried (bite 14), UNKNOWN is not,
 * so the build would die on something that clears by itself.
 */
function codeForStreamError(type: string | undefined): "RATE_LIMIT" | "MODEL_DOWN" | "INVALID_KEY" | "UNKNOWN" {
  if (type === "too_many_requests") return "RATE_LIMIT";
  if (type === "server_error") return "MODEL_DOWN";
  if (type === "forbidden") return "INVALID_KEY";
  return "UNKNOWN";
}

/**
 * Turns Responses API server-sent events into our StreamChunks.
 *
 * Fed one parsed event at a time so the whole protocol is reachable from a
 * test: `push` returns the chunks that event produced, `finish` returns the
 * trailing ones. Nothing here reads config or the clock.
 *
 * Tool calls are emitted by `finish`, never by `push`, for the same reason the
 * Chat Completions path batches them at stream end — arguments arrive as
 * deltas, so a call is not a call until the stream says it is finished, and
 * emitting from two places is how the same call gets run twice.
 */
export class ResponsesStreamReader {
  /** Keyed by the ITEM id (`fc_…`), which is what argument deltas carry. */
  private readonly calls = new Map<string, { callId: string; name: string; args: string; argsFromDone: boolean }>();
  /** Reasoning item ids whose summary text was already streamed as deltas. */
  private readonly streamedReasoning = new Set<string>();
  private readonly reasoningItems: unknown[] = [];
  private usage: ResponsesUsage | undefined;
  private status: string | undefined;
  private incompleteReason: string | undefined;
  private transformations: InputTransformation[] = [];
  private seen = false;

  /** Whether any event at all parsed out of the body. A stream that yields
   *  nothing and a model that said nothing call for opposite fixes. */
  get sawEvent(): boolean {
    return this.seen;
  }

  /**
   * Reasoning items the API threw away, with its stated reason.
   *
   * This is the ONLY thing that says whether the round-trip actually worked.
   * Without it a dropped chain of thought is indistinguishable from a model
   * that chose not to think, and the reasons are all actionable:
   * `prefix_mismatch` means our item order is wrong, `turn_boundary` means the
   * item was simply too old, `model_mismatch` means routing changed model
   * mid-conversation.
   */
  get droppedReasoning(): InputTransformation[] {
    return this.transformations.filter((t) => t.action === "drop" || /drop/i.test(t.action ?? ""));
  }

  get inputTransformations(): InputTransformation[] {
    return this.transformations;
  }

  push(raw: unknown): StreamChunk[] {
    const ev = raw as Record<string, unknown> | null;
    const type = typeof ev?.["type"] === "string" ? (ev["type"] as string) : "";
    if (!type) return [];
    this.seen = true;

    // An error under HTTP 200. Thrown rather than returned: a caller that has
    // to remember to inspect a field is a caller that eventually forgets, and
    // the symptom then is an empty reply blamed on the model.
    if (type === "error" || type === "response.failed") {
      const err = (ev?.["error"] ?? (ev?.["response"] as Record<string, unknown> | undefined)?.["error"]) as
        | Record<string, unknown>
        | undefined;
      const errType = typeof err?.["type"] === "string" ? (err["type"] as string) : undefined;
      const message = typeof err?.["message"] === "string" ? (err["message"] as string) : type;
      const code = typeof err?.["code"] === "string" ? (err["code"] as string) : undefined;
      throw new GatewayError(
        codeForStreamError(errType),
        `The Responses stream failed mid-flight (HTTP 200, ${errType ?? "no type"}${code ? `/${code}` : ""}): ${message}`,
        codeForStreamError(errType) === "RATE_LIMIT" ? 60_000 : undefined,
      );
    }

    if (type === "response.output_text.delta" || type === "response.refusal.delta") {
      // A refusal is content. Dropping it leaves the user an empty answer and
      // the log a mystery, which is bite 25 with the model's own words in it.
      const delta = ev?.["delta"];
      return typeof delta === "string" && delta.length > 0 ? [{ type: "content", content: delta }] : [];
    }

    // Matched on the SHAPE as well as the name. The documented event is
    // `response.reasoning_summary_text.delta`, and a provider that renames or
    // versions it would otherwise take the thinking offline silently — while
    // `output_item.done` below still carries the complete item, so a rename
    // costs the live stream and not the record.
    if (type.includes("reasoning_summary") && type.endsWith(".delta")) {
      const delta = ev?.["delta"];
      const itemId = typeof ev?.["item_id"] === "string" ? (ev["item_id"] as string) : "";
      if (typeof delta !== "string" || delta.length === 0) return [];
      if (itemId) this.streamedReasoning.add(itemId);
      return [{ type: "reasoning", reasoning: delta }];
    }

    if (type === "response.output_item.added" || type === "response.output_item.done") {
      return this.item(ev?.["item"], type === "response.output_item.done");
    }

    if (type === "response.function_call_arguments.delta") {
      const itemId = typeof ev?.["item_id"] === "string" ? (ev["item_id"] as string) : "";
      const delta = ev?.["delta"];
      if (itemId && typeof delta === "string") this.argumentDelta(itemId, delta);
      return [];
    }

    if (
      type === "response.completed" ||
      type === "response.incomplete" ||
      type === "response.in_progress" ||
      type === "response.created"
    ) {
      const response = ev?.["response"] as Record<string, unknown> | undefined;
      if (!response) return [];
      if (response["usage"]) this.usage = response["usage"] as ResponsesUsage;
      if (typeof response["status"] === "string") this.status = response["status"] as string;
      const incomplete = response["incomplete_details"] as Record<string, unknown> | undefined;
      if (typeof incomplete?.["reason"] === "string") this.incompleteReason = incomplete["reason"] as string;
      const transformations = response["input_transformations"];
      if (Array.isArray(transformations)) this.transformations = transformations as InputTransformation[];
      return [];
    }

    return [];
  }

  /** One output item, from `added` (partial) or `done` (complete). */
  private item(raw: unknown, complete: boolean): StreamChunk[] {
    const item = raw as Record<string, unknown> | null;
    const itemType = typeof item?.["type"] === "string" ? (item["type"] as string) : "";

    if (itemType === "function_call") {
      const id = typeof item?.["id"] === "string" ? (item["id"] as string) : "";
      const callId = typeof item?.["call_id"] === "string" ? (item["call_id"] as string) : "";
      const name = typeof item?.["name"] === "string" ? (item["name"] as string) : "";
      const args = typeof item?.["arguments"] === "string" ? (item["arguments"] as string) : "";
      const key = id || callId;
      if (!key) return [];
      const buf = this.calls.get(key) ?? { callId: "", name: "", args: "", argsFromDone: false };
      if (callId) buf.callId = callId;
      if (name) buf.name = name;
      // `done` carries the WHOLE argument string, so it replaces the deltas
      // rather than appending to them. Appending doubles every argument, and
      // the result still parses as JSON often enough to look like a model
      // that asked for something odd.
      if (complete && args) {
        buf.args = args;
        buf.argsFromDone = true;
      }
      this.calls.set(key, buf);
      return [];
    }

    if (itemType === "reasoning") {
      if (!complete) return [];
      // Kept whole for the round-trip, whatever its readable parts say.
      this.reasoningItems.push(item);
      const chunks: StreamChunk[] = [{ type: "reasoning_item", reasoningItem: item }];
      const id = typeof item?.["id"] === "string" ? (item["id"] as string) : "";
      if (id && this.streamedReasoning.has(id)) return chunks; // already streamed as deltas
      const summary = Array.isArray(item?.["summary"]) ? (item["summary"] as unknown[]) : [];
      const text = summary
        .map((s) => (s as { text?: unknown } | null)?.["text"])
        .filter((t): t is string => typeof t === "string" && t.length > 0)
        .join("\n");
      if (text) chunks.unshift({ type: "reasoning", reasoning: text });
      return chunks;
    }

    return [];
  }

  /** Argument deltas, which carry the item id rather than the call id. */
  private argumentDelta(itemId: string, delta: string): void {
    if (!itemId || !delta) return;
    const buf = this.calls.get(itemId) ?? { callId: "", name: "", args: "", argsFromDone: false };
    // A `done` event already gave the complete string; a late delta must not
    // be appended on top of it.
    if (!buf.argsFromDone) buf.args += delta;
    this.calls.set(itemId, buf);
  }

  /** The trailing chunks: every tool call, then usage, then done. */
  finish(): StreamChunk[] {
    const chunks: StreamChunk[] = [];
    let emittedToolCall = false;
    for (const buf of this.calls.values()) {
      if (buf.callId && buf.name) {
        emittedToolCall = true;
        chunks.push({ type: "tool_call", toolCall: { id: buf.callId, name: buf.name, arguments: buf.args } });
      }
    }

    // Both spellings read, and the cached figure keyed on the PRESENCE of the
    // details object rather than on its value — a provider reporting "0
    // cached" has answered the question, one omitting the field has not, and
    // the existing usage contract depends on that distinction.
    const details = this.usage?.input_tokens_details ?? this.usage?.prompt_tokens_details;
    chunks.push({
      type: "usage",
      usage: {
        promptTokens: this.usage?.input_tokens ?? this.usage?.prompt_tokens ?? 0,
        completionTokens: this.usage?.output_tokens ?? this.usage?.completion_tokens ?? 0,
        cachedPromptTokens: details?.cached_tokens ?? 0,
        cachedPromptTokensReported: details != null,
      },
    });

    chunks.push({ type: "done", stopReason: this.stopReason(emittedToolCall) });
    return chunks;
  }

  /**
   * The stop reason in Anthropic's vocabulary, which is what the rest of this
   * codebase compares against — `dispatcher.ts` tests `"tool_use"` to decide
   * whether to run tools and go round again, `stream-handler.ts` tests
   * `"max_tokens"` to notice a truncated reply.
   *
   * A tool call on the wire outranks the reported status for the same reason
   * it does on the Chat Completions path: believing a `completed` status over
   * tools the model just asked for drops the work it asked for.
   */
  private stopReason(emittedToolCall: boolean): string {
    if (emittedToolCall) return "tool_use";
    if (this.incompleteReason === "max_output_tokens") return "max_tokens";
    if (this.status === "incomplete") return "max_tokens";
    return "end_turn";
  }
}
