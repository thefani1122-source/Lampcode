import { randomUUID } from "node:crypto";
import { capToolResult, clipStoredResult } from "./tool-result-limit.js";
import { redactShellOutput } from "../verify/shell-policy.js";
import { writeFile } from "node:fs/promises";
import { join } from "path";
import { z } from "zod";
import {
  ModelGateway,
  GatewayError,
  tierModel,
  MODEL_TIERS,
  type AgentTaskType,
  type ChatMessage,
  type MessageContentBlock,
} from "./model-gateway.js";
import { diffFile, type FileDiff } from "./file-diff.js";
import { modalStream } from "./modal-gateway.js";
import { narrateTool, formatLineDelta } from "./tool-narration.js";
import { buildRestWriteRegistry, REST_WRITE_DEFS } from "./tools/rest-writes.js";
import { buildGithubWriteRegistry, GITHUB_WRITE_DEFS } from "./tools/github-writes.js";
import { buildVercelWriteRegistry, VERCEL_WRITE_DEFS } from "./tools/vercel-writes.js";
import { TokenTracker } from "./token-tracker.js";
import { PromptBuilder, type TaskInput } from "./prompt-builder.js";
import { PSEUDO_TOOL_CORRECTION } from "./pseudo-tools.js";
import { visionSupported } from "./vision.js";
import type { BuildEvent } from "../verify/outcome-projection.js";
import { handleAgentStream, type StreamChunk as HandlerStreamChunk, type StreamResult } from "./stream-handler.js";
import { dropUnconnectedServiceTools } from "./service-tools.js";
import {
  TOOL_DEFINITIONS,
  AGENTIC_BUILD_TOOLS,
  SELF_AUTHORED_TOOLS,
  LOCAL_ONLY_TOOLS,
  executeTool,
  type GateOutcome,
  type PageGateOutcome,
  type TestGateOutcome,
} from "./tools.js";
import { pageGateApplies } from "./tools/shared.js";
import { currentProjectFiles } from "./file-deletion.js";
import {
  unfinishedGates,
  gateNudgeMessage,
  typeErrorLines,
  deterministicObjection,
  MAX_GATE_NUDGES,
} from "./unfinished-gates.js";
import {
  classifyMcpServers,
  buildWriteProxyDefinitions,
  buildReadToolDefinitions,
  type WriteProxyRegistry,
} from "./mcp-tool-classifier.js";
import { capMcpTools, fitToolBudget } from "./mcp-relevance.js";
import { ToolDisclosure } from "./tool-disclosure.js";
import { ContextCompactor } from "./context-compactor.js";
import { summarisePromptCache, type PromptCacheSummary } from "./prompt-cache.js";
import { resolveDispatchModel } from "./model-routing.js";
import { EngineeringMemoryManager, type ChangeType, type VerificationStatus } from "../context/engineering-memory.js";
import { buildReporter } from "../websocket/build-reporter.js";
import { logger } from "../server/logger.js";
import { BuildNotes, renderNoteBlock, notesAsRationale, type BuildNote } from "./build-notes.js";
import type { EmptyStateFinding, LayoutFinding, PageFailureSummary } from "../verify/page-failure.js";
import {
  hasTestFiles,
  summariseTestFailures,
  testFailureLine,
  type TestFailureSummary,
  type TestRunShape,
} from "../verify/test-failure.js";
import { config } from "../server/config.js";
import { usageLedger } from "./usage-ledger.js";
import { isFallbackCode, fallbackDelayMs, RATE_LIMIT_MAX_ATTEMPTS } from "./retry-policy.js";
import type { UsageCategory } from "../db/schema.js";
import type { ActiveMcpServer } from "../server/routes/integrations.js";
import type { ConnectedServiceSummary } from "../server/routes/integrations.js";
import { shouldRequireInitialContent, shouldRequireCollectionSurface } from "../verify/render.js";
import type { RenderReport } from "../verify/render.js";
import type { Exchange } from "../verify/http-shape.js";
import type { JourneyReport, JourneyStep } from "../verify/journey.js";
import type { Checkpoint } from "../verify/checkpoints.js";
import { WORKSPACE_BASE } from "../server/workspace-base.js";
import { LOCAL_TOOL_DESCRIPTIONS, locallyAllowed, notOfferedLocally } from "./local-agent-tools.js";

// Workspace root: one directory per project.
//
// Resolved by `workspace-base.ts`, NOT by `join(process.cwd(), "workspace")`.
// That is what stood here, and it is the hard-coded shape CLAUDE.md bite #18
// records: Railway runs the app from a read-only `/app`, so every write under
// it fails. Both build routes were fixed in 2026-11; this file was missed, and
// the cost showed up in the live logs of 2026-12-05 as
// `[dispatcher] Failed to persist full tool-loop transcript: ENOENT ... open
// '/app/workspace/.sessions/<id>/agents/audit/<task>.md'` on EVERY dispatch —
// so no transcript was ever kept for triage, on the one host this runs on.

// Max retries per tier before falling back to the next tier
const RETRIES_PER_TIER = 2;

// Max tool round-trips within a single dispatch's tool loop, one more than
// this codebase's usual bounded-retry convention of 2 (MAX_FIX_ATTEMPTS,
// MAX_TYPECHECK_ATTEMPTS, MAX_SECURITY_FIX_ATTEMPTS, RETRIES_PER_TIER above)
// because Anthropic allows multiple tool_use blocks in one turn — a build
// that wants several skills can batch them in one round trip, so this bounds
// round trips, not total tool calls.
const MAX_TOOL_ROUNDTRIPS = 3;

// ── AgentTaskType re-exported for external consumers ─────────────────────────
export { type AgentTaskType } from "./model-gateway.js";

// ── Dispatch request / result ─────────────────────────────────────────────────

export const dispatchOptionsSchema = z.object({
  agentType: z.string() as z.ZodType<AgentTaskType>,
  task: z.object({
    description: z.string().min(1),
    requirements: z.array(z.string()).optional(),
    constraints: z.array(z.string()).optional(),
    outputFormat: z.enum(["prose", "json", "code", "markdown"]).default("prose"),
    targetFiles: z.array(z.string()).optional(),
    hasReferenceImage: z.boolean().optional(),
    imageAttachments: z.array(z.string()).optional(),
    isAgentBuild: z.boolean().optional(),
    hasAnimationContext: z.boolean().optional(),
    projectMemory: z.string().nullable().optional(),
    projectManifest: z.string().nullable().optional(),
    businessContext: z.object({
      appDescription: z.string().max(500).optional(),
      userType: z.string().max(100).optional(),
      isMultiTenant: z.boolean().optional(),
      hasPaidFeatures: z.boolean().optional(),
      industry: z.string().max(100).optional(),
    }).optional(),
    memoryRules: z.string().max(20_000).optional(),
    brainFiles: z.array(z.object({ path: z.string().max(100), content: z.string().max(6_100) })).max(8).optional(),
  }),
  sessionId: z.string().uuid(),
  userId: z.string().optional(),
  projectId: z.string().optional(),
});

// contextFiles is injected internally after ContextManager.select() — not user-facing.
// enableTools/costGuard are opt-in per call site (today: only the main frontend
// build dispatch in build.ts) — omitting them keeps a dispatch byte-for-byte
// identical to pre-tool-calling behavior, which is how the 5 existing fix loops
// stay untouched despite sharing this same dispatch() method.
export type DispatchOptions = z.infer<typeof dispatchOptionsSchema> & {
  contextFiles?: Array<{ path: string; content: string }> | undefined;
  enableTools?: boolean | undefined;
  /** Where to record the ordered build-event stream (C1/C2). Called at the real
   *  points in the loop — a round starting and ending, a tool asked for and a
   *  tool answered — because order is the whole value of the stream and only
   *  this loop knows it. Never allowed to throw into the loop. */
  onEvent?: ((event: BuildEvent) => void) | undefined;
  /** Required when enableTools is true — lets the in-loop cost check see the
   *  build's spend so far, not just this dispatch's own turns. */
  costGuard?: { cumulativeUsd: number; maxUsd: number } | undefined;
  /** User's connected MCP/REST services — only meaningful when enableTools is
   *  true. Read-only tools go to the Anthropic remote connector (denylist-
   *  classified). Explicitly-annotated write/destructive tools become local
   *  proxy tools with a user-approval gate. Ambiguous tools stay fully blocked. */
  mcpServers?: ActiveMcpServer[] | undefined;
  /** Per-service connection summary for the integrations_status tool. */
  connectedServices?: ConnectedServiceSummary[] | undefined;
  /** Billing/analytics tag for this dispatch — separate from agentType, see
   *  the usageCategory column comment in db/schema.ts. Defaults to "build"
   *  when omitted so every dispatch still lands in a real category rather
   *  than null. */
  usageCategory?: UsageCategory | undefined;
  /** Which model gateway serves this dispatch — set once per build in
   *  build.ts from the user's plan. Defaults to "anthropic" so every existing
   *  call site is unaffected. "modal" is downgraded back to "anthropic" in
   *  callModel() whenever mcpServers is non-empty (the Modal gateway has no
   *  MCP-connector equivalent) — never a silent capability drop, an explicit
   *  same-request override instead. A misconfigured/failing Modal gateway
   *  does NOT fall back to Anthropic — that would silently spend real
   *  Anthropic cost on a free-tier request that was never budgeted for it. */
  provider?: "anthropic" | "modal" | undefined;
  /** Agentic build mode: hands the model real sandbox tools (write_files,
   *  check_page, check_types) and lets it drive its own write-verify-repair
   *  loop instead of emitting one shot of code for build.ts to orchestrate
   *  around. Requires enableTools + costGuard, and a projectId whose sandbox
   *  is already warming. Turn count is bounded by config.AGENTIC_MAX_TURNS and,
   *  as the real budget, by the same in-loop costGuard every tool round uses. */
  agenticBuild?: boolean | undefined;
  /** The round cap for an agentic dispatch, when the caller's surface needs a
   *  different one from config.AGENTIC_MAX_TURNS. Ignored unless a positive
   *  integer. The costGuard stays the real budget either way. */
  maxRounds?: number | undefined;
  /** The person's own request, used ONLY to rank MCP tools when there are more
   *  of them than a round can carry. Absent means no ranking signal, which
   *  degrades to "keep the first N in a stable order" — never to sending all. */
  userPrompt?: string | undefined;
  /** Forwards sandbox/dev-server output to the client's build log. */
  onSandboxLog?: ((line: string) => void) | undefined;
  /** Runs the project's whole test suite in its sandbox, for the one call this
   *  loop makes just before it accepts that the model is finished.
   *
   *  A CALLBACK rather than an import, deliberately. `runTests` lives in
   *  `preview/e2b-service.ts`, which pulls in config, Redis and the E2B SDK and
   *  hangs when it is loaded outside the server process (CLAUDE.md bite 9) —
   *  and this module is imported by test scripts that have none of those. The
   *  server supplies it; everything else leaves it out and the run is skipped.
   *
   *  Absent must therefore read as "cannot run", never as "passed": the call
   *  site records nothing at all when this is missing, exactly as it does for
   *  an `unavailable` result. */
  runProjectTests?: (() => Promise<TestRunShape | null>) | undefined;
  /** Runs `tsc --noEmit` over the project in its sandbox, when the model ends
   *  its turn. A callback for the reason `runProjectTests` is one (bite 9).
   *
   *  Why it exists (2026-12-23, the runFastBuild test-bed): a page with a type
   *  error RENDERS — the dev server does not type-check — so the write's own
   *  sweep said "No runtime errors" and the model ended its turn. The type
   *  check ran only after the loop, where its repair is a dispatch with no
   *  tools (bite 29's blind repair). Absent, or `unavailable`, records nothing:
   *  a check that could not run is not a check that passed. */
  runProjectTypeCheck?:
    | (() => Promise<{ ok: boolean; unavailable?: boolean | undefined; issues: Array<{ source: string; message: string }> } | null>)
    | undefined;
  /** Asked when the model ends its turn and no gate objected: a sentence to
   *  hand back, or null to let the turn end. The terminal agent supplies it to
   *  run the project's OWN checks (phase 2, M4 — project-checks.ts). It shares
   *  MAX_GATE_NUDGES with the gates, so it adds no rounds to the bound, and
   *  `attempt` is 1-based so the last nudge can ask for a reason rather than
   *  another attempt. A throw is logged and read as "no objection": a check
   *  that could not run is not a reason to keep the model going. */
  finishObjection?: ((attempt: number) => Promise<string | null>) | undefined;
  /** Every code path that exists in the project on DISK, for the done-gate's
   *  import check (deterministicObjection). The record holds only what this
   *  build wrote, so without the disk a template file reads as missing. A
   *  callback for the same reason as runProjectTests: the sandbox lives in
   *  e2b-service, which this module must not import (bite 9). Absent, null or
   *  throwing means the disk is not known, and imports are not checked here —
   *  the build's own post-loop check still runs. */
  presentPaths?: (() => Promise<Iterable<string> | null>) | undefined;
  /** The project's current files on a follow-up edit. Lets the agentic tools
   *  serve reads from memory and keep the sandbox holding the whole project. */
  projectFiles?: Record<string, string> | undefined;
  /** `projectFiles` is the project's whole saved copy (see ToolExecutionContext). */
  /** No sandbox is running for this project (the query path, decided by the
   *  caller from `hasSandbox`). Tools that can only work inside a running
   *  sandbox are then not offered: SANDBOX_ONLY_TOOLS. */
  sandboxAbsent?: boolean | undefined;
  /** Set on a research sub-dispatch (tools/research.ts): it may not start
   *  another, so research never nests. */
  researchDepth?: number | undefined;
  projectFilesAreSavedCopy?: boolean | undefined;
  /** Does the task promise a RENDERABLE app? Decided from the user's prompt
   *  BEFORE the build starts (prompt-intent.ts) and never revised during it,
   *  so it cannot be chosen after a gate goes red. Absent reads as `true`:
   *  nothing failing to supply this can ever relax a gate. `false` only takes
   *  effect while the build has also written no page, route or component —
   *  see `pageGateApplies` in agents/tools/shared.ts. */
  taskProducesApp?: boolean | undefined;
  /** Source directory for on-disk project skill discovery beyond the capped file snapshot. */
  projectSkillDir?: string | undefined;
  /** What `deploy_app` needs, resolved by the caller. Passed through rather than
   *  looked up inside the tool module, which would pull the database and the
   *  crypto helpers into a free, credential-less test — see the field's comment
   *  on ToolExecutionContext. Absent means no Vercel is connected, which the
   *  tool reports as a sentence rather than an error. */
  deploy?:
    | { vercelToken: string; teamId?: string | undefined; projectName: string }
    | undefined;
  /** This surface has no preview (the terminal's own folder), so the page
   *  gate starts as "unavailable" and is never asked of the model. Decided by
   *  the caller from the driver, before the build — see the init site. */
  noPreview?: boolean | undefined;
  /** Query mode: question, research, code review, or service inspection.
   *  Provides read-only inspection tools without any code-writing tools. */
  queryMode?: boolean | undefined;
  /** Personal Access Token for GitHub, passed to ToolExecutionContext. */
  gitHubToken?: string | undefined;
  /** Decrypted REST-provider credentials, keyed by provider slug, passed to
   *  ToolExecutionContext for the *_query tools. */
  serviceCredentials?: Record<string, Record<string, string> | undefined> | undefined;
};

export interface DispatchResult {
  taskId: string;
  modelUsed: string;
  tierUsed: number;
  content: string;
  /** True when the tool loop stopped because it ran out of turns while the
   *  model was still working — as opposed to the model declaring itself done.
   *  The files written so far are real and usable, but nothing was verified
   *  after the cut and there is no closing summary, so the caller must not
   *  present the build as finished. */
  turnsExhausted: boolean;
  /** True when the spend ceiling stopped a turn that still requested tool work. */
  budgetExhausted: boolean;
  /** Just the LAST round's text. `content` is every round concatenated, which
   *  is what the fence-parsing fallback needs but is wrong for anything shown
   *  to the user: in an agentic build the early rounds are the model talking to
   *  itself between tool calls ("that write replaced the whole file — I need
   *  to…"), and a summary built from `content` starts with that instead of with
   *  what was built. Same value as `content` on a single-round dispatch. */
  finalContent: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  /** Every tool call this dispatch RAN, in order, and whether it reported a
   *  failure (`Error:`) — so a caller can tell an action that never worked
   *  from one that did, which the call names alone cannot say. Absent on the
   *  early returns that ran no tools. */
  toolOutcomes?: Array<{ name: string; ok: boolean }>;
  /** MCP tool calls actually executed (server-side, already resolved) this dispatch. */
  mcpToolCalls: Array<{ id: string; name: string; serverName: string; isError: boolean }>;
  /** True if the model called request_write_action — a write/destructive
   *  action was needed but isn't available yet. Lets the caller distinguish
   *  "declined a write action" from "generation genuinely produced nothing". */
  requestedWriteAction: boolean;
  /** Why the model stopped. "max_tokens" means the response was cut off,
   *  which the caller reports differently from a genuine generation failure. */
  stopReason: string | undefined;
  /** Files the model wrote via write_files during an agentic build, in the
   *  same shape the fence-parsing path produces — so every downstream gate
   *  consumes it unchanged. Empty on all non-agentic dispatches. */
  generatedFiles: Record<string, string>;
  /** Paths deleted during this dispatch; projectFiles remains the build-start snapshot. */
  deletedFiles: string[];
  /** What the model wrote down with `note_finding`, in order. Empty when it
   *  wrote nothing. The terminal's agent keeps these past the turn (M6,
   *  project-memory.ts); before that they ended with the dispatch. */
  notes: readonly BuildNote[];
  /** Tool names the model TYPED as text instead of calling, across every
   *  round. Normally empty. Non-empty means a round produced another harness's
   *  tool syntax as prose: it was kept out of the user's chat, nothing ran,
   *  and the model was told once how tools work here. See pseudo-tools.ts. */
  pseudoToolCalls: string[];
  /** How many model round-trips the tool loop actually used. 1 on every
   *  non-tool dispatch. Recorded so a build can be scored afterwards: rounds
   *  is the difference between a model that wrote and verified once and one
   *  that spent twelve turns fighting its own output. */
  rounds: number;
  /** What the model's own verification tools reported, last call wins. Absent
   *  key = the model never called that gate. The tool results go to the model
   *  as prose and nothing else saw them, so a finished build carried no
   *  evidence that the page ever rendered. */
  /** Last model-authored end-to-end browser journey, if the model ran one. */
  journeyEvidence?: { steps: JourneyStep[]; report: JourneyReport; writeCountAtRun: number };
  gateResults: {
    checkPage?: PageGateOutcome;
    checkTypes?: GateOutcome;
    checkTests?: TestGateOutcome;
    /** Writes since each gate ran. Non-zero means that verdict is about code
     *  the build no longer has — see noteWrite in tools.ts. */
    writesAfterCheckPage?: number;
    writesAfterCheckTypes?: number;
    writesAfterCheckTests?: number;
    /** WHY checkPage failed. See the note on the same field in tools.ts:
     *  this shape is declared three times and a case keeps them in step. */
    pageFailure?: PageFailureSummary | undefined;
    /** WHICH tests failed. Same three-declaration shape as `pageFailure`. */
    testFailure?: TestFailureSummary | undefined;
    layoutFindings?: LayoutFinding[] | undefined;
    /** First-run empty-state copy from the same sweep. Advisory, exactly like
     *  `layoutFindings` and for the same reason: whether a first run should
     *  show seeded rows is a product decision (bite 22). It does NOT decide
     *  `checkPage`, and it must still reach the owner. */
    emptyStateFindings?: EmptyStateFinding[] | undefined;
  };
  /** Lines added and removed across this dispatch, and how the writes split
   *  between new files, whole-file replacements and surgical edits. `removed`
   *  near zero while `added` climbs is an edit bolting a new path on beside the
   *  old one, which is the shape that makes a project grow forever. */
  churn: { added: number; removed: number; created: number; replaced: number; edited: number; deleted: number };
  /** What find_dead_code reported, if the model called it. `called: false`
   *  means it never asked — a different fact from "it asked and found none". */
  deadCode: { called: boolean; unusedImports: number; unreferencedExports: number; neverRendered: number };
  /** What the self-authored tool path did, so the build can put it on the
   *  user's card. Omitted entirely when the flag is off and nothing ran. */
  selfTools: { authored: number; testFailed: number; ran: number; unverifiedRuns: number };
  /** What the runtime verification tools did, if the model called them. The
   *  `called` flags matter as much as the counts: these are tools the model
   *  chooses, so "nobody checked" is a common and reportable outcome. */
  verification: {
    api: { called: boolean; mismatches: number; endpointsMissed: number };
    authz: { called: boolean; openEndpoints: number; probed: number };
    inputs: { called: boolean; findings: number; probed: number };
    tenancy: { called: boolean; findings: number };
    persistence: {
      called: boolean;
      findings: number;
      neverReadBack: number;
      confirmed: number;
      truncated: boolean;
    };
  };
  /** What review_code did, if the model called it. `deep` out of `total` is the
   *  figure that makes a review's coverage checkable instead of asserted. */
  review: {
    called: boolean; deep: number; total: number; unreviewed: number;
    findings: number; dropped: number; costUsd: number;
  };
  outputPath: string;
  durationMs: number;
  /** What the provider's own cache did for this dispatch, with the caveats
   *  that make the figure readable. See prompt-cache.ts. */
  promptCache: PromptCacheSummary;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

// ── AgentDispatcher ───────────────────────────────────────────────────────────

/**
 * Rounds a dispatch may take. A plain tool dispatch keeps MAX_TOOL_ROUNDTRIPS;
 * an agentic one takes the caller's cap when it is a positive integer and
 * config.AGENTIC_MAX_TURNS otherwise — a NaN or zero cap is no cap at all
 * (bite 26), so neither is ever used.
 */
export function roundCap(agenticBuild: boolean, requested: number | undefined, configured: number, queryMode = false): number {
  const asked = Number.isInteger(requested) && (requested ?? 0) > 0 ? (requested as number) : undefined;
  // A question reads: on a real project it needs a glob, a few reads and a
  // grep before it can answer, and 3 round trips ended a real review mid-read
  // with no answer at all (2026-12-24). QUERY_MAX_COST_USD is its spend bound.
  if (queryMode) return asked ?? QUERY_MAX_ROUNDS;
  if (!agenticBuild) return MAX_TOOL_ROUNDTRIPS;
  return asked ?? configured;
}

/** Round trips for a question or a research look-up, before its answer round. */
export const QUERY_MAX_ROUNDS = 16;

/** Said after the last round's tool results on a question, so the round that
 *  follows is the answer rather than more reading cut off with nothing. */
export const LAST_TOOL_ROUND_NOTE =
  "That was your last round of tools for this question. Write your answer now from what you " +
  "have found — do not call another tool — and say plainly what you could not check.";

export class AgentDispatcher {
  private readonly gateway: ModelGateway;
  private readonly tracker: TokenTracker;
  private readonly promptBuilder: PromptBuilder;

  constructor() {
    this.gateway = new ModelGateway();
    this.tracker = new TokenTracker();
    this.promptBuilder = new PromptBuilder();
  }

  /** Primary dispatch method — tries tier 1 → 2 → 3 on fallback errors, with per-tier retries. */
  async dispatch(options: DispatchOptions): Promise<DispatchResult> {
    const parsed = dispatchOptionsSchema.parse(options);
    const tiers = MODEL_TIERS[parsed.agentType];
    const task = parsed.task as TaskInput;

    let lastError: Error | null = null;

    // A token-rate limit is not a reason to move tier: on the
    // OpenAI-compatible path both tiers are the SAME deployment, so "falling
    // back" just spends the one spare attempt on the endpoint that is already
    // throttled. Budgeted separately, and shared across tiers so a throttled
    // provider cannot be retried indefinitely.
    let rateLimitAttemptsLeft = RATE_LIMIT_MAX_ATTEMPTS - 1;

    // `tier` deliberately has no increment clause: it advances only where the
    // catch below says so, so a rate-limit retry can re-enter the SAME tier.
    for (let tier = 1; tier <= tiers.length; ) {
      const model = tierModel(parsed.agentType, tier as 1 | 2);

      try {
        return await this.callModelWithRetry(
          // `parsed` LAST so validated values and schema defaults win, but
          // spread `options` first so every field outside the schema survives.
          //
          // Zod's .object() drops unknown keys, and half of DispatchOptions is
          // deliberately outside the schema (contextFiles, enableTools,
          // costGuard, agenticBuild, …). This used to re-attach them by hand,
          // one name at a time — so adding a field to the type and to the call
          // site was not enough, and forgetting the third place failed silently.
          // That is exactly what happened to agenticBuild: build.ts announced
          // "agentic mode", the flag was stripped here, the harness tools were
          // never offered, and three different models were blamed for returning
          // no tool calls. Spreading removes the trap rather than fixing one
          // instance of it.
          { ...options, ...parsed },
          task, model, tier as 1 | 2,
        );
      } catch (err) {
        // Throttled: wait out the window and try the SAME endpoint again.
        // Measured 2026-11-28 — the live logs showed `delay: 3000` then
        // `build_failed` seven seconds later, because the tier loop gave this
        // exactly one retry and took the provider's 3 s hint at face value.
        if (
          err instanceof GatewayError &&
          err.code === "RATE_LIMIT" &&
          rateLimitAttemptsLeft > 0
        ) {
          rateLimitAttemptsLeft--;
          const delay = fallbackDelayMs(err.code, err.retryAfterMs);
          logger.warn(
            {
              agentType: parsed.agentType, model, tier, delay,
              attemptsLeft: rateLimitAttemptsLeft, code: err.code,
            },
            "Rate limited — waiting out the token window and retrying the same endpoint",
          );
          await sleep(delay);
          lastError = err;
          continue;
        }
        if (
          err instanceof GatewayError &&
          isFallbackCode(err.code) &&
          tier < tiers.length
        ) {
          const delay = fallbackDelayMs(err.code, err.retryAfterMs);
          logger.warn(
            { agentType: parsed.agentType, model, tier, nextTier: tier + 1, delay, code: err.code },
            "Model fallback triggered",
          );
          await sleep(delay);
          lastError = err;
          tier++;
          continue;
        }
        throw err;
      }
    }

    throw lastError ?? new Error(`All tiers failed for ${parsed.agentType}`);
  }

  /** Trigger the fix agent after empty/malformed output from another agent. */
  async triggerFixAgent(
    failedAgentType: AgentTaskType,
    errorContext: string,
    sessionId: string,
    projectId?: string | undefined,
    userId?: string | undefined,
  ): Promise<DispatchResult> {
    logger.warn({ failedAgentType, sessionId }, "Auto-triggering fix agent");
    return this.dispatch({
      agentType: "fix",
      usageCategory: "empty_output_fix",
      task: {
        description: `The ${failedAgentType} agent produced no valid output. Context: ${errorContext.slice(0, 1_000)}. Diagnose the issue and regenerate the expected output.`,
        outputFormat: "code",
      },
      sessionId,
      projectId,
      userId,
    });
  }

  // ── Private ─────────────────────────────────────────────────────────────────

  /** Retry up to RETRIES_PER_TIER times on NETWORK errors before re-throwing. */
  private async callModelWithRetry(
    options: DispatchOptions,
    task: TaskInput,
    model: string,
    tier: 1 | 2,
  ): Promise<DispatchResult> {
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= RETRIES_PER_TIER; attempt++) {
      try {
        return await this.callModel(options, task, model, tier);
      } catch (err) {
        if (err instanceof GatewayError && err.code === "NETWORK" && attempt < RETRIES_PER_TIER) {
          const delay = Math.pow(2, attempt) * 1_000; // 1 s, 2 s
          logger.warn({ model, tier, attempt: attempt + 1, delay }, "Network error — retrying");
          await sleep(delay);
          lastErr = err;
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new Error("All retries exhausted");
  }

  private async callModel(
    options: DispatchOptions,
    task: TaskInput,
    model: string,
    tier: 1 | 2,
  ): Promise<DispatchResult> {
    const { agentType, sessionId, userId, projectId, contextFiles, costGuard, mcpServers } = options;
    // MCP no longer forces Anthropic. It used to: the OpenAI-compatible gateway
    // has no MCP-connector equivalent, so a dispatch with connected servers was
    // sent to Anthropic to avoid silently losing MCP tool access. In practice
    // that traded one silent failure for a worse one — ANTHROPIC_API_KEY is not
    // set on the service, every build runs provider=modal, so connecting ANY MCP
    // server routed the build to a provider with no credentials. The catalogue
    // (GitHub, Vercel, Railway and 19 more) was unreachable in exactly the case
    // it was meant for.
    //
    // Instead, read-only MCP tools are now offered to the OpenAI-compatible
    // gateway as ordinary function tools and executed on our side (see
    // buildReadToolDefinitions + callMcpTool). Writes keep going through the
    // approval-gated proxies, which already worked this way on both gateways.
    const effectiveProvider: "anthropic" | "modal" = options.provider === "modal" ? "modal" : "anthropic";
    // Defaults to "build" rather than left null — every dispatch is billing-
    // relevant, and the 5 existing fix loops that predate this field (and
    // any future caller that forgets to set it) should still land in a real,
    // visible category rather than silently falling out of the breakdown.
    const usageCategory: UsageCategory = options.usageCategory ?? "build";

    // Tools require a costGuard so the in-loop check has something to check
    // against — a call site that forgets to pass one gets tools silently
    // disabled (safe default) rather than an unbounded loop.
    let enableTools = options.enableTools === true;
    if (enableTools && !costGuard) {
      logger.warn(
        { agentType, sessionId },
        "enableTools was set without a costGuard — disabling tools for this dispatch rather than looping unbounded",
      );
      enableTools = false;
    }

    // Declared here rather than at the loop because the prompt needs it too:
    // in agentic mode the model is told to build via write_files instead of
    // printing ```filename fences, and that instruction has to be in the
    // system prompt that the first round is built from.
    const agenticBuild = options.agenticBuild === true && enableTools && Boolean(projectId);

    // Discover + classify each connected server's real tools once per dispatch
    // (not per round — the classification doesn't change mid-loop). Read-only
    // tools (by MCP annotation or name convention) get enabled; everything
    // else — including anything discovery couldn't classify — stays denylisted.
    // The Anthropic MCP connector has no mid-call approval mechanism (confirmed
    // against its docs), so this denylist IS the safety boundary, not a hint.
    let writeProxyDefs: typeof TOOL_DEFINITIONS = [];
    let writeProxyRegistry: WriteProxyRegistry = new Map();
    let readToolDefs: typeof TOOL_DEFINITIONS = [];
    let readMcpRegistry: WriteProxyRegistry = new Map();
    let mcpToolsOmitted = 0;
    const mcpEscalated: string[] = [];
    if (enableTools && mcpServers && mcpServers.length > 0) {
      const { report, failures } = await classifyMcpServers(mcpServers);
      // A connected server that refuses auth or cannot be reached contributes
      // zero tools, which is correct (fail closed) and completely invisible —
      // the build just quietly has no GitHub. Measured 2026-10-04: a stored
      // GitHub PAT came back "unauthorized: AuthenticateToken authentication
      // failed" and the only trace was a log line nobody was reading. Tell the
      // user, with the reason, so it reads as "reconnect your token" rather
      // than "the feature does not work".
      for (const f of failures) {
        try {
          buildReporter()?.emitToRoom(sessionId, "build:warning", {
            sessionId,
            message:
              `Your connected ${f.serverSlug} integration could not be reached, so its tools ` +
              `are unavailable for this build (${f.message}). Reconnect it and try again.`,
          });
        } catch { /* ws not available — the log line above still carries it */ }
      }
      const writeProxies = buildWriteProxyDefinitions(report, mcpServers);
      writeProxyRegistry = writeProxies.registry;
      // The registry keeps EVERY tool; only the definitions sent to the model
      // are capped. A tool trimmed from this round's list is still executable
      // if the model names it from an earlier round, which is the difference
      // between "not offered right now" and "gone".
      const cappedWrites = capMcpTools(options.userPrompt ?? "", writeProxies.toolDefs);
      writeProxyDefs = cappedWrites.kept;
      mcpToolsOmitted += cappedWrites.omitted;
      // Both model providers receive the same local function tools. Lampcode
      // executes reads locally and gates every write before it reaches a server.
      const readTools = buildReadToolDefinitions(report, mcpServers);
      readMcpRegistry = readTools.registry;
      if (readTools.escalated.length > 0) mcpEscalated.push(...readTools.escalated);
      const cappedReads = capMcpTools(options.userPrompt ?? "", readTools.toolDefs);
      readToolDefs = cappedReads.kept;
      mcpToolsOmitted += cappedReads.omitted;
      logger.info(
        {
          sessionId,
          agentType,
          provider: effectiveProvider,
          classification: report.map((r) => `${r.serverSlug}.${r.toolName}=${r.allowed ? "allow" : "deny"}(${r.reason})`),
          writeProxyCount: writeProxyDefs.length,
          readToolCount: readToolDefs.length,
          mcpToolsOmitted,
          mcpEscalated,
        },
        "MCP tool classification for this dispatch",
      );
      // One grep-able line per dispatch: what each connected server actually
      // contributed. `vercel=0 (discovery failed: ...)` answers "model ko
      // tools kyun nahi milay" from the PM2 log without reading 100 lines of
      // per-tool classification.
      const perServerSummary = new Map<string, { discovered: number; read: number; blocked: number }>();
      for (const r of report) {
        const entry = perServerSummary.get(r.serverSlug) ?? { discovered: 0, read: 0, blocked: 0 };
        entry.discovered += 1;
        if (r.allowed) entry.read += 1; else entry.blocked += 1;
        perServerSummary.set(r.serverSlug, entry);
      }
      for (const f of failures) perServerSummary.set(f.serverSlug, { discovered: 0, read: 0, blocked: 0 });
      logger.info(
        {
          sessionId,
          perServer: [...perServerSummary].map(
            ([slug, c]) => `${slug}: discovered=${c.discovered} read=${c.read} blocked=${c.blocked}`,
          ),
          failures: failures.map((f) => `${f.serverSlug}: ${f.message}`),
        },
        "MCP discovery per-server summary",
      );
    }
    // REST-backed write tools (Shopify, WordPress, Twilio, SendGrid, Mailchimp)
    // ride the SAME approval gate as MCP write proxies: they join the write
    // registry whenever the user has stored credentials for that provider, and
    // their definitions are offered next to the MCP write proxies. No stored
    // credentials means the tool is not offered at all, same fail-closed rule.
    const restWriteRegistry = buildRestWriteRegistry(options.serviceCredentials);
    for (const [name, meta] of restWriteRegistry) writeProxyRegistry.set(name, meta);
    writeProxyDefs = [...writeProxyDefs, ...REST_WRITE_DEFS.filter((d) => restWriteRegistry.has(d.name))];
    // GitHub writes over the stored PAT ride the same gate. The hosted GitHub
    // MCP server offers its own write proxies when connected; a PAT-only user
    // still gets issues, PRs, branches and merges through these, and merging
    // stays strong-approval either way. No token means nothing is offered.
    const githubWriteRegistry = buildGithubWriteRegistry(options.gitHubToken);
    for (const [name, meta] of githubWriteRegistry) {
      // A connected GitHub MCP already provides its own write proxies; only
      // names that are not taken yet are filled in here.
      if (!writeProxyRegistry.has(name)) writeProxyRegistry.set(name, meta);
    }
    writeProxyDefs = [...writeProxyDefs, ...GITHUB_WRITE_DEFS.filter((d) => githubWriteRegistry.has(d.name) && !writeProxyDefs.some((t) => t.name === d.name))];
    // Vercel writes (rollback, cancel) ride the same gate. The stored account
    // token that deploy_app uses is the credential here too; no token means
    // nothing is offered, same fail-closed rule as GitHub.
    const vercelWriteRegistry = buildVercelWriteRegistry(options.deploy?.vercelToken);
    for (const [name, meta] of vercelWriteRegistry) {
      if (!writeProxyRegistry.has(name)) writeProxyRegistry.set(name, meta);
    }
    writeProxyDefs = [...writeProxyDefs, ...VERCEL_WRITE_DEFS.filter((d) => vercelWriteRegistry.has(d.name) && !writeProxyDefs.some((t) => t.name === d.name))];

    logger.info({ agentType, model, tier, sessionId, enableTools, mcpServerCount: mcpServers?.length ?? 0 }, "Dispatching agent");

    // Resolve workspace directory for project-specific brain files
    const workspaceDir = projectId !== undefined
      ? join(WORKSPACE_BASE, projectId)
      : undefined;

    // task.toolsEnabled drives prompt-builder.ts's TOOLS AVAILABLE instruction —
    // must match `enableTools` exactly, or the model gets told about a
    // capability it doesn't actually have this call (or vice versa).
    const effectiveTask: TaskInput = enableTools
      ? { ...task, toolsEnabled: true, ...(agenticBuild ? { agenticBuild: true } : {}) }
      : task;

    // Build prompt
    const { systemPrompt, userMessage, estimatedInputTokens } =
      await this.promptBuilder.build(agentType, effectiveTask, {
        projectId: projectId ?? "unknown",
        userId: userId ?? "anonymous",
        mode: "fast",
        prompt: task.description,
      }, workspaceDir, contextFiles, options.projectFiles, options.projectSkillDir);

    // Create DB row (don't block on failure — tracking is best-effort)
    const taskId = await usageLedger()
      .begin(sessionId, agentType, model, tier, userId, projectId, usageCategory)
      .catch((err) => {
        logger.warn({ err }, "Failed to record agent task start");
        return randomUUID();
      });

    let userContent: string | MessageContentBlock[] = userMessage;
    if (task.imageAttachments && task.imageAttachments.length > 0 && visionSupported()) {
      const blocks: MessageContentBlock[] = [{ type: "text", text: userMessage }];
      for (const att of task.imageAttachments) {
        const match = att.match(/^data:(image\/[^;]+);base64,(.+)$/);
        if (match && match[1] && match[2]) {
          blocks.push({
            type: "image",
            source: { type: "base64", media_type: match[1], data: match[2] },
          });
        }
      }
      userContent = blocks;
    }

    let messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ];

    // Frontend and fast agents generate full apps — give them 5 minutes and more output tokens.
    // All other agents use the gateway default (3 minutes). Per-turn today —
    // a tool loop's turns each get this budget individually, not the whole loop.
    const streamTimeoutMs = agentType === "frontend" || agentType === "local_agent" ? 300_000 : undefined;

    // One budget for every build. This used to give frontend builds half as
    // much room, on the reasoning that only fullstack emits ~10 files — but a
    // website is a frontend build and emits just as much (nav, hero, features,
    // testimonials, footer), and "website" isn't a keyword the classifier
    // promotes, so those requests ran on the small budget, got cut off
    // mid-file, and surfaced as "The AI did not produce a valid src/App.tsx".
    // max_tokens is a ceiling, not a charge: a small build still only bills for
    // what it generates, so raising it costs nothing and removes a whole class
    // of truncation failure.
    const maxTokens = 32_000;

    // Still distinguished for the thinking budget below — that one is about how
    // much planning the task warrants, which genuinely does differ, not about
    // how much room the answer needs.
    const isFullstackBuild =
      task.description.startsWith("FULLSTACK BUILD:") ||
      task.description.startsWith("FULLSTACK AUTH BUILD:");
    const requireInitialContent = shouldRequireInitialContent({
      agentType,
      taskDescription: task.description,
      userPrompt: options.userPrompt,
      projectFiles: options.projectFiles,
    });
    const requireCollectionSurface = shouldRequireCollectionSurface({
      agentType,
      taskDescription: task.description,
      userPrompt: options.userPrompt,
    });

    // Thinking budget per agent type and task nature.
    // Haiku models (connection, deploy, monitor) ignore this — supportsThinking() returns false.
    // Edit-mode tasks (prefix "EXISTING PROJECT FILES:") are targeted — less planning needed.
    const isEditMode = task.description.startsWith("EXISTING PROJECT FILES:");
    const thinkingBudget =
      isEditMode                                               ? 1_500  // targeted edit
      : (isFullstackBuild || agentType === "frontend" || agentType === "query" || agentType === "local_agent") ? 8_000  // full new-build; tool-heavy research questions need the same planning room
      : agentType === "fix" || agentType === "backend"        ? 6_000  // crash/API analysis
      : agentType === "db"                                    ? 5_000  // schema design
      : 4_000;                                                         // security, planning, others

    const outputPath = join(WORKSPACE_BASE, ".sessions", sessionId, "agents", agentType, `${taskId}.md`);
    const startMs = Date.now();

    // ── Tool round-trip loop ────────────────────────────────────────────────
    // Without tools enabled, `wantsTools` below is always false (the model was
    // never offered any to request), so this executes exactly once — byte-for-
    // byte the same single dispatch behavior every existing call site had
    // before this loop existed.
    let fullContent = "";
    let lastRoundContent = "";
    let turnsExhausted = false;
    let budgetExhausted = false;
    let totalInputTokens = 0;
    // Resolved ONCE for this dispatch: the request and the cost must name the
    // same model, or every figure recorded about this dispatch is wrong
    // (MODEL_PRICING is an exact lookup that falls through to a guess).
    const routed = resolveDispatchModel({
      agentType,
      provider: effectiveProvider,
      configuredModel:
        effectiveProvider === "modal"
          ? (config.LLM_MODEL_NAME ?? config.MODAL_MODEL_NAME ?? model)
          : model,
      smallModel: config.LLM_SMALL_MODEL_NAME,
    });
    if (routed.usedSmall) {
      logger.info(
        { sessionId, agentType, model: routed.model },
        "Closed-question dispatch routed to the small model",
      );
    }
    let totalCachedInputTokens = 0;
    // Each compaction rewrites earlier rounds, so it is the event that breaks
    // the cached prefix. Counted here because it is the only place that knows.
    let compactions = 0;
    let cacheFigureReported = false;
    let totalCacheWriteTokens = 0;
    let totalOutputTokens = 0;
    const allToolCalls: Array<{ id: string; name: string; arguments: string }> = [];
    const toolOutcomes: Array<{ name: string; ok: boolean }> = [];
    const allMcpToolCalls: Array<{ id: string; name: string; serverName: string; isError: boolean }> = [];
    let requestedWriteAction = false;
    let loopCostUsd = 0;
    // What research look-ups spent inside this dispatch. Their own dispatches
    // charge it; it is added to the cost returned so the build's record and
    // the outer ceiling checks see the whole of what this turn spent.
    let subDispatchCostUsd = 0;
    let lastStopReason: string | undefined;
    let roundsUsed = 0;
    // One object for the whole loop: the model is expected to check, repair and
    // check again, so each call overwrites the last and the final value is the
    // state the build actually ended in.
    const gateResults: {
      checkPage?: PageGateOutcome;
      checkTypes?: GateOutcome;
      checkTests?: TestGateOutcome;
      writesAfterCheckPage?: number;
      writesAfterCheckTypes?: number;
      writesAfterCheckTests?: number;
      pageFailure?: PageFailureSummary | undefined;
      testFailure?: TestFailureSummary | undefined;
      layoutFindings?: LayoutFinding[] | undefined;
      emptyStateFindings?: EmptyStateFinding[] | undefined;
    } = {};
    // A surface with no preview cannot run the page gate at all, so it reads
    // "unavailable" from the start — decided by the CALLER from the driver,
    // before any evidence exists, never by the model (bite 23). `unavailable`
    // and not `not-applicable`: the work may well render; nothing here can
    // look, and the record must say unverified rather than "did not apply".
    if (options.noPreview === true) gateResults.checkPage = "unavailable";
    // Whether this build has already paid for the in-loop suite run. Once per
    // build, whatever the result — see the long note at the call site.
    const testsRunAtBreak = { value: false };
    // The type check at the same break, and what it said. NOT once per build:
    // a fail the model then edits is stale, and re-measuring it is free
    // (no model money), while objecting to it again would spend a round on a
    // verdict about code that is gone. Bounded anyway, by MAX_GATE_NUDGES.
    const typesAtBreak: { errors: string | undefined } = { errors: undefined };
    // Shared across every tool call in this dispatch, so the counters above
    // count the whole build rather than one round.
    // Carries the previous render sweep so a repeat sweep reports only what
    // moved. One object for the whole loop, same reasoning as gateResults.
    const lastRender: { report: RenderReport | null } = { report: null };
    // Once per build — see ToolContext.interactionsProbed.
    const interactionsProbed = { value: false };
    const authzProbed = { value: false };
    const inputsProbed = { value: false };
    // Every API request the app makes this build, from all three browser runs.
    // Created HERE and not per tool call: a contract is a property of the
    // build, and without this store recordApiTraffic has nowhere to put
    // anything and every one of its callers silently does nothing.
    const apiTraffic: { value: Exchange[] } = { value: [] };
    const journeyEvidence: {
      value: { steps: JourneyStep[]; report: JourneyReport; writeCountAtRun: number } | null;
    } = { value: null };
    const writeCounter = { value: 0 };
    const churn = { added: 0, removed: 0, created: 0, replaced: 0, edited: 0, deleted: 0 };
    const deadCode = { called: false, unusedImports: 0, unreferencedExports: 0, neverRendered: 0 };
    const selfTools = { authored: 0, testFailed: 0, ran: 0, unverifiedRuns: 0, refused: 0 };
    const verification = {
      api: { called: false, mismatches: 0, endpointsMissed: 0 },
      authz: { called: false, openEndpoints: 0, probed: 0 },
      inputs: { called: false, findings: 0, probed: 0 },
      tenancy: { called: false, findings: 0 },
      persistence: { called: false, findings: 0, neverReadBack: 0, confirmed: 0, truncated: false },
    };
    const review = {
      called: false, deep: 0, total: 0, unreviewed: 0, findings: 0, dropped: 0, costUsd: 0,
    };

    // Agentic builds need many more turns than a context-gathering tool call —
    // the model is writing, looking at the result and repairing, which is
    // several round-trips by design. The costGuard below is the real budget;
    // this cap only stops a model that never declares itself finished.
    const maxRounds = roundCap(agenticBuild, options.maxRounds, config.AGENTIC_MAX_TURNS, options.queryMode === true);
    // A question gets one round past its tool rounds, to answer in: the tools
    // of round maxRounds still run, their results arrive with
    // LAST_TOOL_ROUND_NOTE, and only a model that calls tools AGAIN after that
    // is cut off. Every other dispatch ends exactly where it always did.
    const lastRound = maxRounds + (options.queryMode ? 1 : 0);
    const generatedFiles: Record<string, string> = {};
    const deletedFiles = new Set<string>();
    const pseudoToolCalls: string[] = [];
    // Screenshots a tool took for the model to LOOK at (F2). Drained into the
    // next user turn after each round; only ever filled when the provider has
    // been shown to accept images.
    const pendingImages = { value: [] as Array<{ mediaType: string; dataBase64: string; label: string }> };
    let pseudoCorrected = false;
    // One failure-only retry: a round that ran tools and then stopped without
    // writing ANY content leaves the caller an empty reply — the chat showed a
    // bare "Done." instead of the repos list the model had just gathered
    // (production, 2026-11-04). Nudge once, never loop on it.
    let nudgedForEmptyAnswer = false;
    // One nudge per dispatch, for the same reason as the one above: a model
    // that ignores the first will ignore the second, and the loop must not be
    // able to spend the cost ceiling arguing with itself. See
    // `unfinished-gates.ts` for why bounded beats forbidden here.
    // How many times the model has been handed its own failing gate back.
    // A COUNT rather than a flag: the first nudge asks it to look again, the
    // second asks it to write down why it cannot fix it. Still bounded, and
    // bounded is the point — "may not finish while a gate is failing" is
    // unbounded and spends the owner's ceiling on a build nobody can fix
    // (CLAUDE.md bite 28).
    let gateNudges = 0;

    // What the model works out, kept outside the tool results so compaction
    // cannot shorten it. See build-notes.ts.
    const buildNotes = new BuildNotes();
    // Guarded: an event sink must never be able to fail a build.
    const emitEvent = (event: BuildEvent): void => {
      if (!options.onEvent) return;
      try { options.onEvent(event); } catch { /* evidence, not part of the build */ }
    };
    const checkpoints = new Map<string, Checkpoint>();

    for (let round = 1; round <= lastRound; round++) {
      if (round > 2 && messages.length > 6) {
        const contextCap = config.AGENTIC_CONTEXT_TOKENS;
        const compacted = ContextCompactor.compact(
          messages, contextCap, config.AGENTIC_KEEP_RECENT_ROUNDS,
        );
        if (compacted.didCompact) {
          compactions += 1;
          logger.info(
            { sessionId, round, tokensBefore: compacted.tokensBefore, tokensAfter: compacted.tokensAfter },
            "Context compacted before dispatch",
          );
          messages = compacted.compactedMessages;
          if (compacted.tokensAfter > contextCap) {
            logger.warn(
              { sessionId, tokensBefore: compacted.tokensBefore, tokensAfter: compacted.tokensAfter },
              "Context remains above the compaction target because the immutable prompt and latest tool round were retained",
            );
          }
        }
      }
      roundsUsed = round;
      emitEvent({ type: "turn/start", round });

      // Every round's tool list goes through ONE budget, because the provider
      // enforces one: Azure/OpenAI rejects a `tools` array longer than 128
      // (measured 2026-12-08, HTTP 400 array_above_max_length at 159). The
      // per-category MCP caps above cannot see each other or the native tools,
      // so they were two correct limits adding up to an impossible total — and
      // more write definitions are appended after them. Native tools are never
      // the thing to drop; MCP spends what is left, ranked by relevance.
      const allNativeDefs = options.queryMode
        ? [...TOOL_DEFINITIONS, ...AGENTIC_BUILD_TOOLS]
        // Self-authored tools ride with the agentic path and only with the
        // flag on: they are useless without a sandbox to test in, and they
        // cost model turns, so a build that is not driving its own tools
        // should not be offered them. Never in queryMode — a code review
        // has no business writing a tool.
        : [
            ...TOOL_DEFINITIONS,
            ...(agenticBuild ? AGENTIC_BUILD_TOOLS : []),
            ...(agenticBuild && config.SELF_TOOLS_ENABLED ? SELF_AUTHORED_TOOLS : []),
          ];
      // The terminal's agent gets an ALLOW-LIST of the tools that work in the
      // user's own folder (local-agent-tools.ts has why each is in or out).
      // The local list also carries the tools that exist only there, and the
      // local wording for a tool whose web description would be false here.
      // Self-authored tools are added for the local agent whatever the web's
      // flag says — on by default on the user's machine — and `locallyAllowed`
      // decides, so the off switch and the allow-list are one test.
      const nativeDefs = dropUnconnectedServiceTools(
        agentType === "local_agent"
          ? [...allNativeDefs, ...LOCAL_ONLY_TOOLS, ...(options.queryMode ? [] : SELF_AUTHORED_TOOLS.filter((d) => !allNativeDefs.some((n) => n.name === d.name)))]
              .filter((d) => locallyAllowed(d.name))
              .map((d) => (LOCAL_TOOL_DESCRIPTIONS[d.name] ? { ...d, description: LOCAL_TOOL_DESCRIPTIONS[d.name]! } : d))
          : allNativeDefs,
        // A lookup that can only answer "not connected" is not offered
        // (service-tools.ts).
        options.serviceCredentials,
      ).filter((d) => !(options.sandboxAbsent && agentType !== "local_agent" && SANDBOX_ONLY_TOOLS.has(d.name)))
        // A model that cannot take images is not offered a tool whose only
        // output is one: it would fail the next request (vision.ts).
        .filter((d) => d.name !== "view_image" || visionSupported());
      const mcpDefs = options.queryMode ? readToolDefs : [...writeProxyDefs, ...readToolDefs];

      let roundTools: typeof TOOL_DEFINITIONS | undefined;
      let toolBudget: ReturnType<typeof fitToolBudget> | undefined;
      if (enableTools) {
        // queryMode's task filter runs FIRST — it decides what a code review is
        // allowed to see at all, which is a narrower question than what fits —
        // and the budget then applies to whatever survived it.
        const mcpNames = new Set(mcpDefs.map((t) => t.name));
        const offered = options.queryMode
          ? ToolDisclosure.filterForTask(
              [...nativeDefs, ...mcpDefs],
              "code_review_query",
              mcpDefs.map((tool) => tool.name),
            )
          : [...nativeDefs, ...mcpDefs];
        toolBudget = fitToolBudget(
          options.userPrompt ?? "",
          offered.filter((t) => !mcpNames.has(t.name)),
          offered.filter((t) => mcpNames.has(t.name)),
          config.LLM_MAX_TOOLS,
        );
        roundTools = toolBudget.tools;
        if (toolBudget.nativeOverflow > 0) {
          // Not recoverable here, and truncating the build's own tools would
          // hide the cause behind an invented failure. Name it instead.
          logger.error(
            { sessionId, agentType, max: config.LLM_MAX_TOOLS, nativeTools: nativeDefs.length, overflow: toolBudget.nativeOverflow },
            "[tools] native tool definitions alone exceed LLM_MAX_TOOLS — the provider will reject this request",
          );
        }
        if (toolBudget.omitted > 0 || toolBudget.duplicates > 0) {
          mcpToolsOmitted += toolBudget.omitted;
          logger.info(
            { sessionId, agentType, round, sent: roundTools.length, max: config.LLM_MAX_TOOLS, omitted: toolBudget.omitted, duplicates: toolBudget.duplicates },
            "[tools] trimmed to the provider's tool ceiling",
          );
        }
      }

      const gatewayRequest = {
        model,
        ...(routed.usedSmall ? { modelOverride: routed.model } : {}),
        messages, maxTokens, thinkingBudget,
        tools: roundTools,
        // Telemetry only. The gateway records the transport, the model and the
        // effort it ACTUALLY sent against this session (dispatch-record.ts), so
        // a build can say what it ran on instead of being inferred from which
        // warnings failed to appear.
        sessionId,
      };
      // What the model was ACTUALLY offered this round. Three different models
      // have now returned zero tool calls with tools supposedly in the request,
      // which points at the request rather than the models — and nothing so far
      // logs what was really sent, so this is guesswork until it does.
      logger.info(
        {
          sessionId,
          agentType,
          round,
          provider: effectiveProvider,
          agenticBuild,
          toolsSent: gatewayRequest.tools?.map((t) => t.name) ?? [],
        },
        "Gateway request: tools offered",
      );

      const stream = effectiveProvider === "modal"
        ? modalStream(gatewayRequest, streamTimeoutMs)
        : this.gateway.stream(gatewayRequest, streamTimeoutMs);

      let streamResult: StreamResult;
      try {
        streamResult = await handleAgentStream(
          stream as unknown as AsyncGenerator<HandlerStreamChunk>,
          // usageCategory is passed because narration is decided from it:
          // every repair loop dispatches as agentType "frontend", so only this
          // field separates the build the user is watching from an internal
          // fix-up whose prose was never written for them (stream-handler.ts,
          // NARRATING_USAGE_CATEGORIES).
          { sessionId, agentType, taskId, outputPath, wsServer: buildReporter(), usageCategory, ...(options.researchDepth !== undefined ? { silent: true } : {}) },
        );
      } catch (err) {
        await usageLedger().fail(taskId, String(err)).catch(() => undefined);
        throw err;
      }

      fullContent += streamResult.content;
      lastRoundContent = streamResult.content;
      totalInputTokens += streamResult.inputTokens;
      totalCachedInputTokens += streamResult.cachedInputTokens;
      cacheFigureReported = cacheFigureReported || streamResult.cacheFigureReported;
      totalCacheWriteTokens += streamResult.cacheWriteTokens;
      totalOutputTokens += streamResult.outputTokens;
      lastStopReason = streamResult.stopReason;
      allToolCalls.push(...streamResult.toolCalls);
      allMcpToolCalls.push(...streamResult.mcpToolCalls);
      if (streamResult.toolCalls.some((tc) => tc.name === "request_write_action")) {
        requestedWriteAction = true;
      }

      // In-loop cost check — the outer cumulativeCostUsd checks in build.ts
      // only run BETWEEN dispatch() calls, so without this a runaway loop
      // inside one dispatch could spend past MAX_BUILD_COST_USD before any
      // outer checkpoint gets a chance to see it. This makes the round-trip
      // cap the primary spend bound during the loop, not just an anti-hang guard.
      if (costGuard) {
        loopCostUsd += this.tracker.computeUsage(
          effectiveProvider === "modal"
            ? (config.LLM_MODEL_NAME ?? config.MODAL_MODEL_NAME ?? "openai-compatible")
            : model,
          streamResult.inputTokens, streamResult.outputTokens, streamResult.cachedInputTokens,
          streamResult.cacheWriteTokens,
        ).costUsd;
        if (costGuard.cumulativeUsd + loopCostUsd >= costGuard.maxUsd) {
          // Reaching the ceiling is only an incomplete build when the model
          // still asked for tools. A normal final text response that happens
          // to consume the last available budget is still a completed turn.
          budgetExhausted =
            streamResult.stopReason === "tool_use" && streamResult.toolCalls.length > 0;
          if (budgetExhausted) {
            // The stream already announced these tool calls to the UI, but
            // they are deliberately not executed after the budget is reached.
            // Close their pending indicators rather than leaving a spinner
            // attached to a build that has already stopped.
            if (options.researchDepth === undefined) emitCancelledToolCalls(
              sessionId,
              streamResult.toolCalls,
              "the build reached its spending limit before this step ran",
            );
          }
          logger.warn(
            {
              sessionId,
              agentType,
              round,
              loopCostUsd,
              cumulativeUsd: costGuard.cumulativeUsd,
              maxUsd: costGuard.maxUsd,
              budgetExhausted,
            },
            "Tool loop: cost ceiling reached mid-loop — stopping",
          );
          break;
        }
      }

      emitEvent({
        type: "turn/end",
        round,
        costUsd: this.tracker.computeUsage(
          effectiveProvider === "modal"
            ? (config.LLM_MODEL_NAME ?? config.MODAL_MODEL_NAME ?? "openai-compatible")
            : model,
          streamResult.inputTokens, streamResult.outputTokens, streamResult.cachedInputTokens,
          streamResult.cacheWriteTokens,
        ).costUsd,
      });

      const wantsTools = streamResult.stopReason === "tool_use" && streamResult.toolCalls.length > 0;

      // A round that TYPED a tool call made no tool call. The markup never
      // reached the user (stream-handler filters it), but the round produced
      // nothing else either — no fences, no tool_use — so breaking here ends
      // the build on a turn where the model believed it was using a tool.
      // Correct it once and let it try again; bounded to a single retry and
      // still inside the cost guard above. A round that typed markup AND wrote
      // files is left alone: that one has usable output and a retry would only
      // cost a round.
      if (streamResult.pseudoToolNames.length > 0) {
        for (const n of streamResult.pseudoToolNames) {
          if (!pseudoToolCalls.includes(n)) pseudoToolCalls.push(n);
        }
      }
      if (
        !wantsTools &&
        streamResult.pseudoToolNames.length > 0 &&
        !pseudoCorrected &&
        round < lastRound &&
        !/```/.test(streamResult.content)
      ) {
        pseudoCorrected = true;
        logger.warn(
          { sessionId, agentType, round, typed: streamResult.pseudoToolNames },
          "Tool loop: the model typed tool-call syntax instead of calling a tool — correcting once",
        );
        messages.push({
          role: "assistant",
          // historyText: the model's own turn with its thinking tags intact —
          // MiniMax's M-series requires the interleaved reasoning to be
          // preserved when the turn is replayed into the next round.
          content: streamResult.historyText || streamResult.content || "(no output)",
        });
        messages.push({ role: "user", content: PSEUDO_TOOL_CORRECTION });
        continue;
      }

      if (!wantsTools) {
        // Model is done — this round's content is final. Unless the round
        // produced NOTHING (no text, no files): reasoning-only turns happen
        // when a model announces its plan and then stops. Ask it once to write
        // the answer it just gathered instead of ending on an empty turn.
        if (!streamResult.content && round < lastRound && !nudgedForEmptyAnswer && enableTools) {
          nudgedForEmptyAnswer = true;
          logger.warn(
            { sessionId, agentType, round },
            "Tool loop: round ended with no content — nudging once for a written answer",
          );
          messages.push({
            role: "user",
            content:
              "Your last turn ended without any written output. Write your answer to the user now: report what you found or did, in plain markdown. Do not call more tools unless something is genuinely still missing.",
          });
          continue;
        }

        // The model ran a gate itself, read the failure, and ended the turn
        // anyway — `checkPage: "fail"` on twelve of the fourteen builds since
        // 2026-11-10, none of which hit the turn cap or the cost ceiling. So
        // hand it its own verdict back, ONCE. What is and is not an objection
        // (and why unbounded refusal would be worse) is in unfinished-gates.ts.
        if (round < maxRounds && gateNudges < MAX_GATE_NUDGES && enableTools) {
          // The suite — run HERE, once, before the objections are computed.
          //
          // Until 2026-12-14 nothing in this loop ever set `checkTests`.
          // `run_tests` was its only writer and it was deleted on 2026-12-09 as
          // a verdict tool, which was right for the model; what nobody noticed
          // is that it left `unfinishedGates`' `checkTests === "fail"` branch
          // and the gate emit below as code that could not run. The server's
          // own `npx vitest run` happens AFTER this loop, so a failing suite
          // reached the receipt having never been shown to the thing that
          // could fix it. On build 9275a67b that is exactly what happened: the
          // model ran ONE test file, read a pass, reported "the bag tests,
          // type check, and production build pass", and the project-wide run
          // afterwards said fail.
          //
          // Cost, stated rather than hidden: on a build that HAS tests this is
          // a second `npx vitest run` in the sandbox — no model money, but
          // real seconds. The post-loop run stays the gate of record, because
          // the model may write again after this nudge and a verdict about
          // code it has since changed is the staleness bug this file already
          // fought once. `hasTestFiles` keeps every build without a suite
          // paying nothing at all, which is most of them.
          if (
            options.runProjectTests &&
            !testsRunAtBreak.value &&
            gateResults.checkTests === undefined &&
            hasTestFiles(Object.keys(currentProjectFiles(options.projectFiles, generatedFiles, deletedFiles)))
          ) {
            // Set before the await, not after: the run can throw, and a retry
            // on the second nudge would pay for the same measurement twice.
            testsRunAtBreak.value = true;
            const tests = await options.runProjectTests().catch((err: unknown) => {
              logger.warn({ sessionId, round, err }, "Tool loop: the in-loop test run failed — tests stay unverified here");
              return null;
            });
            // "unavailable" records nothing, exactly as the post-loop site
            // does: a gate that could not run is not a gate that passed.
            if (tests && tests.outcome !== "unavailable") {
              gateResults.checkTests =
                tests.outcome === "none" ? "none" : tests.outcome === "passed" ? "pass" : "fail";
              const summary = summariseTestFailures(tests);
              if (summary) gateResults.testFailure = summary;
              else delete gateResults.testFailure;
              emitEvent({ type: "verification/result", gate: "tests", status: gateResults.checkTests });
              logger.info(
                { sessionId, round, verdict: gateResults.checkTests, detail: testFailureLine(summary) },
                "Tool loop: ran the project's test suite before accepting that the build is finished",
              );
            }
          }
          if (
            options.runProjectTypeCheck &&
            (gateResults.checkTypes === undefined ||
              (gateResults.checkTypes === "fail" && (gateResults.writesAfterCheckTypes ?? 0) > 0)) &&
            Object.keys(currentProjectFiles(options.projectFiles, generatedFiles, deletedFiles)).some(
              (p) => /\.(tsx?|mts|cts)$/.test(p) || p.endsWith("tsconfig.json"),
            )
          ) {
            const types = await options.runProjectTypeCheck().catch((err: unknown) => {
              logger.warn({ sessionId, round, err }, "Tool loop: the in-loop type check failed — types stay unverified here");
              return null;
            });
            if (types && types.unavailable !== true) {
              gateResults.checkTypes = types.ok ? "pass" : "fail";
              gateResults.writesAfterCheckTypes = 0;
              typesAtBreak.errors = types.ok ? undefined : typeErrorLines(types.issues);
              emitEvent({ type: "verification/result", gate: "types", status: gateResults.checkTypes });
              logger.info(
                { sessionId, round, verdict: gateResults.checkTypes, errors: types.issues.length },
                "Tool loop: type-checked the project before accepting that the build is finished",
              );
            }
          }
          const objections = unfinishedGates(gateResults, {
            // The same single rule the tools use, not a copy of it.
            pageApplies: pageGateApplies({
              taskProducesApp: options.taskProducesApp,
              generatedFiles,
            }),
            wrote: Object.keys(generatedFiles).length > 0,
          });
          // The free checks, run HERE rather than only in build.ts's repair
          // dispatches after the loop. They cost nothing — no model call, no
          // sandbox, no network — so this runs on the in-memory file set
          // synchronously, at the one moment the model can still act on the
          // answer. A finding from a partial set is still a real finding; it is
          // an ABSENCE that a partial set cannot prove, and nothing here reads
          // the absence as anything (see analysis-source.ts for the version of
          // this argument that the tools needed).
          //
          // NOT for the terminal's agent (phase 2, M2). There this set is only
          // what THIS turn wrote, inside a repository whose other files the
          // record never held — so "nothing imports app/page.tsx" is an
          // absence the set cannot prove, and the mock end-to-end run showed
          // it nudging twice on a correct one-file change. On a real model
          // that is money spent chasing a phantom. The same analysers are
          // offered to that agent as tools, which read the whole project off
          // the disk and say what they read.
          const freeChecksApply = Object.keys(generatedFiles).length > 0 && agentType !== "local_agent";
          // What is on disk, so an import of a template file is not reported
          // missing. Not known → imports are not checked (see presentPaths).
          const onDisk =
            freeChecksApply && options.presentPaths
              ? await options.presentPaths().catch((err: unknown) => {
                  logger.warn({ sessionId, round, err }, "Tool loop: could not list the project's files — imports are not checked at this gate");
                  return null;
                })
              : null;
          const freeFindings = freeChecksApply
            ? deterministicObjection(
                currentProjectFiles(options.projectFiles, generatedFiles, deletedFiles),
                onDisk,
              )
            : null;
          let nudge = gateNudgeMessage(
            objections,
            gateResults.pageFailure,
            gateNudges + 1,
            freeFindings,
            gateResults.testFailure,
            typesAtBreak.errors,
          );
          if (nudge === null && options.finishObjection) {
            nudge = await options.finishObjection(gateNudges + 1).catch((err: unknown) => {
              logger.warn({ sessionId, round, err }, "Tool loop: the finish check could not run — the turn ends unverified");
              return null;
            });
          }
          if (nudge) {
            gateNudges += 1;
            logger.warn(
              {
                sessionId,
                agentType,
                round,
                gates: objections.map((g) => `${g.gate}:${g.state}`).join(","),
                freeFindings: freeFindings?.count ?? 0,
                nudge: `${gateNudges + 1}/${MAX_GATE_NUDGES}`,
              },
              "Tool loop: the model finished while a gate it ran disagrees — nudging",
            );
            messages.push({
              role: "assistant",
              // Same reason as the pseudo-tool correction above: the model's
              // own turn goes back with its thinking tags intact, and without
              // it the nudge would be a second consecutive user message
              // arguing with a claim that is no longer in the conversation.
              content: streamResult.historyText || streamResult.content || "(no output)",
            });
            messages.push({ role: "user", content: nudge });
            continue;
          }
        }
        break; // model is done — this round's content is final
      }

      if (round === lastRound) {
        // Used the last allowed round and still wants more — stop instead of
        // executing/continuing, same "surface it, don't loop forever" pattern
        // every other bounded fix loop in this codebase already uses.
        turnsExhausted = true;
        logger.warn({ sessionId, agentType, round }, "Tool loop: max round-trips reached — proceeding with partial context");
        // Close out the tools the model just asked for. The client shows a
        // spinner from build:tool_call and clears it on build:tool_result —
        // and breaking here skips execution, so those results never came and
        // the last tool spun forever on a finished build. Whoever reads this
        // next: these emits are the only thing that ends that spinner.
        if (options.researchDepth === undefined) emitCancelledToolCalls(
          sessionId,
          streamResult.toolCalls,
          "the build reached its work-turn limit before this step ran",
        );
        break;
      }

      // Replay the assistant's turn (text + the tool_use block(s) it made),
      // execute each tool, then supply the results as the next user turn.
      const assistantBlocks: MessageContentBlock[] = [];
      // Reasoning items FIRST, and that order is not cosmetic. On the
      // Responses API the reasoning for a turn is an output item of its own
      // that precedes the message and the function_call it led to, and the API
      // drops an item whose surrounding items no longer match the turn that
      // produced it — reported back as `prefix_mismatch`. Putting them after
      // the tool calls would be exactly that mismatch, which fails silently:
      // the request succeeds, the thinking is simply gone.
      //
      // Empty on every other path, so no caller needs to know which transport
      // ran. Durable across compaction BY CONSTRUCTION, for the reason bite 35
      // names — but that argument now has a fourth block type to cover, so
      // context-compactor.ts's case re-states it rather than inheriting it.
      for (const item of streamResult.reasoningItems) {
        assistantBlocks.push({ type: "reasoning_item", item });
      }
      // Same reasoning as the pseudo-tool replay above: the assistant turn is
      // replayed with its thinking tags intact so the next round sees the
      // model's complete prior output, the way it wrote it.
      if (streamResult.historyText || streamResult.content) {
        assistantBlocks.push({ type: "text", text: streamResult.historyText || streamResult.content });
      }
      for (const tc of streamResult.toolCalls) {
        let input: unknown = {};
        try { input = JSON.parse(tc.arguments || "{}"); } catch { /* executeTool re-parses and reports the same error */ }
        assistantBlocks.push({ type: "tool_use", id: tc.id, name: tc.name, input });
      }
      messages.push({ role: "assistant", content: assistantBlocks });

      const resultBlocks: MessageContentBlock[] = [];
      // Notes written during THIS round, waiting to be placed in the message
      // below. note_finding fills this; nothing else reads it.
      const notesPending: Array<{ note: BuildNote; index: number }> = [];
      // Reset per-round: the fail-all-on-first-deny rule applies within a single
      // model response's tool list, not across rounds. A new round is a new model
      // turn that can issue fresh write requests if earlier ones were approved.
      const writeDenied = { value: false };
      for (const tc of streamResult.toolCalls) {
        emitEvent({ type: "tool/call", name: tc.name, round });
        // Snapshots for the event stream: what this one tool changed, so a
        // write that lands after a gate is recorded in that ORDER rather than
        // inferred later from a mutable object with one slot per gate.
        // References, not copies — a handler assigns a new string on write, so
        // identity is enough and nothing large is duplicated per tool call.
        const filesBefore = new Map(Object.entries(generatedFiles));
        const deletedBefore = new Set(deletedFiles);
        // The gate verdicts as they stood BEFORE this tool ran, so the emit
        // below can report the ones that changed. See the note at that emit.
        const gatesBefore = {
          page: gateResults.checkPage,
          types: gateResults.checkTypes,
          tests: gateResults.checkTests,
        };
        // A model can name a tool it was not offered. On the user's own
        // machine that is refused here, not left to a handler that assumes
        // the web product's sandbox.
        // A tool from one of the user's own MCP servers (P2) is not on the
        // native allow-list by name, but it IS offered: it is in a registry the
        // classifier built, and executeTool takes it through the same read path
        // or approval gate as on the web.
        const offeredMcp = readMcpRegistry.has(tc.name) || writeProxyRegistry.has(tc.name);
        // And on EVERY surface, a tool that was not in this round's list is not
        // run. The model names tools it was never offered — from training, or
        // from an earlier turn's history — and executeTool would run any
        // registered handler: a read-only code-review turn that named
        // write_files or deploy_app got them (found 2026-12-24). What a round
        // offers is the decision; a name is not a grant.
        const offeredThisRound = roundTools === undefined || roundTools.some((t) => t.name === tc.name);
        const result = agentType === "local_agent" && !locallyAllowed(tc.name) && !offeredMcp
          ? notOfferedLocally(tc.name)
          : !offeredThisRound
            ? notOfferedThisRound(tc.name, roundTools ?? [])
          : await executeTool(tc.name, tc.arguments, {
          contextFiles,
          sessionId,
          workspaceDir,
          projectFiles: options.projectFiles,
          ...(options.projectFilesAreSavedCopy ? { projectFilesAreSavedCopy: true } : {}),
          projectSkillDir: options.projectSkillDir,
          writeMcpRegistry: writeProxyRegistry,
          readMcpRegistry,
          writeDenied,
          toolCallId: tc.id,
          ...(options.queryMode ? { queryMode: true } : {}),
          // research spends out of THIS dispatch's ceiling, and the parent's
          // loop must see what it spent or the two together pass the limit.
          ...(costGuard
            ? {
                spend: {
                  remainingUsd: () => Math.max(0, costGuard.maxUsd - costGuard.cumulativeUsd - loopCostUsd),
                  spentUsd: () => costGuard.cumulativeUsd + loopCostUsd,
                  add: (usd: number) => {
                    if (Number.isFinite(usd) && usd > 0) { loopCostUsd += usd; subDispatchCostUsd += usd; }
                  },
                },
              }
            : {}),
          ...(options.researchDepth !== undefined ? { researchDepth: options.researchDepth } : {}),
          agentType,
          provider: options.provider ?? "modal",
          ...(options.userId !== undefined ? { userId: options.userId } : {}),
          ...(agenticBuild || options.queryMode
            ? {
                projectId,
                buildNotes: { notes: buildNotes, round, pending: notesPending },
                requireInitialContent,
                requireCollectionSurface,
                taskProducesApp: options.taskProducesApp,
                generatedFiles,
                deletedFiles,
                checkpoints,
                onLog: options.onSandboxLog,
                gateResults,
                lastRender,
                journeyEvidence,
                interactionsProbed,
                authzProbed,
                inputsProbed,
                apiTraffic,
                pendingImages,
                writeCounter,
                churn,
                deadCode,
                selfTools,
                verification,
                review,
                dispatcher: this,
              }
            : {}),
          ...(enableTools
            ? {
                // Connected-service context used to ride only the query/agentic
                // branch, so integrations_status returned "no summary attached"
                // on plain builds and vercel_query had no token. These fields are
                // harmless on every tools-enabled dispatch, so they ride all of
                // them now.
                userId: options.userId,
                provider: effectiveProvider,
                gitHubToken: options.gitHubToken,
                serviceCredentials: options.serviceCredentials,
                connectedServices: options.connectedServices,
                ...(options.deploy === undefined ? {} : { deploy: options.deploy }),
              }
            : {}),
        }).catch(
          (err) => `Error: tool execution failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        const toolOk = !toolResultFailed(result);
        emitEvent({ type: "tool/result", name: tc.name, ok: toolOk, round });
        toolOutcomes.push({ name: tc.name, ok: toolOk });

        // A gate's verdict, at the moment it was given — emitted because the
        // verdict CHANGED, not because a particular tool was called.
        //
        // This used to read `if (tc.name === "check_page" && ...)`, one branch
        // per gate tool, and it had a hole that outlived the tools themselves.
        // The page sweep rides along with every write (`write-files.ts` calls
        // `runPageSweep` whenever `autoCheckReason` says the verdict is missing
        // or stale) and that path sets `gateResults.checkPage` without being
        // `check_page` — so on the common build, the one where the model never
        // asked for the gate, the sweep ran, recorded a verdict, and the
        // product's checks card was told NOTHING. The verdict reached
        // `build_outcome` and never reached the user.
        //
        // Now the three gate tools are deleted (see tools.ts) and the automatic
        // sweep is the only writer, so name-matching would emit nothing at all.
        // Comparing before and after is both the fix for the old hole and the
        // only thing that still works: whatever sets a verdict, the event
        // follows. GateOutcome excludes "never" — an absent value IS "this gate
        // has not run", which is why a change FROM undefined is worth emitting
        // and a change back to it cannot happen.
        if (gateResults.checkPage && gateResults.checkPage !== gatesBefore.page) {
          emitEvent({ type: "verification/result", gate: "page", status: gateResults.checkPage });
        }
        if (gateResults.checkTypes && gateResults.checkTypes !== gatesBefore.types) {
          emitEvent({ type: "verification/result", gate: "types", status: gateResults.checkTypes });
        }
        if (gateResults.checkTests && gateResults.checkTests !== gatesBefore.tests) {
          emitEvent({ type: "verification/result", gate: "tests", status: gateResults.checkTests });
        }

        // What this tool actually changed. Emitted for ANY tool that touched a
        // file, not only the write tools: the point is that a verdict above is
        // now about code the build no longer has.
        const touched = Object.keys(generatedFiles).filter(
          (path) => filesBefore.get(path) !== generatedFiles[path],
        );
        const gone = [...deletedFiles].filter((path) => !deletedBefore.has(path));
        if (touched.length > 0 || gone.length > 0) {
          const lines = (text: string | undefined): number => (text ? text.split("\n").length : 0);
          emitEvent({
            type: "files/written",
            paths: [...touched, ...gone],
            added: touched.reduce((sum, path) => sum + lines(generatedFiles[path]), 0),
            removed:
              touched.reduce((sum, path) => sum + lines(filesBefore.get(path)), 0) +
              gone.reduce((sum, path) => sum + lines(filesBefore.get(path)), 0),
          });
        }
        // The one place every tool result enters the conversation, so the
        // ceiling belongs here rather than in 47 tools. See
        // tool-result-limit.ts for why compaction cannot do this job.
        resultBlocks.push({
          type: "tool_result",
          tool_use_id: tc.id,
          content: capToolResult(result, config.AGENTIC_TOOL_RESULT_CHARS, tc.name),
        });

        // What to SHOW for this call. Diffs come from the snapshot taken at
        // :753 against the files as they now are, so they describe what the
        // tool actually applied rather than what the model asked for — a tool
        // can refuse or clamp a request, and the two are not the same thing.
        const shown: FileDiff[] = [];
        let shownBytes = 0;
        let shownAdded = 0;
        let shownRemoved = 0;
        for (const path of touched) {
          const before = filesBefore.get(path);
          if (before === undefined) {
            // A file that did not exist is a creation, not an edit: the whole
            // thing is new, and a diff against nothing reads as noise.
            shownAdded += (generatedFiles[path] ?? "").split("\n").length;
            continue;
          }
          const diff = diffFile(path, before, generatedFiles[path] ?? "");
          if (!diff) continue;
          shownAdded += diff.added;
          shownRemoved += diff.removed;
          // Budgeted: these events are buffered in Redis and stored per
          // message, so a build that rewrites twenty files must not carry
          // twenty diffs through both.
          const size = JSON.stringify(diff.hunks).length;
          if (shown.length < 4 && shownBytes + size <= 12_000) {
            shown.push(diff);
            shownBytes += size;
          }
        }
        for (const path of gone) {
          shownRemoved += (filesBefore.get(path) ?? "").split("\n").length;
        }
        const narration = narrateTool(tc.name, tc.arguments);
        const delta = formatLineDelta(shownAdded, shownRemoved);
        // Secrets first, then size. `redactShellOutput` is reused rather than
        // re-implemented: it already knows the shapes (JWTs, gh/sk/AKIA keys,
        // Postgres and Mongo URLs with credentials, private key blocks), and a
        // second list of patterns would be the one that goes stale.
        const resultText = clipStoredResult(redactShellOutput(result).text);

        try {
          // A research sub-dispatch reports to the agent that asked, not to the
          // chat: its calls are neither shown nor stored as the session's own.
          if (options.researchDepth === undefined) buildReporter()?.emitToRoom(sessionId, "build:tool_result", {
            id: tc.id,
            tool: tc.name,
            result: toolResultFailed(result) ? "error" : "success",
            label: narration.label,
            ...(touched.length > 0 ? { paths: touched } : {}),
            ...(gone.length > 0 ? { deleted: gone } : {}),
            ...(delta ? { delta } : {}),
            ...(shown.length > 0 ? { diffs: shown } : {}),
            // WHAT the tool found, not just that it ran. Until 2026-12-07 the
            // stored row held the tool's NAME and nothing else — twelve
            // characters, `github_query` — so a repo review's six successful
            // lookups and its repository ingest left no trace, and a retry
            // could not resume from them, only pay for them again. Redacted
            // and capped here, at the one place every tool's result passes
            // through, so no tool can be added later that skips it.
            ...(resultText ? { resultText } : {}),
            sessionId,
          });
          // Dedicated signal for the generic "no proxy available" case.
          if (tc.name === "request_write_action") {
            buildReporter()?.emitToRoom(sessionId, "build:write_action_declined", {
              message: result,
              sessionId,
            });
          }
        } catch {
          // WS server unavailable — non-fatal, matches the ws() helper's fallback in build.ts
        }
      }
      // Notes the model wrote this round go in as TEXT blocks, and that is the
      // entire mechanism rather than a detail: ContextCompactor rewrites
      // tool_result blocks and replaces image blocks and touches nothing else,
      // so text is beyond its reach BY CONSTRUCTION — nobody can lower a knob
      // and erase a finding. Returning the note as the tool's own result string
      // would have put the one thing meant to survive inside the one thing that
      // gets truncated.
      //
      // Drained AFTER the tool loop rather than beside each call, which looks
      // like a cosmetic choice and is not: Anthropic requires every tool_result
      // block to come at the START of the user message, so a note emitted
      // between two tool results would make the round's message invalid on that
      // path. Production runs the OpenAI-compatible gateway, where it would
      // have worked — which is exactly the kind of difference that ships and
      // then breaks the day a paid plan routes to Anthropic. The screenshot
      // drain below already established this position for text blocks.
      //
      // Appended once, in place, rather than restated every round: a notes
      // block rebuilt at the end of each request would break the cached prompt
      // prefix from its position onward, and that prefix served 89.2% of input
      // tokens on the one build measured.
      while (notesPending.length > 0) {
        const pending = notesPending.shift();
        if (pending) resultBlocks.push({ type: "text", text: renderNoteBlock(pending.note, pending.index) });
      }

      // Any screenshot a tool took this round rides along with the results, as
      // its own image block. The label is the text beside it: an image with no
      // question attached is not an instruction to look at anything.
      if (pendingImages.value.length > 0) {
        if (visionSupported()) {
          for (const shot of pendingImages.value) {
            resultBlocks.push({
              type: "image",
              source: { type: "base64", media_type: shot.mediaType, data: shot.dataBase64 },
            });
            resultBlocks.push({ type: "text", text: `Above: ${shot.label}.` });
          }
        }
        pendingImages.value.length = 0;
      }

      // A question's tool rounds are over: the next request is its answer.
      // Text after the results, for the same Anthropic ordering reason as the
      // notes above.
      if (options.queryMode && round === maxRounds) {
        resultBlocks.push({ type: "text", text: LAST_TOOL_ROUND_NOTE });
      }

      messages.push({ role: "user", content: resultBlocks });
    }

    // Persist the full multi-round transcript at this dispatch's canonical
    // path. handleAgentStream() already wrote each round's own text there
    // (each round overwrites the last), so without this the file on disk
    // would only reflect the final round instead of the full loop.
    await writeFile(outputPath, fullContent, "utf-8").catch((err) => {
      console.error("[dispatcher] Failed to persist full tool-loop transcript:", err);
    });

    // Capture actual project changes once per agentic build. The record is
    // based on changed paths and gate evidence; it never invents a root cause
    // or marks an unchecked build as verified. Memory persistence is best-effort
    // and must never turn a usable build into a failed build.
    const changedMemoryPaths = [
      ...Object.entries(generatedFiles)
        .filter(([path, content]) => options.projectFiles?.[path] !== content)
        .map(([path]) => path),
      ...[...deletedFiles].filter((path) => Boolean(options.projectFiles?.[path])),
    ].slice(0, 100);
    // Not for the terminal's agent: its memory is a file in the user's own
    // folder, written by run-local-agent.ts from `notes` below (M6). This
    // record goes to a database the terminal does not have, and no tool the
    // local agent is offered reads it back — so on that surface it was a
    // failed insert on every turn that changed a file, and a memory nobody
    // could consult even had it succeeded.
    if (agenticBuild && agentType !== "local_agent" && userId && projectId && changedMemoryPaths.length > 0) {
      const requestText = options.userPrompt?.trim() || task.description;
      const lowerRequest = requestText.toLowerCase();
      const changeType: ChangeType = /\b(fix|bug|crash|error|repair)\b/.test(lowerRequest)
        ? "bugfix"
        : /\b(refactor|reorganize|cleanup|clean up)\b/.test(lowerRequest)
          ? "refactor"
          : /\b(schema|architecture|database design|migration)\b/.test(lowerRequest)
            ? "architecture"
            : /\b(dependency|package|upgrade|install)\b/.test(lowerRequest)
              ? "dependency"
              : "feature";
      const gateEntries = [
        ["page", gateResults.checkPage],
        ["types", gateResults.checkTypes],
        ["tests", gateResults.checkTests],
      ] as const;
      const gateSummary = gateEntries.map(([name, status]) => `${name}=${status ?? "not_run"}`).join("; ");
      const gateFailures = gateEntries.filter(([, status]) => status === "fail" || status === "unavailable");
      const staleEvidence =
        (gateResults.writesAfterCheckPage ?? 0) > 0 ||
        (gateResults.writesAfterCheckTypes ?? 0) > 0 ||
        (gateResults.writesAfterCheckTests ?? 0) > 0;
      const fullyVerified =
        gateResults.checkPage === "pass" &&
        gateResults.checkTypes === "pass" &&
        gateResults.checkTests === "pass" &&
        !staleEvidence &&
        !turnsExhausted &&
        !budgetExhausted;
      const hasSomeEvidence = gateEntries.some(([, status]) => status === "pass");
      const verificationStatus: VerificationStatus = fullyVerified
        ? "verified"
        : hasSomeEvidence || gateFailures.length > 0 || staleEvidence || turnsExhausted || budgetExhausted
          ? "partially_verified"
          : "unverified";
      const deletedMemoryPaths = [...deletedFiles].filter((path) => Boolean(options.projectFiles?.[path]));
      const implementationSummary =
        `Changed ${changedMemoryPaths.length - deletedMemoryPaths.length} file(s)` +
        (deletedMemoryPaths.length ? `; deleted ${deletedMemoryPaths.length} file(s)` : "") +
        `: ${changedMemoryPaths.join(", ")}`;
      // The WHY on this record is the model's own notes.
      //
      // It used to be a constant string, and the cost of that was measured on
      // 2026-12-10 against the live table: eight rows, ONE distinct rationale,
      // ONE distinct decision, `root_cause` "unknown" on all eight. The memory
      // persisted, indexed and searched perfectly and held no information, so
      // `search_engineering_decisions` answered every question with eight
      // copies of "no separate design rationale was emitted".
      //
      // `buildNotes` is in scope here (declared at the top of this dispatch)
      // and the model has been writing to it all build through `note_finding`.
      // Nothing extra is dispatched and nothing extra is spent — the notes
      // were simply being dropped when the loop ended.
      const noteRationale = notesAsRationale(buildNotes.list());
      const haveNotes = "rationale" in noteRationale;
      try {
        await EngineeringMemoryManager.recordDecision({
          projectId,
          buildSessionId: sessionId,
          changeType,
          userRequirement: requestText.slice(0, 12_000),
          observedFailure: gateFailures.length
            ? `Verification findings: ${gateFailures.map(([name, status]) => `${name}=${status}`).join(", ")}`
            : null,
          // Only a note the model TAGGED as a diagnosis, and the manager keeps
          // it only on a verified record — an agent hypothesis must not become
          // a stored fact a later build trusts.
          rootCause: haveNotes ? noteRationale.rootCause : null,
          rationale: haveNotes ? noteRationale.rationale : noteRationale.absent,
          decision: haveNotes
            ? `${changeType}: ${changedMemoryPaths.length} file(s) changed, with ${noteRationale.noteCount} recorded finding(s). ${gateSummary}`
            : `${changeType}: ${changedMemoryPaths.length} file(s) changed, no findings recorded. ${gateSummary}`,
          implementation: implementationSummary,
          affectedFiles: changedMemoryPaths,
          verificationResult: `${gateSummary}; stale_evidence=${staleEvidence}; turns_exhausted=${turnsExhausted}; budget_exhausted=${budgetExhausted}`,
          verificationStatus,
          confidence: fullyVerified ? "high" : "low",
          provenance: "dispatcher_auto_capture",
          // "no-notes" is filterable on purpose: a row with no reasoning is a
          // different thing from a row whose reasoning is thin, and the search
          // tool takes a tag.
          tags: ["auto-captured", changeType, verificationStatus, haveNotes ? "has-findings" : "no-findings"],
        });
      } catch (err) {
        logger.warn({ err, projectId, sessionId }, "Engineering memory capture failed; build result is unchanged");
      }
    }

    // Bill against the model that actually served this dispatch. `model` is the
    // Anthropic tier name, which the Modal path never uses, so costing with it
    // looked up the wrong row in MODEL_PRICING (or missed and silently fell
    // back to a guess) on every non-Anthropic build.
    const promptCache = summarisePromptCache({
      inputTokens: totalInputTokens,
      cachedInputTokens: totalCachedInputTokens,
      reported: cacheFigureReported,
      compactions,
      rounds: roundsUsed,
    });
    logger.info({ sessionId, ...promptCache }, promptCache.note);

    // The same resolution the request used. Reading config again here is how
    // a routed dispatch gets costed against the model it did NOT run on.
    const billingModel = routed.model;
    const usage = this.tracker.computeUsage(
      billingModel,
      totalInputTokens,
      totalOutputTokens,
      totalCachedInputTokens,
      totalCacheWriteTokens,
    );
    await usageLedger().complete(taskId, usage).catch((e) => {
      logger.warn({ err: e }, "Failed to record agent task completion");
    });

    // Real usage billing: deduct actualCostUsd × margin from the user's
    // balance now that the dispatch (and every tool round-trip in it) has
    // actually completed. Single hook point covers every dispatch() caller —
    // build.ts's 7 call sites and any future one — without each needing to
    // remember to deduct manually. No userId (e.g. internal/system dispatches)
    // means no billing to do.
    if (userId) {
      await usageLedger().deduct(userId, usage.costUsd, usageCategory);
    }

    return {
      taskId,
      // The model that actually served this dispatch. `model` is the Anthropic
      // tier name, which the Modal path never uses — it sends its own
      // configured model. Reporting the tier name regardless made every log and
      // warning on that path claim "claude-sonnet-5" while the request had gone
      // somewhere else entirely, which is exactly the wrong thing to be told
      // while diagnosing a model's behaviour.
      modelUsed:
        effectiveProvider === "modal"
          ? (config.LLM_MODEL_NAME ?? config.MODAL_MODEL_NAME ?? "openai-compatible")
          : model,
      tierUsed: tier,
      content: fullContent,
      finalContent: lastRoundContent,
      turnsExhausted,
      budgetExhausted,
      rounds: roundsUsed,
      pseudoToolCalls,
      ...(journeyEvidence.value ? { journeyEvidence: journeyEvidence.value } : {}),
      gateResults,
      churn,
      deletedFiles: [...deletedFiles],
      notes: [...buildNotes.list()],
      deadCode,
      selfTools,
      verification,
      review,
      reasoning: "",
      toolCalls: allToolCalls,
      toolOutcomes,
      mcpToolCalls: allMcpToolCalls,
      requestedWriteAction,
      stopReason: lastStopReason,
      generatedFiles,
      outputPath,
      durationMs: Date.now() - startMs,
      promptCache,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      costUsd: usage.costUsd + subDispatchCostUsd,
    };
  }

}

// ── Singleton factory ─────────────────────────────────────────────────────────

let _dispatcher: AgentDispatcher | null = null;

export function getDispatcher(): AgentDispatcher {
  if (_dispatcher === null) {
    _dispatcher = new AgentDispatcher();
  }
  return _dispatcher;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Close the pending indicators of tool calls the model asked for and this loop
 * deliberately did NOT run — the budget ceiling or the round limit stopped it
 * first.
 *
 * `result: "cancelled"`, not `"error"`. Until 2026-12-07 both of these sites
 * sent `"error"`, and the product showed a red "Checking GitHub" for a GitHub
 * call that was never made: the owner reasonably read that as GitHub being
 * broken. A call that did not run is not a call that failed — the same
 * unknown-vs-none rule the gates follow, applied to the UI.
 *
 * `ok: false` is explicit because the recorder's default is the opposite:
 * `ok: data["success"] !== false && data["ok"] !== false` makes an emit that
 * carries neither flag read as a SUCCESS, so these rows were being stored as
 * successful tool calls. That is worse than the red badge — the badge was
 * merely alarming, the row was wrong, and `loadProjectConversation` now reads
 * these rows back into later prompts.
 *
 * Every consumer of a third `result` value must handle it or it is worse than
 * the lie: the client settles a spinner on `build:tool_result` and ignores a
 * value it does not know, which leaves the row spinning forever. See CLAUDE.md
 * bite 24.
 */
function emitCancelledToolCalls(
  sessionId: string,
  toolCalls: readonly { id: string; name: string }[],
  reason: string,
): void {
  for (const tc of toolCalls) {
    try {
      buildReporter()?.emitToRoom(sessionId, "build:tool_result", {
        id: tc.id,
        tool: tc.name,
        result: "cancelled",
        ok: false,
        reason,
        sessionId,
      });
    } catch {
      // WS unavailable — non-fatal, as with every other emit here. The build's
      // incomplete status is recorded independently of the indicators.
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


/**
 * The answer to a call for a tool this round did not offer. Starts with
 * `Error:` so it is recorded as the failure it is, and lists what WAS offered
 * so the next call can be right rather than another guess.
 */
export function notOfferedThisRound(name: string, offered: ReadonlyArray<{ name: string }>): string {
  const names = offered.map((t) => t.name);
  const shown = names.slice(0, 60).join(", ") + (names.length > 60 ? `, and ${names.length - 60} more` : "");
  return (
    `Error: "${name}" is not one of the tools offered in this conversation, so it was not run. ` +
    (names.length > 0 ? `The tools you have: ${shown}.` : "No tools are offered here.")
  );
}

/**
 * Whether a tool's answer means the thing it was asked to do did NOT happen.
 *
 * One rule for the event stream, the recorded row and `toolOutcomes`, which
 * used to test `startsWith("Error:")` in three places. That missed the two
 * other ways an action is refused: the approval gate answers "Denied: …" and,
 * after an earlier refusal in the same round, "Cancelled: …" — so a command the
 * person said no to was recorded as a successful call (found 2026-12-24).
 */
export function toolResultFailed(result: string): boolean {
  return /^(?:Error|Denied|Cancelled):/.test(result);
}

/**
 * Tools that only work inside a RUNNING sandbox: they open a page, probe a
 * server or read its logs there. With no sandbox each can only answer "no
 * sandbox", so — the same rule as an unconnected service's lookup — they are
 * not offered at all (2026-12-24). The honest no-sandbox answer stays behind
 * them for the race where a sandbox dies mid-turn.
 */
export const SANDBOX_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "look_at_page",
  "browser_interact",
  "check_api",
  "check_authz",
  "check_inputs",
  "web_fetch",
  "fetch_reference",
  "read_logs",
  "shell",
]);
