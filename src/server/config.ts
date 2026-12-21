import { surface } from "../lib/surface.js";
import { z } from "zod";

const NODE_ENV = (process.env["NODE_ENV"] ?? "development") as
  | "development"
  | "production"
  | "test";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  DATABASE_URL: z.string().url().optional(),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_KEY: z.string().min(1).optional(),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  E2B_API_KEY: z.string().min(1).optional(),
  // Internal platform-level MCP tools — loaded automatically, not user-configured
  FIRECRAWL_API_KEY: z.string().min(1).optional(),
  EXA_API_KEY: z.string().min(1).optional(),
  // Whether the configured model accepts image input (F2). Unset means "not
  // known to", and a screenshot is never sent — measured 2026-10-18, the live
  // model answers HTTP 400 "Model does not support image modality" to a request
  // carrying one, so an optimistic default would fail builds rather than
  // degrade. Set it to true only for a model that has been shown to accept one.
  LLM_SUPPORTS_IMAGES: z
    .union([z.literal("true"), z.literal("false")])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),
  // Supabase project whose URL + anon key get injected into every preview
  // sandbox so generated Supabase-direct apps can initialise their client and
  // render. The anon key is public (RLS-protected) — safe to embed in previews.
  PREVIEW_SUPABASE_URL: z.string().url().optional(),
  PREVIEW_SUPABASE_ANON_KEY: z.string().min(1).optional(),
  // PREVIEW_SUPABASE_SERVICE_KEY used to live here: a service-role key for the
  // SHARED preview project, injected into every sandbox's backend env.
  //
  // G1, decided 2026-10-17. It is gone, and deliberately not replaced by a
  // disabled flag. The shared preview project is one database behind every
  // user's preview, and a service-role key bypasses RLS completely — so the
  // code it was handed to, which is model-written and steered by whatever a
  // stranger typed into the prompt box, could read and write every other
  // user's preview rows. The key was never set on production, so nothing is
  // being taken away; what is being removed is the one-line path from
  // `railway variables set` to a cross-tenant hole, with nobody reviewing it.
  //
  // A user's OWN connected Supabase is a different question and keeps its
  // service key (see writePreviewEnv): their project, their data, connected
  // deliberately, and the generated schema is applied to it so the app has
  // tables to talk to. HISTORY.md holds the rest of that decision, including
  // the part that is NOT fixed: a backend holding only the anon key has no
  // user identity, so `auth.uid()` is null and every owner-scoped RLS policy
  // denies it. The real answer is forwarding the caller's JWT per request.
  // Shared preview MongoDB connection string — injected into the backend env
  // (MONGODB_URI) so generated MongoDB apps can connect & persist in the preview.
  PREVIEW_MONGODB_URI: z.string().min(1).optional(),
  // Socket.IO's Redis adapter exists for ONE reason: letting several instances
  // of this server share a broadcast. It costs one Redis PUBLISH per emit, and
  // this app streams model output over the socket — so a single build is
  // thousands of publishes. On a managed Redis billed per command (Upstash's
  // free tier is 500k/month) that is the whole allowance in days, bought for
  // nothing, because a one-instance deployment has nobody to broadcast to.
  //
  // Default stays TRUE so this changes no running deployment: whether
  // production runs one replica or two is not something the code can see, and
  // switching it off under a second replica would silently stop that
  // replica's users receiving build events. Set it to "false" when you KNOW
  // there is one instance. Explicit-string parsing for the same reason as
  // AGENTIC_BUILD_ENABLED: z.coerce.boolean() reads "false" as true, so a var
  // set to turn this off would have turned it on.
  SOCKETIO_REDIS_ADAPTER: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? true : !(v === "false" || v === "0")))
    .pipe(z.boolean()),
  REDIS_URL: z.string().url().optional(),
  REDIS_PUBLIC_URL: z.string().url().optional(),
  FRONTEND_URL: z.string().url().optional(),
  MCP_OAUTH_REDIRECT_URL: z.string().url().optional(),
  // GitHub MCP OAuth: api.githubcopilot.com does not support dynamic client
  // registration, so these come from a pre-registered GitHub OAuth App
  // (Settings → Developer settings → OAuth Apps) whose callback URL is
  // MCP_OAUTH_REDIRECT_URL.
  GITHUB_MCP_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_MCP_CLIENT_SECRET: z.string().min(1).optional(),
  // SEP-991 Client ID Metadata Document (CIMD): the public HTTPS URL where
  // Lampcode serves its OAuth client metadata, used as the client_id for
  // CIMD-capable servers such as Vercel. Must point at
  // /api/integrations/mcp/oauth/client-metadata.json, served below.
  MCP_CLIENT_METADATA_URL: z.string().url().optional(),
  FRONTEND_ORIGIN: z.string().url().default("http://localhost:5173"),
  STRIPE_SECRET_KEY: z.string().min(1).optional(),
  STRIPE_WEBHOOK_SECRET: z.string().min(1).optional(),
  STRIPE_PRICE_PRO: z.string().min(1).optional(),
  STRIPE_PRICE_ENTERPRISE: z.string().min(1).optional(),
  // Paddle runs alongside Stripe (additive, see billing.ts/webhooks.ts) — not
  // a replacement. PADDLE_CLIENT_TOKEN is the public, non-secret token
  // Paddle.js needs client-side; safe to return from an API response.
  PADDLE_API_KEY: z.string().min(1).optional(),
  PADDLE_WEBHOOK_SECRET: z.string().min(1).optional(),
  PADDLE_CLIENT_TOKEN: z.string().min(1).optional(),
  PADDLE_ENVIRONMENT: z.enum(["sandbox", "production"]).default("sandbox"),
  PADDLE_PRICE_PRO_MONTHLY: z.string().min(1).optional(),
  PADDLE_PRICE_PRO_YEARLY: z.string().min(1).optional(),
  PADDLE_PRICE_MAX_MONTHLY: z.string().min(1).optional(),
  PADDLE_PRICE_MAX_YEARLY: z.string().min(1).optional(),
  PADDLE_PRICE_POWER_MONTHLY: z.string().min(1).optional(),
  PADDLE_PRICE_POWER_YEARLY: z.string().min(1).optional(),
  PADDLE_PRICE_TOPUP_5: z.string().min(1).optional(),
  PADDLE_PRICE_TOPUP_15: z.string().min(1).optional(),
  PADDLE_PRICE_TOPUP_30: z.string().min(1).optional(),
  PADDLE_PRICE_TOPUP_75: z.string().min(1).optional(),
  ENCRYPTION_KEY: z.string().length(64, "ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)").optional(),
  // Modal-hosted open-weight model (OpenAI-compatible Chat Completions API) —
  // routed to free-tier builds only, see modal-gateway.ts/dispatcher.ts. All
  // three must be set together for the free-tier path to work; when any is
  // missing, dispatcher.ts falls back to Anthropic for every plan (never a
  // silent partial-Modal state).
  // Preferred names. The MODAL_* names below still work and are read as a
  // fallback, but they are misleading now: this is any OpenAI-compatible
  // /v1/chat/completions endpoint — Moonshot, Z.ai, a self-hosted model on
  // Modal, anything. Nothing about it is Modal-specific, and reading
  // "MODAL_ENDPOINT_URL = https://api.moonshot.ai" in a dashboard invites
  // exactly the wrong conclusion about where the model is coming from.
  LLM_ENDPOINT_URL: z.string().url().optional(),
  LLM_API_KEY: z.string().min(1).optional(),
  LLM_MODEL_NAME: z.string().min(1).optional(),
  /** Optional cheap model for closed-question dispatches only (see
   *  model-routing.ts). Unset means every dispatch uses LLM_MODEL_NAME, which
   *  is the behaviour this product has always had. */
  LLM_SMALL_MODEL_NAME: z.string().min(1).optional(),
  MODAL_ENDPOINT_URL: z.string().url().optional(),
  MODAL_PROXY_TOKEN: z.string().min(1).optional(),
  MODAL_MODEL_NAME: z.string().min(1).optional(),
  // Which gateway every build uses, overriding the per-plan routing.
  //   "auto" (default) — free plans use the OpenAI-compatible endpoint, paid
  //                      plans use Anthropic. This is the shipping behaviour.
  //   "openai"         — EVERY build uses LLM_ENDPOINT_URL, whatever the plan.
  //   "anthropic"      — EVERY build uses Anthropic, whatever the plan.
  // "openai" exists because plan-based routing makes the product impossible to
  // test on the model you actually intend to ship: an admin or paid account
  // silently gets Anthropic, so a GLM/Kimi setup can be fully configured and
  // never once exercised.
  LLM_PROVIDER_MODE: z.enum(["auto", "openai", "anthropic"]).default("auto"),
  // Reasoning depth sent to the OpenAI-compatible endpoint. "low" preserves
  // the value tuned against GLM-5.3 (which forces reasoning on and would
  // otherwise spend the whole token budget thinking). "off" omits the field
  // entirely — the right setting for any model that doesn't accept it.
  // "none" is a REAL value on Azure's reasoning models, distinct from "off":
  // "off" omits the field and leaves the model's own default effort in force,
  // while "none" explicitly turns reasoning off. gpt-6-astra refuses function
  // tools unless it gets one of those two (measured 2026-11-29), and the
  // gateway self-corrects to "none" on that refusal — see modal-gateway.ts.
  // The deployment's tokens-per-minute limit, so requests can be PACED to fit
  // it instead of discovering it with a 429. 0 disables pacing, which is the
  // default: only Azure enforces a per-minute token budget this way, and no
  // other provider should be slowed down by a limit it does not have.
  //
  // Set it to the number on the deployment, not a guess — the pacer applies
  // its own headroom. Measured 2026-11-29: at Azure's maximum of 250,000 this
  // loop still overran, because it bursts six ~73k requests in 25 s.
  LLM_TOKENS_PER_MINUTE: z.coerce.number().int().min(0).default(0),
  // What the agentic loop's conversation is compacted down to before each
  // dispatch. The default is what it has always been; it is configurable
  // because the right value depends on the deployment's TPM, not on the code.
  //
  // Measured 2026-11-29: at 48,000 a request costs ~73,000 tokens once the
  // ~17,000-token system prompt and the 8,000-token output reservation are
  // added, which fits only 3.4 requests into a 250,000 TPM minute while the
  // loop wants six or more. Lowering this is the biggest single lever on
  // tokens-per-request, and it is not a loss of information — the agent has
  // read_file, search_code and code_intel and can re-read anything it needs.
  AGENTIC_CONTEXT_TOKENS: z.coerce.number().int().min(4_000).default(48_000),
  // How many recent tool rounds the compactor keeps WHOLE. This is the floor
  // under AGENTIC_CONTEXT_TOKENS: the target cannot be met below it, because
  // these rounds are retained verbatim so the agent keeps its working state.
  //
  // Measured 2026-11-29: with the target at 24,000 the compactor still logged
  // `tokensBefore=86754 tokensAfter=82287` — four rounds of tool results are
  // simply that big, so the target was never reachable and every request cost
  // ~115,000 tokens. Lower this to actually move the number.
  AGENTIC_KEEP_RECENT_ROUNDS: z.coerce.number().int().min(1).default(4),
  // Hard ceiling on what ONE tool result contributes to the conversation.
  // Nothing capped tool output before 2026-11-29, so a 300 KB read_file went
  // into history whole and the compactor could not touch it (it spares the
  // most recent round by design). This is what makes context bounded BY
  // CONSTRUCTION — rounds x results x this — instead of by hoping compaction
  // catches up. Head and tail are kept with a marker saying how to re-read.
  AGENTIC_TOOL_RESULT_CHARS: z.coerce.number().int().min(1_000).default(20_000),
  MODAL_REASONING_EFFORT: z
    .enum(["off", "none", "low", "medium", "high", "max"])
    .default("low"),
  // Which dialect of the OpenAI-compatible provider to speak.
  //
  //   "auto" (default) — try /v1/responses, and fall back to
  //                      /v1/chat/completions for the rest of the process if
  //                      the endpoint answers 404 for it.
  //   "chat"           — only /v1/chat/completions. This is what the product
  //                      did before 2026-12-12, and the one-variable rollback
  //                      if the Responses transport misbehaves.
  //   "responses"      — only /v1/responses, with no fallback, so a provider
  //                      without it fails loudly instead of quietly dropping
  //                      to the degraded path.
  //
  // The default is "auto" rather than "chat" because on this deployment the
  // chat route is not merely different, it is measurably degraded: gpt-6-sol
  // refuses function tools while any reasoning effort is in force, so the
  // gateway has been pinning reasoning to "none" on every tool-carrying
  // dispatch since 2026-12-06 (Railway logs). The provider's own refusal names
  // /v1/responses as the remedy. See responses-gateway.ts.
  LLM_TRANSPORT: z.enum(["auto", "chat", "responses"]).default("auto"),
  // Ceiling sent as `max_tokens` on the OpenAI-compatible path. It is a
  // PER-MODEL limit, not a preference: MiniMax M2.5 caps output at 8K while
  // Kimi K2.5 allows 16K, and asking for more than a model permits is either
  // rejected outright or silently clamped — neither of which announces itself.
  // Default stays 16000 so nothing changes for the models already in use.
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(16_000),
  // How many tool definitions one request may carry. Azure/OpenAI rejects more
  // than 128 outright — measured 2026-12-08, HTTP 400 `array_above_max_length`
  // on a 159-tool request — and the limit is on the TOTAL, not per category.
  // The default is the measured Azure number because that is the route in use;
  // Anthropic allows more, so raise it there rather than lowering it here.
  LLM_MAX_TOOLS: z.coerce.number().int().min(1).default(128),
  // Multiplier applied to real per-dispatch costUsd to produce the billed
  // usage_usd amount. Covers real profit margin AND infra cost costUsd
  // doesn't capture (E2B sandbox compute, Railway hosting, Redis, bandwidth —
  // costUsd only measures LLM token spend). Provisional default; revisit once
  // real all-in cost-per-build is measured post-launch.
  USAGE_MARGIN_MULTIPLIER: z.coerce.number().positive().default(4),
  // Pre-launch waitlist. While on, /api/build/fast refuses non-admin requests
  // so no build spend can be triggered by someone who bypasses the frontend.
  // Defaults to ON: leaving the waitlist up by mistake is a visible annoyance
  // fixed in seconds, while opening builds to everyone by mistake costs real
  // Anthropic and E2B money. Set WAITLIST_MODE=false to open the product.
  // Parsed explicitly, not with z.coerce.boolean() — Boolean("false") is true,
  // so a coerced flag set to "false" would switch this ON.
  WAITLIST_MODE: z
    .string()
    .optional()
    .transform((v) => v?.toLowerCase() !== "false")
    .pipe(z.boolean()),
  // Agentic build loop (see tools.ts AGENTIC_BUILD_TOOLS). When on, a NEW
  // paid-tier build hands the model real sandbox tools and lets it drive:
  // write files, look at the rendered page, repair, repeat — instead of
  // build.ts running a fixed pipeline around a one-shot generation. Off by
  // default so the existing path stays the default until this is proven; it
  // costs materially more per build (many model turns instead of one), which
  // is why it never applies to the free/Modal tier.
  // NOT z.coerce.boolean() — that runs JS Boolean() over the raw env string, so
  // the string "false" (and "0") coerce to TRUE. Setting the var to "false" to
  // switch this off would have silently switched it on, with real money
  // attached. Only an explicit "true"/"1" enables it.
  // Default flipped to TRUE on 2026-10-03, after 20 real builds across all
  // three eval tiers: 20/20 built, 0 build failures, 0 harness errors, the turn
  // cap never reached, and the core tier 11/11 on every check. The flag stays
  // as a kill switch — set it to "false" and the fence-parsing path takes over
  // — but the agentic harness is now what a build gets unless someone says
  // otherwise. Only an explicit "false"/"0" disables it, parsed as a string for
  // the same reason as before: z.coerce.boolean() reads "false" as true, so a
  // var set to turn this OFF would have turned it on, with real money attached.
  AGENTIC_BUILD_ENABLED: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? true : !(v === "false" || v === "0")))
    .pipe(z.boolean()),
  // Self-authored tools: the model may write a tool for a task nothing else
  // covers, prove it with a self-test, and keep it for later builds. See
  // docs/self-evolving-tools.md and src/agents/tool-manifest.ts.
  //
  // Default OFF, and unlike AGENTIC_BUILD_ENABLED this one is opt-in rather
  // than a kill switch. Two reasons, both about what "off" has to mean. It
  // runs code the model wrote, so an operator should have to say yes once
  // rather than discover it in a changelog. And it costs model turns — author,
  // test, maybe fix, then run — on builds that may not need it at all, so a
  // default of on would spend money on every project to benefit a few.
  // Only an explicit "true"/"1" enables it; "false" and "0" are off, and so is
  // anything else, which is the fail-closed direction for a feature like this.
  SELF_TOOLS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1")
    .pipe(z.boolean()),
  // Hard ceiling on model turns inside one agentic build. The cost guard is
  // the real budget limit; this is the belt-and-braces stop so a model that
  // never says "done" can't spin.
  AGENTIC_MAX_TURNS: z.coerce.number().int().positive().default(12),
  // ── WHAT USED TO BE HERE: BUILD_PLANNING_ENABLED and its word-count bar. ──
  //
  // Removed 2026-12-09 with the separate planning pass itself (the note at the
  // top of `src/agents/build-planner.ts` gives the three measured reasons).
  // Both were already DEAD by then, not merely unused: the flag had no reader
  // left anywhere in `src/`, and the bar's own field had gone while its comment
  // stayed behind explaining a number nothing read — which is how a config file
  // starts describing a product that no longer exists.
  //
  // A value still set on the host is harmless: zod strips a key the schema does
  // not declare, so an old `BUILD_PLANNING_ENABLED=false` on Railway neither
  // fails the boot (bite 30 is about the opposite case, a declared key left
  // empty) nor switches anything off. Planning is the model's own now, inside
  // the build loop, and there is no flag for it because there is nothing
  // separate left to disable.
  //
  // The outside check on whether the build did what was asked — two cheap
  // dispatches that cannot write a file (src/verify/completion-audit.ts).
  // Same explicit-string parsing as the two flags above, same reason.
  // A kill switch with no size threshold: a six-file build missed a stated
  // requirement (Finding 4), so "small" is not a reason to skip the audit.
  COMPLETION_AUDIT_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === undefined || v === "" ? true : v === "true" || v === "1")
    .pipe(z.boolean()),
});

/**
 * The variables this deployment needs WHATEVER model it talks to — storage,
 * cache and the key that decrypts stored credentials. They are cast to
 * `string` below because nothing here works without them.
 *
 * `ANTHROPIC_API_KEY` used to be on this list and is NOT any more (2026-12-17).
 * Production runs `LLM_PROVIDER_MODE=openai`, where `build.ts` picks the
 * provider before the key is ever consulted, so Anthropic is never called and
 * the key is never read — `dispatcher.ts` says so in its own comment:
 * "ANTHROPIC_API_KEY is not set on the service". So every production boot
 * printed a MISSING REQUIRED ENVIRONMENT VARIABLES banner naming a variable
 * this deployment does not use, which is how a banner stops being read. And
 * the three variables it DOES need — `LLM_ENDPOINT_URL`, `LLM_API_KEY`,
 * `LLM_MODEL_NAME` — are all `.optional()` in the schema and were on no list
 * at all, so a deployment with no model credential booted green and failed at
 * the first dispatch, several seconds and several log lines into a build the
 * user was already waiting for. A fixed list cannot be right for both routes:
 * which credential is required is a function of `LLM_PROVIDER_MODE`.
 *
 * One shape is deliberately NOT warned about: `LLM_PROVIDER_MODE=auto` with a
 * PAID plan routes to Anthropic, so that deployment does need the Anthropic key
 * — but `auto` also serves free plans through the gateway, so the honest
 * requirement there is "one of the two routes must be configured", and
 * `buildPreflight` asks for the gateway's three because a local build has no
 * plan at all. This deployment is `openai`, and there are no paying users while
 * `WAITLIST_MODE` is on, so the gap is written down rather than guessed at.
 */
/**
 * The model-credential rule, read from the ONE module that states it. It takes
 * the environment as an argument and imports nothing at all, so a server file
 * can use it without a cycle and without the CLI's startup cost. It lives under
 * `src/cli/` because the CLI needed it first; it is no longer CLI-only, and the
 * alternative — a second provider-aware list here — is the duplication bite #4
 * is about. Its own docstring explains why it must never import THIS file.
 */
import { buildPreflight } from "../cli/preflight.js";
import { DEFAULT_DRIVER, parseDriverName } from "../preview/driver-selection.js";

const REQUIRED_VARS = [
  "DATABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_KEY",
  "REDIS_URL",
  "ENCRYPTION_KEY",
] as const;

/**
 * Every name Lampcode reads as its own configuration. The local driver keeps
 * these out of the commands the model runs on the user's machine (2026-12-21):
 * they are this product's credentials and settings, not the user's project's.
 */
export const SETTING_NAMES: readonly string[] = Object.keys(envSchema.shape);

/**
 * A variable whose value is empty — or only whitespace — is ABSENT, not the
 * string `""`. Values that are not empty are passed through byte for byte;
 * only the decision about emptiness trims.
 *
 * This exists because of a real outage on 2026-12-08. `GITHUB_MCP_CLIENT_SECRET`
 * was created on Railway with no value (GitHub shows an OAuth app's secret
 * once, so the box gets made before the value is in hand). Its schema is
 * `z.string().min(1).optional()` — absent is fine, empty is a VIOLATION — so
 * `parseEnv` threw at module load, the process died before it could listen,
 * and Railway reported a HEALTHCHECK failure, which reads like networking and
 * is not (bite #13). A variable the whole product does not need took the whole
 * product down, and the previous container kept serving, so the product also
 * looked merely misconfigured rather than crashed.
 *
 * Every optional secret here has that shape — one half-finished edit in a
 * dashboard, on any of them, is the same outage. The coerced numbers are worse
 * than fatal: `Number("")` is 0, so `PORT=""` becomes 0 and fails `.min(1)`,
 * while `LLM_TOKENS_PER_MINUTE=""` quietly becomes 0 instead of its default.
 * An empty box must mean "I have not set this", which is what every reader of
 * these values already assumes — `ALLOWED_ORIGINS` tests them for truthiness,
 * `REQUIRED_VARS` counts `""` as missing, and `COMPLETION_AUDIT_ENABLED` had
 * already patched `v === ""` into its own transform. This moves that one rule
 * to where the values enter, instead of each field remembering it.
 *
 * What it deliberately does NOT do is relax validation. A value that is
 * present and wrong still throws: that is a typo the owner must see, and the
 * boot is the only place anything checks.
 */
export function definedEnv(
  raw: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (typeof value === "string" && value.trim() !== "") out[key] = value;
  }
  return out;
}

function parseEnv() {
  const result = envSchema.safeParse(definedEnv(process.env));

  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Environment variable error:\n${issues}`);
  }

  const data = result.data;

  const missing: string[] = REQUIRED_VARS.filter(
    (key) => data[key] === undefined || data[key] === "",
  );

  // Which model credential is required depends on LLM_PROVIDER_MODE, so it is
  // asked for rather than listed. The driver only decides whether E2B_API_KEY
  // is also required; an unparsable value degrades to the default HERE, because
  // the refusal for that belongs to `selectSandboxDriver` (which throws, by
  // design) and a WARNING must never be the thing that kills a boot.
  let driverForWarning = DEFAULT_DRIVER;
  try {
    driverForWarning = parseDriverName(process.env["SANDBOX_DRIVER"], "SANDBOX_DRIVER");
  } catch {
    /* selectSandboxDriver reports it, with the value and where it came from. */
  }
  for (const item of buildPreflight(process.env, driverForWarning).missing) {
    missing.push(`${item.name} — ${item.matters}`);
  }

  // Only a SERVER has these to be missing. A terminal build has its own
  // preflight (`src/cli/preflight.ts`) that names what IT needs, and the banner
  // — DATABASE_URL, REDIS_URL, "the server will start" — was printed in the
  // middle of every `lampcode build` about a server that does not exist there.
  if (missing.length > 0 && surface() === "server") {
    const list = missing.map((k) => `  - ${k}`).join("\n");
    // Not "your Railway dashboard": the backend has also run on EC2 and now on
    // an Azure VM, where the variables live in the .env the systemd unit reads.
    const hint =
      NODE_ENV === "production"
        ? "Set these where this deployment gets its environment — the .env read by " +
          "deploy/vm/lampcode.service on a VM, or the Variables tab on a PaaS."
        : "Add them to your .env file.";

    console.error(
      [
        "",
        "╔══════════════════════════════════════════════════════╗",
        "║       MISSING REQUIRED ENVIRONMENT VARIABLES         ║",
        "╚══════════════════════════════════════════════════════╝",
        list,
        "",
        hint,
        "The server will start but most endpoints will be unavailable",
        "until these variables are configured.",
        "",
      ].join("\n"),
    );
  }

  return data;
}

const _env = parseEnv();

export const config = _env as Omit<typeof _env, (typeof REQUIRED_VARS)[number]> & {
  [K in (typeof REQUIRED_VARS)[number]]: string;
};

export type Config = typeof config;

/**
 * Origins allowed to make credentialed requests. Matched EXACTLY — by
 * `index.ts`'s `ALLOWED_ORIGINS.includes(origin)` and by Socket.IO
 * (`websocket/server.ts`), so `https://lampcode.dev` and
 * `https://www.lampcode.dev` are two different entries and a trailing slash is
 * a third thing again.
 *
 * The product's own domains are listed here rather than left to the two
 * environment variables below, because the failure is silent and total: an
 * origin that is not on this list has EVERY api call rejected by the browser,
 * with nothing in the product's UI to say why — only a CORS line in DevTools.
 * On 2026-12-08 the frontend moved to www.lampcode.dev while Railway still had
 * neither variable set, and the site could not reach its backend at all. One
 * typo in one variable reproduces that exactly, so the domains do not depend
 * on a variable being right.
 *
 * `www.lampcode.dev` is the PRODUCTION domain and the apex 308-redirects to
 * it; the apex is here anyway, so removing that redirect later cannot break
 * anything. The vercel.app domain stays until it is retired — Vercel keeps
 * serving it whatever custom domains exist.
 *
 * FRONTEND_ORIGIN and FRONTEND_URL remain, and still matter: they are how a
 * preview deployment, a staging host or a future domain gets in without a code
 * change, and FRONTEND_URL additionally decides where the MCP OAuth flow
 * returns the user (`routes/integrations.ts`).
 */
const isDev = NODE_ENV !== "production";
export const ALLOWED_ORIGINS = [
  "https://www.lampcode.dev",
  "https://lampcode.dev",
  "https://lampcode-production.up.railway.app",
  "https://vibe-coder-suite.vercel.app",
  ...(isDev ? ["http://localhost:3000", "http://localhost:5173"] : []),
  ...(process.env["FRONTEND_ORIGIN"] ? [process.env["FRONTEND_ORIGIN"]] : []),
  ...(process.env["FRONTEND_URL"] ? [process.env["FRONTEND_URL"]] : []),
].filter(Boolean) as string[];

