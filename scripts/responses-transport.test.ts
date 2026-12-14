/**
 * Cases for the Responses API transport (`/v1/responses`). Run by `npm test`,
 * costs nothing, needs no credentials and never opens a socket.
 *
 * WHY this transport exists, in one line: every tool-carrying dispatch this
 * product has made ran with reasoning OFF, because `gpt-6-sol` refuses
 * function tools on `/chat/completions` while any effort is in force and the
 * gateway has been honouring that refusal since 2026-12-06. The provider's own
 * message names `/v1/responses` as the remedy.
 *
 * WHY the parsing is a fed state machine rather than a function over a whole
 * body: a stream is where this protocol differs most from the one beside it,
 * and the paths that matter cannot be reached with a live endpoint cheaply —
 * an error arriving under HTTP 200, a dropped reasoning item, a `done` event
 * that restates arguments already streamed. Each is one `push` call here.
 */

import { readFileSync } from "node:fs";
import {
  ResponsesStreamReader,
  toResponsesInput,
  toResponsesTools,
} from "../src/agents/responses-transport.js";
import {
  looksLikeNoResponsesApi,
  rejectsInclude,
  rejectsReasoningSummary,
  responsesReasoningEffort,
} from "../src/agents/responses-gateway.js";
import { transportFor } from "../src/agents/modal-gateway.js";
import { GatewayError, type ChatMessage, type StreamChunk } from "../src/agents/model-gateway.js";

let checks = 0;
let failures = 0;
function ok(name: string, condition: boolean): void {
  checks++;
  if (condition) console.log(`✔ ${name}`);
  else { failures++; console.error(`✘ ${name}`); }
}

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

/**
 * Comments stripped LINE BY LINE, for bite 27's reason: the usual
 * `/\/\*[\s\S]*?\*\//g` pairs a `/*` inside one string literal with a `*​/`
 * thousands of lines later and eats everything between, which turned six
 * source assertions green on code that had vanished.
 */
function stripComments(code: string): string {
  return code
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

// ── 1. The tool shape, which is the difference that fails loudest ──────────
{
  const [tool] = toResponsesTools([
    { name: "write_files", description: "write", input_schema: { type: "object", properties: { a: {} } } },
  ]) as Array<Record<string, unknown>>;

  // FLAT. Chat Completions nests name/description/parameters under `function`;
  // the Responses API rejects that shape outright, and the nested one is what
  // anyone copying the other gateway would write.
  ok("a tool definition is flat, not nested under `function`", tool!["function"] === undefined);
  ok("the name is top level", tool!["name"] === "write_files");
  ok("the description is top level", tool!["description"] === "write");
  ok("and the JSON schema arrives as `parameters`", (tool!["parameters"] as Record<string, unknown>)["type"] === "object");
}

// ── 2. A tool round-trip, in the shape this API answers in ────────────────
{
  const messages: ChatMessage[] = [
    { role: "system", content: "you build apps" },
    { role: "user", content: "make a habit tracker" },
    {
      role: "assistant",
      content: [
        { type: "reasoning_item", item: { id: "rs_1", type: "reasoning", encrypted_content: "xx" } },
        { type: "text", text: "I will read the file first." },
        { type: "tool_use", id: "call_7", name: "read_file", input: { path: "src/App.tsx" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_7", content: "export default App" },
        { type: "text", text: "carry on" },
      ],
    },
  ];

  const input = toResponsesInput(messages) as Array<Record<string, unknown>>;

  ok("a plain string message keeps its role", input[0]!["role"] === "system" && input[0]!["content"] === "you build apps");

  const call = input.find((i) => i["type"] === "function_call");
  ok("a tool_use block becomes a function_call item", call !== undefined);
  // `call_id`, not `id`. The answer item references the CALL, so an item id in
  // that field produces a call nothing can answer — and the request still
  // succeeds, which is what makes it expensive to find.
  ok("keyed by call_id, which is what the answer references", call?.["call_id"] === "call_7");
  ok("with the arguments serialised", call?.["arguments"] === JSON.stringify({ path: "src/App.tsx" }));

  const output = input.find((i) => i["type"] === "function_call_output");
  ok("a tool_result becomes a function_call_output item", output !== undefined);
  ok("and references the same call_id", output?.["call_id"] === "call_7");
  // There is no role:"tool" message on this API. Emitting one is accepted and
  // then ignored, so the model answers having never seen the tool's result.
  ok("there is no role:\"tool\" message on this API", !input.some((i) => i["role"] === "tool"));

  // ORDER. The API drops a reasoning item whose surrounding items no longer
  // match the turn that produced it, and reports it as `prefix_mismatch` — so
  // the item has to stay ahead of the call it was thinking about. Regrouping
  // by kind, the obvious tidy-up, is exactly that mismatch and fails silently:
  // the request succeeds and the thinking is simply gone.
  const reasoningAt = input.findIndex((i) => i["type"] === "reasoning");
  const textAt = input.findIndex((i) => i["role"] === "assistant");
  const callAt = input.findIndex((i) => i["type"] === "function_call");
  ok("the reasoning item comes before the assistant text", reasoningAt >= 0 && reasoningAt < textAt);
  ok("and before the call it was thinking about", reasoningAt < callAt);
  ok("the assistant's prose still precedes its call", textAt < callAt);

  // Verbatim. With store:false the item's only readable part is
  // encrypted_content, so anything that re-serialises it selectively discards
  // the thinking while appearing to forward it.
  ok(
    "the reasoning item is echoed back byte for byte",
    (input[reasoningAt] as Record<string, unknown>)["encrypted_content"] === "xx",
  );
}

// ── 3. A screenshot, in this API's part names ──────────────────────────────
{
  const input = toResponsesInput([
    {
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
        { type: "text", text: "what is wrong here" },
      ],
    },
  ]) as Array<Record<string, unknown>>;

  const parts = input[0]!["content"] as Array<Record<string, unknown>>;
  // `input_image`/`input_text`, not Chat Completions' `image_url`/`text`. A
  // screenshot the model never received looks exactly like a model that could
  // see nothing wrong with the page.
  ok("an image is an input_image part", parts[0]!["type"] === "input_image");
  ok("carrying a data URI", String(parts[0]!["image_url"]).startsWith("data:image/png;base64,"));
  ok("and the question travels with it as input_text", parts[1]!["type"] === "input_text");
}

// ── 4. Reading the stream ─────────────────────────────────────────────────
function drain(events: unknown[]): { chunks: StreamChunk[]; reader: ResponsesStreamReader } {
  const reader = new ResponsesStreamReader();
  const chunks: StreamChunk[] = [];
  for (const e of events) chunks.push(...reader.push(e));
  chunks.push(...reader.finish());
  return { chunks, reader };
}

{
  const { chunks } = drain([
    { type: "response.created", response: { status: "in_progress" } },
    { type: "response.output_item.added", item: { id: "rs_1", type: "reasoning" } },
    { type: "response.reasoning_summary_text.delta", item_id: "rs_1", delta: "I should read " },
    { type: "response.reasoning_summary_text.delta", item_id: "rs_1", delta: "the file." },
    {
      type: "response.output_item.done",
      item: { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "I should read the file." }] },
    },
    { type: "response.output_text.delta", delta: "Reading it now." },
    { type: "response.output_item.added", item: { id: "fc_1", type: "function_call", call_id: "call_9", name: "read_file" } },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"path":' },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '"a.ts"}' },
    { type: "response.function_call_arguments.done", item_id: "fc_1", arguments: '{"path":"a.ts"}' },
    // The complete item arrives again at the end of a real stream, arguments
    // included. Without this event the branch that has to REPLACE rather than
    // append was never exercised, and a canary that doubled every argument
    // stayed green — found 2026-12-12.
    {
      type: "response.output_item.done",
      item: { id: "fc_1", type: "function_call", call_id: "call_9", name: "read_file", arguments: '{"path":"a.ts"}' },
    },
    {
      type: "response.completed",
      response: {
        status: "completed",
        usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 900 } },
      },
    },
  ]);

  const reasoning = chunks.filter((c) => c.type === "reasoning").map((c) => c.reasoning).join("");
  ok("reasoning streams as it arrives", reasoning === "I should read the file.");
  // Once, not twice. The summary arrives again, complete, on output_item.done,
  // and a reader that emits both shows the user its thinking duplicated.
  ok("and the complete item does not repeat what was already streamed", reasoning.indexOf("I should read") === reasoning.lastIndexOf("I should read"));

  ok("the item itself is kept for the next request", chunks.filter((c) => c.type === "reasoning_item").length === 1);
  ok("as the provider's own object", (chunks.find((c) => c.type === "reasoning_item")!.reasoningItem as Record<string, unknown>)["id"] === "rs_1");

  ok("content streams", chunks.some((c) => c.type === "content" && c.content === "Reading it now."));

  const call = chunks.find((c) => c.type === "tool_call");
  ok("a tool call is emitted", call !== undefined);
  ok("under its call_id", call?.toolCall?.id === "call_9");
  ok("with the name", call?.toolCall?.name === "read_file");
  // Deltas accumulated, and the `done` event's complete string not appended on
  // top of them — doubling arguments still parses as JSON often enough to read
  // like a model asking for something odd.
  ok("and arguments assembled exactly once", call?.toolCall?.arguments === '{"path":"a.ts"}');

  // Tool calls come from finish() alone. Two emit sites is how one call gets
  // executed twice, and the Chat Completions path batches them for the same
  // reason.
  ok("tool calls arrive after the content, at stream end", chunks.findIndex((c) => c.type === "tool_call") > chunks.findIndex((c) => c.type === "content"));

  const usage = chunks.find((c) => c.type === "usage")!.usage!;
  ok("usage is read", usage.promptTokens === 1000 && usage.completionTokens === 50);
  ok("including the cached figure", usage.cachedPromptTokens === 900);
  ok("and reported as reported", usage.cachedPromptTokensReported === true);

  // A real tool call outranks the reported status, exactly as on the other
  // transport: believing "completed" over tools the model just asked for drops
  // the work it asked for, and the dispatcher's loop tests this one word.
  ok("the stop reason is tool_use when a tool was called", chunks.at(-1)!.stopReason === "tool_use");
}

// ── 5. The absences say which absence they are ─────────────────────────────
{
  // A provider that omits the details object has not answered the caching
  // question; one reporting zero has. Opposite findings, and the existing
  // usage contract depends on telling them apart (bite 28 is this exact
  // mistake made on `promptCache`).
  const { chunks } = drain([
    { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 2 } } },
  ]);
  const usage = chunks.find((c) => c.type === "usage")!.usage!;
  ok("a missing cache figure is reported as unknown, not as zero cached", usage.cachedPromptTokensReported === false);
  ok("and the token counts still read", usage.promptTokens === 10);

  // Both spellings. The endpoint documents input_tokens/output_tokens; a
  // gateway in front of it may answer with the Chat Completions names, and
  // reading only one spelling prices the whole build off zero.
  const alt = drain([
    {
      type: "response.completed",
      response: { usage: { prompt_tokens: 7, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0 } } },
    },
  ]).chunks.find((c) => c.type === "usage")!.usage!;
  ok("the Chat Completions spelling of usage is read too", alt.promptTokens === 7 && alt.completionTokens === 3);
  ok("and a reported zero is kept as reported", alt.cachedPromptTokens === 0 && alt.cachedPromptTokensReported === true);

  // A stream that parsed to nothing and a model that said nothing call for
  // opposite fixes, so the two are distinguishable.
  const empty = new ResponsesStreamReader();
  ok("a body that parsed to no events says so", empty.sawEvent === false);
  empty.push({ type: "response.created", response: {} });
  ok("and one event is enough to say otherwise", empty.sawEvent === true);
}

// ── 6. An error inside a 200 is an error ───────────────────────────────────
{
  // These arrive with HTTP 200, so not one of mapModalError's status branches
  // ever sees them. A transport that only reads the status reports this as a
  // model that said nothing.
  const reader = new ResponsesStreamReader();
  let thrown: unknown;
  try {
    reader.push({ type: "error", error: { type: "too_many_requests", code: "rate_limit", message: "slow down" } });
  } catch (err) {
    thrown = err;
  }
  ok("an in-stream error throws", thrown instanceof GatewayError);
  // RATE_LIMIT is waited out and retried (bite 14); UNKNOWN is not. Reading a
  // throttle as UNKNOWN kills a build over something that clears by itself.
  ok("a throttle is mapped to RATE_LIMIT so it is waited out", (thrown as GatewayError).code === "RATE_LIMIT");
  ok("and carries a wait", typeof (thrown as GatewayError).retryAfterMs === "number");
  ok("the provider's own words are kept", /slow down/.test((thrown as GatewayError).message));
  ok("and the message says it came under a 200", /HTTP 200/.test((thrown as GatewayError).message));

  const codes: Array<[string, string]> = [
    ["server_error", "MODEL_DOWN"],
    ["forbidden", "INVALID_KEY"],
    ["user_error", "UNKNOWN"],
  ];
  for (const [providerType, expected] of codes) {
    let e: unknown;
    try {
      new ResponsesStreamReader().push({ type: "error", error: { type: providerType, message: "x" } });
    } catch (err) {
      e = err;
    }
    ok(`an in-stream ${providerType} maps to ${expected}`, (e as GatewayError).code === expected);
  }

  let failed: unknown;
  try {
    new ResponsesStreamReader().push({ type: "response.failed", response: { error: { type: "server_error", message: "boom" } } });
  } catch (err) {
    failed = err;
  }
  ok("response.failed throws too, with its reason", /boom/.test((failed as GatewayError).message));
}

// ── 7. A truncated answer still says it was truncated ─────────────────────
{
  // stream-handler.ts tests this one word to notice a cut-off reply. Passing
  // the provider's own vocabulary through means that check never fires and a
  // truncated answer reads as a clean finish.
  const byReason = drain([
    { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
  ]).chunks.at(-1)!;
  ok("running out of output tokens is reported as max_tokens", byReason.stopReason === "max_tokens");

  const byStatus = drain([{ type: "response.completed", response: { status: "incomplete" } }]).chunks.at(-1)!;
  ok("and an incomplete status alone is enough", byStatus.stopReason === "max_tokens");

  const clean = drain([{ type: "response.completed", response: { status: "completed" } }]).chunks.at(-1)!;
  ok("a plain finish is end_turn", clean.stopReason === "end_turn");
}

// ── 8. Whether the round-trip worked is REPORTED, not assumed ─────────────
{
  // `input_transformations` is the only thing that says whether the model
  // actually got its own prior thinking back. An unread field is a field the
  // product does not have (bite 25), and a dropped chain of thought is
  // otherwise indistinguishable from a model that chose not to think.
  const { reader } = drain([
    {
      type: "response.completed",
      response: {
        status: "completed",
        input_transformations: [
          { id: "rs_1", action: "drop", reason: "prefix_mismatch", type: "reasoning" },
          { id: "rs_2", action: "keep", reason: "", type: "reasoning" },
        ],
      },
    },
  ]);
  ok("the transformations are kept", reader.inputTransformations.length === 2);
  ok("and the dropped ones are separable from the kept ones", reader.droppedReasoning.length === 1);
  ok("with the reason the provider gave", reader.droppedReasoning[0]!.reason === "prefix_mismatch");

  const gateway = stripComments(src("src/agents/responses-gateway.ts"));
  ok("and a drop is logged rather than left in the object", /droppedReasoning/.test(gateway) && /logger\.warn/.test(gateway));
  ok("the log names the reasons", /reasons:/.test(gateway));
}

// ── 9. The request body: the two decisions that are not the default ───────
{
  const gateway = stripComments(src("src/agents/responses-gateway.ts"));

  // Azure's default is store:true, which retains the user's prompt and the code
  // generated for them for at least 30 days. That is the wrong default for this
  // product, so it is overridden explicitly instead of inherited.
  ok("store is set to false explicitly", /store: false/.test(gateway));
  // With store:false the reasoning item is only returned encrypted, and only
  // when asked for. Without this the round-trip posts items back with nothing
  // in them — present on the wire, empty of thinking.
  // Matched as the request FIELD, not as the bare string: the logger.warn that
  // explains the correction names `include[reasoning.encrypted_content]` too,
  // so a looser search stayed green with the field deleted — bite 27's family,
  // a message standing in for the code.
  ok(
    "the encrypted reasoning content is requested",
    /include: \["reasoning\.encrypted_content"\]/.test(gateway),
  );
  // `summary` is what makes the thinking readable. Without it the model still
  // reasons and still bills for it, and the user's panel stays empty.
  ok("a readable summary is asked for", /summary: "auto"/.test(gateway));
  ok("the endpoint is /v1/responses", /\/v1\/responses/.test(gateway));
  // min 16 per the API; a smaller cap is rejected outright.
  ok("max_output_tokens respects the documented floor", /Math\.max\(16, maxOutputTokens\)/.test(gateway));

  // The pacer is consulted BEFORE the request on this transport too — a 429
  // only arrives once the window is already spent (bite 17).
  ok("the token budget is reserved before the request", gateway.indexOf("sharedTokenBudget.reserve") < gateway.indexOf("await fetch("));
  // And reached on nothing but the budget being configured. The order
  // assertion above cannot see a pacer left in the right place and switched
  // off by a narrowed condition, which a canary did silently.
  ok("whenever a budget is configured at all", /if \(sharedTokenBudget\.enabled\) \{/.test(gateway));

  // One budget, not two. The limit is per DEPLOYMENT and both transports hit
  // the same deployment, so two windows counting half the traffic each would
  // pace neither — bite 31 with tool counts instead of tokens.
  const shared = stripComments(src("src/agents/gateway-shared.ts"));
  ok("and it is the same budget the other transport uses", /export const sharedTokenBudget/.test(shared));
  ok("which the chat transport reads from there too", /sharedTokenBudget/.test(stripComments(src("src/agents/modal-gateway.ts"))));
  ok("so neither gateway constructs its own", !/new TokenBudget\(/.test(stripComments(src("src/agents/responses-gateway.ts"))));
}

// ── 10. "none" is not asked for on the transport that exists to avoid it ──
{
  // A configured "none" is the only value `gpt-6-sol` accepts WITH tools on the
  // OTHER transport, so a deployment can legitimately carry it. Carrying it
  // here would ask this transport to do the one thing it exists to avoid, so it
  // is read as "the default effort" instead.
  //
  // Driven behaviourally since 2026-12-14. This matched the two source literals
  // `MODAL_REASONING_EFFORT === "none"` and `"medium"` until the mapping moved
  // into `responsesReasoningEffort`, which takes the configured value as a
  // parameter so this branch can be reached at all — and the case went red on a
  // change that kept the property exactly. (Production is `medium` now, which
  // means a source-reading case here could never have exercised the branch.)
  ok(
    "a configured \"none\" does not turn reasoning off here",
    responsesReasoningEffort("none") === "medium",
  );
  ok("while \"off\" is still honoured", responsesReasoningEffort("off") === null);
  ok("and any real effort is passed through as itself", responsesReasoningEffort("high") === "high");
}

// ── 11. The fallback, and the one thing that makes it safe ────────────────
{
  ok("a 404 means this endpoint has no Responses API", looksLikeNoResponsesApi(404, ""));
  ok(
    "so does a 400 naming the route as unknown",
    looksLikeNoResponsesApi(400, "Unknown endpoint: /v1/responses"),
  );
  // The corrections must NOT be read as "no Responses API": falling back on
  // them would abandon reasoning over a field we can simply drop.
  ok(
    "a 400 about include is not read as a missing API",
    !looksLikeNoResponsesApi(400, "Unsupported parameter: 'include'") && rejectsInclude("Unsupported parameter: 'include'"),
  );
  ok(
    "nor is a refused reasoning summary",
    !looksLikeNoResponsesApi(400, "Your organization must be verified to stream reasoning summary") &&
      rejectsReasoningSummary("Your organization must be verified to stream reasoning summary"),
  );
  ok("a 500 is a failure, not a missing API", !looksLikeNoResponsesApi(500, "internal error"));

  // THE invariant. A generator that has already emitted chunks cannot be
  // replaced by another one without the user seeing the answer twice, so the
  // fallback is legal only before the first chunk — checked, not assumed.
  const modal = stripComments(src("src/agents/modal-gateway.ts"));
  ok("the fallback is refused once anything has been emitted", /if \(emitted \|\| !\(err instanceof ResponsesUnsupported\)\) throw err;/.test(modal));
  ok("and the refusal is remembered per model for the process", /NO_RESPONSES_API\.add\(model\)/.test(modal));
  ok("so it costs one wasted request, not one per dispatch", /NO_RESPONSES_API\.has\(modelName\)/.test(modal));

  // The switch, which is the rollback: one environment variable, no deploy.
  ok("chat forces the old transport", transportFor("gpt-6-sol", "chat") === "chat");
  ok("responses forces the new one", transportFor("gpt-6-sol", "responses") === "responses");
  ok("and auto prefers the new one", transportFor("gpt-6-sol", "auto") === "responses");
  ok("an unknown mode is treated as auto", transportFor("gpt-6-sol", "nonsense") === "responses");

  const config = stripComments(src("src/server/config.ts"));
  // Asserted as ONE line, not as two independent regexes. `LLM_PROVIDER_MODE`
  // in the same file already ends `.default("auto")`, so a bare search for
  // that matched the wrong variable and the default could be flipped with the
  // case still green — found by the canary, which is bite 27 word for word:
  // when a source assertion will not go red, suspect the assertion.
  ok(
    "the mode is configurable and defaults to auto",
    /LLM_TRANSPORT: z\.enum\(\["auto", "chat", "responses"\]\)\.default\("auto"\)/.test(config),
  );
}

// ── 12. The round-trip reaches the next request, and survives compaction ──
{
  const handler = stripComments(src("src/agents/stream-handler.ts"));
  ok("the stream handler collects reasoning items", /case "reasoning_item":/.test(handler));
  ok("and returns them with the round", /reasoningItems,/.test(handler));
  // NOT through the reasoning router: that splits readable thinking out of
  // content for the user's panel, and an encrypted blob has nothing to show.
  ok(
    "an opaque item is not routed into the user's thinking panel",
    handler.indexOf('case "reasoning_item":') > handler.indexOf('chunk.type === "content" || chunk.type === "reasoning"'),
  );

  const dispatcher = stripComments(src("src/agents/dispatcher.ts"));
  ok("the dispatcher replays them on the assistant turn", /assistantBlocks\.push\(\{ type: "reasoning_item", item \}\)/.test(dispatcher));
  // Order again, from the other end: ahead of the text and the tool_use, or
  // the API drops the item as a prefix mismatch and says nothing to the user.
  ok(
    "ahead of the text and the tool calls",
    dispatcher.indexOf('type: "reasoning_item"') < dispatcher.indexOf('assistantBlocks.push({ type: "text"'),
  );

  // The chat transport must SKIP it, explicitly. Forwarding the object raw is
  // a 400 on every round, and falling off the end of an if-chain leaves the
  // next reader to work out whether the omission was meant.
  const modal = stripComments(src("src/agents/modal-gateway.ts"));
  ok("the chat transport skips the block by name", /if \(b\.type === "reasoning_item"\) continue;/.test(modal));

  // Durability. Bite 35 argues a text block is out of the compactor's reach BY
  // CONSTRUCTION; this is a FIFTH block type, so that argument is re-made
  // here rather than inherited — and for this one it is stronger. A reasoning
  // item lives on an ASSISTANT turn, and compactMessage returns the message
  // untouched unless the role is "user", so it is never even inspected.
  const compactor = stripComments(src("src/agents/context-compactor.ts"));
  ok(
    "the compactor rewrites user turns only, so an assistant turn is never touched",
    /message\.role !== "user"/.test(compactor) && /\) return message;/.test(compactor),
  );
  ok("and it still names no block type beyond the three it handles", !/reasoning_item/.test(compactor));

  // The type is opaque on purpose. A parsed or rebuilt item throws the
  // thinking away while appearing to forward it.
  // The Anthropic path too, and that guard is the one worth having: content
  // reaches that SDK untyped (`as any`), so a block it does not know is a 400
  // on the whole request, not a field it ignores. Unreachable today — only the
  // Responses transport makes these items and the provider is fixed for a
  // dispatch — which is exactly when bite 23's rule applies: guard every
  // caller, not the obvious one.
  const types = stripComments(src("src/agents/model-gateway.ts"));
  ok("the Anthropic path strips the block before handing content to its SDK", /content: stripReasoningItems\(m\.content\) as any/.test(types));
  ok("and a string or a block array without one is returned unchanged", /if \(typeof content === "string"\) return content;/.test(types));
  ok("the block carries the provider's object unexamined", /type: "reasoning_item"; item: unknown/.test(types));
  ok("and the union includes it", /ReasoningItemContentBlock/.test(types));
}

console.log(`\n${checks} responses-transport checks, ${failures} failed`);
if (failures > 0) process.exit(1);
