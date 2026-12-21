import Anthropic from "@anthropic-ai/sdk";
import { config } from "../server/config.js";
import { recordDispatch } from "./dispatch-record.js";
import { logger } from "../server/logger.js";

// ── Model catalogue ───────────────────────────────────────────────────────────

// Tier arrays: [primary, fallback]
// Bare first-party model IDs — token-tracker.ts keys its pricing table on
// these same bare names.
export const MODEL_TIERS = {
  planning:   ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  // The two completion-audit passes. Neither writes code: one reads the user's
  // prompt, the other reads the finished project and reports what is not
  // covered. Kept as their own types so their prompts cannot be confused with
  // a builder's, which is the entire reason the audit is independent.
  acceptance: ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  audit:      ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  // Closed questions with a checkable answer: which build shape this prompt
  // asks for, and whether a message is an edit or a new build. Their own type
  // so a cheap model can serve them (model-routing.ts) WITHOUT touching the
  // real planner or the completion audit, whose types they used to borrow.
  // The Anthropic pair is deliberately the same as everything else: the cheap
  // route is opt-in on the OpenAI path only.
  classify:   ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  // One dispatch per file under review, so this runs many times per review and
  // its input is deliberately small — see src/verify/code-review.ts.
  review:     ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  frontend:   ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  // Query chat (research / code questions / connected-service lookups).
  // It writes no code, but multi-tool questions still need a capable model —
  // same pair as frontend so chat behavior is unchanged.
  query:      ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  backend:    ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  db:         ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  security:   ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  connection: ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  fix:        ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  deploy:     ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  monitor:    ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
  // The terminal's agent, working in the user's own repository (phase 2, M2).
  // It writes the user's code, so it is never eligible for a cheap model.
  local_agent: ["claude-sonnet-5", "claude-sonnet-4-6"] as const,
} as const satisfies Record<string, readonly [string, string]>;

export type AgentTaskType = keyof typeof MODEL_TIERS;

export function tierModel(agentType: AgentTaskType, tier: 1 | 2): string {
  return MODEL_TIERS[agentType][tier - 1] as string;
}

// ── Wire types ────────────────────────────────────────────────────────────────

export type ChatRole = "system" | "user" | "assistant";

// A tool round-trip needs richer message content than plain text: the
// assistant turn that requested a tool must be replayed back with its
// tool_use block(s) intact, and the following turn carries the tool's result.
// Anthropic's Messages API accepts a bare string as shorthand for a single
// text block — MessageContentBlock covers the two additional shapes needed
// for tool-calling without pulling the full Anthropic SDK type in here.
export interface TextContentBlock { type: "text"; text: string }
export interface ToolUseContentBlock { type: "tool_use"; id: string; name: string; input: unknown }
export interface ToolResultContentBlock { type: "tool_result"; tool_use_id: string; content: string }
/**
 * An image the MODEL is meant to look at (F2) — a screenshot of the app it is
 * building, not a reference the user supplied.
 *
 * Declared in Anthropic's own shape because that is the gateway this type was
 * written for; `toOpenAiMessages` translates it to `image_url` with a data URI
 * for the OpenAI-compatible path.
 *
 * NOT every model accepts one. Measured 2026-10-18 against the live gateway:
 * `minimax.minimax-m2.5` answers HTTP 400 `"Model does not support image
 * modality"` to a request carrying an image part, and answers 200 to the
 * identical request without it. So a caller must ask `visionSupported()` first
 * — a block sent to a text-only model fails the whole request, which would
 * turn a screenshot into a failed build.
 */
export interface ImageContentBlock {
  type: "image";
  source: { type: "base64"; media_type: string; data: string };
}
/**
 * The model's own chain of thought from a previous round, kept OPAQUE.
 *
 * Only the Responses API produces these, and only it consumes them. On that
 * API the reasoning for a turn is a first-class output item that must be sent
 * back with the next request or the model starts the follow-up round without
 * the thinking that led to the tool call it just made — which, in a loop whose
 * every round is a tool round-trip, is most of what reasoning buys. The API
 * itself decides which items are still eligible and reports the ones it drops
 * (`input_transformations`), so trimming is its job, not ours.
 *
 * `item` is the provider's object verbatim and is never inspected here. With
 * `store: false` — this product's setting, so Azure retains nothing — its only
 * readable part is `encrypted_content`, which means any attempt to understand
 * or rebuild it silently discards the thinking while appearing to forward it.
 *
 * Every other gateway must SKIP this block rather than guess at it:
 * `toOpenAiMessages` does, explicitly, because a Chat Completions endpoint has
 * nowhere to put it and sending it raw would be a 400 on every round.
 */
export interface ReasoningItemContentBlock { type: "reasoning_item"; item: unknown }
export type MessageContentBlock =
  | TextContentBlock
  | ToolUseContentBlock
  | ToolResultContentBlock
  | ImageContentBlock
  | ReasoningItemContentBlock;

export interface ChatMessage {
  role: ChatRole;
  content: string | MessageContentBlock[];
}

// Anthropic tool-definition shape — kept minimal since only
// load_skill/read_project_file exist today.
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

export interface GatewayRequest {
  model: string;
  /** The model the OpenAI-compatible path must actually send, when routing
   *  chose one other than LLM_MODEL_NAME. `model` above is the Anthropic tier
   *  name, which that path does not use. */
  modelOverride?: string | undefined;
  messages: ChatMessage[];
  temperature?: number | undefined;
  maxTokens?: number | undefined;
  thinkingBudget?: number | undefined;
  tools?: ToolDefinition[] | undefined;
  /** Which build this dispatch belongs to, for `dispatch-record.ts`.
   *
   *  Telemetry only — nothing about the request body reads it. It is here
   *  rather than threaded through the chunk contract because `modalStream`
   *  deliberately hides which transport ran from its callers, and the facts
   *  still have to reach `build_outcome`. Optional, so a caller that does not
   *  have a session simply records nothing. */
  sessionId?: string | undefined;
}

// Parsed chunk yielded to callers — same shape as before, stream-handler unchanged.
export type StreamChunkType =
  | "content"
  | "reasoning"
  /** The provider's own reasoning OBJECT, for replay on the next request —
   *  distinct from "reasoning", which is readable text for the user's thinking
   *  panel. One round can produce both: the same item's summary is shown and
   *  the item itself is kept. See ReasoningItemContentBlock. */
  | "reasoning_item"
  | "tool_call"
  | "mcp_tool_call"
  | "usage"
  | "done";

export interface StreamChunk {
  type: StreamChunkType;
  content?: string | undefined;
  reasoning?: string | undefined;
  /** Opaque — forwarded to the next request, never read. */
  reasoningItem?: unknown;
  toolCall?: { id: string; name: string; arguments: string } | undefined;
  // Unlike toolCall (a local tool we must execute and answer), an MCP tool call
  // is already fully resolved server-side by the time it reaches us — mcp_tool_use
  // and mcp_tool_result are atomic within one response (confirmed against
  // Anthropic's docs: no interception point exists). This carries both the
  // request and its already-computed result for observability/logging only.
  mcpToolCall?: { id: string; name: string; serverName: string; input: unknown; result: string; isError: boolean } | undefined;
  usage?:
    | {
        /** TOTAL prompt tokens the provider billed for, cache included. The two
         *  providers disagree about this and the difference is money:
         *  OpenAI-compatible `prompt_tokens` already includes cached tokens,
         *  while Anthropic's `input_tokens` EXCLUDES both cache reads and cache
         *  writes and reports them separately. Each gateway normalises to this
         *  total so computeUsage can treat the two fields below as subsets. */
        promptTokens: number;
        completionTokens: number;
        /** Part of promptTokens the provider served from its own cache, billed
         *  at roughly a tenth. */
        cachedPromptTokens?: number;
        /** Whether the provider reported a cached-token figure AT ALL on this
         *  call. Without it, a zero cannot be told apart from a provider that
         *  does not report caching — opposite findings. */
        cachedPromptTokensReported?: boolean;
        /** Part of promptTokens written INTO the cache on this call, which
         *  Anthropic bills at 1.25x the normal input rate. Zero on providers
         *  that do not charge separately for a cache write. */
        cacheWriteTokens?: number;
      }
    | undefined;
  stopReason?: string | undefined;
}

// ── Error types ───────────────────────────────────────────────────────────────

export type GatewayErrorCode =
  | "RATE_LIMIT"
  | "MODEL_DOWN"
  | "INVALID_KEY"
  | "CONTEXT_LENGTH"
  | "NETWORK"
  | "PAYMENT_REQUIRED"
  | "UNKNOWN";

export class GatewayError extends Error {
  constructor(
    public readonly code: GatewayErrorCode,
    message: string,
    public readonly retryAfterMs?: number | undefined,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Whether a model supports extended thinking (budget_tokens). */
function supportsThinking(model: string): boolean {
  // Haiku does not support thinking; Sonnet and Opus do.
  return !model.includes("haiku");
}

/**
 * Marker that begins the variable skills block appended by prompt-builder
 * (`\n\n---\n## Skill: <name>\n<content>`). Splitting here separates the stable
 * base prompt from the per-build skills so each can get its own cache
 * breakpoint — without it, one breakpoint spans base+skills and any change to
 * the skill set misses the base too.
 */
const SKILLS_BLOCK_MARKER = "\n\n---\n## Skill: ";

/**
 * Split an assembled system prompt into [stable base] and [variable skills].
 * Returns a single segment when no skills block is present, so callers can map
 * segments to cache points uniformly.
 */
export function splitSystemPrompt(systemPrompt: string): string[] {
  const idx = systemPrompt.indexOf(SKILLS_BLOCK_MARKER);
  if (idx <= 0) return [systemPrompt];
  return [systemPrompt.slice(0, idx), systemPrompt.slice(idx)];
}

/** Convert our internal ChatMessage[] to Anthropic's messages + system param. */
/** Message content with any opaque reasoning item removed. A string is
 *  returned unchanged; so is a block array that holds none, so the common case
 *  allocates nothing. */
function stripReasoningItems(content: ChatMessage["content"]): ChatMessage["content"] {
  if (typeof content === "string") return content;
  return content.some((b) => b.type === "reasoning_item")
    ? content.filter((b) => b.type !== "reasoning_item")
    : content;
}

function splitMessages(messages: ChatMessage[]): {
  systemBlocks: Anthropic.TextBlockParam[] | undefined;
  anthropicMessages: Anthropic.MessageParam[];
} {
  const systemMsg = messages.find((m) => m.role === "system");
  const rest = messages.filter((m) => m.role !== "system");
  // The system message is always assembled as plain text (prompt-builder.ts
  // never produces tool_use/tool_result blocks for it) — narrow defensively
  // rather than assume, since ChatMessage.content is now a union.
  const systemText = typeof systemMsg?.content === "string" ? systemMsg.content : "";
  return {
    systemBlocks: systemMsg
      ? splitSystemPrompt(systemText).map((text) => ({
          type: "text" as const,
          text,
          cache_control: { type: "ephemeral" as const },
        }))
      : undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    anthropicMessages: rest.map((m) => ({
      role: m.role as "user" | "assistant",
      // reasoning_item blocks are stripped HERE as well as in
      // toOpenAiMessages, and the second guard is the point: content goes to
      // the SDK untyped (`as any`), so a block this API does not know is a 400
      // on the whole request rather than a field it ignores. Nothing can
      // produce one on this path today — only the Responses transport does,
      // the provider is fixed for a dispatch, and the repair loops build
      // fresh messages — so this is unreachable now and cheap, which is the
      // trade bite 23 names: guard every caller, not the obvious one.
      content: stripReasoningItems(m.content) as any,
    })),
  };
}

/** Map Anthropic SDK errors to our GatewayError codes. */
function mapAnthropicError(err: unknown): GatewayError {
  if (err instanceof Anthropic.APIError) {
    const status = err.status;
    const msg = err.message ?? String(err);
    if (status === 401 || status === 403) return new GatewayError("INVALID_KEY", "Invalid Anthropic API key");
    if (status === 429) {
      const retryAfter = err.headers?.["retry-after"];
      const retryMs = retryAfter ? parseInt(String(retryAfter), 10) * 1000 : 60_000;
      return new GatewayError("RATE_LIMIT", "Rate limit exceeded", retryMs);
    }
    if (status === 529 || status === 503) return new GatewayError("MODEL_DOWN", `Model unavailable (${status})`);
    if (status === 402) return new GatewayError("PAYMENT_REQUIRED", "Anthropic credits exhausted");
    if (status === 400 && msg.includes("context_length")) return new GatewayError("CONTEXT_LENGTH", msg);
    return new GatewayError("UNKNOWN", `HTTP ${status}: ${msg.slice(0, 200)}`);
  }
  if (err instanceof Error) {
    if (err.name === "AbortError" || err.message.includes("timed out")) {
      return new GatewayError("NETWORK", err.message);
    }
    return new GatewayError("NETWORK", `Fetch failed: ${err.message}`);
  }
  return new GatewayError("UNKNOWN", String(err));
}

// ── ModelGateway ──────────────────────────────────────────────────────────────

export class ModelGateway {
  private readonly client: Anthropic;
  private readonly timeoutMs: number;

  /**
   * `apiKey` is `string | undefined` because that is what the value has always
   * been: `ANTHROPIC_API_KEY` is not set on this service (production runs
   * `LLM_PROVIDER_MODE=openai`, so Anthropic is never called), and until
   * 2026-12-17 `REQUIRED_VARS` cast it to `string` and hid that. Nothing here
   * refuses: this constructor runs on the FIRST dispatch of any kind, the
   * OpenAI-route ones included, so throwing would take every production build
   * down for want of a credential it does not use. The refusal belongs to the
   * Anthropic path, where `build.ts` already guards on the key before using it.
   */
  constructor(apiKey: string | undefined = config.ANTHROPIC_API_KEY, timeoutMs = 180_000) {
    this.client = new Anthropic({ apiKey, timeout: timeoutMs });
    this.timeoutMs = timeoutMs;
  }

  /** Yield parsed chunks from an Anthropic streaming completion. */
  async *stream(req: GatewayRequest, overrideTimeoutMs?: number): AsyncGenerator<StreamChunk> {
    const { systemBlocks, anthropicMessages } = splitMessages(req.messages);
    const model = req.model;
    const maxTokens = req.maxTokens ?? 16_000;
    const effectiveTimeout = overrideTimeoutMs ?? this.timeoutMs;

    logger.debug({ model }, "ModelGateway: Anthropic stream");

    // Recorded so a build on this path says what it was. An ABSENT transport
    // has to mean "not recorded", never "chat" — leaving the Anthropic path
    // silent would make a build here indistinguishable from one the gateway
    // never reached (bite 25, and the unknown-vs-none doctrine this whole
    // codebase is built on).
    recordDispatch(req.sessionId, {
      transport: "anthropic",
      model,
      // Anthropic's extended thinking is a token BUDGET, not an effort string,
      // so the field carries the shape it really has rather than a number
      // pretending to be one of OpenAI's four words.
      reasoningEffort: supportsThinking(model)
        ? `thinking:${req.thinkingBudget ?? 4_000}`
        : null,
      withTools: (req.tools?.length ?? 0) > 0,
    });

    // Extended thinking — enabled for models that support it.
    const thinkingParam: Anthropic.ThinkingConfigParam | undefined = supportsThinking(model)
      ? { type: "enabled", budget_tokens: req.thinkingBudget ?? 4_000 }
      : undefined;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let stream: AsyncIterable<Anthropic.RawMessageStreamEvent>;
    try {
      // Use a per-request client with the correct timeout so overrides work.
      const client = effectiveTimeout === this.timeoutMs
        ? this.client
        : new Anthropic({ apiKey: this.client.apiKey as string, timeout: effectiveTimeout });

      stream = await client.messages.create({
        model,
        max_tokens: maxTokens,
        messages: anthropicMessages,
        stream: true,
        ...(systemBlocks ? { system: systemBlocks } : {}),
        ...(thinkingParam ? { thinking: thinkingParam } : {}),
        ...(req.tools && req.tools.length > 0 ? { tools: req.tools } : {}),
      });
    } catch (err) {
      throw mapAnthropicError(err);
    }

    // Track per-content-block state for tool-call input accumulation.
    const toolInputBuffers = new Map<number, { id: string; name: string; args: string }>();
    let currentBlockIndex = -1;
    let currentBlockType: string = "";
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let cacheWriteTokens = 0;
    let outputTokens = 0;
    let stopReason: string | undefined;

    try {
      for await (const event of stream) {
        switch (event.type) {
          case "message_start":
            // input_tokens is FRESH only — Anthropic reports cache reads and
            // cache writes separately and excludes them from it. Summing here
            // makes promptTokens the real total; without this, cache reads
            // (most of an agentic build's input) were billed as free.
            inputTokens =
              (event.message.usage?.input_tokens ?? 0) +
              (event.message.usage?.cache_read_input_tokens ?? 0) +
              (event.message.usage?.cache_creation_input_tokens ?? 0);
            cachedInputTokens = event.message.usage?.cache_read_input_tokens ?? 0;
            cacheWriteTokens = event.message.usage?.cache_creation_input_tokens ?? 0;
            break;

          case "content_block_start":
            currentBlockIndex = event.index;
            currentBlockType = event.content_block.type;
            if (event.content_block.type === "tool_use") {
              toolInputBuffers.set(event.index, {
                id: event.content_block.id,
                name: event.content_block.name,
                args: "",
              });
            }
            break;

          case "content_block_delta": {
            const delta = event.delta;
            if (delta.type === "text_delta" && delta.text) {
              yield { type: "content", content: delta.text };
            } else if (delta.type === "thinking_delta" && delta.thinking) {
              yield { type: "reasoning", reasoning: delta.thinking };
            } else if (delta.type === "input_json_delta" && delta.partial_json) {
              const buf = toolInputBuffers.get(currentBlockIndex);
              if (buf) buf.args += delta.partial_json;
            }
            break;
          }

          case "content_block_stop":
            // Flush completed tool call when its block ends.
            if (currentBlockType === "tool_use") {
              const buf = toolInputBuffers.get(currentBlockIndex);
              if (buf) {
                yield {
                  type: "tool_call",
                  toolCall: { id: buf.id, name: buf.name, arguments: buf.args },
                };
                toolInputBuffers.delete(currentBlockIndex);
              }
            }
            break;

          case "message_delta":
            outputTokens = event.usage?.output_tokens ?? outputTokens;
            stopReason = event.delta.stop_reason ?? stopReason;
            break;

          case "message_stop":
            break;
        }
      }
    } catch (err) {
      throw mapAnthropicError(err);
    }

    yield {
      type: "usage",
      usage: {
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        cachedPromptTokens: cachedInputTokens,
        cacheWriteTokens,
      },
    };
    yield { type: "done", stopReason };
  }

}

