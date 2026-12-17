import { randomUUID } from "node:crypto";
import { WORKSPACE_BASE } from "../workspace-base.js";
import { costCeiling } from "../cost-ceiling.js";
import { buildChecksCard } from "../../verify/checks-card.js";
import { findRegressions, formatRegressionLines, snapshotRows } from "../../verify/regression.js";
import { EVIDENCE_URL_TTL_SECONDS, EVIDENCE_WAIT_MS, readyWithin, screenshotEvidence } from "../../verify/build-evidence.js";
import type { BuildEvidence } from "../../verify/build-evidence.js";
import type { RowSnapshot } from "../../verify/regression.js";
import { Hono } from "hono";
import { z } from "zod";
import { and, eq, desc, isNotNull, inArray } from "drizzle-orm";
import { mkdir, writeFile, readFile, readdir, rm, stat } from "fs/promises";
import { join, dirname, relative, resolve, sep } from "path";
import { db } from "../../db/client.js";
import {
  projects,
  buildSessions,
  agentTasks,
  type BuildOutcome,
  type BuildPlan,
  type CompletionAudit,
  type BusinessContext,
  sharedBrainFiles,
  type BrainFileType,
} from "../../db/schema.js";
import { requireAuth } from "../../auth/middleware.js";
import { AppError } from "../middleware/error-handler.js";
import { getDispatcher } from "../../agents/dispatcher.js";
import { ContextOrchestrator } from "../../context/orchestrator.js";
import { ProjectIndex } from "../../context/project-index.js";
import { currentProjectFiles } from "../../agents/file-deletion.js";
import { tierModel } from "../../agents/model-gateway.js";
import { expandUserPrompt, type FullstackFramework } from "../../agents/prompt-builder.js";
import { detectFrameworkFromFiles } from "../../agents/framework-selection.js";
import { validateSyntax } from "../../agents/syntax-check.js";
import {
  parseFilesFromContent,
  applyParsedFiles,
  findMissingFullstackFiles,
  validateSandpackFiles,
  parseSurgicalEdits,
  applySurgicalEdit,
  stripEditMarkers,
  isBackendFile,
  isSandpackExcluded,
  isEffectivelyEmpty,
  extractBuildSummary,
  type ParsedFile,
} from "../../agents/file-parser.js";
import { buildReporter, type BuildReporter } from "../../websocket/build-reporter.js";
import { logger } from "../logger.js";
import { assertHasBudget, getUserPlan } from "../../build/credits.js";
import { isAdmin } from "../../auth/admin.js";
import { recordUserPrompt } from "../../websocket/message-recorder.js";
import { capturePreviewScreenshot, captureStorage, checkInteractions, checkRender, runJourney, runTests, createPreviewSandbox, killSandbox, hasSandbox, hasSandboxRecord, writeFilesToSandbox, deleteProjectFileFromSandbox, prewarmSandbox, setProjectPreviewEnv, verifyPreview, runTypeCheck, verifyBrowserRender, isTemplateOwnedFile, type PreviewScreenshotViewport } from "../../preview/e2b-service.js";
import { getUserSupabasePreviewCreds, isUserSupabaseConnected, getUserSupabaseMcpAuth, getConnectedMcpServers, getConnectedServicesSummary, getUserVercelDeployToken, getUserVercelTeamId, getUserGitHubToken, getRestProviderCredentials } from "./integrations.js";
import { classifyPromptIntent } from "../../agents/prompt-intent.js";
import { loadProjectConversation } from "../../websocket/message-recorder.js";
import { applySupabaseSchema } from "../../mcp/supabase-mcp.js";
import { config } from "../config.js";
import { declaredTables, fakePersistence, findDataLayerGaps, formatDataLayerForUser, formatDataLayerGaps, queriedTables, schemaRepairInstruction, undeclaredTables } from "../../verify/data-layer.js";
import { extractThreats, formatThreatsForModel, formatThreatsForUser, type ThreatExtractResult, type ThreatRequirement } from "../../verify/threat-model.js";
import { serversForPrompt } from "../../agents/mcp-relevance.js";
import { ANSWER_TIMEOUT_MS, createPendingAnswer } from "../../agents/pending-answers.js";
import {
  buildDatabaseQuestion,
  interpretDatabaseAnswer,
  shouldAskForDatabase,
} from "../database-prompt.js";
import Anthropic from "@anthropic-ai/sdk";
import { generateProjectMemory } from "../../agents/memory-generator.js";
import { generateFileManifest, findOrphanExports, type OrphanExport } from "../../agents/manifest-generator.js";
import { buildBrainSnapshot, contentWithoutDate } from "../../brain/snapshot.js";
import { getBrainManager } from "../../brain/manager.js";
import { blockingSecurityFindings, runSecurityChecksSafely, type SecurityCheck, type FileTree } from "../../verify/security.js";
import { RECOVERABLE_BUILD_STATUSES, hasRecoverableAppEntrypoint } from "../../verify/build-recovery.js";
import { uploadProjectFiles, downloadProjectFiles, signPreviewScreenshot,
  uploadPreviewScreenshot, persistFilesAsWritten } from "../../storage/project-files.js";
import { classifyBuild, type BuildClassification } from "../../agents/build-classifier.js";
import { formatBuildShapeForPrompt, inferExistingDatabase, shouldUseFullstackEdit, type PlanningBuildShape } from "../../agents/build-planner.js";
import { findDeadCode, formatDeadCode, tallyDeadCode, type DeadCodeKind } from "../../verify/dead-code.js";
import { diffBrokenImports, findBrokenImports, formatBrokenImports,
  importRepairSentence } from "../../verify/import-graph.js";
import { findArchitectureGaps, formatArchitectureGaps, type ArchitectureKind } from "../../verify/architecture.js";
import { findFrameworkGaps, formatFrameworkGaps, tallyFrameworkGaps } from "../../verify/framework-rules.js";
import { findPaymentGaps, formatPaymentGaps, tallyPaymentGaps } from "../../verify/payment-rules.js";
import { pickRenderFixFiles } from "../../verify/render-fix-targets.js";
import { auditRepairInstruction, describeRepair, formatFilesForRepair, judgeRepair, repairFilesBlock, planAuditRepair, repairStatusLine, shouldCorrectTypes, typesDecideOutcome, whyNoRepair, MAX_REPAIR_BATCHES, type RepairOutcome, type RepairTypeCheck } from "../../verify/audit-repair.js";
import { BuildEventRecorder } from "../build-events.js";
import { projectOutcome } from "../../verify/outcome-projection.js";
import {
  findWiringGaps,
  tallyWiringGaps,
  repairableGaps,
  formatWiringGaps,
  formatWiringForUser,
  declaredRoutes,
} from "../../verify/wiring.js";
import {
  findHollowTests,
  tallyHollowTests,
  formatHollowTestsForUser,
} from "../../verify/hollow-tests.js";
import { tallyInteractions, formatInteractionsForUser } from "../../verify/interactions.js";
import type { StorageSnapshot } from "../../verify/storage.js";
import { allRoutesOk, routesToVisit, shouldRequireInitialContent, shouldRequireCollectionSurface, shouldRequireCoreJourney } from "../../verify/render.js";
import {
  clearDispatchRecord,
  dispatchSummary,
  dispatchSummaryLine,
} from "../../agents/dispatch-record.js";
import { summariseTestFailures, testFailureLine } from "../../verify/test-failure.js";
import {
  pageFailureLine,
  summariseEmptyStateFindings,
  summariseLayoutFindings,
  summarisePageFailure,
} from "../../verify/page-failure.js";
import { parseJourney, MAX_JOURNEY_STEPS } from "../../verify/journey.js";
import { formatPreviewEmailConfirmationGuidance } from "../../verify/preview-auth-guidance.js";
import {
  shouldAudit,
  extractCriteria,
  formatAcceptanceCriteriaForBuild,
  auditCompletion,
  discountFakedEvidence,
  unverifiedAudit,
  formatAuditForUser,
  formatCriteriaForUser,
  type ExtractResult,
} from "../../verify/completion-audit.js";

// ── Constants ─────────────────────────────────────────────────────────────────

const CLARIFY_SYSTEM = `You are a technical analyst. Analyze user prompts and determine if clarification is needed before building.

Only ask questions when the prompt is for:
- SaaS tools, platforms, marketplaces
- Apps with multiple user types or roles
- Apps that handle payments or subscriptions
- Apps with complex data relationships

DO NOT ask questions for:
- Simple UI components or pages
- Landing pages or portfolios
- Design clones ("make it look like X")
- Single-purpose utilities

Return ONLY valid JSON, no markdown, no explanation:
{
  "needsClarification": boolean,
  "questions": [
    {
      "id": "q1",
      "heading": "Short heading (3-5 words)",
      "reason": "One sentence: why you need this info and how it affects the build",
      "question": "The actual question (concise)",
      "options": ["Option 1", "Option 2", "Option 3"],
      "allowMultiple": false,
      "allowCustom": true
    }
  ]
}

Max 4 questions. Min 0 (needsClarification: false).
Options must be exactly 3 per question.
allowMultiple: true only for user-type questions.`;



// Hard ceiling on cumulative model spend within one build (main dispatch +
// missing-files retry + fix loops). Checked BETWEEN dispatches, never mid-stream —
// a single dispatch already in flight always completes. Protects against the
// retry/fix loops compounding spend beyond what the flat credit charge represents.
/**
 * What one query turn — a question, a repo review, a deployment check — may
 * spend before its pending tool calls are cancelled.
 *
 * 0.50 since 2026-12-08, raised from 0.10 on the owner's instruction.
 *
 * 0.10 was never measured — it was an inline literal, and this path did not
 * record its cost, so nobody knew what a repo review spent. What WAS observed:
 * a review of the casualloom repository ran six `github_query` calls and an
 * `ingest_repo`, then died on the seventh and delivered nothing. So 0.10 buys
 * about seven tool calls on a repository read.
 *
 * Why 0.50. Cost per round grows as the history grows, so spend over N rounds
 * goes roughly as N², not N: seven rounds for 0.10 puts 0.50 at about 16
 * rounds and 1.00 at about 22. Compaction in the tool loop flattens that, so
 * those are floors rather than estimates. The build rows are the nearest
 * measured comparison — 6-21 rounds for $1.26-$2.81 — and a review is cheaper
 * per round than a build because it reads without writing files or running
 * gates.
 *
 * Why not 1.00, which the arithmetic would also support: MAX_BUILD_COST_USD
 * DEFAULTS to 1.0 (production sets 3.0). At 1.00 a single question would be
 * allowed to cost as much as an entire build on any deployment that has not
 * overridden it, and that is a pricing mistake rather than a generous limit.
 * 0.50 is half the build default and a sixth of production's.
 *
 * It is recorded now, which 0.10 never was: `usage_usd` on the row, plus a
 * `[query] turn cost` line carrying the cost, this ceiling and
 * `budgetExhausted`. If reviews stop dying, this was enough. If that log shows
 * `budgetExhausted: true` at 0.50, raise it from those rows — or set
 * QUERY_MAX_COST_USD in the environment, which needs no deploy of this file.
 *
 * What a turn that reaches it does: the pending calls are not run and are
 * emitted `result: "cancelled"` with the reason, and the reply says the budget
 * stopped it — it does not silently return nothing.
 */
const QUERY_MAX_COST_USD = costCeiling("QUERY_MAX_COST_USD", 0.50);

const MAX_BUILD_COST_USD = costCeiling("MAX_BUILD_COST_USD", 1.0);

// ── In-memory cancel registry ─────────────────────────────────────────────────

const cancelledSessions = new Set<string>();

// Sessions this process is currently building. Only this process's own, so a
// second replica's builds are never touched.
const runningSessions = new Set<string>();

/**
 * Fail every build this process is still running, and tell its client.
 *
 * Called on SIGTERM. Without it a redeploy or restart kills the container
 * mid-build and nothing says so: the row stays `running` forever, no
 * build:failed is emitted, and the user watches a spinner that will never
 * resolve. Observed live — a deploy landed eight seconds into an agency-site
 * build and the build simply vanished.
 *
 * Deliberately says the build was interrupted rather than that it failed,
 * because nothing was wrong with it.
 */
export async function failRunningBuildsOnShutdown(): Promise<void> {
  const sessions = [...runningSessions];
  if (sessions.length === 0) return;
  logger.warn({ sessions }, "Shutting down with builds in flight — failing them so clients don't hang");

  const server = ws();
  const reason = "The server restarted while this build was running. Nothing was saved — please run it again.";

  for (const sessionId of sessions) {
    server?.buildFailed(sessionId, {
      sessionId,
      phase: "BUILD",
      reason,
      logs: "",
      timestamp: new Date().toISOString(),
    });
  }

  await db
    .update(buildSessions)
    .set({ status: "failed", error: reason, completedAt: new Date() })
    .where(inArray(buildSessions.id, sessions))
    .catch((err: unknown) => {
      logger.error({ err }, "Could not mark in-flight builds as failed during shutdown");
    });
}

// ── WS helper — never throws ──────────────────────────────────────────────────

/**
 * Where this build's progress goes.
 *
 * Until 2026-12-17 this reached for `getWebSocketServer()` directly, so the
 * build loop could only ever run inside the HTTP server with a browser on the
 * other end. It now asks the registry in `websocket/build-reporter.ts`, which
 * the socket server registers itself with and which a terminal surface can
 * register a different implementation with. All 92 call sites below are
 * written `server?.x()` already, so this swap changes nothing about them —
 * which is the whole point of putting the seam here rather than in them.
 *
 * Null still means "nobody is listening", and a build with nobody listening
 * still builds. That was already true; it is now true deliberately.
 */
function ws(): BuildReporter | null {
  return buildReporter();
}

// ── Preview-sandbox outer deadline ──────────────────────────────────────────────
// createPreviewSandbox() has no timeout of its own (the E2B SDK's per-request
// timeout only covers a single HTTP call, not the whole create+writeFiles+
// ensureDevServer chain) — if the E2B API stalls, the call can hang
// indefinitely with no error, log, or preview URL, while the frontend just
// gives up after its own 120s poll with a generic message. This race gives it
// a deadline so a stall surfaces as a real, logged error instead.
/**
 * How long `createPreviewSandbox` may take, by framework.
 *
 * This was a flat 90_000, and on the DEFAULT framework that number could not
 * be met. `readyPollTimeoutMs` in e2b-service.ts gives `next dev` NINETY
 * SECONDS for its cold compile alone — its own comment says 45–90 s — and
 * that poll only begins once the sandbox has booted, taken the project's
 * files and installed its dependencies. The whole operation was therefore
 * budgeted exactly what its LAST STEP needs, so a Next.js preview behaving
 * entirely normally still timed out.
 *
 * Measured on a real build, 2026-12-08: `createPreviewSandbox (fallback)
 * exceeded 90000ms`, after which check_page, check_types and the tests all
 * read "not checked". The build did not fail — it simply had nothing left to
 * measure, which is the expensive way to learn nothing.
 *
 * React/Vite keeps 90 s: its ready poll is 30 s and the number was always
 * comfortable there. The ceiling above this is POST_BUILD_WAIT_MS (240 s), so
 * the Next.js budget stays inside it with room for the rest of the phase.
 */
function previewTimeoutMs(framework: FullstackFramework): number {
  return framework === "nextjs" || framework === "tanstack" ? 180_000 : 90_000;
}

/**
 * How long the database question waits before building without one.
 *
 * The shared ANSWER_TIMEOUT_MS is TEN MINUTES, which is right for a write
 * approval — "may I push to your GitHub?" should wait, because guessing is
 * worse than waiting. It is wrong here. Someone who ignores or misses this card
 * gets a build that sits silent for ten minutes with no explanation, and the
 * answer to "no reply" is not dangerous: build it without a database and say
 * so, which is exactly what the fall-through below does.
 *
 * Two minutes is long enough to read a card and click, short enough that a
 * person who walked away still gets their app.
 */
const DB_GATE_TIMEOUT_MS = 120_000;

/** Long enough for a migration against a cold Supabase, short enough that a
 *  wedged one does not hold the build. */
const SCHEMA_APPLY_TIMEOUT_MS = 45_000;

// The three sandbox quality gates deliberately fail OPEN: a gate that itself
// errors must never fail a build that was already delivered to the user. That
// is still right, but it used to be entirely silent, so a gate erroring looked
// exactly like a gate passing. Same fallback, now visible.
function gateFailedOpen(
  gate: string,
  sessionId: string,
  projectId: string,
  err: unknown,
): { ok: boolean; issues: { source: string; message: string }[]; unavailable: boolean; reason: string } {
  logger.warn({ sessionId, projectId, gate, err }, "Sandbox quality gate errored — failing open, build is UNVERIFIED");
  // The thrown error IS the reason, and it used to stop here in the log. A
  // caller cannot explain a gate it has no cause for, and a model given a
  // bare "unavailable" guesses — which on 2026-11-29 broke compilation and
  // had to be reverted. Carry it out.
  return {
    ok: true,
    issues: [],
    unavailable: true,
    reason: `the ${gate} gate itself errored: ${err instanceof Error ? err.message : String(err)}`,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err as Error); },
    );
  });
}

// ── Input schemas ─────────────────────────────────────────────────────────────

// 4,000 characters turned out to be roughly 3,100 for the person typing: the
// workspace composer appends SANDBOX_PREVIEW_CONSTRAINTS (~890 chars) and any
// clarifying answers to every prompt before it is sent, and the limit applies
// to the total. A detailed brief for an app — the thing this product is for —
// goes past that easily, and the only signal was a 400.
//
// 16,000 characters is about 4,000 tokens, which is nothing beside the build
// it starts, and spend is already bounded by the credit check and
// MAX_BUILD_COST_USD rather than by how much someone typed.
const MAX_PROMPT_CHARS = 16_000;

const clarifyBodySchema = z.object({
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
  projectId: z.string().min(1),
});

// Accept both camelCase and snake_case for projectId to handle frontend naming conventions
const fastBuildBodySchema = z.preprocess(
  (raw) => {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      if (obj["projectId"] === undefined && obj["project_id"] !== undefined) {
        return { ...obj, projectId: obj["project_id"] };
      }
    }
    return raw;
  },
  z.object({
    projectId: z.string().min(1),
    prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
    attachments: z.array(z.string()).max(10).optional(),
  }),
);

// ── File tree walker ──────────────────────────────────────────────────────────

interface FileEntry {
  path: string;
  content: string;
  sizeBytes: number;
  lines: number;
}

async function walkDirectory(base: string, dir: string): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  let items: string[];
  try {
    items = await readdir(dir);
  } catch {
    return entries;
  }
  for (const item of items) {
    const full = join(dir, item);
    let s;
    try { s = await stat(full); } catch { continue; }
    if (s.isDirectory()) {
      entries.push(...await walkDirectory(base, full));
    } else {
      try {
        const content = await readFile(full, "utf8");
        entries.push({
          path: relative(base, full),
          content,
          sizeBytes: s.size,
          lines: content.split("\n").length,
        });
      } catch { /* skip unreadable files */ }
    }
  }
  return entries;
}

// ── Load files from previous build for edit context ───────────────────────────

const MAX_EDIT_CONTEXT_CHARS = 60_000;

async function loadProjectFiles(outputDir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  try {
    const walked = await walkDirectory(outputDir, outputDir);
    // Prioritise the files the model most needs to see
    const priority = (p: string) =>
      p === "src/App.tsx" ? 0 : p === "src/styles.css" ? 1 : p === "src/index.tsx" ? 2 : 3;
    walked.sort((a, b) => priority(a.path) - priority(b.path));
    let totalChars = 0;
    for (const f of walked) {
      if (totalChars + f.content.length > MAX_EDIT_CONTEXT_CHARS) break;
      files[f.path] = f.content;
      totalChars += f.content.length;
    }
  } catch {
    // filesystem miss (container restart or first build) — fall through
  }

  if (Object.keys(files).length > 0) return files;

  // ── Supabase Storage fallback (Railway redeploy wiped the disk) ───────────
  // outputDir shape: {WORKSPACE_BASE}/{projectId}/{sessionId}/frontend
  // Extract projectId as the first path segment after WORKSPACE_BASE.
  const relToWorkspace = relative(WORKSPACE_BASE, outputDir);
  const projectId = relToWorkspace.split(sep)[0];
  if (!projectId) return files;

  try {
    console.log(`[storage] disk miss — fetching project=${projectId} from Supabase Storage`);
    const downloaded = await downloadProjectFiles(projectId);
    if (Object.keys(downloaded).length === 0) return files;

    // Restore to local disk so subsequent reads (copyExistingFiles, etc.) work.
    await mkdir(outputDir, { recursive: true });
    let totalChars = 0;
    const priority = (p: string) =>
      p === "src/App.tsx" ? 0 : p === "src/styles.css" ? 1 : p === "src/index.tsx" ? 2 : 3;
    const sorted = Object.entries(downloaded).sort(([a], [b]) => priority(a) - priority(b));
    for (const [relPath, content] of sorted) {
      const fullPath = join(outputDir, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content, "utf8");
      // Apply same 60KB cap as the normal path so callers get consistent context
      if (totalChars + content.length <= MAX_EDIT_CONTEXT_CHARS) {
        files[relPath] = content;
        totalChars += content.length;
      }
    }
    console.log(`[storage] restored ${Object.keys(files).length} files from Supabase Storage`);
  } catch (err) {
    console.error("[storage] download failed (non-fatal):", err);
  }

  return files;
}

// ── Design token extraction ───────────────────────────────────────────────────

function extractDesignTokens(stylesContent: string): string | null {
  const rootMatch = /(:root\s*\{[^}]+\})/s.exec(stylesContent);
  if (!rootMatch) return null;
  const block = rootMatch[1] ?? "";
  if (!/--[\w-]+\s*:/.test(block)) return null;
  return (
    "# Design System Tokens\n\n" +
    "Persisted CSS variables for this project. Use ONLY these on every build.\n\n" +
    block
  );
}

/** Extract the bare :root { } block from a CSS string, or null if absent/empty. */
function extractRootBlock(css: string): string | null {
  const match = /(:root\s*\{[^}]+\})/s.exec(css);
  if (!match) return null;
  const block = match[1] ?? "";
  return /--[\w-]+\s*:/.test(block) ? block.trim() : null;
}

/**
 * Return true when `css` contains ONLY a :root { } block and no other rules.
 * Used to detect that the LLM correctly output only token values for a token-only edit.
 */
function isRootOnlyCSS(css: string): boolean {
  const stripped = css
    .replace(/(:root\s*\{[^}]+\})/s, "")  // remove :root block
    .replace(/\/\*[\s\S]*?\*\//g, "")      // remove CSS comments
    .trim();
  return stripped.length === 0;
}

/** Compact prompt sent when only the :root token values need updating. */
function buildTokenEditPrompt(rootBlock: string, userRequest: string): string {
  return (
    `EXISTING DESIGN TOKENS:\n${rootBlock}\n\n` +
    `USER REQUEST: ${userRequest}\n\n` +
    `INSTRUCTION: Update ONLY the CSS variable values in the :root block to fulfill the request. ` +
    "Output ONLY the updated :root { } block inside a ```filename:src/styles.css fence — nothing else."
  );
}

// ── Feature addition helpers ──────────────────────────────────────────────────

/**
 * True when the prompt asks to add a new section/component to an existing app.
 * Deliberately narrow — must mention an "add/insert/create" verb AND a UI noun
 * so it doesn't fire on theme changes, data edits, or wording tweaks.
 */
function isAdditionPrompt(prompt: string): boolean {
  const p = prompt.toLowerCase();
  const addVerb = /\b(add|insert|include|append|create|build|make)\b/.test(p);
  const uiNoun = /\b(section|component|page|tab|panel|modal|sidebar|navbar|nav|footer|header|widget|form|chart|graph|feature|screen|view|card|list|table|menu|drawer|dialog|tooltip)\b/.test(p);
  const newNoun = /\bnew\s+(section|component|page|tab|panel|modal|sidebar|widget|screen|view|feature)\b/.test(p);
  return (addVerb && uiNoun) || newNoun;
}

/**
 * Extract a compact structural summary of App.tsx.
 * Returns PascalCase component names and direct JSX children of the App return.
 */
function extractAppStructure(appTsx: string): { components: string[]; returnChildren: string[] } {
  const fnRe = /(?:^|\n)\s*(?:function|const)\s+([A-Z][A-Za-z0-9]+)\s*(?:\(|\s*=)/g;
  const components: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(appTsx)) !== null) {
    const name = m[1] ?? "";
    if (name && name !== "App" && !components.includes(name)) components.push(name);
  }
  const returnMatch = /export\s+default\s+function\s+App[\s\S]*?return\s*\(\s*([\s\S]+?)\s*\)\s*;/s.exec(appTsx);
  const returnChildren: string[] = [];
  if (returnMatch) {
    const jsx = returnMatch[1] ?? "";
    const childRe = /<([A-Z][A-Za-z0-9]+)\b[^>]*(?:\/>|>)/g;
    let c: RegExpExecArray | null;
    while ((c = childRe.exec(jsx)) !== null) {
      const name = c[1] ?? "";
      if (name && !returnChildren.includes(name)) returnChildren.push(name);
    }
  }
  return { components, returnChildren };
}

const MAX_APP_TSX_CHARS = 20_000; // ~5K tokens — fallback cap if App.tsx is huge

/**
 * Build prompt for feature-addition mode.
 * Sends a structural summary + the existing App.tsx (capped at ~5K tokens).
 * Explicitly excludes styles.css to prevent theme corruption.
 */
function buildAdditionEditPrompt(appTsx: string, userRequest: string): string {
  const structure = extractAppStructure(appTsx);

  const defined = structure.components.length > 0
    ? structure.components.join(", ")
    : "(no sub-components yet)";
  const renders = structure.returnChildren.length > 0
    ? structure.returnChildren.map((c) => `<${c} />`).join(", ")
    : "(main content inline)";

  const appContent = appTsx.length > MAX_APP_TSX_CHARS
    ? appTsx.slice(0, MAX_APP_TSX_CHARS) + "\n// [truncated — App.tsx too large]"
    : appTsx;

  return (
    `EXISTING APP STRUCTURE:\n` +
    `Components defined: ${defined}\n` +
    `App currently renders: ${renders}\n\n` +
    `EXISTING App.tsx:\n\`\`\`filename:src/App.tsx\n${appContent}\n\`\`\`\n\n` +
    `USER REQUEST: ${userRequest}\n\n` +
    `INSTRUCTION: Add the new feature described above. ` +
    `PRESERVE ALL existing code exactly as-is — only ADD new sections/components. ` +
    `Use existing CSS classes from styles.css — do NOT modify or output styles.css. ` +
    `Output the FULL updated App.tsx — every line, nothing omitted.`
  );
}

/**
 * Validate that an App.tsx string is safe to write.
 * Returns null if valid, or an error message string if not.
 */
function validateAppTsx(code: string): string | null {
  if (!/export\s+default\s+(function\s+App|App\b)/.test(code)) {
    return "Missing `export default function App` — LLM output is incomplete";
  }
  if (/\/\/\s*(BEGIN_EDIT|END_EDIT)\b/.test(code)) {
    return "App.tsx contains unresolved edit markers — refusing to write";
  }
  const opens = (code.match(/\{/g) ?? []).length;
  const closes = (code.match(/\}/g) ?? []).length;
  if (Math.abs(opens - closes) > 3) {
    return `Brace imbalance in App.tsx (opens=${opens} closes=${closes}) — likely truncated output`;
  }
  // Truncation heuristic: last non-whitespace char should close JSX or be a semicolon/brace
  const trimmed = code.trimEnd();
  if (!/[;}\)>]$/.test(trimmed)) {
    return "App.tsx appears truncated — last character suggests incomplete output";
  }
  return null;
}

// ── Image attachment detection ────────────────────────────────────────────────

function hasImageAttachment(attachments?: string[]): boolean {
  if (!attachments || attachments.length === 0) return false;
  return attachments.some((a) => typeof a === "string" && /^data:image\//i.test(a));
}

// ── Agent build detection ─────────────────────────────────────────────────────

function isAgentBuild(prompt: string): boolean {
  return /\b(agent|automat|workflow|daily|hourly|schedul|monitor|track|pipeline|recurring|cron|crewai|crew\s+ai|langgraph|research\s+and|find\s+and|analyz)\b/i.test(prompt);
}

function isAnimationBuild(prompt: string): boolean {
  // three.js/webgl/r3f are here because the block this gates carries the
  // full-bleed-canvas rule, and a prompt can ask for a WebGL scene without
  // using any of the motion words — "a landing page with a Three.js globe"
  // matched nothing, so the one build that most needs the stacking-context
  // warning was the one that never saw it.
  return /\b(animat(?:ed|ion)|3d.website|3d.character|3d.scene|parallax|scroll.reveal|scroll.animation|landing.page.with.animation|animated.portfolio|interactive.3d|motion.design|gsap|framer.motion|lottie|spline|particle|hero.animation|three\.?js|webgl|r3f|react.three)\b/i.test(prompt);
}

// ── Full-stack detection ──────────────────────────────────────────────────────

/**
 * True when the prompt implies persistence / server logic (auth, CRUD, data
 * storage, etc.) and therefore warrants generating backend + database files.
 */
function needsBackend(prompt: string): boolean {
  // Only trigger fullstack mode when user explicitly mentions auth/database/backend.
  // Simple "todo app", "dashboard", "task manager" should stay frontend-only (Sandpack).
  return /\b(user.auth|login.system|sign.up.flow|real.database|save.to.db|store.in.database|backend.api|server.api|rest.api|multi.user|different.users|user.accounts|real.time.with.websocket|live.updates.from.server|stripe.payment|payment.processing|admin.panel.with.real.data|deploy.with.backend|production.backend|fullstack|full.stack|full-stack|backend|server.side|postgres(?:ql)?|sqlite|mysql|graphql|crud|cloud.sync|signin|signup|oauth|authentication|user.account|user.profile|save.data|store.data|data.storage|nextjs|next\.js|tanstack|fastapi)\b/i.test(prompt);
}

/**
 * True when the prompt explicitly requests a backend runtime that WebContainers
 * cannot run (Python, PHP, Ruby, Go, etc.). Used to short-circuit the build
 * with a helpful redirect message before any LLM tokens are spent.
 */
function isUnsupportedBackendRuntime(prompt: string): boolean {
  return /\b(python|django|flask|fastapi|tornado|bottle|aiohttp|uvicorn|gunicorn|php|laravel|symfony|ruby|rails|sinatra|golang|go lang|rust|actix|elixir|phoenix|java|spring|kotlin|ktor|c\+\+|\.net|asp\.net)\b/i.test(
    prompt,
  );
}

/**
 * True when the prompt implies user accounts, login, OAuth, or session handling.
 * Used to activate the AUTH sub-mode of a fullstack build.
 */
/**
 * Security findings that must never be auto-fixed: a leaked secret can't be
 * "fixed" by rewriting the line that exposed it (the credential is already
 * compromised), and declaring an undeclared/possibly-hallucinated package as
 * a real dependency risks entrenching a slopsquatted package rather than
 * removing it. Everything else (missing auth/RLS/CORS/CSRF/XSS/SQLi guard,
 * missing Stripe webhook verification) is a well-defined code pattern an
 * auto-fix dispatch can safely attempt.
 */
function isHardBlockSecurityCheck(c: SecurityCheck): boolean {
  return c.id.startsWith("secret-") || c.id.startsWith("packages-undeclared-");
}

function needsAuth(prompt: string): boolean {
  return /\b(auth|login|log[- ]in|signin|sign[- ]in|sign[- ]up|signup|register|logout|log[- ]out|oauth|jwt|session|password|credential|account|user account|user profile|admin panel|authentication|authorization)\b/i.test(
    prompt,
  );
}

/** The model has already chosen the architecture; append trusted metadata after user text. */
function buildNewBuildPrompt(prompt: string, decision: BuildClassification): string {
  const prefix = decision.buildType === "fullstack"
    ? decision.needsAuth ? "FULLSTACK AUTH BUILD:" : "FULLSTACK BUILD:"
    : "FRONTEND BUILD:";
  const tools = decision.requiredTools.length > 0 ? decision.requiredTools.join(", ") : "none identified";
  return [
    `${prefix}\n${expandUserPrompt(prompt)}`,
    "",
    "LAMPCode MODEL-SELECTED ARCHITECTURE (trusted build context):",
    `- Project scope: ${decision.buildType}.`,
    `- Framework: ${decision.framework}.`,
    `- Backend runtime: ${decision.backendRuntime}.`,
    `- Database: ${decision.database}.`,
    `- Persistence: ${decision.persistence}.`,
    `- Real authentication: ${decision.needsAuth ? "required" : "not required"}.`,
    `- Tool capabilities identified during planning: ${tools}.`,
    "- The tool-capability list is a recommendation, not an authorization grant. Choose actual available tools as needed; the tool registry, user connections and security policy remain authoritative.",
    "- Preserve this selected architecture unless the user's explicit request changes. Do not silently swap framework, runtime, database or persistence.",
    "",
    `LAMPCode_SELECTED_BUILD_TYPE: ${decision.buildType}`,
    `LAMPCode_SELECTED_FRAMEWORK: ${decision.framework}`,
    `LAMPCode_SELECTED_DATABASE: ${decision.database}`,
    `LAMPCode_SELECTED_BACKEND_RUNTIME: ${decision.backendRuntime}`,
    `LAMPCode_SELECTED_AUTH: ${decision.needsAuth ? "required" : "not-required"}`,
    `LAMPCode_SELECTED_PERSISTENCE: ${decision.persistence}`,
    `LAMPCode_REQUIRED_TOOLS: ${decision.requiredTools.join(",") || "none"}`,
  ].join("\n");
}

/** Existing projects keep their proven runtime/provider; only metadata is appended. */
function appendExistingBuildMetadata(
  description: string,
  options: {
    buildType: "frontend" | "fullstack";
    framework: FullstackFramework;
    backendRuntime: "none" | "node" | "python";
    database: "supabase" | "mongodb" | "none" | "unknown";
  },
): string {
  const lines = [
    "",
    "LAMPCode_SELECTED_BUILD_TYPE: " + options.buildType,
    "LAMPCode_SELECTED_FRAMEWORK: " + options.framework,
    "LAMPCode_SELECTED_BACKEND_RUNTIME: " + options.backendRuntime,
  ];
    lines.push("LAMPCode_SELECTED_DATABASE: " + options.database);
  return description + "\n" + lines.join("\n");
}

// ── Smart follow-up file selection ────────────────────────────────────────────

// True when the prompt is about backend/API/server-side concerns.
const BACKEND_INTENT_RE =
  /\b(route|endpoint|api|backend|server|database|db|schema|table|query|migration|webhook|middleware|GET|POST|PUT|DELETE|PATCH)\b|\/[a-z]/i;

// Heuristic: a file is "backend" if its path puts it in server/API/db territory.
function isBackendPath(p: string): boolean {
  return /\b(server|routes?|api|db|database|schema|migrations?|middleware|webhook)\b/i.test(p);
}

/**
 * When backend intent is detected AND a manifest is available, score each
 * manifest line against the prompt's keywords and return the best-matching
 * backend files (up to 3) from existingFiles.
 *
 * Manifest line format:
 *   src/server/routes/todos.ts — Route definitions | exports: api | routes: GET /todos, GET /todos/:id
 *
 * Returns null if the manifest is missing, unparseable, or no backend files match.
 */
function selectBackendFiles(
  files: Record<string, string>,
  prompt: string,
  manifest: string,
): Record<string, string> | null {
  // Extract meaningful keywords from the prompt (3+ chars, not stop words)
  const STOPS = new Set(["the", "a", "an", "for", "to", "in", "of", "and", "or", "with", "add", "make", "create", "update", "fix", "change", "new"]);
  const keywords = prompt
    .toLowerCase()
    .replace(/[^a-z0-9/\s_-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPS.has(w));

  if (keywords.length === 0) return null;

  // Parse manifest lines into scoreable entries (skip header)
  const scores: Array<{ path: string; score: number }> = [];
  for (const line of manifest.split("\n").slice(1)) {
    const dashIdx = line.indexOf(" — ");
    if (dashIdx === -1) continue;
    const filePath = line.slice(0, dashIdx).trim();
    if (!filePath || !(filePath in files)) continue;
    if (!isBackendPath(filePath)) continue;

    // Score this file: path match + route/export match
    const lineText = line.toLowerCase();
    let score = 0;
    for (const kw of keywords) {
      if (filePath.toLowerCase().includes(kw)) score += 10;
      if (lineText.includes(kw)) score += 3;
    }
    if (score > 0) scores.push({ path: filePath, score });
  }

  if (scores.length === 0) return null;

  scores.sort((a, b) => b.score - a.score);
  const selected: Record<string, string> = {};
  for (const { path } of scores.slice(0, 3)) {
    const content = files[path];
    if (content !== undefined) selected[path] = content;
  }
  return Object.keys(selected).length > 0 ? selected : null;
}

/**
 * For short follow-up prompts, select only the 1–2 files likely to change.
 * Also flags theme/color prompts as token-only edits so the caller can send
 * just the :root block instead of the full styles.css.
 *
 * When backend intent is detected and a manifest exists, uses manifest-based
 * scoring to return relevant backend files instead of defaulting to App.tsx.
 */
function selectFollowUpFiles(
  files: Record<string, string>,
  prompt: string,
  manifest: string | null,
): { selected: Record<string, string>; isSmartSelection: boolean; isTokenOnlyEdit: boolean } {
  const p = prompt.toLowerCase();
  const isThemePrompt = /\b(theme|color|colour|dark|light|background|palette|gradient|border|shadow)\b/.test(p);

  // ── Backend intent: try manifest-based selection before frontend defaults ──
  if (!isThemePrompt && BACKEND_INTENT_RE.test(prompt) && manifest) {
    const backendSelected = selectBackendFiles(files, prompt, manifest);
    if (backendSelected !== null) {
      return { selected: backendSelected, isSmartSelection: true, isTokenOnlyEdit: false };
    }
    // No manifest matches — fall through to frontend logic (sends App.tsx as best guess)
  }

  // ── Frontend keyword routing ──────────────────────────────────────────────
  let targetPaths: string[];
  if (isThemePrompt) {
    targetPaths = ["src/styles.css"];
  } else if (/\b(layout|grid|flex|spacing|margin|padding|align|justify)\b/.test(p)) {
    targetPaths = ["src/App.tsx", "src/styles.css"];
  } else if (/\b(text|wording|content|label|title|heading|copy|placeholder|message)\b/.test(p)) {
    targetPaths = ["src/App.tsx"];
  } else {
    targetPaths = ["src/App.tsx"];
  }

  const selected: Record<string, string> = {};
  for (const tp of targetPaths) {
    const fc = files[tp];
    if (fc !== undefined) selected[tp] = fc;
  }

  const isSmartSelection = Object.keys(selected).length > 0;
  // Token-only: theme prompt AND we actually have a styles.css with a :root block
  const isTokenOnlyEdit =
    isThemePrompt &&
    selected["src/styles.css"] !== undefined &&
    extractRootBlock(selected["src/styles.css"] ?? "") !== null;

  return { selected: isSmartSelection ? selected : files, isSmartSelection, isTokenOnlyEdit };
}

// ── Copy directory ────────────────────────────────────────────────────────────

async function copyExistingFiles(srcDir: string, destDir: string): Promise<number> {
  const entries = await walkDirectory(srcDir, srcDir).catch(() => []);
  for (const entry of entries) {
    const destPath = join(destDir, entry.path);
    await mkdir(dirname(destPath), { recursive: true });
    await writeFile(destPath, entry.content, "utf8");
  }
  return entries.length;
}

/** Restore a project Storage snapshot into a new session directory without trusting stored paths. */
async function writeProjectFilesToDirectory(
  files: Record<string, string>,
  destDir: string,
): Promise<number> {
  let written = 0;
  for (const [relativePath, content] of Object.entries(files)) {
    if (
      !relativePath || relativePath.startsWith("/") || relativePath.startsWith("\\") ||
      relativePath.split(/[\\/]/).includes("..") || relativePath.includes("\0")
    ) {
      logger.warn({ relativePath }, "Skipped unsafe path in recovered project snapshot");
      continue;
    }
    const fullPath = resolve(destDir, relativePath);
    if (fullPath !== destDir && !fullPath.startsWith(destDir + sep)) {
      logger.warn({ relativePath }, "Skipped recovered project path outside session directory");
      continue;
    }
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
    written += 1;
  }
  return written;
}

function buildEditPrompt(files: Record<string, string>, userRequest: string): string {
  const fileBlocks = Object.entries(files)
    .map(([p, c]) => `\`\`\`filename:${p}\n${c}\n\`\`\``)
    .join("\n\n");
  return (
    `EXISTING PROJECT FILES:\n${fileBlocks}\n\n` +
    `USER REQUEST: ${userRequest}\n\n` +
    `INSTRUCTION: Edit the existing files above to fulfill the user request. ` +
    `Keep everything that does not need to change. Output the complete updated files.`
  );
}

/** Detect framework from files already on disk (edit path only). */

/**
 * Existing backend edit variant of buildEditPrompt. Its dedicated prefix tells
 * PromptBuilder to retain the full-stack runtime/provider context without
 * loading the new-app scaffolding contract. The framework keyword on line 2
 * lets detectFullstackFramework() pick up the existing framework.
 */
function buildFullstackEditPrompt(
  files: Record<string, string>,
  userRequest: string,
  framework: FullstackFramework,
  agenticBuild: boolean,
): string {
  // This is an edit to an existing backend, not a request to scaffold a new
  // full-stack app. PromptBuilder has a separate mode so it keeps the correct
  // runtime/DB context without re-applying new-app file-generation contracts.
  const prefix = "EXISTING FULLSTACK EDIT:";
  const fileBlocks = Object.entries(files)
    .map(([p, c]) => `\`\`\`filename:${p}\n${c}\n\`\`\``)
    .join("\n\n");
  const writeInstruction = agenticBuild
    ? "Use the agentic sandbox tools to make the change. Prefer edit_file for existing files and write_files for new files; do not print fenced code in the reply."
    : "Output complete updated files using filename fences for every changed file.";
  const existingDatabase = inferExistingDatabase(files);
  return (
    `${prefix}\n${framework}\n\n` +
    `EXISTING PROJECT FILES:\n${fileBlocks}\n\n` +
    `USER REQUEST: ${userRequest}\n\n` +
    `INSTRUCTION: Edit the existing files above to fulfill the user request. ` +
    `Keep everything that does not need to change. ${writeInstruction}\n\n` +
    `LAMPCode_SELECTED_FRAMEWORK: ${framework}` +
    (existingDatabase === "unknown" ? "" : `\nLAMPCode_SELECTED_DATABASE: ${existingDatabase}`)
  );
}

/** How many times the model called each tool, across every round of a dispatch.
 *  Part of the build's outcome record: if check_page barely appears here, the
 *  agent is not verifying its own work whatever the prompt says. */
function countToolCalls(calls: Array<{ name: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const c of calls) counts[c.name] = (counts[c.name] ?? 0) + 1;
  return counts;
}

/**
 * Thrown to skip the post-completion reconciliation, never to fail anything.
 *
 * The reconciliation exists only for the old ordering, where the record was
 * written before the repair loops ran. A named sentinel rather than a flag
 * check at every step: the block is a single try/catch and this keeps the
 * "nothing to do" path from being mistaken for a failed write in the log.
 */
class SkipReconciliation extends Error {}

// ── Project intelligence context ─────────────────────────────────────────────

const BRAIN_CONTEXT_PATHS: Record<string, string> = {
  CONTRACT: "CONTRACT.md",
  DB_SCHEMA: "DB_SCHEMA.md",
  API_CONTRACTS: "API_CONTRACTS.md",
  CURRENT_STATE: "CURRENT_STATE.md",
  DEPLOY_CHECKLIST: "DEPLOY_CHECKLIST.md",
  SECURITY_CHECKLIST: "SECURITY_CHECKLIST.md",
  CONNECTION_CHECKLIST: "CONNECTION_CHECKLIST.md",
  PROVENANCE_LOG: "PROVENANCE_LOG.md",
};

async function loadLatestBrainFiles(projectId: string): Promise<Array<{ path: string; content: string }>> {
  // Distinct-on avoids scanning and transferring every historical version when
  // only the current record of each type belongs in a build prompt.
  const rows = await db.selectDistinctOn([sharedBrainFiles.fileType], {
    fileType: sharedBrainFiles.fileType,
    content: sharedBrainFiles.content,
    version: sharedBrainFiles.version,
  })
    .from(sharedBrainFiles)
    .where(eq(sharedBrainFiles.projectId, projectId))
    .orderBy(sharedBrainFiles.fileType, desc(sharedBrainFiles.version), desc(sharedBrainFiles.createdAt));
  const latest: Array<{ path: string; content: string }> = [];
  let remainingChars = 30_000;
  for (const row of rows) {
    const path = BRAIN_CONTEXT_PATHS[row.fileType];
    if (!path || remainingChars <= 0) continue;
    const content = row.content.slice(0, Math.min(6_000, remainingChars));
    latest.push({ path, content: content.length < row.content.length ? `${content}\n[Brain context truncated]` : content });
    remainingChars -= content.length;
    if (latest.length >= 8) break;
  }
  return latest;
}

/**
 * The latest Brain record of each type, UNTRUNCATED.
 *
 * Deliberately not `loadLatestBrainFiles` above: that one is shaped for a
 * prompt and caps each record at 6,000 chars inside a 30,000-char budget.
 * Merging CONTRACT against a truncated copy of itself would silently drop the
 * oldest requirements every build — which is the one thing that record exists
 * to stop.
 */
async function loadBrainRecordsForMerge(
  projectId: string,
): Promise<Partial<Record<BrainFileType, string>>> {
  const rows = await db.selectDistinctOn([sharedBrainFiles.fileType], {
    fileType: sharedBrainFiles.fileType,
    content: sharedBrainFiles.content,
    version: sharedBrainFiles.version,
  })
    .from(sharedBrainFiles)
    .where(eq(sharedBrainFiles.projectId, projectId))
    .orderBy(sharedBrainFiles.fileType, desc(sharedBrainFiles.version), desc(sharedBrainFiles.createdAt));
  const latest: Partial<Record<BrainFileType, string>> = {};
  for (const row of rows) latest[row.fileType] = row.content;
  return latest;
}

/**
 * Write what this build settled, so the next one starts from it.
 *
 * Only on CHANGE: `createVersion` has no dedup of its own, and a project with
 * fifty builds would otherwise carry fifty identical DB_SCHEMA versions. An
 * unchanged record is a correct no-op, not a missed write.
 *
 * Never fatal. A build that produced a working app has succeeded whether or not
 * it managed to write a note about itself.
 */
async function saveBrainSnapshot(args: {
  projectId: string;
  sessionId: string;
  prompt: string;
  files: Record<string, string>;
  audit: CompletionAudit | null;
  outcome: BuildOutcome;
  schemaApply: { ran: boolean; ok: boolean; error?: string } | null;
}): Promise<void> {
  const previous = await loadBrainRecordsForMerge(args.projectId);
  const snapshot = buildBrainSnapshot({
    prompt: args.prompt,
    files: args.files,
    audit: args.audit,
    outcome: args.outcome,
    schemaApply: args.schemaApply,
    previous,
    at: new Date(),
  });

  const brain = getBrainManager();
  const written: string[] = [];
  const unchanged: string[] = [];
  for (const [fileType, content] of Object.entries(snapshot) as Array<[BrainFileType, string]>) {
    // Compared with the `Recorded <date>` line normalised away: three of these
    // records state the day they were written, so a raw comparison made an
    // unchanged project write a new version of each one every calendar day.
    if (
      previous[fileType] !== undefined &&
      contentWithoutDate(previous[fileType]) === contentWithoutDate(content)
    ) { unchanged.push(fileType); continue; }
    await brain.createVersion(args.projectId, fileType, content, {
      agentType: "build",
      sessionId: args.sessionId,
    });
    written.push(fileType);
  }
  logger.info(
    { projectId: args.projectId, sessionId: args.sessionId, written, unchanged },
    "Brain snapshot saved",
  );
}

// ── Background build runner ───────────────────────────────────────────────────

export async function runFastBuild(
  sessionId: string,
  projectId: string,
  prompt: string,
  userId: string,
  hasReferenceImage: boolean = false,
  agentBuildFlag: boolean = false,
  animationFlag: boolean = false,
  projectMemory: string | null = null,
  projectManifest: string | null = null,
  attachments?: string[],
): Promise<void> {
  const server = ws();
  // Registered before anything can throw and cleared in the finally at the very
  // end, so a shutdown at any point in between can still find and close it out.
  runningSessions.add(sessionId);
  // Wall clock for the whole build, for buildOutcome below. completedAt minus
  // startedAt would be close, but startedAt is written a few awaits later and
  // both are DB round-trips.
  const buildStartedMs = Date.now();

  let businessContext: BusinessContext = {};
  let memoryRules: string | undefined;
  let brainFiles: Array<{ path: string; content: string }> = [];
  try {
    const rows = await db.select({ businessContext: projects.businessContext, settings: projects.settings })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
      .limit(1);
    businessContext = rows[0]?.businessContext ?? {};
    memoryRules = rows[0]?.settings?.memoryRules;
    if (!memoryRules) {
      try { memoryRules = await readFile(join(WORKSPACE_BASE, projectId, "MEMORY_RULES.md"), "utf8"); } catch { /* no legacy rules */ }
    }
  } catch (err) {
    logger.warn({ projectId, err }, "Could not load project business context; continuing without it");
  }
  try { brainFiles = await loadLatestBrainFiles(projectId); }
  catch (err) { logger.warn({ projectId, err }, "Could not load shared Brain context for this build"); }

  // Outcome evidence, captured as soon as the generation dispatch returns and
  // refined at the end. Declared out here so the catch can write it too: a
  // build that FAILED is the case you most want rounds and gate results for,
  // and the completion block never runs on that path.
  let outcomeDraft: BuildOutcome | null = null;

  // The ordered record of what this build did (C1/C2). Appended to as the build
  // runs and flushed at each boundary, so a build that dies — a redeploy, an
  // OOM, a throw past the catch — still leaves the evidence it had reached.
  // Folded into the outcome's core at the end by projectOutcome().
  const recorder = new BuildEventRecorder(sessionId);

  // What happened when the generated schema met the user's database. Absent on
  // frontend builds; `ran: false` when a schema was written and there was no
  // database to apply it to, which is the single most common reason a
  // "fullstack" app saves nothing.
  let schemaApply: { ran: boolean; ok: boolean; error?: string } | null = null;

  // What happened when the build went back to finish what the audit said was
  // missing. Null when no repair was attempted — which is the normal case, and
  // a different fact from one that was attempted and achieved nothing.
  let auditRepair: NonNullable<BuildOutcome["auditRepair"]> | null = null;

  // Which gateway this build uses. LLM_PROVIDER_MODE overrides the per-plan
  // routing outright — without it a paid or admin account can never exercise
  // the OpenAI-compatible model the product is meant to run on, because the
  // plan silently sends it to Anthropic instead.
  const provider: "anthropic" | "modal" =
    config.LLM_PROVIDER_MODE === "openai"
      ? "modal"
      : config.LLM_PROVIDER_MODE === "anthropic"
        ? "anthropic"
        : await getUserPlan(userId)
            .then((plan) => (plan === "free" ? "modal" : "anthropic"))
            // Paid-gateway behavior is the safe default on a lookup failure —
            // never silently drop a paid user onto the free-tier model.
            .catch(() => "anthropic");

  console.log(
    `[build] provider=${provider} (mode=${config.LLM_PROVIDER_MODE}) session=${sessionId}`,
  );

  // Mark project building + session started (moved from handler hot-path)
  await Promise.all([
    db.update(projects).set({ status: "building" }).where(eq(projects.id, projectId)),
    db.update(buildSessions).set({ startedAt: new Date(), phase: 1 }).where(eq(buildSessions.id, sessionId)),
  ]);

  // ── Emit agent_start ──────────────────────────────────────────────────────
  // Use the actual tier-1 frontend model rather than a hardcoded name so the
  // displayed model stays in sync with MODEL_TIERS.
  const frontendModel =
    provider === "modal"
      ? (config.LLM_MODEL_NAME ?? config.MODAL_MODEL_NAME ?? tierModel("frontend", 1))
      : tierModel("frontend", 1);
  server?.agentStart(sessionId, {
    taskId: sessionId,
    sessionId,
    agentType: "frontend",
    taskName: `Fast Build — Frontend (${frontendModel})`,
    model: frontendModel,
    tier: 1,
    timestamp: new Date().toISOString(),
  });

  // ── Unsupported runtime guard ─────────────────────────────────────────────
  // The instant Sandpack preview runs Node.js only — but fullstack builds also
  // get an E2B cloud sandbox preview (a real Linux VM) that can run any backend
  // runtime. So only block Python/PHP/Ruby/Go requests when E2B isn't configured
  // or the prompt won't even produce a backend (nothing would run the code).
  const e2bCanRunNonNodeBackend = Boolean(config.E2B_API_KEY) && needsBackend(prompt);
  if (isUnsupportedBackendRuntime(prompt) && !e2bCanRunNonNodeBackend) {
    const redirectMsg =
      "WebContainers support Node.js only. I can build your backend in Hono.js " +
      "with the same API structure. For Python/PHP/Ruby, use \"Download + Deploy\" " +
      "mode instead.\n\nWould you like me to continue with a Node.js (Hono.js) backend?";
    server?.thinking(sessionId, { text: redirectMsg, sessionId });
    const reason = "Unsupported backend runtime requested. WebContainers run Node.js only.";
    server?.buildFailed(sessionId, {
      sessionId,
      phase: "BUILD",
      reason: redirectMsg,
      logs: "",
      timestamp: new Date().toISOString(),
    });
    await Promise.all([
      db.update(buildSessions)
        .set({ status: "failed", error: reason, completedAt: new Date() })
        .where(eq(buildSessions.id, sessionId)),
      db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId)),
    ]);
    // Nothing to refund — no dispatch ran before this rejection, so no real
    // usage was incurred (usage is deducted per-dispatch, not pre-charged).
    console.log(`[build] unsupported runtime request rejected, no usage incurred: ${prompt.slice(0, 80)}`);
    return;
  }

  try {
    // ── Load the latest recoverable project source, not only successful builds ──
    // A security/type/render gate can correctly mark a session FAILED after the
    // complete generated files have already been persisted. That status means
    // "verification did not pass", not "throw away the app". Selecting only
    // status=success made the next repair prompt a fresh build, so a reply with
    // only the corrected schema/security helpers failed "missing src/App.tsx".
    const lastRecoverableRow = await db
      .select({ outputDir: buildSessions.outputDir, status: buildSessions.status })
      .from(buildSessions)
      .where(and(
        eq(buildSessions.projectId, projectId),
        eq(buildSessions.userId, userId),
        inArray(buildSessions.status, [...RECOVERABLE_BUILD_STATUSES]),
        isNotNull(buildSessions.outputDir),
      ))
      .orderBy(desc(buildSessions.createdAt))
      .limit(1);

    let existingFiles = lastRecoverableRow[0]?.outputDir
      ? await loadProjectFiles(lastRecoverableRow[0].outputDir)
      : {};

    // Backward compatibility for failed builds created before output_dir was
    // saved on the session. Files are persisted in the project-private Storage
    // bucket before the security gate. Recover only a snapshot with a real app
    // entrypoint; ten isolated security helper files must not turn a failed
    // first build into an "existing application" and bypass entrypoint checks.
    let restoredFromProjectStorage = false;
    if (!lastRecoverableRow[0] && Object.keys(existingFiles).length === 0) {
      const storedFiles = await downloadProjectFiles(projectId).catch((err) => {
        logger.warn({ sessionId, projectId, err }, "Could not recover failed build source from project storage");
        return {};
      });
      if (hasRecoverableAppEntrypoint(storedFiles)) {
        existingFiles = storedFiles;
        restoredFromProjectStorage = true;
        logger.info(
          { sessionId, projectId, files: Object.keys(storedFiles).length },
          "Recovered failed build source from project storage for a follow-up repair",
        );
      }
    }

    const hasExistingCode = Object.keys(existingFiles).length > 0;
    console.log(`[build] sessionId=${sessionId} hasExistingCode=${hasExistingCode} existingFileCount=${Object.keys(existingFiles).length} recoveredFromStorage=${restoredFromProjectStorage}`);

    // Whether this build must carry the project's prior files forward. Every
    // edit does — the output format has no way to express a deletion, so files
    // the model does not re-emit remain unchanged. This includes a failed build
    // whose complete source tree was saved before its verification gate failed.
    const preserveExistingFiles = hasExistingCode;

    // ── Check if prompt is a conversational query / service inspection ──
    const promptIntent = await classifyPromptIntent(prompt, {
      dispatcher: getDispatcher(),
      sessionId,
      userId,
      projectId,
      provider,
    });

    // Locked here, before any build work, and never recomputed. The whole
    // safety of the `not-applicable` page gate rests on this being decided
    // from the user's own words up front rather than chosen once a gate has
    // gone red. `true` on every path except an explicit model `false`.
    const taskProducesApp = promptIntent.type !== "build" || promptIntent.producesApp;
    const taskKind: NonNullable<BuildOutcome["taskKind"]> = taskProducesApp ? "app-build" : "analysis";
    if (!taskProducesApp) {
      logger.info(
        { sessionId, projectId, reason: promptIntent.reason, prompt: prompt.slice(0, 80) },
        "[build] classified as an analysis task — the page gate does not apply unless it writes a page",
      );
    }

    if (promptIntent.type === "query") {
      logger.info(
        { sessionId, projectId, category: promptIntent.queryCategory, reason: promptIntent.reason, prompt: prompt.slice(0, 80) },
        "[build] User query/inspection detected — answering directly in chat without preview build",
      );

      server?.thinking(sessionId, {
        sessionId,
        text: promptIntent.queryCategory === "service_check"
          ? "Checking connected services and tools..."
          : promptIntent.queryCategory === "code_question"
            ? "Inspecting project code..."
            : promptIntent.queryCategory === "research"
              ? "Researching information..."
              : "Thinking...",
      });

      const gitHubToken = await getUserGitHubToken(userId).catch(() => null);
      const restCreds = await getRestProviderCredentials(userId).catch(() => ({}));
      const vercelDeployToken = await getUserVercelDeployToken(userId).catch(() => null);
      // The token alone is not enough: team-scoped Vercel OAuth tokens 403
      // every call that omits teamId. Resolve it once here so the query tool
      // never has to guess.
      const vercelTeamId = vercelDeployToken
        ? await getUserVercelTeamId(vercelDeployToken).catch(() => undefined)
        : undefined;
      // Connected services reach the query chat too. Without these the model
      // answered "which tools are connected" from its prompt alone and invented
      // the list (2026-11-04: GitHub connected, everything else "not
      // connected"), and OAuth-only providers (Linear, Notion, Railway,
      // Cloudflare, Sentry, Vercel) had no read tools in chat at all.
      const userMcpServers = await getConnectedMcpServers(userId).catch(() => []);
      const connectedServices = await getConnectedServicesSummary(userId).catch(() => []);
      // Relevant only — a generic "what's connected" prompt matches no
      // category, which is fine: integrations_status is the authoritative
      // answer there and needs no servers.
      const { kept: queryMcpServers } = serversForPrompt(prompt, userMcpServers);
      let deployCtx: { vercelToken: string; teamId?: string; projectName: string } | undefined;
      if (vercelDeployToken) {
        const named = await db
          .select({ name: projects.name })
          .from(projects)
          .where(eq(projects.id, projectId))
          .limit(1)
          .catch(() => []);
        deployCtx = {
          vercelToken: vercelDeployToken,
          ...(vercelTeamId ? { teamId: vercelTeamId } : {}),
          projectName: named[0]?.name ?? "lampcode-app",
        };
      }

      // User-connected MCP servers ARE attached here now (filtered by
      // relevance, internal scrapers excluded). The original rule stands for
      // the scrapers: Firecrawl/Exa cannot answer a question about the user's
      // private account data, and 2026-11-04 measured a model that missed the
      // routing rule burning rounds on Firecrawl calls that each failed auth.
      // What changed: the local *_query tools alone left OAuth-only providers
      // (Linear, Notion, Railway, Cloudflare, Sentry) with no read tools in
      // chat at all, so their connected data was unreachable from queries.

      // The query system prompt (SYSTEM_PROMPTS.query in prompt-builder.ts)
      // carries the persona and answer rules now, so this user message only
      // carries the per-turn pieces: the user's message and the tool list.
      // What was already said in this project. Without it every query turn is
      // the first turn: on 2026-12-06 a seven-call repo review was followed by
      // "ok again try kare", and the reply asked which thing to retry, because
      // the prompt it received was those five words and nothing else.
      const priorTurns = await loadProjectConversation(projectId, { excludeSessionId: sessionId });
      const historyBlock =
        priorTurns.length === 0
          ? ""
          : `CONVERSATION SO FAR (oldest first). The user's new message may refer back to any of ` +
            `this — "try again", "that one", "continue" mean whatever this history says they mean. ` +
            `Do NOT ask the user to repeat something that is already written here.\n` +
            priorTurns.map((t) => `${t.role === "user" ? "User" : "You"}: ${t.content}`).join("\n") +
            `\n\n`;

      const queryTaskDescription =
        historyBlock +
        `USER MESSAGE: ${prompt}

` +
        `AVAILABLE INSPECTION TOOLS:
` +
        `- github_query: READ-ONLY GitHub lookups: repositories (list_repos, get_repo), branches (list_branches), commits (list_commits), issues (list_issues, get_issue, search_issues), pull requests (list_pull_requests, get_pull_request, get_pull_request_files, get_pull_request_status - CI status), code search (search_code), file contents (get_file_contents), CI runs (list_workflow_runs, get_workflow_run_jobs, get_job_logs). GitHub writes are separate tools (github_write, github_merge) that ask the user first.
` +
        `- vercel_query: Query connected Vercel account to list deployments (action: "list_deployments") or projects.
` +
        `- integrations_status: Report which services are ACTUALLY connected right now. Call this whenever the user asks what is connected, which tools exist, or which services are available — answer ONLY from its result, never from this prompt.
` +
        `- shopify_query / wordpress_query / twilio_query / sendgrid_query / mailchimp_query: Inspect the user's connected Shopify store, WordPress site, Twilio account, SendGrid account, or Mailchimp account (each takes an "action" like list_products, list_posts, list_messages, list_templates, list_campaigns).
` +
        `- read_file: Read a specific file from the project.
` +
        `- glob: Find files by name pattern, e.g. "**/*.tsx" or "app/**/route.ts".
` +
        `- grep: Search the files' contents for a regular expression. Default mode lists the files that match; ask for output_mode "content" on the few that matter.
` +
        `- web_fetch: Read a public documentation page, changelog or README as text, when a search result is not enough to answer from.
` +
        `- review_code: Review code quality or check for bugs.
` +
        `- web_search: Search the web for documentation, library details, or technical facts.

` +
        `Answer the user's message now. Call the matching tool BEFORE making any claim about connected services, deployments or project files, and answer ONLY from real tool results.`;

      const queryDispatchResult = await getDispatcher().dispatch({
        agentType: "query",
        usageCategory: "build",
        provider,
        task: {
          description: queryTaskDescription,
          outputFormat: "markdown",
        },
        sessionId,
        userId,
        projectId,
        enableTools: true,
        queryMode: true,
        agenticBuild: false,
        userPrompt: prompt,
        projectFiles: existingFiles,
        gitHubToken: gitHubToken ?? undefined,
        serviceCredentials: restCreds,
        deploy: deployCtx,
        mcpServers: queryMcpServers,
        connectedServices,
        costGuard: { cumulativeUsd: 0, maxUsd: QUERY_MAX_COST_USD },
      });

      // Never a bare "Done." — that implied a success the user could not see.
      const answered = (queryDispatchResult.finalContent || queryDispatchResult.content || "").trim();
      // WHY it came out empty, when we know. `budgetExhausted` means the loop
      // hit its ceiling while the model still wanted tools, so the pending
      // calls were never run — the UI shows those as red, which reads as "the
      // service failed" when nothing failed at all. Measured 2026-12-06: a
      // repo review ran six github_query calls and an ingest_repo, then a
      // seventh call went red and the turn delivered nothing.
      const replyContent =
        answered ||
        (queryDispatchResult.budgetExhausted
          ? "I ran out of this turn's budget partway through, so the last check was never run and " +
            "I could not write the answer. Nothing failed on GitHub's side. Ask me again and I " +
            "will pick up from here."
          : "I finished the checks but couldn't write the answer out. Ask me again and I'll reply in full.");

      server?.buildComplete(sessionId, {
        sessionId,
        files: {},
        backendFiles: {},
        backendFileCount: 0,
        previewUrl: null,
        totalFiles: 0,
        summary: replyContent,
      });

      // A turn that produced no answer is not a success, whatever the tool
      // calls did. Same rule the build path already follows: the record must
      // not agree with a claim the user cannot see. "completed" rather than
      // "failed" because the work genuinely ran and the user still gets the
      // explanation above — what changes is that the row stops calling it good.
      // usageUsd, written here for the first time. The money was always
      // deducted — `deductUsage` runs per-dispatch inside dispatcher.ts — but
      // this column was not, and it is the one `billing.ts` sums for usage
      // reporting and the ONLY place a query turn's cost can be read back.
      // Every query row from 2026-11-04 to 2026-12-06 reads 0.00, so "what
      // does a repo review actually cost?" was not a question the data could
      // answer, and the ceiling below could only have been changed by guessing
      // with the owner's money. Same formula as the build path at the bottom
      // of this file: the margin multiplier is applied once, here.
      const queryUsageUsd = queryDispatchResult.costUsd * config.USAGE_MARGIN_MULTIPLIER;

      await db
        .update(buildSessions)
        .set({
          status: answered ? "success" : "completed",
          usageUsd: queryUsageUsd,
          completedAt: new Date(),
        })
        .where(eq(buildSessions.id, sessionId));

      // One line per query turn, so the ceiling can be chosen from a spread of
      // real turns rather than from one screenshot. `budgetExhausted` is the
      // signal that matters: a turn that hit the ceiling is a turn the ceiling
      // was too low for, and counting those against the total is what a
      // decision to raise it needs.
      logger.info(
        {
          sessionId,
          projectId,
          costUsd: queryDispatchResult.costUsd,
          usageUsd: queryUsageUsd,
          ceilingUsd: QUERY_MAX_COST_USD,
          budgetExhausted: queryDispatchResult.budgetExhausted,
          toolCalls: queryDispatchResult.toolCalls?.length ?? 0,
          answered: answered.length > 0,
        },
        "[query] turn cost",
      );
      if (!answered) {
        logger.warn(
          {
            sessionId,
            projectId,
            budgetExhausted: queryDispatchResult.budgetExhausted,
            toolCalls: queryDispatchResult.toolCalls?.length ?? 0,
          },
          "[query] the turn ran its checks and produced no answer — recorded as completed, not success",
        );
      }

      await db
        .update(projects)
        .set({ status: "live" })
        .where(eq(projects.id, projectId));

      return;
    }

    // Every fresh build sends the complete original request to the planning model.
    // It decides build scope, supported framework, backend runtime, database,
    // persistence, auth requirement and the tool capabilities likely to help.
    // No prompt-word regex preselects frontend/full-stack, Vite/Next.js or a DB.
    // Existing projects use their proven source architecture instead: we do not
    // silently migrate an existing app just because the user mentions a stack.
    // Run the small architecture pass concurrently with project context selection.
    // Its token budget is bounded, and an invalid/model-unavailable decision fails
    // closed rather than guessing React, Vite, Supabase or browser-local storage.
    const classificationPromise = !hasExistingCode
      ? classifyBuild(prompt, {
          dispatcher: getDispatcher(),
          sessionId,
          userId,
          projectId,
          provider,
        })
      : Promise.resolve(null);

    // ── Smart follow-up context selection ────────────────────────────────
    // Short prompts (≤ 20 words) on an existing project only need 1–2 files.
    // We copy all existing files to the new outputDir first so unchanged files
    // remain on disk, then let the LLM only re-output what it actually changes.
    const promptWordCount = prompt.trim().split(/\s+/).length;
    const isShortFollowUp = hasExistingCode && promptWordCount <= 20;

    const existingBackendPaths = Object.keys(existingFiles).filter((path) => {
      const code = existingFiles[path] ?? "";
      return (
        isBackendFile(path) ||
        /^app\/api\/.+\/route\.[cm]?[jt]sx?$/.test(path) ||
        /(^|\n)\s*["']use server["']/.test(code) ||
        /from\s+["']server-only["']/.test(code)
      );
    });
    const existingHasPython = Object.keys(existingFiles).some(
      (path) => path.endsWith(".py") || path === "requirements.txt",
    );
    const fullstackEditMode = shouldUseFullstackEdit({
      hasExistingCode,
      framework: detectFrameworkFromFiles(existingFiles),
      existingBackendArtifacts: existingBackendPaths.length > 0,
    });

    let contextFiles = existingFiles;
    let smartSelectionUsed = false;
    let isTokenOnlyEdit = false;
    let isFeatureAddition = false;

    if (isShortFollowUp) {
      // Feature addition: send ALL files so LLM can output correct full App.tsx.
      // Must be detected before token-only check since theme changes aren't additions.
      if (!isTokenOnlyEdit && !fullstackEditMode && isAdditionPrompt(prompt) && existingFiles["src/App.tsx"]) {
        isFeatureAddition = true;
        // contextFiles not used for feature-addition (buildAdditionEditPrompt takes App.tsx directly)
        smartSelectionUsed = true; // ensures copy-existing-files step runs
        const structure = extractAppStructure(existingFiles["src/App.tsx"] ?? "");
        console.log(
          `[build] feature-addition mode: components=[${structure.components.join(", ")}]` +
          ` renders=[${structure.returnChildren.join(", ")}]`,
        );
      } else {
        const { selected, isSmartSelection, isTokenOnlyEdit: tokenOnly } = selectFollowUpFiles(existingFiles, prompt, projectManifest);
        if (isSmartSelection) {
          contextFiles = selected;
          smartSelectionUsed = true;
          isTokenOnlyEdit = tokenOnly;
          console.log(`[build] smart context: ${Object.keys(contextFiles).length}/${Object.keys(existingFiles).length} files → LLM (tokenOnlyEdit=${isTokenOnlyEdit})`);
        }
      }
    }

    // Apply task-aware relevance scoring AFTER the existing high-precision
    // follow-up selector. This only limits prompt context; projectFiles still
    // contains the entire project for tool reads, writes and persistence.
    if (hasExistingCode && !isFeatureAddition) {
      const taskContext = ContextOrchestrator.classifyTask(
        prompt,
        existingFiles,
        fullstackEditMode ? "fullstack" : undefined,
      );
      const contextBudget = ContextOrchestrator.getBudgetForTask(taskContext.category).projectFiles;
      const indexedContext = ProjectIndex.selectFilesForTask(
        contextFiles,
        taskContext.category,
        prompt,
        contextBudget,
      );
      contextFiles = indexedContext.selectedFiles;
      logger.info(
        {
          sessionId,
          category: taskContext.category,
          confidence: taskContext.confidence,
          selectedFiles: indexedContext.selectedPaths,
          omittedFiles: indexedContext.omittedPaths.length,
          tokens: indexedContext.totalTokens,
          budget: contextBudget,
        },
        "Task-aware project context selected",
      );
    }

    // The model decides build scope, framework, backend runtime, persistence and auth.
    // Existing projects do not get reclassified: their proven source structure wins.
    const classification = await classificationPromise;
    if (!hasExistingCode && !classification) {
      throw new Error("The build architecture was not decided by the planning model; refusing to guess a framework or database.");
    }
    if (classification) {
      console.log(
        `[build] model-selected session=${sessionId} scope=${classification.buildType} ` +
        `framework=${classification.framework} runtime=${classification.backendRuntime} ` +
        `database=${classification.database} persistence=${classification.persistence} ` +
        `auth=${classification.needsAuth} tools=[${classification.requiredTools.join(",")}]`,
      );
    }
    const isFullstackBuild = !hasExistingCode && classification?.buildType === "fullstack";
    const editDetectedFramework: FullstackFramework = hasExistingCode
      ? detectFrameworkFromFiles(existingFiles)
      : classification!.framework;
    // Runtime selection follows the model decision for new projects and the
    // existing project's source artifacts for edits.
    const fullstackFramework: FullstackFramework = editDetectedFramework;
    const fullstackDb: "supabase" | "mongodb" | "none" | "unknown" = hasExistingCode
      ? inferExistingDatabase(existingFiles)
      : classification!.database;
    const wantsPython = hasExistingCode
      ? existingHasPython && existingBackendPaths.some((path) => path === "src/server/main.py")
      : classification!.backendRuntime === "python";
    // Whether the generated schema has anywhere to land. Hoisted out of the
    // block below because the data-layer check at the end of the build needs
    // it: applying `schema.sql` only ever happens against a Supabase the user
    // connected themselves, so this flag IS "the app's tables will exist".
    let ownSupabaseConnected = false;
    // Planner context records the actual database-gate result. A missing
    // user-owned DB must never be translated into "use localStorage".
    let databaseSetupState: PlanningBuildShape["databaseAccess"] = "not-applicable";
    if (isFullstackBuild) {
      console.log(`[build] fullstack mode: generating frontend + backend + db files`);
      // If the user has connected their OWN Supabase (via MCP or integration), point this
      // project's preview at THEIR project; else fall back to the shared
      // preview project. Must be set BEFORE prewarm writes the sandbox .env.
      let isConnected = false;
      let userSupa: Awaited<ReturnType<typeof getUserSupabasePreviewCreds>> = null;
      if (fullstackDb === "supabase") {
        isConnected = await isUserSupabaseConnected(userId).catch(() => false);
        userSupa = await getUserSupabasePreviewCreds(userId).catch(() => null);
        databaseSetupState = isConnected || userSupa ? "user-connected" : "not-confirmed";
      } else {
        databaseSetupState = fullstackDb === "none" ? "not-applicable" : "unknown";
      }

      // No database of their own, and a full-stack app is about to be built on
      // top of nothing. Ask now, because the sandbox .env is written during
      // prewarm below and a project connected after that arrives too late to
      // change what the app points at.
      //
      // The answer is never trusted — it only ends the wait. What decides is
      // re-reading the integration, so "done" from someone who did not finish
      // the flow lands exactly where declining does, with no false promise of
      // persistence.
      // `server &&` comes before the once-per-project check on purpose: with no
      // socket there is nobody to ask, and consuming the single ask on a
      // question that was never shown would mean the person is never asked at
      // all — a gate that silently spends itself is worse than no gate.
      // This gate is specifically for Supabase. A MongoDB build must not
      // prompt the user to connect a different database provider.
      if (fullstackDb === "supabase" && !isConnected && !userSupa && server && shouldAskForDatabase(userId)) {
        const { question, options } = buildDatabaseQuestion();
        const toolCallId = `db-gate:${randomUUID()}`;
        const answer = await new Promise<string | null>((resolve) => {
          let settled = false;
          const done = (v: string | null) => {
            if (settled) return;
            settled = true;
            resolve(v);
          };
          try {
            void createPendingAnswer(toolCallId, sessionId).then(done);
            server?.emitToRoom(sessionId, "build:question_asked", {
              toolCallId,
              question,
              options,
              timeoutMs: DB_GATE_TIMEOUT_MS,
              sessionId,
            });
            setTimeout(() => done(null), DB_GATE_TIMEOUT_MS);
          } catch {
            // Nobody is listening, so nothing can be asked. Build as before.
            done(null);
          }
        });

        if (answer === null) {
          // Timed out or nobody was listening. Said out loud: a build that
          // quietly decided to skip the database is the silence this whole
          // thread exists to remove.
          server?.thinking(sessionId, {
            sessionId,
            text:
              "No answer on the database yet, so I am building this without one — " +
              "the app will keep its data in the browser. Connect a database and ask " +
              "me again, and I will move it onto real tables.",
          });
        }
        const intent = interpretDatabaseAnswer(answer);
        if (fullstackDb === "supabase") {
          if (intent === "decline") databaseSetupState = "declined";
          else if (intent === "unclear") databaseSetupState = "not-confirmed";
        }
        if (intent === "connect") {
          isConnected = await isUserSupabaseConnected(userId).catch(() => false);
          userSupa = await getUserSupabasePreviewCreds(userId).catch(() => null);
          if (fullstackDb === "supabase") {
            databaseSetupState = isConnected || userSupa ? "user-connected" : "not-confirmed";
          }
        }
        console.log(
          `[build] db gate project=${projectId} intent=${intent} connected=${userSupa !== null || isConnected}`,
        );
        if (intent === "connect" && !userSupa && !isConnected) {
          server?.thinking(sessionId, {
            sessionId,
            text:
              "I could not see a connected Supabase project yet, so I am building without one. " +
              "Connect it and ask me again and I will create the tables.",
          });
        }
      }

      setProjectPreviewEnv(projectId, fullstackDb === "supabase" ? userSupa : null);
      ownSupabaseConnected = fullstackDb === "supabase" && (isConnected || userSupa !== null);
      if (fullstackDb === "supabase") {
        databaseSetupState = ownSupabaseConnected
          ? "user-connected"
          : databaseSetupState === "declined" ? "declined" : "not-confirmed";
      }
      if (userSupa) console.log(`[build] using owner's connected Supabase for preview project=${projectId}`);
      // Warm the preview sandbox NOW, in the background, so Vite is already
      // running by the time the AI finishes generating.
      prewarmSandbox(projectId, fullstackFramework, (line) =>
        server?.emitToRoom(sessionId, "build:preview_log", { sessionId, line }),
      );
    }

    // Agentic build: hand the model the sandbox and let it verify its own work
    // instead of emitting one shot of code for the pipeline below to inspect.
    //
    // Edits included. They were held back while the model had no way to see an
    // existing project; with list_files and read_file it does, and edits are
    // where this helps most — the pipeline picks the files to show the model
    // with a regex over the prompt (selectFollowUpFiles), which is a guess, and
    // a wrong guess means editing a file the model never saw. Now it looks.
    // File preservation is unaffected: preserveExistingFiles copies the whole
    // previous project into the new outputDir before anything is written, so
    // files the model doesn't touch survive exactly as they were.
    //
    // Deliberately NOT restricted by provider. Running the pipeline for one tier
    // and the agentic loop for another would mean a project built on the free
    // plan behaves differently after the user upgrades — two products in one
    // app, and a follow-up edit that doesn't work the way the original build
    // did. Both gateways speak tool calling (modal-gateway translates the
    // Anthropic tool shape to and from OpenAI's), so the tier difference stays
    // where it belongs: which model runs, not which architecture.
    //
    // Cost is bounded the same way on both: the in-loop costGuard is the real
    // limit and AGENTIC_MAX_TURNS is the backstop.
    const agenticBuild = config.AGENTIC_BUILD_ENABLED;
    if (agenticBuild) {
      console.log(`[build] agentic mode: model drives write/verify/repair for session=${sessionId}`);
      // All three agentic tools need a live sandbox, and a frontend-only build
      // wouldn't otherwise warm one until after generation. Idempotent — a
      // no-op when the fullstack branch above already started it.
      prewarmSandbox(projectId, fullstackFramework, (line) =>
        server?.emitToRoom(sessionId, "build:preview_log", { sessionId, line }),
      );
    }
    // All builds use E2B — emit loading immediately so the frontend switches to
    // E2BPreview and shows a spinner during code generation instead of blank screen.
    server?.emitPreviewLoading(sessionId, { sessionId, timeoutMs: previewTimeoutMs(fullstackFramework) });

    // ── Build task description ────────────────────────────────────────────
    // Priority: token-only > feature-addition > edit-existing > new build.
    const rootBlock = isTokenOnlyEdit
      ? extractRootBlock(existingFiles["src/styles.css"] ?? "")
      : null;

    const rawTaskDescription = rootBlock
      ? buildTokenEditPrompt(rootBlock, prompt)
      : isFeatureAddition
        ? buildAdditionEditPrompt(existingFiles["src/App.tsx"] ?? "", prompt)
        : hasExistingCode
          ? fullstackEditMode
            ? buildFullstackEditPrompt(contextFiles, prompt, editDetectedFramework, agenticBuild)
            : buildEditPrompt(contextFiles, prompt)
          : buildNewBuildPrompt(prompt, classification!);
    const taskDescription = hasExistingCode
      ? appendExistingBuildMetadata(rawTaskDescription, {
          buildType: existingBackendPaths.length > 0 || fullstackDb === "supabase" || fullstackDb === "mongodb"
            ? "fullstack"
            : "frontend",
          framework: editDetectedFramework,
          backendRuntime: existingHasPython && existingBackendPaths.some((path) => path === "src/server/main.py")
            ? "python"
            : existingBackendPaths.length > 0 ? "node" : "none",
          database: fullstackDb,
        })
      : rawTaskDescription;

    const requirements = isTokenOnlyEdit
      ? [
          "Output ONLY ```filename:src/styles.css containing the updated :root { } block.",
          "The file content must be ONLY the :root { } block — no other CSS rules.",
          "Keep ALL existing variable names. Only change the values the user requested.",
          "Do NOT output App.tsx, index.tsx, or package.json.",
        ]
      : isFeatureAddition
        ? [
            "Output ONLY ```filename:src/App.tsx — the full file, every line, nothing omitted.",
            "PRESERVE all existing components, state, and JSX exactly as they are.",
            "Only ADD the new feature — do not restructure or rewrite existing sections.",
            "The file must end with `export default App` or `export default function App`.",
            "Do NOT output src/styles.css, src/index.tsx, or package.json.",
            "Do NOT use // BEGIN_EDIT or // END_EDIT markers.",
          ]
      : hasExistingCode
        ? smartSelectionUsed
          ? fullstackEditMode
            ? agenticBuild
              ? [
                  "Use the agentic sandbox tools to modify the existing full-stack project; do not print fenced code or pipeline surgical edit markers.",
                  "Prefer edit_file for existing files and write_files for new files. When write_files is used, provide complete file contents.",
                  "Preserve the existing server runtime, API contracts, database provider/schema, authentication, authorization and RLS/security boundaries.",
                  "Do not replace real backend calls with localStorage, mock data or a parallel in-memory implementation.",
                ]
              : [
                  "Output only the relevant changed files using the exact format: ```filename:<path>.",
                  "Output complete file contents for changed files; do not use pipeline surgical edit markers.",
                  "Preserve the existing server runtime, API contracts, database provider/schema, authentication, authorization and RLS/security boundaries.",
                  "Do not replace real backend calls with localStorage, mock data or a parallel in-memory implementation.",
                ]
            : [
                "Output ONLY the files you need to change using the exact format: ```filename:src/styles.css",
                "Do NOT output src/index.tsx or package.json if they are unchanged.",
                "For small changes: use surgical edit markers — // BEGIN_EDIT: [desc] ... // END_EDIT",
                "For large changes (>50% of file): output the complete file.",
                "Preserve all existing logic and structure that was not mentioned in the request.",
              ]
          : fullstackEditMode
            ? agenticBuild
              ? [
                  "Use the agentic sandbox tools to modify the existing full-stack project; do not print fenced code or pipeline surgical edit markers.",
                  "Prefer edit_file for existing files and write_files for new files. When write_files is used, provide complete file contents.",
                  "Preserve the existing server runtime, API contracts, database provider/schema, authentication, authorization and RLS/security boundaries.",
                  "Do not replace real backend calls with localStorage, mock data or a parallel in-memory implementation.",
                  "Keep existing functionality and the design system unless the user explicitly asks to change them.",
                ]
              : [
                  "Output each changed file using the exact format: ```filename:<path> (path in the fence opening).",
                  "Output complete file contents for changed files; do not use pipeline surgical edit markers.",
                  "Preserve the existing server runtime, API contracts, database provider/schema, authentication, authorization and RLS/security boundaries.",
                  "Do not replace real backend calls with localStorage, mock data or a parallel in-memory implementation.",
                  "Keep existing functionality and the design system unless the user explicitly asks to change them.",
                  "Do NOT output package.json or .env unless the user explicitly requests a dependency/environment change.",
                ]
            : editDetectedFramework !== "react"
              ? [
                  "Output EVERY file you change using the exact format: ```filename:<path> (path in the fence opening).",
                  "Keep ALL existing functionality that the user did NOT ask to change.",
                  "Preserve the existing design system, color palette, and component structure.",
                  "Do NOT output package.json or .env — the environment provides them.",
                ]
              : [
                  "Output EVERY file using the exact format: ```filename:src/App.tsx (path in the fence opening).",
                  "Always output src/App.tsx, src/index.tsx, and package.json — even if unchanged.",
                  "Keep ALL existing functionality that the user did NOT ask to change.",
                  "Preserve the existing design system, color palette, and component structure.",
                ]
        : isFullstackBuild
          ? fullstackFramework === "nextjs"
            ? fullstackDb === "mongodb"
              ? [
                  "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                  "Generate app/page.tsx, app/layout.tsx, app/globals.css, app/api/health/route.ts, one app/api/<resource>/route.ts per requested resource, lib/db.ts and lib/models/<resource>.ts.",
                  "Do NOT generate src/db/schema.ts, src/lib/db.ts, src/index.tsx, src/App.tsx, next.config.ts or next.config.js — use the Next.js root-level lib/ and app/ conventions.",
                  "lib/db.ts must export a server-only connectDB() helper; lib/models/<resource>.ts must export each Mongoose model described by the DATABASE section.",
                  "app/api/*/route.ts: call connectDB() then use the matching Mongoose model — server-side only.",
                  "app/page.tsx is a Server Component — it may read through the server-only lib/db.ts and lib/models layer directly. Mark sub-components 'use client' only when they need browser interactions.",
                  "Do NOT generate a separate src/server/ directory or Hono server — Next.js Route Handlers ARE the backend.",
                  "Do NOT generate package.json or .env — the environment provides them.",
                ]
              : fullstackDb === "none"
                ? [
                    "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                    "Generate app/page.tsx, app/layout.tsx, app/globals.css and app/api/health/route.ts, plus only the additional Route Handlers required by the user's explicit API requirements.",
                    "No application database was requested. Do NOT generate src/db/*, database clients, Supabase/MongoDB schemas, migrations, or a database connection gate.",
                    "Do NOT generate next.config.ts, next.config.js, src/index.tsx, or src/App.tsx — the environment provides config files and this is NOT a React/Vite project.",
                    "Do NOT generate a separate src/server/ directory or Hono server — Next.js Route Handlers ARE the backend.",
                    "Do NOT generate package.json or .env — the environment provides them.",
                  ]
                : [
                  "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                  "Generate app/page.tsx, app/layout.tsx, app/globals.css, app/api/health/route.ts, one app/api/<resource>/route.ts per requested resource, src/db/types.ts and src/db/schema.sql.",
                  "Do NOT generate next.config.ts, next.config.js, src/index.tsx, or src/App.tsx — the environment provides config files and this is NOT a React/Vite project.",
                  "src/db/types.ts must export TypeScript interfaces per table; src/db/schema.sql must have CREATE TABLE + RLS.",
                  "app/api/*/route.ts: use the session-aware server helper from lib/supabase/server.ts (createServerClient with request cookies/caller session) so auth.uid() resolves inside RLS. If you construct a request client manually, use the anon key and forward the caller's Authorization header. Never a service-role client, never a module-level privileged client, and NEVER import server credentials in 'use client' components.",
                  "app/page.tsx is a Server Component — query Supabase through the session-aware lib/supabase/server.ts helper so the current user's identity and RLS apply. Never use a service-role key for end-user page reads. Mark interactive sub-components 'use client' only when needed.",
                  "Do NOT generate a separate src/server/ directory or Hono server — Next.js Route Handlers ARE the backend.",
                  "Do NOT generate package.json or .env — the environment provides them.",
                ]
            : fullstackFramework === "tanstack"
              ? fullstackDb === "mongodb"
                ? [
                    "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                    "Generate ALL of: app/routes/__root.tsx, app/routes/index.tsx, app/client.tsx, app/router.tsx, app/globals.css, app.config.ts, src/db/schema.ts, src/lib/db.ts.",
                    "src/db/schema.ts must export Mongoose schemas/models; src/lib/db.ts must export connectDB() per the DATABASE section.",
                    "Data fetching: use createServerFn (server-side) — call connectDB() + Mongoose inside the server fn. Never call Mongoose from client components.",
                    "For mutations: use createServerFn({ method: 'POST' }) called from event handlers.",
                    "Do NOT generate a separate src/server/ directory or Hono server — TanStack Start server functions ARE the backend.",
                    "Do NOT generate package.json or .env — the environment provides them.",
                  ]
                : fullstackDb === "none"
                  ? [
                      "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                      "Generate ALL of: app/routes/__root.tsx, app/routes/index.tsx, app/client.tsx, app/router.tsx, app/globals.css and app.config.ts.",
                      "No application database is selected. Do NOT generate src/db/*, schemas, migrations or database clients.",
                      "Use TanStack Start server functions only for the actual server behavior the user requested; do not invent persistent data storage.",
                      "Do NOT generate package.json or .env — the environment provides them.",
                    ]
                  : [
                      "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                      "Generate ALL of: app/routes/__root.tsx, app/routes/index.tsx, app/client.tsx, app/router.tsx, app/globals.css, app.config.ts, src/db/types.ts, src/db/schema.sql.",
                      "src/db/types.ts must export TypeScript interfaces per table; src/db/schema.sql must have CREATE TABLE + RLS.",
                      "Data fetching: use createServerFn (server-side) — the loader calls the server fn, the component reads Route.useLoaderData(). Never call Supabase from client components directly.",
                      "For mutations: use createServerFn({ method: 'POST' }) called from event handlers.",
                      "Do NOT generate a separate src/server/ directory or Hono server — TanStack Start server functions ARE the backend.",
                      "Do NOT generate package.json or .env — the environment provides them.",
                    ]
              : fullstackDb === "mongodb"
                ? [
                    "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                    "Generate ALL of: src/db/schema.ts, src/lib/db.ts, src/server/index.ts, src/server/routes/api.ts, src/lib/api.ts, src/App.tsx, src/index.tsx.",
                    "Add src/server/routes/auth.ts ONLY if the app needs login/accounts (see AUTH MODE).",
                    "src/App.tsx must have `export default function App()` and fetch data via src/lib/api.ts.",
                    "Backend: Hono.js + Mongoose (MongoDB) — NOT Supabase, NOT @supabase/supabase-js; export const api = new Hono(); routes prefixed /api/; Zod validation.",
                    "src/db/schema.ts must export Mongoose schemas/models for every collection; src/lib/db.ts must export connectDB() per the DATABASE section.",
                    "Do NOT generate package.json or .env — the preview environment provides them with MONGODB_URI wired in.",
                  ]
                : wantsPython
                  ? fullstackDb === "none"
                    ? [
                        "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                        "Generate src/server/main.py, requirements.txt, src/lib/api.ts, src/App.tsx and src/index.tsx.",
                        "Backend: Python FastAPI from the provided Ubuntu Python runtime. No database was selected; do not generate schema, database clients or migrations.",
                        "Do NOT claim API data survives server restarts; use only the server behavior the user actually requested.",
                        "Do NOT generate package.json or .env — the preview environment provides them.",
                      ]
                    : [
                        "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                        "Generate ALL of: src/server/main.py, requirements.txt, src/db/types.ts, src/db/schema.sql, src/lib/api.ts, src/App.tsx and src/index.tsx.",
                        "src/App.tsx must have `export default function App()` and fetch data via src/lib/api.ts.",
                        "Backend: Python FastAPI + Supabase — follow the dedicated FASTAPI_SUPABASE_INSTRUCTION and FASTAPI_AUTH_INSTRUCTION when authentication is required; do not generate Hono/Node backend files.",
                        "src/db/types.ts must export TypeScript interfaces for every table; src/db/schema.sql must have CREATE TABLE statements for every table.",
                        "Do NOT generate package.json or .env — the preview environment provides them with the Supabase keys wired in.",
                      ]
                  : fullstackDb === "none"
                    ? [
                        "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                        "Generate src/server/app.ts, src/server/index.ts, src/server/routes/api.ts, src/lib/api.ts, src/App.tsx and src/index.tsx.",
                        "Backend: Hono.js on Node.js with Zod validation. There is no application database.",
                        "Do NOT generate src/db/*, database clients, Supabase/Mongo schemas, migrations or fake persistent storage.",
                        "The Vite frontend runs on :5173 and proxies /api to the Hono server on :3001. Use same-origin /api calls.",
                        "Do NOT generate package.json or .env — the preview environment provides them.",
                      ]
                    : [
                    "Output EVERY file using the exact format: ```filename:<path> (path in the fence opening).",
                    "Generate ALL of: src/db/types.ts, src/db/schema.sql, src/server/index.ts, src/server/routes/api.ts, src/lib/api.ts, src/App.tsx, src/index.tsx.",
                    "src/App.tsx must have `export default function App()` and fetch data via src/lib/api.ts.",
                    "Backend: Hono.js + Supabase (@supabase/supabase-js) — NOT drizzle-orm, NOT any TCP DB driver; export const api = new Hono(); routes prefixed /api/; Zod validation.",
                    "src/db/types.ts must export TypeScript interfaces for every table; src/db/schema.sql must have CREATE TABLE statements for every table.",
                    "Do NOT generate package.json or .env — the preview environment provides them with the Supabase keys wired in.",
                  ]
          : [
              "Output EVERY file using the exact format: ```filename:src/App.tsx (path in the fence opening).",
              "Always include src/App.tsx, src/index.tsx, and package.json.",
              "src/App.tsx must have `export default function App()`.",
            ];

    // The person's own words, stored first so the history reads as a
    // conversation rather than starting mid-reply. Nothing else records this:
    // the chat shows it from a sessionStorage key that dies with the tab.
    recordUserPrompt(sessionId, prompt);

    // ── Tell frontend what's being built (original prompt, never expanded) ──
    // These three are pipeline status, not thoughts. `internal: true` is what
    // tells the client to show them on its live activity line instead of
    // opening a thinking row for each — which is how "Thought for 1s" boxes
    // saying nothing got stacked in the transcript.
    server?.thinking(sessionId, { text: `Building: ${prompt}`, sessionId, internal: true });
    server?.thinking(sessionId, {
      text: hasExistingCode
        ? `Editing existing project (${Object.keys(existingFiles).length} files loaded)...`
        : "Starting new build...",
      sessionId,
      internal: true,
    });
    server?.thinking(sessionId, { text: "Calling AI model...", sessionId, internal: true });

    // ── Dispatch frontend agent ─────────────────────────────────────────────
    const dispatcher = getDispatcher();

    // When a reference image is attached, prepend a pixel-fidelity requirement
    // so it surfaces prominently in the user message alongside the system-prompt
    // instruction injected by buildSystemPrompt().
    const coreJourneyRequired = agenticBuild && shouldRequireCoreJourney({
      agentType: "frontend",
      taskDescription,
      userPrompt: prompt,
    });

    const effectiveRequirements = hasReferenceImage
      ? [
          "A reference screenshot/design has been provided. Extract ALL exact hex colors, font sizes, spacing, border-radius, and shadow values from it before writing any code.",
          "Every color and spacing value in your output must exactly match the reference — no approximations.",
          ...requirements,
        ]
      : requirements;

    // ── The build shape — trusted facts, not a plan ─────────────────────────
    // What this build IS: which framework, which database, which runtime, and
    // whether auth is required. Derived here from the classifier and the
    // existing files, never from the model, so an existing backend edit is not
    // mislabelled frontend-only and a missing user DB connection is not misread
    // as localStorage. It goes into the builder's prompt below.
    //
    // ── WHAT USED TO BE HERE: the planning pass. Removed 2026-12-09. ────────
    //
    // A separate cheap dispatch ran before the build, returned a product
    // blueprint plus a file-by-file map, and that map went into the builder's
    // prompt. The owner's instruction is that the MODEL should plan, and that a
    // separate planning system was never asked for.
    //
    // It is the right call on the evidence, not only on the instruction. Three
    // things were wrong with it:
    //
    //  - The planner planned BLIND. It ran before any file was read, so on an
    //    existing project it proposed a file map for a codebase it had not
    //    looked at — and the builder, which could read, was then handed that map
    //    as the shape to execute against. When the two disagreed the builder had
    //    to spend rounds disagreeing with its own prompt.
    //  - A failed planner made a GOOD build partial. `planningUnverified` was a
    //    term in `buildIncomplete`, so a planner that returned unparsable JSON
    //    marked a build that rendered, compiled and passed its tests as "scope
    //    not fully verified". An optional pass could downgrade a finished app.
    //  - It bought what the model does better anyway. Planning genuinely helps
    //    — that is why the pass existed — but the planning that helps is the
    //    model's own, done with the files in front of it. That is now step 1 of
    //    HOW TO BUILD in `prompt-builder.ts`: look with glob and grep, read what
    //    you will touch, then decide the shape before the first write, and put
    //    anything worth keeping in `note_finding` so round twenty still has it.
    //    The user does not lose sight of it: the model's reasoning streams to
    //    them as thinking rows, so they watch the real plan instead of a
    //    separate pass's summary of a guess.
    //
    // What went with it: the `Plan: N file(s)` preview line, the `plan/ready`
    // event on new builds, the `buildPlan` write to `build_sessions`, and
    // `planned`/`plannedFiles` on new `build_outcome` rows. The columns and the
    // projection case all remain, because rows written before today hold real
    // values and must still read back (bite 28: an absent key means the row is
    // from the other side of the change, and that has to stay legible).
    //
    // `build-planner.ts` keeps the shape helpers and loses `planBuild`,
    // `shouldPlan`, `parsePlan` and `formatPlanForPrompt`.
    const planningShape: PlanningBuildShape = hasExistingCode
      ? {
          projectMode: "existing-project",
          framework: editDetectedFramework,
          database: inferExistingDatabase(existingFiles),
          backendRuntime: existingHasPython
            ? "python"
            : existingBackendPaths.length > 0 ? "node" : "unknown",
          databaseAccess: "preserve-existing",
          auth: "preserve-existing",
          existingBackendArtifacts: existingBackendPaths.length > 0,
        }
      : isFullstackBuild
        ? {
            projectMode: "new-fullstack",
            framework: fullstackFramework,
            database: fullstackDb,
            backendRuntime: wantsPython ? "python" : "node",
            databaseAccess: databaseSetupState,
            auth: classification?.needsAuth ? "required" : "not-required",
            existingBackendArtifacts: false,
          }
        : {
            projectMode: "new-frontend",
            framework: fullstackFramework,
            database: classification?.persistence === "browser-local" ? "browser" : "none",
            backendRuntime: "none",
            databaseAccess: "not-applicable",
            auth: "not-applicable",
            existingBackendArtifacts: false,
          };

    // ── Completion audit, pass 1 of 2: the user's own words ─────────────────
    // Started here and awaited at the very end, so its latency hides behind the
    // build rather than adding to it.
    //
    // It reads `prompt` — the RAW request. Not the expanded prompt and not the
    // plan, both of which are already OUR interpretation of it. An audit built
    // from the builder's interpretation agrees with the builder's blind spots
    // by construction, which is how `editor-undo` passed every gate while
    // shipping no persistence at all.
    const criteriaPromise: Promise<ExtractResult> = shouldAudit()
      ? extractCriteria({ dispatcher, prompt, sessionId, userId, projectId, provider })
          // extractCriteria does not throw, so this is belt and braces — but it
          // still has to carry a structured reason, or a rejection here would
          // be the one path that reaches the record with nothing to say.
          .catch(() => ({ criteria: [], costUsd: 0, reason: "extraction threw", noCriteria: "dispatch-failed" as const }))
      : Promise.resolve({ criteria: [], costUsd: 0, reason: "disabled", noCriteria: "audit-disabled" as const });

    // Show what was understood as soon as extraction completes, without
    // joining the build's critical path. Catch the side-effect chain too so a
    // failed chat emit cannot become an unhandled rejection.
    void criteriaPromise
      .then((result) => {
        for (const line of formatCriteriaForUser(result)) {
          server?.thinking(sessionId, { sessionId, text: line });
        }
      })
      .catch((err) => logger.warn({ sessionId, err }, "Could not extract requirements"));

    // ── What must NOT be possible in this app (G2) ──────────────────────────
    // The same trick as the audit above, aimed at security: a pass that cannot
    // write code turns the request into rules, and something else tries to
    // break them later.
    //
    // It reads the RAW prompt for the same reason the audit does, and it runs
    // beside it rather than after it — two short JSON passes in parallel cost
    // one pass of latency.
    //
    // Only for builds that store or guard something. A landing page has no
    // threat model worth a dispatch, and asking for one produces exactly the
    // boilerplate the filter exists to throw away.
    const authIntentForReview = hasExistingCode ? needsAuth(prompt) : classification?.needsAuth === true;
    const wantsThreatModel = shouldAudit() && (isFullstackBuild || authIntentForReview);
    const threatsPromise: Promise<ThreatExtractResult> = wantsThreatModel
      ? extractThreats({ dispatcher, prompt, sessionId, userId, projectId, provider })
          .catch(() => ({ threats: [], costUsd: 0, reason: "extraction threw" }))
      : Promise.resolve({ threats: [], costUsd: 0, reason: "not a build that guards anything" });

    void threatsPromise
      .then((result) => {
        if (result.threats.length > 0) {
          console.log(
            `[build] threats session=${sessionId} kept=${result.threats.length} ` +
            `generic=${result.generic ?? 0} dropped=${result.dropped ?? 0}`,
          );
        }
        // Retained for threat security audit; omitted from chat thinking stream
      })
      .catch((err) => logger.warn({ sessionId, err }, "Could not show the threat model in chat"));

    // Fetched unconditionally now — there's no upfront keyword gate deciding
    // whether this build might need a connected service; the model decides
    // that itself once these are attached to the dispatch. Cheap (single DB
    // query + decrypt per row, no network calls) even when empty.
    const userMcpServers = await getConnectedMcpServers(userId).catch(() => []);
    // Firecrawl/Exa are platform-level (env-var-gated, not user-connected) —
    // mcp-action-agent.ts always included them for the same reason: a reference
    // URL in the prompt shouldn't require a user to have connected anything.
    // They still go through the same read-only classification as everything
    // else below, not special-cased as trusted.
    //
    // Internal providers use the same locally executed MCP tool path as
    // user-connected servers, independent of the model gateway.
    // Exa is gated behind EXA_API_KEY exactly like Firecrawl: an MCP server
    // attached with no authToken fails the client's auth resolution on every
    // single call ("Could not resolve authentication method"), so offering it
    // keyless only teaches the model to burn rounds on a tool that can never
    // work.
    // They attach only when the prompt actually contains a URL to scrape.
    // A build with no reference URL never sees them: the local web_search tool
    // already covers documentation lookups, and offering the scrapers on every
    // build is exactly what let the model reach for them on connected-data
    // prompts the intent router mis-sent to the build path (2026-11-04).
    const promptHasUrl = /https?:\/\/\S+/.test(prompt);
    const internalMcpServers = [
      ...(promptHasUrl && config.FIRECRAWL_API_KEY
        ? [{ slug: "firecrawl", name: "Firecrawl", url: "https://mcp.firecrawl.dev/v2/mcp", authToken: config.FIRECRAWL_API_KEY }]
        : []),
      ...(promptHasUrl && config.EXA_API_KEY
        ? [{ slug: "exa", name: "Exa", url: "https://mcp.exa.ai/mcp", authToken: config.EXA_API_KEY }]
        : []),
    ];
    // User-connected servers now reach Modal builds too. The old guard emptied
    // this for Modal because MCP forced the dispatch onto Anthropic, so a user
    // who connected GitHub got a build on a provider with no credentials rather
    // than GitHub tools. The dispatcher no longer switches provider on MCP —
    // read-only tools are offered as ordinary functions and executed our side,
    // writes still go through the approval-gated proxies — so the guard would
    // now only be hiding the servers the user deliberately connected.
    //
    // Attach only user servers relevant to this prompt; internal web tools are
    // shared local tools for both gateways.
    // The build's SHAPE is passed, not just the prompt. A prompt names the
    // product ("ik watches ka ecomm store"), never the infrastructure, so asking
    // it whether a database is in play drops Supabase on exactly the builds that
    // need it — measured 2026-12-15 on build 320fe9cc, where all eleven
    // connected servers were dropped on a fullstack e-commerce build. The gate
    // was working as written; it was reading the wrong thing.
    const { kept: relevantUserMcp, dropped: droppedMcp, reasons: mcpKeepReasons } =
      serversForPrompt(prompt, userMcpServers, {
        fullstack: isFullstackBuild,
        databaseAccess: databaseSetupState,
      });
    if (droppedMcp.length > 0 || relevantUserMcp.length > 0) {
      console.log(
        `[build] mcp relevance project=${projectId} ` +
        `kept=[${relevantUserMcp.map((s) => `${s.slug}:${mcpKeepReasons[s.slug] ?? "?"}`).join(",")}] ` +
        `dropped=[${droppedMcp.join(",")}]`,
      );
    }
    const mcpServers = [...relevantUserMcp, ...internalMcpServers];

    // ── What deploy_app needs, if the user connected Vercel ──────────────────
    // Lifted from the servers already resolved above rather than read again:
    // `getConnectedMcpServers` has run and already decrypted these, so a second
    // lookup would be a second decrypt of the same row.
    //
    // Resolved HERE and passed down, not looked up inside the tool module. Doing
    // it there would import integrations.ts into agents/tools.ts and pull the
    // database and crypto helpers into scripts/mcp-tools.test.ts, which runs
    // free and without credentials today — trap 9's exact shape.
    //
    // Absent is a normal state, not a failure: most users will not have Vercel
    // connected, and the tool answers that with a sentence telling them how.
    // The project's NAME is not otherwise loaded in this function, and it is
    // what the user will see in their own Vercel dashboard — so it is worth one
    // read, but only for the users who actually connected Vercel. Guarding the
    // query on the token keeps it off the path of everyone who did not.
    // MEASURED 2026-10-21: this used to read `vercelMcp.authToken`, and that
    // field is now null on every path — Vercel's MCP auth became OAuth, whose
    // token lives in the session rather than on the server record. So
    // `deploy_app` could never receive a token again, while still being offered
    // to the model. The REST deploy needs an account token, which is a
    // different credential from the MCP one, so it is read as its own thing.
    // REST-only providers carry their credentials the same way: resolved here
    // and passed down so the *_query tools can answer with real data.
    const restCreds = await getRestProviderCredentials(userId).catch(() => ({}));

    // The build-path model gets the same authoritative connection summary the
    // query chat gets, so "what's connected" answered inside a build reports
    // the database's truth instead of the prompt's provider list.
    const connectedServices = await getConnectedServicesSummary(userId).catch(() => []);

    const vercelMcp = userMcpServers.find((s) => s.slug === "vercel");
    const vercelDeployToken = vercelMcp
      ? await getUserVercelDeployToken(userId).catch(() => null)
      : null;
    const vercelTeamId = vercelDeployToken
      ? await getUserVercelTeamId(vercelDeployToken).catch(() => undefined)
      : undefined;
    let deployCtx: { vercelToken: string; teamId?: string; projectName: string } | undefined;
    if (vercelDeployToken) {
      const named = await db
        .select({ name: projects.name })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1)
        .catch(() => []);
      deployCtx = {
        vercelToken: vercelDeployToken,
        ...(vercelTeamId ? { teamId: vercelTeamId } : {}),
        projectName: named[0]?.name ?? "lampcode-app",
      };
    }

    // The threat model, if it arrived in time, goes to the model BEFORE it
    // writes anything.
    //
    // Telling it "a clinician may only read their own patients' appointments"
    // up front is worth far more than catching the opposite afterwards: the
    // first costs one sentence, the second costs a repair dispatch and may not
    // be fixable without rewriting the data layer.
    //
    // It has been running in parallel since well above this line, so in
    // practice this waits for little or nothing. The timeout exists so that a
    // slow or wedged extraction can never hold a build hostage — it is an
    // improvement to the prompt, not a prerequisite for it.
    const threatsForBuild = wantsThreatModel
      ? await Promise.race([
          threatsPromise.then((r) => r.threats).catch(() => []),
          new Promise<ThreatRequirement[]>((resolve) => setTimeout(() => resolve([]), 20_000)),
        ])
      : [];
    const threatBlock = formatThreatsForModel(threatsForBuild);
    if (threatBlock) {
      console.log(`[build] threats in-prompt session=${sessionId} count=${threatsForBuild.length}`);
    }

    // The intent classifier routes informational asks to the query path, but
    // when one slips through as a build (misclassification or classifier
    // failure → build fallback) the model used to grab a web tool (Firecrawl/
    // Exa) for the user's own repos and then fail src/App.tsx generation. This
    // block gives the generation model the same routing rule the query prompt
    // has.
    const connectedDataRule =
      `\n\nCONNECTED-SERVICES ROUTING:\n` +
      `If the user's request only asks to list, show, check or inspect data from their OWN connected accounts — GitHub repositories, issues, pull requests, CI runs, Vercel deployments, Shopify store, WordPress, Twilio, SendGrid, Mailchimp — do NOT generate or modify any app files for it.\n` +
      `Call the matching read-only tool (github_query, vercel_query, shopify_query, wordpress_query, twilio_query, sendgrid_query, mailchimp_query) and answer from its results in your final message.\n` +
      `If the user asks which services or tools are connected, call integrations_status and answer from its result — never invent a connection status list.\n` +
      `If Google Stitch MCP tools are available (e.g. google-stitch__create_project, google-stitch__generate_screen_from_text, google-stitch__get_screen, google-stitch__list_projects) and the user requests UI design with Stitch or asks to use Stitch:\n` +
      `Call the Stitch tools first to generate design screens, extract the layout and components, and build the React app reflecting that design.\n` +
      `NEVER use web_search, Firecrawl or Exa for the user's private account data — web tools only see the public internet. If a tool reports the service is not connected, say so and tell the user to connect it in the Integrations panel.\n`;

    // Reuse independently extracted original-user criteria as the generator's
    // implementation checklist. The plan is an interpretation, not a substitute
    // for the user's own requested outcomes.
    const extractedCriteria = await criteriaPromise;
    const acceptanceBlock = formatAcceptanceCriteriaForBuild(extractedCriteria.criteria);

    const result = await dispatcher.dispatch({
      agentType: "frontend",
      usageCategory: "build",
      provider,
      task: {
        description:
          taskDescription +
          formatBuildShapeForPrompt(planningShape) +
          acceptanceBlock +
          connectedDataRule +
          (threatBlock ? `\n\n${threatBlock}` : ""),
        requirements: effectiveRequirements,
        outputFormat: "code",
        hasReferenceImage,
        imageAttachments: attachments?.filter((a) => typeof a === "string" && /^data:image\//i.test(a)),
        isAgentBuild: agentBuildFlag,
        hasAnimationContext: animationFlag,
        projectMemory,
        projectManifest,
        businessContext,
        ...(memoryRules ? { memoryRules } : {}),
        ...(brainFiles.length ? { brainFiles } : {}),
      },
      sessionId,
      userId,
      projectId,
      projectSkillDir: lastRecoverableRow[0]?.outputDir ?? undefined,
      // Tool-calling (load_skill/read_project_file/request_write_action, plus
      // any connected services' read-only MCP tools) is scoped to this, the
      // original generation dispatch — the fix loops below already give the
      // model precise, targeted context directly, so they don't opt in.
      // cumulativeUsd is 0 here: this is the first dispatch of the build.
      enableTools: true,
      costGuard: { cumulativeUsd: extractedCriteria.costUsd, maxUsd: MAX_BUILD_COST_USD },
      agenticBuild,
      userPrompt: prompt,
      // Only this loop knows the ORDER of its rounds, tool calls, gate verdicts
      // and writes — which is the one thing the outcome could never reconstruct
      // afterwards, and the reason a gate verdict used to outlive the write
      // that invalidated it.
      onEvent: (event) => recorder.record(event),
      // Only on an edit — on a new build there is no prior project, and an
      // empty map would make list_files fall through to the sandbox anyway.
      taskProducesApp,
      ...(hasExistingCode ? { projectFiles: existingFiles } : {}),
      ...(hasExistingCode && contextFiles ? { contextFiles: Object.entries(contextFiles).map(([path, content]) => ({ path, content })) } : {}),
      onSandboxLog: (line: string) =>
        server?.emitToRoom(sessionId, "build:preview_log", { sessionId, line }),
      // The tool loop runs this once, just before it accepts that the model is
      // finished, so a failing suite is something the model can still act on
      // rather than a red row it never saw. Passed as a callback because
      // `runTests` lives in e2b-service, which the dispatcher must not import
      // (bite 9) — see `runProjectTests` on the options type.
      runProjectTests: () => runTests(projectId),
      mcpServers,
      serviceCredentials: restCreds,
      connectedServices,
      ...(deployCtx === undefined ? {} : { deploy: deployCtx }),
    });

    outcomeDraft = {
      rounds: result.rounds,
      turnsExhausted: result.turnsExhausted,
      budgetExhausted: result.budgetExhausted,
      filesWritten: Object.keys(result.generatedFiles).length,
      toolCalls: countToolCalls(result.toolCalls),
      // "never" and "unavailable" are different failures and both matter: the
      // first is a model that didn't look, the second is a gate that couldn't
      // run. Collapsing either into "fail" is how a structurally broken
      // check_page looked like a model problem for three weeks.
      checkPage: result.gateResults.checkPage ?? "never",
      checkTypes: result.gateResults.checkTypes ?? "never",
      checkTests: result.gateResults.checkTests ?? "never",
      // The reason, carried next to the verdict. Spread only when present:
      // absent must keep meaning "no reason recorded", never an empty object
      // that reads like a page with no problems.
      ...(result.gateResults.pageFailure === undefined
        ? {}
        : { pageFailure: result.gateResults.pageFailure }),
      // Which tests failed, spread the same way and for the same reason:
      // absent means no detail was recorded, which is not the same as a clean
      // suite — `checkTests: "pass"` is the only thing that means that.
      ...(result.gateResults.testFailure === undefined
        ? {}
        : { testFailure: result.gateResults.testFailure }),
      // Layout notes, spread the same way and for the same reason: absent
      // means the sweep found none OR never ran, and an empty array would
      // claim the first.
      ...(result.gateResults.layoutFindings === undefined
        ? {}
        : { layoutFindings: result.gateResults.layoutFindings }),
      // First-run empty states, spread identically. Same absent-means-unknown
      // rule: an empty array would claim the sweep looked and found none.
      ...(result.gateResults.emptyStateFindings === undefined
        ? {}
        : { emptyStateFindings: result.gateResults.emptyStateFindings }),
      // Always written, unlike the two above: a row must say which kind of
      // task it was, so a row whose page gate did not apply can be audited for
      // why, and so the two kinds can be counted separately. Absent only on
      // rows written before 2026-12-07.
      taskKind,
      staleCheckPage: result.gateResults.writesAfterCheckPage ?? 0,
      staleCheckTypes: result.gateResults.writesAfterCheckTypes ?? 0,
      staleCheckTests: result.gateResults.writesAfterCheckTests ?? 0,
      churn: result.churn,
      deadCodeCalled: result.deadCode.called,
      ...(result.review.called
        ? {
            review: {
              deep: result.review.deep,
              total: result.review.total,
              unreviewed: result.review.unreviewed,
              findings: result.review.findings,
              dropped: result.review.dropped,
              costUsd: result.review.costUsd,
            },
          }
        : {}),
      costUsd: result.costUsd + result.review.costUsd + extractedCriteria.costUsd,
      durationMs: Date.now() - buildStartedMs,
    };

    // review_code dispatches a model per file, inside the main dispatch's tool
    // loop, so its spend is not in result.costUsd and would otherwise be
    // invisible. A review that cost more than the build must not look free.
    // Running spend across this build's dispatches. The main dispatch above
    // always fires regardless of cost — there is nothing to check it against yet.
    // The planning pass counts: it is a model call this build paid for, and
    // leaving it out would understate every planned build's cost.
    let cumulativeCostUsd = result.costUsd + result.review.costUsd + extractedCriteria.costUsd;

    // ── Check for cancellation ──────────────────────────────────────────────
    if (cancelledSessions.has(sessionId)) {
      cancelledSessions.delete(sessionId);
      // Tell the client the build actually stopped — the frontend listens for
      // "build:cancelled" to clear its "building" state. Without this the UI
      // hangs forever after the user presses cancel.
      server?.buildCancelled(sessionId);
      return;
    }

    // ── Parse and write files ───────────────────────────────────────────────
    console.log("[DEBUG] LLM output first 500 chars:", result.content.substring(0, 500))
    console.log("[DEBUG] LLM output last 200 chars:", result.content.substring(result.content.length - 200))

    const outputDir = join(WORKSPACE_BASE, projectId, sessionId, "frontend");
    await mkdir(outputDir, { recursive: true });

    // For every follow-up edit: seed the new output directory with the COMPLETE
    // previous app. Prefer its session directory; old failed builds may only
    // have the project-scoped Storage snapshot, which must be materialised here.
    if (preserveExistingFiles) {
      if (lastRecoverableRow[0]?.outputDir) {
        const copied = await copyExistingFiles(lastRecoverableRow[0].outputDir, outputDir);
        console.log(`[build] copied ${copied} existing files from recoverable session to new outputDir`);
      } else {
        await writeProjectFilesToDirectory(existingFiles, outputDir);
        console.log(`[build] restored ${Object.keys(existingFiles).length} project-storage files to new outputDir`);
      }
    }

    // Keep the build-start snapshot for diff_since while removing these paths from current output.
    for (const deletedPath of result.deletedFiles) {
      const fullPath = resolve(outputDir, deletedPath);
      if (fullPath !== outputDir && fullPath.startsWith(outputDir + sep)) {
        await rm(fullPath, { force: true });
      }
    }

    // In agentic mode the model is told to write files through write_files
    // rather than printing ```filename fences, so the file set normally comes
    // back from the dispatch. Normally — but not every model actually calls
    // the tool. A model that ignores the instruction (or whose endpoint
    // doesn't really support tool calling) still writes perfectly good code,
    // just in its reply, and reading only generatedFiles threw all of it away
    // and reported "generation failed" over a build that had produced a whole
    // app. Fall back to parsing the reply: an agentic build that degrades into
    // a pipeline build is a far better outcome than no build.
    let parsedFiles: ParsedFile[];
    if (agenticBuild) {
      const written = Object.entries(result.generatedFiles).map(([path, code]) => ({ path, code }));
      if (written.length > 0) {
        parsedFiles = written;
        console.log(`[build] agentic mode produced ${written.length} file(s) via its tools`);
      } else if (result.toolCalls.length > 0) {
        // Tools were used and nothing was written: that is a decision, not a
        // failure. On an edit the model can read the project, find the change
        // already present, and correctly write nothing — which is exactly what
        // happened here (toolCalls=5, files=0). Parsing the reply in that case
        // mined prose for code and invented a file out of an explanation, which
        // then failed validation and told the user the project was missing
        // App.tsx while it sat there rendering perfectly.
        parsedFiles = [];
        console.log(
          `[build] agentic mode wrote no files but used ${result.toolCalls.length} tool(s) ` +
            `— treating as a deliberate no-op, not parsing the reply`,
        );
      } else {
        parsedFiles = parseFilesFromContent(result.content);
        logger.warn(
          {
            sessionId,
            projectId,
            model: result.modelUsed,
            toolCallsMade: result.toolCalls.length,
            toolNames: [...new Set(result.toolCalls.map((t) => t.name))],
            stopReason: result.stopReason,
            recoveredFiles: parsedFiles.length,
          },
          "Agentic build wrote no files via write_files — falling back to parsing the reply. " +
            "toolCallsMade: 0 means the model never called any tool at all, which usually means " +
            "this model or endpoint does not do tool calling; the harness cannot work on it.",
        );
        console.log(
          `[build] agentic mode produced 0 file(s) via its tools ` +
            `(toolCalls=${result.toolCalls.length}) — recovered ${parsedFiles.length} file(s) from the reply`,
        );
      }
    } else {
      parsedFiles = parseFilesFromContent(result.content);
    }

    // ── Pure action-only response ────────────────────────────────────────────
    // The model used a connected service's MCP tool, or declined a write
    // action via request_write_action, and produced no file fences — this was
    // never trying to build an app. Deliver it as a completion here, before
    // the fix-agent retry and entry-point checks below (both of which assume
    // "no files" means a failed generation, which would be wrong here) and
    // before the sandbox/fix-loop pipeline this function runs afterward.
    if (parsedFiles.length === 0 && (result.mcpToolCalls.length > 0 || result.requestedWriteAction)) {
      logger.info(
        {
          sessionId,
          mcpToolCalls: result.mcpToolCalls.map((t) => `${t.serverName}.${t.name}`),
          requestedWriteAction: result.requestedWriteAction,
        },
        "Action-only response — no files produced, delivering as a completion instead of a build",
      );
      server?.buildComplete(sessionId, {
        sessionId,
        files: {},
        backendFiles: {},
        backendFileCount: 0,
        previewUrl: null,
        totalFiles: 0,
        summary: result.content || "Done.",
      });
      return;
    }

    // Auto-trigger fix agent if frontend produced no structured file output.
    //
    // Never on an agentic EDIT. This rescue re-parses ```filename fences, and
    // on an edit a model that read the project and correctly concluded nothing
    // needed changing also produces zero files and a short reply — answering
    // that by spending another dispatch and writing stale fences over a project
    // that was already correct is a regression, not a repair. A new agentic
    // build with nothing to show has genuinely failed, so it still gets the
    // rescue like any other build.
    if (!(agenticBuild && hasExistingCode) && parsedFiles.length === 0 && result.content.trim().length < 200) {
      logger.warn({ sessionId }, "Frontend agent produced no structured output — triggering fix agent");
      try {
        const fixResult = await dispatcher.triggerFixAgent(
          "frontend",
          `Original prompt: ${prompt}\nAgent response: ${result.content.slice(0, 500)}`,
          sessionId, projectId, userId,
        );
        parsedFiles = parseFilesFromContent(fixResult.content);
      } catch (fixErr) {
        logger.error({ sessionId, fixErr }, "Fix agent also failed");
      }
    }

    // The filter that used to live here is gone, because what it filtered is
    // gone: `parseFilesFromContent` no longer injects `src/index.tsx` (see the
    // long note there). It was the ONLY guard, on the FIRST of twenty parses,
    // so every repair loop was handed the file anyway — which is how a Next.js
    // build ended up with four stylesheet-repair warnings for a file nobody
    // wrote. A model that writes `src/index.tsx` on a Next.js project despite
    // the prompt forbidding it still gets that file written; that is its own
    // output, not something invented here, and `patchEntryStylesheet` now
    // declines to touch it on a framework where it is not an entry point.

    // ── Drop files the model emitted with no actual content ─────────────────
    // A real build ("counter app with login") produced 13 files of which 5 were
    // empty — including src/db/types.ts, which src/lib/api.ts and src/App.tsx
    // both import (so the app could not compile), and src/server/index.ts,
    // which `test -f` still matches, so ensureBackendServer would start a
    // backend that dies instantly. The non-empty gate further down only runs
    // when the classifier tagged the build "fullstack"; that one was tagged
    // frontend, so nothing checked the backend files the model wrote anyway.
    // An empty file can never help: don't write it and don't count it toward
    // "Built your app with N files". Runs BEFORE the entry-point check below so
    // an empty src/App.tsx is correctly treated as a missing entry point.
    const emptyFiles = parsedFiles.filter((f) => isEffectivelyEmpty(f.code)).map((f) => f.path);
    if (emptyFiles.length > 0) {
      parsedFiles = parsedFiles.filter((f) => !isEffectivelyEmpty(f.code));
      logger.warn({ sessionId, projectId, emptyFiles }, "Model emitted empty files — dropping them");
      server?.emitToRoom(sessionId, "build:warning", {
        sessionId,
        message: `The AI left ${emptyFiles.length} file(s) empty, so they were skipped: ${emptyFiles.join(", ")}. Send a follow-up prompt to fill them in.`,
        validationErrors: emptyFiles.map((p) => `${p}: empty file`),
      });
    }

    // ── Fail loudly on missing entry point for NEW builds ───────────────────
    // parseFilesFromContent no longer injects a placeholder component when it
    // can't find the entry point — that used to let broken generations silently
    // report "success" with a fake "could not be extracted" component. For a
    // brand-new build (no existing code to fall back on), a missing entry point
    // means the generation genuinely failed: warn the client and abort.
    const expectedEntryPoint =
      fullstackFramework === "nextjs"   ? "app/page.tsx" :
      fullstackFramework === "tanstack" ? "app/routes/index.tsx" :
      "src/App.tsx";
    if (!hasExistingCode && !parsedFiles.some((f) => f.path === expectedEntryPoint)) {
      // Say which of the two actually happened. A cut-off response and a model
      // that genuinely produced nothing usable look identical from here, but
      // they mean completely different things to the person waiting: one is
      // "ask for less in one go", the other is "try again".
      const msg = result.stopReason === "max_tokens"
        ? `The build ran out of room before finishing ${expectedEntryPoint}. Try asking for a smaller first version — you can add the rest in follow-up messages.`
        : `The AI did not produce a valid ${expectedEntryPoint} — generation failed.`;
      logger.error({ sessionId, projectId }, `Parse failure: ${expectedEntryPoint} missing from new build output`);
      server?.emitToRoom(sessionId, "build:warning", {
        sessionId,
        message: msg,
        missingFiles: [expectedEntryPoint],
      });
      throw new Error(msg);
    }

    let filesToWrite: ParsedFile[] =
      parsedFiles.length > 0
        ? parsedFiles
        : [{ path: "output.md", code: result.content }];

    // Fullstack builds must produce non-empty api.ts / db.ts / .env.example /
    // README.md. If any are missing, attempt one focused retry for only those files
    // before continuing — avoids broken deploys without risking infinite loops.
    if (isFullstackBuild) {
      const fileRecord: Record<string, string> = Object.fromEntries(
        filesToWrite.map((f) => [f.path, f.code]),
      );
      const missing = findMissingFullstackFiles(fileRecord, fullstackFramework, fullstackDb === "unknown" ? "none" : fullstackDb, wantsPython ? "python" : "node");
      if (missing.length > 0) {
        logger.warn({ sessionId, missing }, "Fullstack build missing required files — attempting focused retry");
        server?.thinking(sessionId, {
          text: `Retrying generation for missing files: ${missing.join(", ")}`,
          sessionId,
        });

        try {
          const isNextJsRetry = fullstackFramework === "nextjs";
          const dbLabel = fullstackDb === "mongodb"
            ? "MongoDB (Mongoose — use mongoose models, connectDB() from src/lib/db.ts)"
            : fullstackDb === "supabase"
              ? "Supabase PostgreSQL with caller-session/RLS semantics"
              : "No application database was requested; do not add one.";

          const retryDescription = isNextJsRetry
            ? `FULLSTACK BUILD: Next.js App Router. Repair only the missing Next.js files listed below.\\n` +
              `App description: ${prompt}\\n` +
              `Runtime: Next.js App Router on Ubuntu, one Node process on port 3000.\\n` +
              `Database: ${dbLabel}\\n` +
              `Missing files:\\n` + missing.map((f) => `- ${f}`).join("\\n") + "\\n\\n" +
              "Use Next.js App Router conventions only. Do not generate Vite entry points, src/App.tsx, src/index.tsx, a Hono server, or a Vite proxy."
            : `The following backend/db files were empty or missing from the first build pass and must be generated now:\\n` +
              missing.map((f) => `- ${f}`).join("\\n") + "\\n\\n" +
              `App description: ${prompt}\\n` +
              `Backend framework: Hono.js on Node.js, port 3001\\n` +
              `Database: ${dbLabel}\\n\\n` +
              `Per-file requirements:\\n` +
              (missing.includes("src/db/types.ts") ? "- src/db/types.ts: TypeScript interfaces for every DB table/collection.\\n" : "") +
              (missing.includes("src/db/schema.sql") ? "- src/db/schema.sql: CREATE TABLE statements + RLS policies for every table.\\n" : "") +
              (missing.includes("src/server/index.ts") ? "- src/server/index.ts: Hono entry point with CORS, mounts api router on /api, serves on port 3001.\\n" : "") +
              (missing.includes("src/server/routes/api.ts") ? "- src/server/routes/api.ts: ALL API routes the frontend needs — Zod validation, try/catch on every route.\\n" : "");

          if (cumulativeCostUsd >= MAX_BUILD_COST_USD) {
            logger.warn(
              { sessionId, cumulativeCostUsd, ceiling: MAX_BUILD_COST_USD },
              "Build cost ceiling reached before missing-files retry — aborting build",
            );
            const reason = "Build aborted: cost ceiling reached.";
            server?.buildFailed(sessionId, {
              sessionId,
              phase: "BUILD",
              reason,
              logs: "",
              timestamp: new Date().toISOString(),
            });
            await Promise.all([
              db.update(buildSessions)
                .set({ status: "failed", error: reason, completedAt: new Date() })
                .where(eq(buildSessions.id, sessionId)),
              db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId)),
            ]);
            console.log(`[build] cost ceiling reached before missing-files retry, build aborted: ${prompt.slice(0, 80)}`);
            return;
          }

          const retryResult = await dispatcher.dispatch({
            agentType: isNextJsRetry ? "frontend" : "backend",
            usageCategory: "missing_files_retry",
            provider,
            task: {
              description: retryDescription,
              requirements: isNextJsRetry
                ? [
                    `Output ONLY these missing Next.js files: ${missing.join(", ")} — nothing else.`,
                    "Each file must be complete, non-empty, and production-ready.",
                    "Use the exact format: ```filename:<path> for each file.",
                    "Use Next.js App Router conventions; no Vite, src/App.tsx, src/index.tsx or Hono.",
                  ]
                : [
                    `Output ONLY these files: ${missing.join(", ")} — nothing else.`,
                    "Each file must be complete, non-empty, and production-ready.",
                    "Use the exact format: ```filename:<path> for each file.",
                    "Do NOT output src/App.tsx, src/index.tsx, or any frontend file.",
                  ],
              outputFormat: "code",
            },
            sessionId,
            userId,
            projectId,
          });
          cumulativeCostUsd += retryResult.costUsd;

          const retryParsed = parseFilesFromContent(retryResult.content);
          const missingSet = new Set(missing);
          const toMerge = retryParsed.filter((f) => missingSet.has(f.path));

          if (toMerge.length > 0) {
            const mergedPaths = new Set(toMerge.map((f) => f.path));
            filesToWrite = [
              ...filesToWrite.filter((f) => !mergedPaths.has(f.path)),
              ...toMerge,
            ];
            logger.info({ sessionId, merged: [...mergedPaths] }, "Fullstack retry: merged recovered files");
          }

          const stillMissing = findMissingFullstackFiles(
            Object.fromEntries(filesToWrite.map((f) => [f.path, f.code])),
            fullstackFramework,
            fullstackDb === "unknown" ? "none" : fullstackDb,
            wantsPython ? "python" : "node",
          );
          if (stillMissing.length > 0) {
            logger.warn({ sessionId, stillMissing }, "Fullstack retry: files still missing after retry");
            server?.emitToRoom(sessionId, "build:warning", {
              sessionId,
              message: `Some files could not be generated: ${stillMissing.join(", ")}. Continuing with available files.`,
              missingFiles: stillMissing,
            });
          }
        } catch (retryErr) {
          logger.error({ sessionId, retryErr }, "Fullstack retry dispatch failed");
          server?.emitToRoom(sessionId, "build:warning", {
            sessionId,
            message: `Retry for missing files failed. Continuing with available files. Missing: ${missing.join(", ")}`,
            missingFiles: missing,
          });
        }
      }
    }

    // ── Syntax validation + orphan-export detection + auto-fix loop ─────────
    // The #1 cause of "Preview failed to load: syntax error" is the model
    // emitting a truncated/broken source file. Parse every generated source
    // file with esbuild (the same parser the preview uses); if any fail, ask
    // the model to return the COMPLETE corrected file, then re-validate.
    // Alongside that, catch the "component added but never wired in" failure:
    // a UI component that exports something no other file imports. Both
    // checks are cheap, deterministic, and run in-memory (no sandbox needed),
    // so they share one bounded loop, one fingerprint, and one fix budget.
    // Broken/orphaned code never reaches the preview unless we genuinely can't repair it.
    {
      const MAX_FIX_ATTEMPTS = 2;
      let lastFingerprint = "";
      for (let attempt = 0; attempt <= MAX_FIX_ATTEMPTS; attempt++) {
        const errors = await validateSyntax(filesToWrite).catch(() => []);
        let orphans: OrphanExport[] = [];
        // Hoisted out of the try below because the REPAIR needs the same
        // snapshot the CHECK judged. It stays empty when the check throws,
        // which is also when `orphans` stays empty and the branch is skipped,
        // so the two can never disagree about what the model was shown.
        let projectNow: Record<string, string> = {};
        try {
          // The orphan check needs the WHOLE project, not just this turn's
          // writes. On an edit filesToWrite holds only what changed, so a
          // component the model touched looks unimported purely because the
          // file that imports it was not in the set — reported as "unwired
          // components: Hero (src/components/Hero.tsx)" while Hero was plainly
          // rendering on screen. Harmless-looking, but it also drove a repair
          // dispatch at something that was never broken.
          //
          // This went unnoticed while edits rewrote whole files, because the
          // importer usually came along for the ride. edit_file made the set
          // small enough for it to fire almost every time.
          //
          // validateSyntax stays on filesToWrite alone — only new code needs
          // checking, and re-parsing untouched files would be wasted work.
          projectNow = {
            ...currentProjectFiles(existingFiles, result.generatedFiles, new Set(result.deletedFiles)),
            ...Object.fromEntries(filesToWrite.map((f) => [f.path, f.code])),
          };
          orphans = findOrphanExports(projectNow);
        } catch {
          orphans = [];
        }
        if (errors.length === 0 && orphans.length === 0) break;

        const fingerprint =
          errors.map((e) => `${e.path}:${e.message}`).sort().join("|") +
          "||" +
          orphans.map((o) => `${o.path}:${o.name}`).sort().join("|");
        if (attempt === MAX_FIX_ATTEMPTS || fingerprint === lastFingerprint) {
          // Out of attempts or the same issues keep coming back — surface it
          // instead of shipping broken/unwired code as if it succeeded.
          logger.warn({ sessionId, errors, orphans }, "Syntax errors or orphan exports remain after fix attempts");
          const summary: string[] = [];
          if (errors.length > 0) summary.push(`syntax errors: ${errors.map((e) => e.path).join(", ")}`);
          if (orphans.length > 0) summary.push(`unwired components: ${orphans.map((o) => `${o.name} (${o.path})`).join(", ")}`);
          server?.emitToRoom(sessionId, "build:warning", {
            sessionId,
            message: `Some issues remain: ${summary.join("; ")}. Try a follow-up prompt to fix them.`,
            validationErrors: [
              ...errors.map((e) => `${e.path}: ${e.message}`),
              ...orphans.map((o) => `${o.path}: exports '${o.name}' but it's never imported anywhere`),
            ],
          });
          break;
        }
        lastFingerprint = fingerprint;

        logger.warn({ sessionId, errors, orphans, attempt }, "Syntax errors or orphan exports — dispatching fix");
        server?.thinking(sessionId, {
          text:
            errors.length > 0 && orphans.length > 0
              ? `Fixing syntax errors and wiring in ${orphans.length} unused component(s)…`
              : errors.length > 0
                ? `Fixing a syntax error in ${errors.map((e) => e.path).join(", ")}…`
                : `Wiring in ${orphans.length} component(s) that aren't used anywhere…`,
          sessionId,
        });

        const broken = new Set(errors.map((e) => e.path));
        const brokenFiles = filesToWrite.filter((f) => broken.has(f.path));
        const descriptionParts: string[] = [];
        if (brokenFiles.length > 0) {
          descriptionParts.push(
            `These files have syntax errors that break the preview. Return the COMPLETE corrected file for EACH (no diffs, no truncation):\n\n` +
              brokenFiles
                .map((f) => {
                  const errMsg = errors.find((e) => e.path === f.path)?.message ?? "syntax error";
                  return `### ${f.path} — error: ${errMsg}\n\`\`\`filename:${f.path}\n${f.code}\n\`\`\``;
                })
                .join("\n\n"),
          );
        }
        if (orphans.length > 0) {
          // THE FILES, not just their names. This branch asked for "the
          // COMPLETE corrected file for whichever file(s) you change" while
          // sending nothing but a list of export names — and it dispatches
          // with no tools, so the model cannot go and read them. Measured on a
          // real build, 2026-12-08: it did the only honest thing left and asked
          // the USER to paste the files, which the user cannot do into a repair
          // dispatch. Its sibling branch above has always sent `f.code`.
          //
          // Which files it needs cannot be known in advance: wiring an orphan
          // in means editing whatever parent renders it (App.tsx, a layout, a
          // page), so it gets the project, budget-bounded by the same
          // `formatFilesForRepair` the audit repair uses — whole files only,
          // and the ones left out are NAMED so nothing is rewritten blind.
          descriptionParts.push(
            `These components are exported but never imported or rendered anywhere in the project — they exist but are not wired into the app:\n\n` +
              orphans.map((o) => `- ${o.name} (exported from ${o.path})`).join("\n") +
              `\n\nWire each one in: edit the appropriate existing file (commonly App.tsx or a parent page/layout) to import and render it. Return the COMPLETE corrected file for whichever file(s) you change.` +
              `\n\nThe project's current files:\n\n${formatFilesForRepair(projectNow)}`,
          );
        }
const fixDescription = descriptionParts.join("\n\n---\n\n");

        if (cumulativeCostUsd >= MAX_BUILD_COST_USD) {
          logger.warn(
            { sessionId, cumulativeCostUsd, ceiling: MAX_BUILD_COST_USD },
            "Build cost ceiling reached before syntax/orphan fix dispatch — aborting build",
          );
          const reason = "Build aborted: cost ceiling reached.";
          server?.buildFailed(sessionId, {
            sessionId,
            phase: "BUILD",
            reason,
            logs: "",
            timestamp: new Date().toISOString(),
          });
          await Promise.all([
            db.update(buildSessions)
              .set({ status: "failed", error: reason, completedAt: new Date() })
              .where(eq(buildSessions.id, sessionId)),
            db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId)),
          ]);
          console.log(`[build] cost ceiling reached before syntax/orphan fix dispatch, build aborted: ${prompt.slice(0, 80)}`);
          return;
        }

        const requirements: string[] = [];
        if (brokenFiles.length > 0) {
          requirements.push(
            `Output the COMPLETE corrected file for each of: ${[...broken].join(", ")}.`,
            "Return each file COMPLETE — never truncate, close every JSX tag and brace.",
          );
        }
        if (orphans.length > 0) {
          requirements.push(
            "For the unwired components, only touch the file(s) that need to import and render them — do not rewrite unrelated files.",
          );
        }
        requirements.push("Use the exact format: ```filename:<path> for each file.");


        try {
          const fixResult = await dispatcher.dispatch({
            agentType: "frontend",
            usageCategory: "syntax_fix",
            provider,
            task: {
              description: fixDescription,
              requirements,
              outputFormat: "code",
            },
            sessionId,
            userId,
            projectId,
          });
          cumulativeCostUsd += fixResult.costUsd;
          const fixedParsed = parseFilesFromContent(fixResult.content);
          // Orphan fixes legitimately land in a DIFFERENT file than the one that
          // declared the export (e.g. App.tsx gains the import), so once orphans
          // are in play, accept any returned file that's already part of this
          // project rather than restricting to the syntax-error set.
          const knownPaths = new Set(filesToWrite.map((f) => f.path));
          const acceptablePaths = orphans.length > 0 ? knownPaths : broken;
          const fixedMap = new Map(fixedParsed.filter((f) => acceptablePaths.has(f.path)).map((f) => [f.path, f.code]));
          if (fixedMap.size > 0) {
            filesToWrite = filesToWrite.map((f) => (fixedMap.has(f.path) ? { ...f, code: fixedMap.get(f.path)! } : f));
          }
        } catch (fixErr) {
          logger.error({ sessionId, fixErr }, "Syntax/orphan fix dispatch failed");
          break;
        }
      }
    }

    // ── Validate the parsed file set before writing (new builds only) ───────
    // Catches missing entry points, missing default exports, and server-side
    // imports leaking into browser-bundled files.
    //
    // Only meaningful when the file set IS the whole project. On a follow-up
    // edit `filesToWrite` holds just what changed — by design, since that is
    // what preserves everything else — so asking whether it contains App.tsx
    // and package.json always answers "no". A correct no-op edit, where the
    // model read the code and found nothing to change, produced the worst
    // version of this: zero files written, and the user told
    // "Validation found issues: Missing src/App.tsx; Missing package.json"
    // about a project that was intact and rendering fine.
    // Also skipped for agentic builds. It asks whether the model wrote
    // index.tsx and package.json — but the template already owns both, and a
    // harness build correctly writes only the files it actually needs. A build
    // that produced one good App.tsx and rendered fine still reported
    // "Missing src/index.tsx; Missing package.json". The harness's own
    // check_page is a real render of the real page, which is a stronger check
    // than this ever was.
    if (!isFullstackBuild && !hasExistingCode && !agenticBuild) {
      const fileRecord: Record<string, string> = Object.fromEntries(
        filesToWrite.map((f) => [f.path, f.code]),
      );
      const { valid, errors } = validateSandpackFiles(fileRecord);
      if (!valid) {
        logger.warn({ sessionId, errors }, "Sandpack validation found issues in generated files");
        server?.emitToRoom(sessionId, "build:warning", {
          sessionId,
          message: `Validation found issues: ${errors.join("; ")}`,
          validationErrors: errors,
        });
      }
    }

    const writtenPaths: string[] = [];
    const totalFiles = filesToWrite.length;

    for (let idx = 0; idx < filesToWrite.length; idx++) {
      if (cancelledSessions.has(sessionId)) break;

      const file = filesToWrite[idx];
      if (!file) continue;
      const { path: filePath, code } = file;

      // Sanitise path: resolve against the output dir and verify containment —
      // a regex strip of "../" can be bypassed with absolute paths or encoded
      // sequences, but a resolved-path prefix check cannot.
      const fullPath = resolve(outputDir, filePath);
      if (fullPath !== outputDir && !fullPath.startsWith(outputDir + sep)) {
        logger.warn({ sessionId, filePath }, "Path traversal attempt blocked");
        continue;
      }
      const safePath = relative(outputDir, fullPath);
      await mkdir(dirname(fullPath), { recursive: true });

      let finalCode = code;

      // ── CSS protection: reject styles.css for non-theme follow-up edits ───
      // Prevents the LLM from wiping the design tokens on feature additions
      // or text/layout edits. Token-only edits are exempt (they exist to update CSS).
      if (safePath === "src/styles.css" && hasExistingCode && !isTokenOnlyEdit) {
        // Keyword-matching the user's prompt to decide whether the model's work
        // survives is exactly the kind of guess this codebase is moving away
        // from — "add smooth animations" contains none of these words, so the
        // stylesheet carrying those animations was dropped and the build
        // reported success. The agentic path no longer reaches here at all:
        // write_files refuses template-owned paths up front and tells the model
        // to put custom CSS in its own file, so it can correct itself mid-build.
        // This stays for the pipeline path, but it no longer does it silently.
        const isThemePrompt = /\b(theme|color|colour|dark|light|background|palette|gradient|border|shadow)\b/i.test(prompt);
        if (!isThemePrompt) {
          console.log(`[build] CSS file rejected for non-theme edit — keeping existing styles.css`);
          server?.emitToRoom(sessionId, "build:warning", {
            sessionId,
            message:
              "The AI tried to rewrite the project's main stylesheet, which is locked to " +
              "protect the design system — so that part of the change wasn't applied. If " +
              "you were asking for styling or animation changes, ask again and mention the " +
              "colours or theme explicitly.",
          });
          continue;
        }
      }

      // ── Validate App.tsx before writing (feature addition or any edit) ────
      if (safePath === "src/App.tsx" && hasExistingCode) {
        const validationError = validateAppTsx(code);
        if (validationError !== null) {
          console.warn(`[build] App.tsx validation failed: ${validationError}`);
          server?.thinking(sessionId, {
            text: `⚠️ Could not safely apply this change to App.tsx: ${validationError}. Keeping existing file.`,
            sessionId,
          });
          // Keep the existing App.tsx by skipping this file — it was already copied above
          continue;
        }
      }

      // ── Surgical edits (BEGIN_EDIT/END_EDIT markers) ──────────────────────
      const surgicalEdits = parseSurgicalEdits(code);

      if (surgicalEdits.length > 0) {
        // Read the existing file (may have been copied from previous build above)
        let existingCode = "";
        try { existingCode = await readFile(fullPath, "utf8"); } catch { /* new file */ }

        finalCode = existingCode;
        for (const edit of surgicalEdits) {
          finalCode = applySurgicalEdit(finalCode, edit);
        }
        console.log(`[build] applied ${surgicalEdits.length} surgical edit(s) to ${safePath}`);
      } else if (isTokenOnlyEdit && safePath === "src/styles.css") {
        // Token-only mode: LLM outputs just the :root block.
        // Verify it's root-only output, then splice it into the full existing CSS.
        if (isRootOnlyCSS(finalCode)) {
          let existingCSS = "";
          try { existingCSS = await readFile(fullPath, "utf8"); } catch { /* no prior file */ }
          if (existingCSS) {
            finalCode = applySurgicalEdit(existingCSS, { description: "token update", content: finalCode });
            console.log(`[build] token-only edit: spliced new :root block into ${safePath}`);
          }
        } else {
          // LLM output more than the :root block — use it as the full file
          console.log(`[build] token-only: LLM output full CSS (${finalCode.split("\n").length} lines), using as-is`);
        }
      }

      // Strip any stray edit markers so Sandpack never sees // BEGIN_EDIT comments
      finalCode = stripEditMarkers(finalCode);

      // Safety check: warn if styles.css begins with a JS comment after processing
      if (safePath === "src/styles.css" && finalCode.trimStart().startsWith("//")) {
        console.warn(`[build] WARNING: ${safePath} starts with JS comment after edit — possible marker corruption`);
      }

      await writeFile(fullPath, finalCode, "utf8");
      writtenPaths.push(safePath);

      const linesChanged = finalCode.split("\n").length;
      server?.fileUpdate(sessionId, {
        sessionId,
        path: safePath,
        content: finalCode,
        linesChanged,
        timestamp: new Date().toISOString(),
      });

      // Emit file:created for frontend workspace listener
      server?.emitToRoom(sessionId, "file:created", {
        path: safePath,
        content: finalCode,
        sessionId,
      });

      // Emit build:file_write so fullstack clients can track per-file progress
      server?.fileWrite(sessionId, {
        path: safePath,
        isBackend: isBackendFile(safePath),
        sessionId,
      });

      const writePercent = 90 + Math.floor(((idx + 1) / totalFiles) * 10);
      server?.progress(sessionId, {
        sessionId,
        percent: writePercent,
        message: `Writing ${safePath}`,
        timestamp: new Date().toISOString(),
      });
    }

    if (cancelledSessions.has(sessionId)) {
      cancelledSessions.delete(sessionId);
      return;
    }

    // ── Save design tokens after every successful build ──────────────────
    // Read the final written styles.css from disk so we get the post-splice content.
    // Path: workspace/{projectId}/DESIGN_TOKENS.md — strictly per-project, not global.
    const finalStylesPath = join(outputDir, "src/styles.css");
    let finalStylesContent = "";
    try { finalStylesContent = await readFile(finalStylesPath, "utf8"); } catch { /* no styles.css */ }
    if (finalStylesContent) {
      const tokensMd = extractDesignTokens(finalStylesContent);
      if (tokensMd !== null) {
        const projectWorkspaceDir = join(WORKSPACE_BASE, projectId);
        const tokensPath = join(projectWorkspaceDir, "DESIGN_TOKENS.md");
        await mkdir(projectWorkspaceDir, { recursive: true });
        await writeFile(tokensPath, tokensMd, "utf8");
        const varCount = (tokensMd.match(/--[\w-]+\s*:/g) ?? []).length;
        // Isolation audit: log exact path so it's easy to verify per-project isolation
        console.log(`[build] design-tokens project=${projectId} vars=${varCount} path=${tokensPath}`);
      }
    }

    // ── Emit build:complete for frontend workspace listener ────────────────
    // Collect final content: on any edit, merge with the existing files already
    // copied into outputDir so the frontend (and the next edit, which reads this
    // build's outputDir) receives the complete file set, not just what changed.
    const allFiles: Record<string, string> = {};
    if (preserveExistingFiles) {
      // Seed with all files in outputDir (includes copies + LLM output)
      const allOnDisk = await walkDirectory(outputDir, outputDir).catch(() => []);
      for (const f of allOnDisk) allFiles[f.path] = f.content;
    } else {
      for (const f of filesToWrite) {
        allFiles[f.path] = f.code;
      }
    }

    for (const deletedPath of result.deletedFiles) delete allFiles[deletedPath];

    // Store the generated code the moment it exists, before the gates below it.
    // Five repair loops run between here and the end-of-build sync — security,
    // typecheck, browser-render, each able to throw or to stop on the cost
    // ceiling — and until now a build that died in any of them left nothing
    // recoverable at all. The sync at the end still runs and upserts whatever
    // those loops changed; this one is the insurance, and it is what covers the
    // pipeline path, whose files never pass through the agentic write tools.
    await persistFilesAsWritten(projectId, allFiles);

    // Save the artifact pointer BEFORE security/type/render gates can fail.
    // A failed session with a complete source tree is a repairable draft, not a
    // dead end. This is deliberately not marked success; the normal final
    // outcome still determines the session status.
    await db.update(buildSessions)
      .set({ outputDir })
      .where(and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, userId)))
      .catch((err) => {
        logger.error({ sessionId, projectId, err }, "Could not attach recoverable source directory to build session");
      });

    // A rejected sandbox write can leave Promise.all's successful file writes
    // in place while other paths fail. Never run a verifier against that
    // unknown mixture as though it represented the complete in-memory tree.
    let sandboxWriteFailed = false;
    const applyRepairWriteToSandbox = async (
      kind: string,
      paths: string[],
    ): Promise<boolean> => {
      if (sandboxWriteFailed) return false;
      try {
        await writeFilesToSandbox(projectId, allFiles, (line) =>
          server?.emitToRoom(sessionId, "build:preview_log", { sessionId, line }),
        );
        recorder.record({ type: "files/written", paths, added: 0, removed: 0 });
        return true;
      } catch (err) {
        sandboxWriteFailed = true;
        logger.error(
          { sessionId, projectId, kind, paths, err },
          "Repair files could not be fully applied to the live sandbox — verification stopped",
        );
        // Record attempted paths so prior gate verdicts cannot remain fresh.
        // Unavailable results are the current truth until a complete refresh
        // succeeds and those gates are genuinely re-run.
        recorder.record({ type: "files/written", paths, added: 0, removed: 0 });
        for (const gate of ["page", "types", "tests"] as const) {
          recorder.record({ type: "verification/result", gate, status: "unavailable" });
        }
        server?.emitToRoom(sessionId, "build:warning", {
          sessionId,
          message:
            "I generated a repair, but could not confirm that the complete file set reached the preview. " +
            "I stopped further checks rather than treating a partially updated app as verified.",
        });
        return false;
      }
    };
    const noteSuccessfulSandboxRefresh = (): void => {
      if (!sandboxWriteFailed) return;
      sandboxWriteFailed = false;
      // The full project tree has now been applied successfully. This write
      // invalidates older gate results, so the normal freshness pass must run.
      recorder.record({
        type: "files/written",
        paths: Object.keys(allFiles),
        added: 0,
        removed: 0,
      });
      logger.info(
        { sessionId, projectId, files: Object.keys(allFiles).length },
        "A complete sandbox refresh restored a known file state after a repair write failure",
      );
    };

    // ── Declare the tables the app actually queries ──────────────────────────
    // `data-layer.ts` has detected this since 2026-10-17 and nothing acted on
    // it. Of its four findings this is the only one that is a MODEL mistake
    // rather than an infrastructure fact — no answer to "where does the
    // database live" makes a query for a table the app never creates correct —
    // and the failure is invisible: schema.sql is what gets RUN against the
    // user's database, so a table missing from it does not exist, the query
    // fails, the generated `{ data, error }` handling renders `data`, and the
    // app looks finished and empty forever.
    //
    // Placed BEFORE the security loop below on purpose, so the RLS checks then
    // run over whatever tables this added. A CREATE TABLE with no policy is a
    // table every signed-in user can read.
    let schemaTablesAdded = 0;
    {
      const missing = undeclaredTables(allFiles);
      if (missing.length > 0 && cumulativeCostUsd < MAX_BUILD_COST_USD) {
        const declaredBefore = declaredTables(allFiles);
        // Only these two files may be written, so a schema fix cannot become a
        // rewrite of the app — and both are snapshotted, because the one way
        // this repair can do harm is by returning a schema.sql that holds only
        // the new tables and deletes the rest.
        const WRITABLE = new Set(["src/db/schema.sql", "src/db/types.ts"]);
        const snapshot = new Map([...WRITABLE].map((path) => [path, allFiles[path]]));

        logger.warn(
          { sessionId, projectId, tables: missing.map((m) => m.table) },
          "Tables queried but never declared — dispatching schema repair",
        );
        server?.thinking(sessionId, {
          sessionId,
          text: missing.length === 1
            ? `The app saves to a "${missing[0]?.table}" table that doesn't exist yet — creating it…`
            : `The app saves to ${missing.length} tables that don't exist yet — creating them…`,
        });

        try {
          const fix = await dispatcher.dispatch({
            agentType: "backend",
            provider,
            task: {
              description: schemaRepairInstruction(missing, allFiles),
              requirements: [
                "Return the COMPLETE src/db/schema.sql, with every table it already had.",
                "Every new table gets ENABLE ROW LEVEL SECURITY and an owner-scoped policy per action.",
                "Do not rename or drop an existing table, column or policy.",
                "Use the exact format: ```filename:<path> for each file.",
              ],
              outputFormat: "code",
            },
            sessionId,
            userId,
            projectId,
            enableTools: false,
            costGuard: { cumulativeUsd: cumulativeCostUsd, maxUsd: MAX_BUILD_COST_USD },
          });
          cumulativeCostUsd += fix.costUsd ?? 0;

          const written = applyParsedFiles(
            allFiles,
            parseFilesFromContent(fix.content ?? ""),
            { allowNew: true, only: WRITABLE, refuse: isTemplateOwnedFile },
          );

          const declaredAfter = declaredTables(allFiles);
          const lost = [...declaredBefore].filter((t) => !declaredAfter.has(t));
          if (lost.length > 0) {
            // A schema that lost a table is worse than one missing a table:
            // the missing one fails a query, this one deletes working ones.
            logger.warn(
              { sessionId, projectId, lost },
              "Schema repair dropped existing table(s) — reverting",
            );
            for (const [path, code] of snapshot) {
              if (code === undefined) delete allFiles[path];
              else allFiles[path] = code;
            }
            console.log(`[build] schema repair session=${sessionId} verdict=reverted lost=[${lost.join(",")}]`);
          } else if (written.length > 0) {
            schemaTablesAdded = declaredAfter.size - declaredBefore.size;
            recorder.record({ type: "repair/applied", kind: "undeclared-tables" });
            recorder.record({ type: "files/written", paths: written, added: 0, removed: 0 });
            const still = undeclaredTables(allFiles);
            console.log(
              `[build] schema repair session=${sessionId} missing=${missing.length} ` +
              `added=${schemaTablesAdded} stillMissing=${still.length} files=[${written.join(",")}]`,
            );
            if (still.length > 0) {
              logger.warn(
                { sessionId, projectId, still: still.map((m) => m.table) },
                "Schema repair ran and some queried tables are still undeclared",
              );
            }
          } else {
            console.log(`[build] schema repair session=${sessionId} missing=${missing.length} verdict=no-files`);
          }
        } catch (err) {
          logger.warn({ sessionId, projectId, err }, "Schema repair dispatch failed");
        }
      } else if (missing.length > 0) {
        console.log(
          `[build] schema repair session=${sessionId} missing=${missing.length} skipped=cost-ceiling`,
        );
      }
    }

    // ── Security validation + auto-fix / hard-block loop ────────────────────
    // Runs in-memory against the current allFiles snapshot — none of the seven
    // checks need real dependencies or a live sandbox (all pure regex/string
    // scans), so unlike the tsc loop this has no reason to run sandbox-side.
    // Positioned here deliberately: before backendReady/Sandpack emission below
    // (so those never see pre-fix content) and before the E2B write further down
    // (so a hard-blocked deploy never produces a live preview URL at all).
    {
      const MAX_SECURITY_FIX_ATTEMPTS = 2;
      let lastSecurityFingerprint = "";
      for (let attempt = 0; attempt <= MAX_SECURITY_FIX_ATTEMPTS; attempt++) {
        const fileTree: FileTree = new Map(Object.entries(allFiles));
        const scanResult = await runSecurityChecksSafely(projectId, async () => fileTree);
        if (!scanResult.ok) {
          // A scan that did not complete is not evidence that the project is safe.
          // Stop before emitting backendReady or creating a preview sandbox.
          const reason =
            "Security verification could not complete. This build was stopped because its security status is unknown. Please retry; if the problem continues, contact support.";
          logger.error(
            { sessionId, projectId, err: scanResult.error },
            "Security verification unavailable — blocking build",
          );
          server?.buildFailed(sessionId, {
            sessionId,
            phase: "BUILD",
            reason,
            logs: "",
            timestamp: new Date().toISOString(),
          });
          await Promise.all([
            db.update(buildSessions)
              .set({ status: "failed", error: reason, completedAt: new Date() })
              .where(eq(buildSessions.id, sessionId)),
            db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId)),
          ]);
          console.log("[build] security verification unavailable, build aborted");
          return;
        }
        const report = scanResult.report;
        // Repair every failed check plus any high/critical warning that the final release
        // gate would block. Previously these warnings skipped remediation and were
        // only rejected by the final scan, so the agent never got a chance to fix them.
        const failing = report.checks.filter(
          (c) => c.status === "fail" || blockingSecurityFindings([c]).length > 0,
        );
        if (failing.length === 0) break;

        const hardBlocked = failing.filter(isHardBlockSecurityCheck);
        if (hardBlocked.length > 0) {
          // Never attempt an automated fix on a live credential or a possibly
          // hallucinated package — abort the whole build instead. Real usage
          // already incurred for dispatches that ran stays charged; nothing
          // to refund since usage is deducted per-dispatch, not pre-charged.
          logger.warn({ sessionId, projectId, hardBlocked }, "Security hard-block finding — aborting build, no auto-fix attempted");
          const reason = `Build blocked by security check: ${hardBlocked.map((c) => c.message).join("; ")}`;
          server?.buildFailed(sessionId, {
            sessionId,
            phase: "BUILD",
            reason,
            logs: "",
            timestamp: new Date().toISOString(),
          });
          await Promise.all([
            db.update(buildSessions)
              .set({ status: "failed", error: reason, completedAt: new Date() })
              .where(eq(buildSessions.id, sessionId)),
            db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId)),
          ]);
          console.log(`[build] security hard-block, build aborted: ${prompt.slice(0, 80)}`);
          return;
        }

        // Everything remaining in `failing` is auto-fixable at this point.
        const fingerprint = failing.map((c) => `${c.id}:${c.file ?? ""}:${c.message}`).sort().join("|");
        if (attempt === MAX_SECURITY_FIX_ATTEMPTS || fingerprint === lastSecurityFingerprint) {
          logger.warn({ sessionId, projectId, failing }, "Security findings remain after fix attempts");
          server?.emitToRoom(sessionId, "build:warning", {
            sessionId,
            message: `Some security issues remain: ${failing.map((c) => c.message).join("; ")}. Try a follow-up prompt to fix them.`,
            validationErrors: failing.map((c) => `${c.file ?? "project"}: ${c.message}`),
          });
          break;
        }
        lastSecurityFingerprint = fingerprint;

        logger.warn({ sessionId, projectId, failing, attempt }, "Security findings — dispatching fix");
        server?.thinking(sessionId, {
          text: `Fixing ${failing.length} security issue(s)…`,
          sessionId,
        });

        if (cumulativeCostUsd >= MAX_BUILD_COST_USD) {
          logger.warn(
            { sessionId, cumulativeCostUsd, ceiling: MAX_BUILD_COST_USD },
            "Build cost ceiling reached before security-fix dispatch — aborting build",
          );
          const reason = "Build aborted: cost ceiling reached.";
          server?.buildFailed(sessionId, {
            sessionId,
            phase: "BUILD",
            reason,
            logs: "",
            timestamp: new Date().toISOString(),
          });
          await Promise.all([
            db.update(buildSessions)
              .set({ status: "failed", error: reason, completedAt: new Date() })
              .where(eq(buildSessions.id, sessionId)),
            db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId)),
          ]);
          console.log(`[build] cost ceiling reached before security-fix dispatch, build aborted: ${prompt.slice(0, 80)}`);
          return;
        }

        const hasRlsIssue = failing.some((c) => c.id === "rls-enabled") || failing.some((c) => c.id === "rls-scoping");
        const hasCallerIdentityIssue = failing.some((c) => c.id === "caller-identity" || c.id === "service-role-key");

        const fixGuidance: string[] = [];
        if (hasRlsIssue) {
          fixGuidance.push(
            "- FOR RLS ISSUES IN SQL: inspect each policy's TO clause before changing it. No TO clause means PUBLIC; TO anon/authenticated is client-facing. A policy TO supabase_auth_admin is internal-only and may legitimately use WITH CHECK (true) for an auth trigger — preserve that role restriction and do not rewrite it as a user-owned policy. For user-facing owner data, scope reads/writes to auth.uid() and bind created_by/user_id/author_id in INSERT WITH CHECK. RLS enabled with no client policy is default-deny, not a data leak; do not add permissive policies unless the browser actually needs access. A client-facing write policy must never allow every user to write another user's rows.",
          );
        }
        if (hasCallerIdentityIssue) {
          fixGuidance.push(
            "- FOR BACKEND IDENTITY ISSUES: In backend routes, do NOT use a service-role key or an unauthenticated module-level client. Create the Supabase client inside each route handler with the forwarded Authorization header: `function dbFor(c) { return createClient(URL, ANON_KEY, { global: { headers: { Authorization: c.req.header('Authorization') ?? '' } } }) }` and call `dbFor(c)` in every handler.",
          );
        }

        const fixDescription =
          `These generated files have security issues that must be fixed before deploy. Return the COMPLETE corrected file for EACH file you touch (no diffs, no truncation). The complete affected source files are supplied in context; inspect them before editing. Fix the underlying security property, not just the scanner message.\n\n` +
          failing
            .map((c) => `- [${c.id}]${c.file ? ` ${c.file}${c.line ? `:${c.line}` : ""} —` : ""} ${c.message}`)
            .join("\n") +
          (fixGuidance.length > 0 ? `\n\nSpecific remediation requirements:\n${fixGuidance.join("\n")}` : "") +
          `\n\nCRITICAL RESPONSE FORMAT: Return ONLY fenced code blocks with the exact project file path:\n` +
          `\`\`\`filename:path/to/file.ext\n` +
          `...complete file content...\n` +
          `\`\`\`\n` +
          `Do NOT write explanations, prose, lists or markdown headings outside the code blocks.`;

        // Supply the actual affected source files to the repair agent. The RLS
        // warning may not carry a file path, so include the app schema/migrations.
        const schemaContextPaths = (failing.some((c) => c.id === "rls-enabled") || failing.some((c) => c.id === "rls-scoping"))
          ? Object.keys(allFiles).filter((path) =>
              /(?:schema|migration|\/db\/)/i.test(path) && /\.(?:sql|ts|js)$/.test(path),
            )
          : [];
        const backendContextPaths = failing.some((c) => c.id === "caller-identity" || c.id === "service-role-key")
          ? Object.keys(allFiles).filter((path) =>
              /(?:server\/routes|\/api\/|src\/server\/index)/i.test(path) && /\.(?:ts|js)$/.test(path),
            )
          : [];
        const securityContextPaths = [...new Set([
          ...failing.map((c) => c.file).filter(
            (path): path is string => typeof path === "string" && allFiles[path] !== undefined,
          ),
          ...schemaContextPaths,
          ...backendContextPaths,
        ])].filter((path) => allFiles[path] !== undefined);
        const securityContextFiles = securityContextPaths.map((path) => ({
          path,
          content: allFiles[path] ?? "",
        }));

        try {
          const fixResult = await dispatcher.dispatch({
            agentType: "backend",
            usageCategory: "security_fix",
            provider,
            task: {
              description: fixDescription,
              requirements: [
                "Fix ONLY the reported security issues — do not change unrelated logic or remove requested app functionality.",
                "Read the complete affected source files supplied in context and follow the existing framework and architecture.",
                "Fix the underlying vulnerability; never disable/loosen a security check, test, authorization rule or scanner, and never suppress or rename a finding to make it disappear.",
                "Where applicable, add regression coverage for the denied attack and the legitimate authorized path.",
                "Return the COMPLETE corrected file for each file you touch.",
                "Use the exact format: ```filename:<path> for each file.",
              ],
              outputFormat: "code",
            },
            sessionId,
            userId,
            projectId,
            contextFiles: securityContextFiles,
          });
          cumulativeCostUsd += fixResult.costUsd;
          const fixedParsed = parseFilesFromContent(fixResult.content);
          const resolvePath = (p: string): string | undefined => {
            if (allFiles[p] !== undefined) return p;
            const clean = p.replace(/^\.\//, "").replace(/^\//, "");
            if (allFiles[clean] !== undefined) return clean;
            for (const k of Object.keys(allFiles)) {
              if (k === clean || k.endsWith("/" + clean)) return k;
            }
            return undefined;
          };
          for (const f of fixedParsed) {
            const targetPath = resolvePath(f.path);
            if (targetPath && f.code.trim().length > 0) {
              allFiles[targetPath] = f.code;
            }
          }
        } catch (fixErr) {
          logger.error({ sessionId, fixErr }, "Security fix dispatch failed");
          break;
        }
      }
    }


    // A repair dispatch can fail, produce no usable files, or leave findings after
    // the retry ceiling. Never let a loop's last warning become an implicit pass:
    // scan the exact final in-memory files once more and block unresolved high/
    // critical failures or warnings before preview creation continues.
    const finalSecurityScan = await runSecurityChecksSafely(
      projectId,
      async () => new Map(Object.entries(allFiles)),
    );
    if (!finalSecurityScan.ok) {
      const reason =
        "Security verification could not complete after repair. This build was stopped because its security status is unknown.";
      logger.error(
        { sessionId, projectId, err: finalSecurityScan.error },
        "Final security verification unavailable — blocking build",
      );
      server?.buildFailed(sessionId, {
        sessionId,
        phase: "BUILD",
        reason,
        logs: "",
        timestamp: new Date().toISOString(),
      });
      await Promise.all([
        db.update(buildSessions)
          .set({ status: "failed", error: reason, completedAt: new Date() })
          .where(eq(buildSessions.id, sessionId)),
        db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId)),
      ]);
      return;
    }
    const unresolvedSecurity = blockingSecurityFindings(finalSecurityScan.report.checks);
    const unresolvedHardBlockers = unresolvedSecurity.filter(isHardBlockSecurityCheck);
    if (unresolvedHardBlockers.length > 0) {
      const reason =
        "Build blocked by unresolved security findings: " +
        unresolvedHardBlockers.map((c) => c.message).join("; ");
      logger.warn(
        { sessionId, projectId, unresolvedHardBlockers },
        "Unresolved hard-block security findings — blocking build",
      );
      server?.buildFailed(sessionId, {
        sessionId,
        phase: "BUILD",
        reason,
        logs: "",
        timestamp: new Date().toISOString(),
      });
      await Promise.all([
        db.update(buildSessions)
          .set({ status: "failed", error: reason, completedAt: new Date() })
          .where(eq(buildSessions.id, sessionId)),
        db.update(projects).set({ status: "failed" }).where(eq(projects.id, projectId)),
      ]);
      return;
    }

    const nonCriticalSecurityWarnings = unresolvedSecurity.filter((c) => !isHardBlockSecurityCheck(c));
    if (nonCriticalSecurityWarnings.length > 0) {
      logger.warn(
        { sessionId, projectId, nonCriticalSecurityWarnings },
        "Unresolved non-critical security warnings after auto-fix — emitting advisory and continuing build",
      );
      server?.emitToRoom(sessionId, "build:warning", {
        sessionId,
        message: `Security advisory: ${nonCriticalSecurityWarnings.map((c) => c.message).join("; ")}. Preview is ready; review these before deploying to production.`,
        validationErrors: nonCriticalSecurityWarnings.map((c) => `${c.file ?? "project"}: ${c.message}`),
      });
    }

    // ── Take the fake out before anyone sees it ─────────────────────────────
    //
    // Measured twice, 2026-10-17 and 2026-10-18. Asked to fix a broken sign-up,
    // the model concluded "the backend isn't running in the sandbox" — false
    // both times, and on the first occasion it had itself confirmed the
    // opposite nine minutes earlier — and replaced the API layer with
    // localStorage, reporting it as a fix. `data-layer.ts` caught it both
    // times, and reporting was not enough: the user still met an app that
    // signs them up, shows their data back, and saves nothing anywhere.
    //
    // So this is a repair, not a report. Unlike the wiring loop it gets ONE
    // dispatch, not two: the finding is specific and the correct fix is known,
    // so a second attempt would mean the model argued with it rather than
    // missed something — and a loop that keeps paying to re-ask is how a
    // disagreement becomes a bill.
    //
    // It never fails the build, for the same reason wiring does not: a fake is
    // wrong, not dangerous, and a build that dies here would take the real work
    // with it.
    let fakeRepaired = 0;
    {
      const before = fakePersistence(allFiles);
      if (before.length > 0 && cumulativeCostUsd < MAX_BUILD_COST_USD) {
        const paths = before.map((f) => f.path).filter((p) => allFiles[p] !== undefined);
        const included = paths.slice(0, 6);
        if (included.length > 0) {
          logger.warn(
            { sessionId, projectId, findings: before.length, files: included },
            "Faked persistence found — dispatching removal",
          );
          server?.thinking(sessionId, {
            sessionId,
            text: "Found code that stores data in the browser instead of saving it — taking it out…",
          });

          const fixDescription =
            `${formatDataLayerGaps(before)}\n\n` +
            `Return the COMPLETE corrected file for EACH file you change (no diffs, no ` +
            `truncation):\n\n` +
            (repairFilesBlock(allFiles, included) ?? "");

          try {
            const fixResult = await dispatcher.dispatch({
              agentType: "frontend",
              provider,
              task: {
                description: fixDescription,
                requirements: [
                  "DELETE the demo/mock/localStorage stand-in entirely. Do not keep it behind a " +
                  "flag, an environment variable or a try/catch — a fallback that can switch on " +
                  "is the same bug waiting for a different day.",
                  "Call the real API instead, through API_BASE + '/api/...' where " +
                  "API_BASE = import.meta.env.VITE_API_URL ?? ''.",
                  "If any file hardcodes http://localhost:3001 or any other host, replace it with " +
                  "API_BASE. That is almost always why the call appeared to fail: the preview is " +
                  "served from a different origin, so localhost resolves to nothing.",
                  "If a request genuinely fails, SHOW the error to the user. Do not substitute " +
                  "local data so the screen looks populated.",
                  "Keep localStorage ONLY where it is not standing in for the server — a theme, a " +
                  "collapsed panel, an unsent draft.",
                  "Change ONLY what the findings name — leave unrelated logic alone.",
                  "Return the COMPLETE corrected file for each file you touch.",
                  "Use the exact format: ```filename:<path> for each file.",
                ],
                outputFormat: "code",
              },
              sessionId,
              userId,
              projectId,
              enableTools: false,
              costGuard: { cumulativeUsd: cumulativeCostUsd, maxUsd: MAX_BUILD_COST_USD },
            });
            cumulativeCostUsd += fixResult.costUsd ?? 0;
            // Only files that already exist are replaced. A repair that
            // CREATES files is a repair that has misunderstood the finding —
            // nothing here needs a new file, and letting it add one is how a
            // narrow fix turns into an unreviewed rewrite.
            const rewritten = applyParsedFiles(
              allFiles,
              parseFilesFromContent(fixResult.content ?? ""),
              { allowNew: false, refuse: isTemplateOwnedFile },
            );
            // MEASURED on the launch-proof build 2026-10-19: the broken-import
            // loop rewrote files after check_page and check_types had passed,
            // and the record still said staleCheckPage=0. Only the three loops
            // inside the preview chain were emitting this event, so a repair
            // that ran EARLIER invalidated a verdict silently. Every loop that
            // mutates allFiles says so now.
            if (rewritten.length > 0) {
              recorder.record({ type: "files/written", paths: rewritten, added: 0, removed: 0 });
            }
            const after = fakePersistence(allFiles);
            fakeRepaired = Math.max(0, before.length - after.length);
            console.log(
              `[build] fake persistence session=${sessionId} before=${before.length} ` +
              `after=${after.length} repaired=${fakeRepaired}`,
            );
            // Said out loud either way. A removal the user is not told about
            // leaves them believing the earlier "it works in the preview"
            // message, which is the thing being corrected.
            server?.thinking(sessionId, {
              sessionId,
              text:
                after.length === 0
                  ? "Removed it — the app now talks to the real backend instead of the browser."
                  : "I could not fully remove it. Part of this app still stores data in the browser, " +
                    "so it will look like it saved and will not have.",
            });
          } catch (err) {
            logger.warn({ sessionId, err }, "Fake-persistence repair dispatch failed");
          }
        }
      }
    }

    // ── Wire up what renders but does nothing ───────────────────────────────
    // Positioned here for the same reason the security loop is: everything
    // below this point SHOWS the files to someone. The storage sync, the
    // backendReady emit and the preview sandbox all read `allFiles`, so a fix
    // that lands after them is a fix the user never sees.
    //
    // Three deliberate differences from the security loop above:
    //
    //  1. **It never fails the build.** A security hard-block aborts because a
    //     live credential in shipped code is dangerous. A button with no
    //     onClick is not — the app still runs, it is just incomplete. On the
    //     cost ceiling, a repeated finding or a failed dispatch this warns,
    //     stops, and lets the build finish with the gap recorded honestly in
    //     build_outcome.wiring.
    //  2. **Only `repairableGaps` are dispatched.** An endpoint nothing calls
    //     and a "coming soon" label are left to the user's next prompt; see
    //     REPAIRABLE_KINDS for why acting on those would mean the loop choosing
    //     a product outcome with no way to ask.
    //  3. **The affected files are sent WITH the findings.** The report alone
    //     is not enough context to write a handler, and a dead link is fixed in
    //     the router rather than in the file that writes the link — so the
    //     router and the backend entry are pulled in when those kinds appear.
    let wiringRepaired = 0;
    let wiringCostUsd = 0;
    {
      const costBeforeWiring = cumulativeCostUsd;
      const MAX_WIRING_FIX_ATTEMPTS = 2;
      /** Per dispatch, not per build. Bounded so one prompt stays readable by
       *  the model; the loop re-measures and the next attempt takes what is
       *  left. */
      const MAX_FIX_FILES = 8;
      const MAX_FIX_CHARS = 120_000;
      let lastWiringFingerprint = "";
      let before = -1;
      let remaining = 0;

      for (let attempt = 0; attempt <= MAX_WIRING_FIX_ATTEMPTS; attempt++) {
        const gaps = repairableGaps(findWiringGaps(allFiles));
        remaining = gaps.length;
        if (before < 0) before = gaps.length;
        if (gaps.length === 0) break;
        // The last pass exists to re-measure after the previous fix, not to
        // dispatch again.
        if (attempt === MAX_WIRING_FIX_ATTEMPTS) break;

        const fingerprint = gaps.map((g) => `${g.kind}:${g.path}:${g.symbol}`).sort().join("|");
        if (fingerprint === lastWiringFingerprint) {
          logger.warn(
            { sessionId, projectId, remaining: gaps.length },
            "Wiring findings unchanged after a fix dispatch — stopping",
          );
          break;
        }
        lastWiringFingerprint = fingerprint;

        if (cumulativeCostUsd >= MAX_BUILD_COST_USD) {
          logger.warn(
            { sessionId, cumulativeCostUsd, ceiling: MAX_BUILD_COST_USD, remaining: gaps.length },
            "Build cost ceiling reached before wiring-fix dispatch — skipping further auto-repair",
          );
          break;
        }

        const affected = new Set<string>();
        for (const g of gaps) if (g.path && allFiles[g.path] !== undefined) affected.add(g.path);
        if (gaps.some((g) => g.kind === "dead-link")) {
          for (const [p, code] of Object.entries(allFiles)) {
            if (declaredRoutes(code).length > 0) affected.add(p);
          }
        }
        if (gaps.some((g) => g.kind === "missing-endpoint")) {
          for (const p of Object.keys(allFiles)) if (isBackendFile(p)) affected.add(p);
        }

        const included: string[] = [];
        let budget = MAX_FIX_CHARS;
        for (const p of affected) {
          if (included.length >= MAX_FIX_FILES) break;
          const code = allFiles[p];
          if (code === undefined || code.length > budget) continue;
          budget -= code.length;
          included.push(p);
        }
        if (included.length === 0) break;

        logger.warn(
          { sessionId, projectId, attempt, gaps: gaps.length, files: included.length },
          "Hollow elements found — dispatching wiring fix",
        );
        server?.thinking(sessionId, {
          text: `${gaps.length} control(s) render but don't do anything yet — wiring them up…`,
          sessionId,
        });

        const fixDescription =
          `${formatWiringGaps(gaps)}\n\n` +
          `Return the COMPLETE corrected file for EACH file you change (no diffs, no ` +
          `truncation):\n\n` +
          (repairFilesBlock(allFiles, included) ?? "");

        try {
          const fixResult = await dispatcher.dispatch({
            agentType: "frontend",
            // No usageCategory on purpose. The column is a Postgres enum and
            // migrations here are applied by hand, not on boot — so adding a
            // `wiring_fix` value would make every dispatch in this loop throw
            // until someone ran db:migrate against production. The field is
            // nullable, billing is per-dispatch in dispatcher.ts either way,
            // and what the loop costs is recorded in build_outcome.wiring
            // instead. Add the enum value and a migration if the usage
            // breakdown UI ever needs to separate it.
            provider,
            task: {
              description: fixDescription,
              requirements: [
                "Implement the behaviour each element is labelled with — a button that says " +
                "Save must save, a link must reach a real route, a fetch must hit a route the " +
                "backend defines.",
                "Do NOT delete an element to satisfy a finding. The user asked for it.",
                "Change ONLY what the findings name — leave unrelated logic alone.",
                "Return the COMPLETE corrected file for each file you touch.",
                "Use the exact format: ```filename:<path> for each file.",
              ],
              outputFormat: "code",
            },
            sessionId,
            userId,
            projectId,
          });
          cumulativeCostUsd += fixResult.costUsd;
          const fixedParsed = parseFilesFromContent(fixResult.content);
          // Known paths only, as in the security loop. A fix that invents a new
          // file is the one shape this cannot check — it could be a legitimate
          // new route module or it could be a regenerated `package.json`, which
          // the template owns. Editing what already exists covers the common
          // case: the backend entry gains a route, the router gains a path.
          const knownPaths = new Set(Object.keys(allFiles));
          let applied = 0;
          const wired: string[] = [];
          for (const f of fixedParsed) {
            if (!knownPaths.has(f.path)) continue;
            allFiles[f.path] = f.code;
            applied += 1;
            wired.push(f.path);
          }
          if (wired.length > 0) {
            recorder.record({ type: "files/written", paths: wired, added: 0, removed: 0 });
          }
          if (applied === 0) {
            logger.warn(
              { sessionId, returned: fixedParsed.length },
              "Wiring fix dispatch returned no file this build already had — stopping",
            );
            break;
          }
        } catch (fixErr) {
          logger.error({ sessionId, fixErr }, "Wiring fix dispatch failed");
          break;
        }
      }

      wiringRepaired = Math.max(0, before - remaining);
      if (wiringRepaired > 0) recorder.record({ type: "repair/applied", kind: "wiring" });
      wiringCostUsd = cumulativeCostUsd - costBeforeWiring;
      if (before > 0) {
        console.log(
          `[build] wiring session=${sessionId} before=${before} remaining=${remaining} ` +
          `repaired=${wiringRepaired} cost=${wiringCostUsd.toFixed(4)}`,
        );
      }
    }

    // ── Imports that point at nothing ───────────────────────────────────────
    //
    // Session dc1fbc17, 2026-10-18: the model rewrote src/App.tsx to import
    // ./pages/HomePage, ./pages/HabitsPage and ./pages/StatsPage, and never
    // wrote them. The person saw Vite's red overlay and, in the chat beside
    // it, "I've built a complete habit tracker app" with a feature list.
    //
    // Nothing downstream was broken. The page sweep had run and passed BEFORE
    // the rewrite; the completion audit caught it honestly at the end — "the
    // pages that would wire up the onAdd handler are not in the file list" —
    // but the build had already been reported complete. Both were right and
    // both were too late.
    //
    // This is the same fact available with no browser and no model, the moment
    // the files exist, and it is exactly decidable. It runs before everything
    // that shows the app to anyone.
    {
      const broken = findBrokenImports(allFiles);
      if (broken.length > 0) {
        console.log(
          `[build] broken imports session=${sessionId} count=${broken.length} ` +
          `first=${broken[0]?.path}→${broken[0]?.specifier}`,
        );
        if (cumulativeCostUsd < MAX_BUILD_COST_USD) {
          server?.thinking(sessionId, {
            sessionId,
            text: `${broken.length} import(s) point at files that were never written — writing them now…`,
          });
          try {
            const fixResult = await dispatcher.dispatch({
              agentType: "frontend",
              provider,
              task: {
                description:
                  `${formatBrokenImports(broken)}\n\n` +
                  `Here is the file that imports them:\n\n` +
                  // Was `.slice(0, 3)`: an arbitrary three of however many
                  // files carry broken imports, so on a build with 32 of them
                  // the model was asked to fix all 32 while shown 3. The cap
                  // belongs to the CONTEXT BUDGET, which repairFilesBlock
                  // applies and then names what it could not fit.
                  (repairFilesBlock(allFiles, [...new Set(broken.map((b) => b.path))]) ?? ""),
                requirements: [
                  "WRITE the missing files. Each must export exactly the name it is imported by.",
                  "Build them from what the importing file expects of them — the props it passes " +
                  "and the behaviour its surrounding code implies.",
                  "Do NOT fix this by deleting the import unless the feature genuinely does not " +
                  "belong in this app. The person asked for it; a missing page is not surplus.",
                  "Return the COMPLETE file for each one you write.",
                  "Use the exact format: ```filename:<path> for each file.",
                ],
                outputFormat: "code",
              },
              sessionId,
              userId,
              projectId,
              enableTools: false,
              costGuard: { cumulativeUsd: cumulativeCostUsd, maxUsd: MAX_BUILD_COST_USD },
            });
            cumulativeCostUsd += fixResult.costUsd ?? 0;
            // New files ARE allowed here — writing them is the entire point,
            // which is why this loop and the cut above take opposite rules.
            const created = applyParsedFiles(
              allFiles,
              parseFilesFromContent(fixResult.content ?? ""),
              { allowNew: true, refuse: isTemplateOwnedFile },
            );
            recorder.record({ type: "repair/applied", kind: "broken-imports" });
            if (created.length > 0) {
              recorder.record({ type: "files/written", paths: created, added: 0, removed: 0 });
            }
            // `after` is NOT a subset of `broken`: this repair writes files,
            // and a file it writes can import something that does not exist
            // either. Reported as `after.length` it produced a sentence that
            // was arithmetically impossible — a real build said "3 import(s)
            // point at files that were never written" and then "4 of those are
            // still missing". So the two sets are diffed and named separately.
            const after = findBrokenImports(allFiles);
            const delta = diffBrokenImports(broken, after);
            console.log(
              `[build] broken imports session=${sessionId} before=${broken.length} ` +
              `after=${after.length} fixed=${delta.fixed} unfixed=${delta.unfixed.length} ` +
              `introduced=${delta.introduced.length}`,
            );
            const sentence = importRepairSentence(delta);
            if (sentence !== null) {
              server?.thinking(sessionId, { sessionId, text: sentence });
            }
          } catch (err) {
            logger.warn({ sessionId, err }, "Broken-import repair dispatch failed");
          }
        }
      }
    }

    // ── Cut what the edits left behind ──────────────────────────────────────
    //
    // `edit_file(old → new)` is additive by nature: the cheapest way to satisfy
    // "add X" is to insert X, and removing the path X replaced requires knowing
    // what just became unreachable — a whole-program property an edit cannot
    // see. So after a few rounds one feature has two implementations and the
    // next edit guesses which is live. It guesses wrong. That is what this
    // removes.
    //
    // THE RULE THAT SHAPES ALL OF IT: `dead-code.ts` says of itself that it is
    // "advisory, never a gate… the analysis is textual, not a real TypeScript
    // program, so it can be wrong — and the response to a dead-code report is
    // deleting code, which is the most expensive thing to be wrong about."
    //
    // That is a warning written by someone who had thought about it, and it is
    // honoured here in three ways.
    //
    // 1. NOTHING IS CUT THAT CANNOT BE VERIFIED. If there is no sandbox to run
    //    `tsc` in, the cut does not happen at all. A deletion whose correctness
    //    nobody checked is exactly the expensive mistake above.
    //
    // 2. ONLY TWO OF THE FOUR KINDS ARE ELIGIBLE. `unused-import` and
    //    `unreferenced-export` are things an edit abandoned. The other two are
    //    NOT dead code and deleting them destroys work:
    //      • `never-rendered` — a view nothing renders is as often one the user
    //        ASKED FOR and the model forgot to wire. The completion audit
    //        caught precisely that on one build: four requested views, never
    //        wired, while all three gates passed. Deleting those is deleting
    //        the feature. Telling superseded from merely unwired needs the
    //        audit's own criteria, which is D3's job, not a guess here.
    //      • `orphan-stylesheet` — a stylesheet nothing imports leaves the app
    //        on the template's greyscale tokens. The fix is to IMPORT it. A
    //        cut here would delete the design and call the result clean.
    //
    // 3. IT IS FULLY REVERSIBLE. The file map is snapshotted before the cut and
    //    restored byte-for-byte if `tsc` goes from passing to failing — and the
    //    sandbox is rewritten from the restored copy, so a reverted cut leaves
    //    nothing behind.
    //
    // A cut that breaks the build is not a failure of this loop. It is the loop
    // working: the analysis was wrong, and nobody found out from a user.
    let codeCut = 0;
    let codeCutReverted = false;
    {
      const CUTTABLE = new Set<DeadCodeKind>(["unused-import", "unreferenced-export"]);
      const dead = findDeadCode(allFiles).filter((f) => CUTTABLE.has(f.kind));

      if (dead.length === 0) {
        // nothing abandoned — the common case, and it costs one text scan
      } else if (!hasSandbox(projectId)) {
        console.log(
          `[build] cut skipped session=${sessionId} dead=${dead.length} reason=no-sandbox-to-verify-in`,
        );
      } else if (cumulativeCostUsd >= MAX_BUILD_COST_USD) {
        console.log(`[build] cut skipped session=${sessionId} dead=${dead.length} reason=cost-ceiling`);
      } else {
        // The gates must be green BEFORE the cut, or a revert cannot tell
        // "my deletion broke this" from "it was already broken".
        const typesBefore = await runTypeCheck(projectId).catch(() => null);
        if (!typesBefore || typesBefore.ok !== true) {
          console.log(
            `[build] cut skipped session=${sessionId} dead=${dead.length} reason=types-not-green-before`,
          );
        } else {
          const snapshot: Record<string, string> = { ...allFiles };
          const paths = [...new Set(dead.map((d) => d.path))].filter((p) => allFiles[p] !== undefined).slice(0, 8);

          server?.thinking(sessionId, {
            sessionId,
            text: `Removing ${dead.length} leftover(s) from earlier edits…`,
          });

          try {
            const fixResult = await dispatcher.dispatch({
              agentType: "frontend",
              provider,
              task: {
                description:
                  `${formatDeadCode(dead)}\n\n` +
                  `Return the COMPLETE corrected file for EACH file you change (no diffs, no ` +
                  `truncation):\n\n` +
                  (repairFilesBlock(allFiles, paths) ?? ""),
                requirements: [
                  "Delete ONLY the symbols and imports named in the findings.",
                  "Do NOT delete anything else, do not rename, do not reformat, and do not " +
                  "'tidy up' while you are in the file — an unrelated change here cannot be " +
                  "reviewed and will be reverted along with the rest.",
                  "If a finding looks wrong to you — the symbol IS used somewhere — leave that " +
                  "one alone and remove the others. Saying so is better than deleting it.",
                  "Return the COMPLETE corrected file for each file you touch.",
                  "Use the exact format: ```filename:<path> for each file.",
                ],
                outputFormat: "code",
              },
              sessionId,
              userId,
              projectId,
              enableTools: false,
              costGuard: { cumulativeUsd: cumulativeCostUsd, maxUsd: MAX_BUILD_COST_USD },
            });
            cumulativeCostUsd += fixResult.costUsd ?? 0;

            // Existing files only. A cut that CREATES a file has
            // misunderstood, and letting it through turns a deletion into an
            // unreviewed rewrite.
            const cutPaths = applyParsedFiles(
              allFiles,
              parseFilesFromContent(fixResult.content ?? ""),
              { allowNew: false, refuse: isTemplateOwnedFile },
            );
            const touched = cutPaths.length;
            if (touched === 0) {
              // MEASURED 2026-10-18, session dc1fbc17: `dead=23 touched=0` —
              // a removal dispatch paid for and not one file changed. That was
              // read at the time as a reply in prose rather than fenced files.
              // It was not: this loop applied its files with
              // `Object.entries()` over an ARRAY, so its own `typeof code ===
              // "string"` guard was permanently false and `touched` could
              // never be anything but 0 (fixed 2026-10-21, applyParsedFiles).
              // The reading is kept because the lesson stands — a paid-for
              // dispatch that changes nothing is the worst value for money
              // available — and because a confident root cause that turned out
              // to be wrong is worth leaving visible. Logged loudly so a run of
              // these is visible rather than mistaken for "nothing to cut".
              logger.warn(
                { sessionId, projectId, dead: dead.length },
                "Cut dispatch returned no usable files — paid for nothing",
              );
              console.log(`[build] cut session=${sessionId} dead=${dead.length} touched=0 verdict=no-op`);
            } else if (await applyRepairWriteToSandbox("dead-code-cut", cutPaths)) {
              const typesAfter = await runTypeCheck(projectId).catch(() => null);
              if (typesAfter?.ok === true) {
                codeCut = dead.length - findDeadCode(allFiles).filter((f) => CUTTABLE.has(f.kind)).length;
                if (codeCut > 0) recorder.record({ type: "repair/applied", kind: "dead-code-cut" });
                console.log(
                  `[build] cut session=${sessionId} dead=${dead.length} files=${touched} removed=${codeCut} verdict=kept`,
                );
              } else {
                codeCutReverted = true;
                for (const k of Object.keys(allFiles)) delete allFiles[k];
                Object.assign(allFiles, snapshot);
                const restored = await applyRepairWriteToSandbox("dead-code-cut-revert", cutPaths);
                console.log(
                  `[build] cut session=${sessionId} dead=${dead.length} files=${touched} verdict=${restored ? "REVERTED types-broke" : "rollback-unavailable"}`,
                );
                if (restored) server?.thinking(sessionId, {
                  sessionId,
                  text: "That removal broke the type check, so I put everything back exactly as it was.",
                });
              }
            }
          } catch (err) {
            logger.warn({ sessionId, err }, "Dead-code cut dispatch failed — nothing removed");
          }
        }
      }
    }

    // ── Sync project files to Supabase Storage (survives Railway redeploys) ──
    // For edits: merge existingFiles (pre-build state) with allFiles (LLM output)
    // so unchanged files that the LLM didn't re-emit are not lost in Storage.
    // For fresh builds: existingFiles is {}, so syncMap === allFiles.
    // Fire-and-forget — never blocks the build or preview.
    void (async () => {
      try {
        const syncMap: Record<string, string> = hasExistingCode
          ? { ...existingFiles, ...allFiles }
          : { ...allFiles };
        for (const deletedPath of result.deletedFiles) delete syncMap[deletedPath];
        await uploadProjectFiles(projectId, syncMap);
        console.log(`[storage] synced ${Object.keys(syncMap).length} files project=${projectId}`);
      } catch (err) {
        logger.error({ projectId, sessionId, err }, "[storage] upload failed — next redeploy may lose edit context");
      }
    })();

    // ── Signal backend code is ready with full file contents (fullstack builds) ──
    // NOTE: We generate backend + DB files as code artifacts; we deliberately do
    // NOT execute the generated schema/seed SQL against the platform database.
    // The platform `db` client points at Lampcode's own production DB — running
    // LLM-generated DDL/DML there would be arbitrary SQL execution against prod.
    // Users run these files in their own deployment using the emitted .env.example.
    if (isFullstackBuild) {
      const backendPaths = writtenPaths.filter(isBackendFile);
      server?.backendReady(sessionId, {
        sessionId,
        files: allFiles,
        backendFileCount: backendPaths.length,
        note: "Backend + DB files generated. Run the SQL in src/db/schema.sql against your Supabase project (see .env.example).",
      });
      console.log(`[build] backend_ready project=${projectId} files=[${backendPaths.join(", ")}]`);

      // If the user connected their OWN Supabase via MCP, actually provision it:
      // run the generated schema as a migration against THEIR project so the
      // app's tables/RLS exist. Best-effort + out-of-band — never blocks the
      // build, and only ever touches the user's own project (never the platform
      // DB). We do NOT run generated SQL against any shared/platform database.
      // ── Create the tables BEFORE anything looks at the app ────────────────
      // This used to be `void getUserSupabaseMcpAuth(…).then(…)` — fire and
      // forget — and that is wrong twice over.
      //
      // ORDER: the preview starts below, and the interaction probe and the
      // completion audit then drive an app whose tables may not exist yet.
      // Every query fails, the generated error handling turns the failure into
      // an empty list, and the app looks finished and empty. The tables have to
      // exist first.
      //
      // EVIDENCE: the old version put its result in ONE preview-log line and
      // nowhere else. A failure scrolled past in a log panel while the closing
      // message said the build was complete, the record said nothing, and the
      // user's data had nowhere to go. "I could not create your tables" is
      // exactly the kind of thing this product exists to say out loud.
      //
      // Bounded, and never fatal: a slow Supabase must not hold a build, and a
      // failed apply still ships an app — it just ships one that says so.
      const schemaSql = allFiles["src/db/schema.sql"];
      if (schemaSql && schemaSql.trim()) {
        const auth = await getUserSupabaseMcpAuth(userId).catch(() => null);
        if (auth?.problem) {
          // Supabase answered, and what it answered was that this credential is
          // no longer good (`category: http_401`, measured on build 320fe9cc).
          // Applying anyway reaches `applySupabaseSchema`'s own refusal, which
          // blames the project selection — so the user is told to choose a
          // project they already chose, while the real cause sits in a log.
          // Stop here and record the sentence that names it.
          schemaApply = { ran: false, ok: false, error: auth.problem };
          server?.emitToRoom(sessionId, "build:preview_log", {
            sessionId,
            line: `⚠️ Tables were not created. ${auth.problem}`,
          });
          console.log(`[build] schema apply session=${sessionId} ran=false reason=auth-problem`);
        } else if (auth) {
          server?.emitToRoom(sessionId, "build:preview_log", {
            sessionId,
            line: "Applying schema to your Supabase project…",
          });
          const applied = await withTimeout(
            applySupabaseSchema(auth, `lampcode_${Date.now()}`, schemaSql),
            SCHEMA_APPLY_TIMEOUT_MS,
            `applySupabaseSchema exceeded ${SCHEMA_APPLY_TIMEOUT_MS}ms`,
          ).catch((err: unknown) => ({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }));
          schemaApply = applied.ok
            ? { ran: true, ok: true }
            : { ran: true, ok: false, ...(applied.error ? { error: applied.error } : {}) };
          server?.emitToRoom(sessionId, "build:preview_log", {
            sessionId,
            line: applied.ok ? "✅ Schema applied to your Supabase project" : `⚠️ Schema apply failed: ${applied.error}`,
          });
          console.log(
            `[build] schema apply session=${sessionId} ok=${applied.ok}` +
            (applied.ok ? "" : ` error=${String(applied.error).slice(0, 160)}`),
          );
          if (!applied.ok) {
            logger.warn({ sessionId, projectId }, "Supabase schema apply failed — the app will have no tables");
          }
        } else {
          // A schema was generated and there is no database to put it in. Not
          // an error — the gate above already offered — but it IS the reason
          // the app will not save anything, so it is recorded rather than lost.
          schemaApply = { ran: false, ok: false, error: "no Supabase connected" };
          console.log(`[build] schema apply session=${sessionId} ran=false reason=no-connection`);
        }
      }
    }

    // Filter out backend/server/db files and non-source artifacts before sending
    // to Sandpack. Server-side files import Node.js-only packages that the
    // browser bundler can't resolve. README.md and .env.* are deployment-only.
    // For Next.js/TanStack builds, also exclude package.json: it lists `next`/
    // `vinxi` as dependencies, which Sandpack tries to install from npm and then
    // hangs forever showing "Installing packages…" — the E2B iframe is the real
    // preview for these builds; Sandpack's bundle is irrelevant.
    const frontendFiles = Object.fromEntries(
      Object.entries(allFiles).filter(
        ([p]) =>
          !isBackendFile(p) &&
          !isSandpackExcluded(p) &&
          !(fullstackFramework !== "react" && p === "package.json"),
      ),
    );
    const backendFileCount = Object.keys(allFiles).length - Object.keys(frontendFiles).length;

    // ── Build summary: the builder's own words ──────────────────────────────
    // This used to be a second Haiku call describing a build it had never seen,
    // working only from the prompt and a list of filenames. It cost money on
    // every build, sat on the critical path, and was the weaker description of
    // the two — the model that wrote the code already says what it made, either
    // side of its file fences. Free, no extra latency, and actually informed.
    // finalContent, not content: an agentic build's `content` is every round
    // concatenated, and the early rounds are the model thinking out loud
    // between tool calls. Built from that, the summary opened with "The write
    // replaced the whole file — I need to restore the full App.tsx…" instead of
    // describing the app. The last round is the model's actual closing reply.
    // Identical to `content` on a single-round dispatch.
    let buildSummary = extractBuildSummary(result.finalContent || result.content);

    // The loop can stop because the model finished, or because it ran out of
    // turns mid-task. Those are completely different outcomes and looked
    // identical to the user: a fullstack build was cut at turn 12 while still
    // retrying a page check, and the chat showed its half-finished sentence
    // ("Backend is up on :3001 now. Retrying the page check:") as if that were
    // the summary. The files are real and the app runs, but nothing after the
    // cut was verified — so say so rather than letting it read as complete.
    if (result.turnsExhausted || result.budgetExhausted) {
      const reason = result.turnsExhausted ? "work-turn limit" : "build budget";
      logger.warn(
        {
          sessionId,
          projectId,
          files: writtenPaths.length,
          turnsExhausted: result.turnsExhausted,
          budgetExhausted: result.budgetExhausted,
        },
        "Agentic loop stopped while the model still had work to do — build delivered incomplete",
      );
      server?.emitToRoom(sessionId, "build:warning", {
        sessionId,
        message:
          `This build reached its ${reason} while the AI was still working. ` +
          "What it wrote is here, but the remaining work was not completed or verified.",
      });
      buildSummary =
        (buildSummary ? buildSummary + "\n\n" : "") +
        `Note: I reached the ${reason} before I could finish the remaining work and verification.`;
    }

    // The summary-bearing build:complete used to fire HERE, which is before the
    // sandbox has even started and long before the repair loops, the interaction
    // probe, the freshness re-runs and the completion audit. The frontend latches
    // the first build:complete it sees (`completedRef`), so that one was final:
    // the user was told "App ab chal raha hai!" and every repair message after it
    // arrived underneath a build that already read as done.
    //
    // It is emitted at the very end now, once nothing can change the code any
    // more. Nothing is lost by waiting: files reach the file tree through
    // build:file_write as they are written, and the preview URL arrives on its
    // own build:preview_url event the moment the sandbox serves.

    // The preview screenshot used to be captured HERE, and that was wrong for
    // both of the things it is used for. Every repair loop below this point
    // mutates the delivered files — the browser-render repair, the interaction
    // probe, the dead-code cut and the audit repair all do — so a shot taken
    // now shows an app that is about to be edited. It is taken after the last
    // of them instead; see "the delivered app, photographed once" below.

    // ── The post-generation phase is AWAITED now ────────────────────────────
    // It used to be fire-and-forget. `finishPreview` says so in its own first
    // comment: "Everything in here runs AFTER the build session has been
    // recorded success." That is what produced the ShopHub ordering — the
    // model's "App ab chal raha hai!" reached the chat, the session was
    // recorded successful, and only then did the browser-render repair, the
    // interaction probe and the dead-code cut run, mutating the delivered files
    // underneath a build the user had already been told was finished.
    //
    // So the preview chain is a promise now, awaited below with a bound, before
    // anything authoritative is written or said. The user still sees the app
    // early — `emitPreviewUrl` fires from inside the chain the moment the
    // sandbox serves — but "complete" waits for the last thing that can change
    // the code.
    let previewWork: Promise<void> = Promise.resolve();
    // Filled in by the chain, read by the final outcome. They used to be
    // written straight into the database from inside it, with a read-modify-
    // write, because the record already existed by then. It does not any more.
    // A holder rather than four `let`s: TypeScript's flow analysis does not see
    // an assignment made inside a closure, so a `let` filled in by the chain
    // below still reads as `null` at the use site and narrows to `never`.
    const previewEvidence: {
      interactions: BuildOutcome["interactions"] | null;
      hollow: ReturnType<typeof tallyHollowTests> | null;
      storage: StorageSnapshot | null;
      storageSource: "interaction" | "page-load" | null;
    } = { interactions: null, hollow: null, storage: null, storageSource: null };
    // True once the authoritative record has been written. The reconciliation
    // blocks inside the chain exist only for the old ordering; with the chain
    // awaited they would be patching a row that is about to be written anyway.
    let outcomeRecorded = false;

    // ── E2B cloud sandbox preview ───────────────────────────────────────────
    // All builds use E2B — React/Vite via lampcode-vite template, fullstack via
    // nextjs/tanstack templates. isFullstackBuild still controls code generation
    // (Hono backend + DB vs pure React), but preview always goes to E2B.
    const wantsE2BPreview = true;

    // Agentic verify-and-fix: after the preview is live, check the real backend
    // actually started. If it crashed, capture the error, re-prompt the model to
    // fix src/server, write the fix back (which restarts the backend), and
    // re-verify. Bounded so it can't loop forever. Then hand back the URL.
    const finishPreview = async (url: string): Promise<void> => {
      // Emit preview URL immediately so client renders iframe without waiting for post-checks
      server?.emitPreviewUrl(sessionId, { sessionId, url });
      if (sandboxWriteFailed) {
        logger.warn(
          { sessionId, projectId },
          "Skipping post-preview verification because repair files were not fully applied",
        );
        return;
      }
      try {
        await db.update(buildSessions).set({ previewUrl: url }).where(eq(buildSessions.id, sessionId));
      } catch (err) {
        logger.warn({ sessionId, projectId, err }, "Could not persist preview URL early");
      }

      // Everything in here runs AFTER the build session has been recorded
      // "success", after its files were persisted and after usageUsd was
      // computed — the calls below are reached only from non-awaited `.then()`
      // chains. The three repair loops it contains all MUTATE allFiles, so both
      // of those records go stale the moment one of them lands. Tracked here and
      // settled once at the end; see the reconciliation block below for why.
      const costBeforeRepairs = cumulativeCostUsd;
      let repairedAfterCompletion = false;
      const MAX = 2;
      for (let attempt = 0; attempt < MAX; attempt++) {
        const { ok, issues, unavailable, reason } = await verifyPreview(projectId).catch((err: unknown) => gateFailedOpen("verifyPreview", sessionId, projectId, err));
        // "could not run" is NOT "nothing to repair". `ok` is true in both
        // cases by design — GateResult says so — so a loop that reads only
        // `ok` exits silently on infrastructure trouble and the build reports
        // a backend it never checked. Say it instead, and do not repair:
        // repairing against no evidence is precisely the blind fix that broke
        // compilation on 2026-11-29 and had to be reverted.
        if (unavailable) {
          logger.warn({ sessionId, projectId, reason }, "Backend start check could not run — NOT repaired, NOT verified");
          server?.emitToRoom(sessionId, "build:warning", {
            sessionId,
            message:
              `The backend start-up check could not run, so the backend is unverified. ${reason ?? ""}`.trim(),
            validationErrors: reason ? [reason] : [],
          });
          break;
        }
        if (ok || issues.length === 0) break;

        const errText = issues.map((i) => `${i.source}: ${i.message}`).join("\n");
        logger.warn({ sessionId, projectId, errText, attempt }, "Backend failed to start — agentic fix");
        server?.thinking(sessionId, { text: "Backend hit an error — fixing it automatically…", sessionId });

        const serverFiles = Object.entries(allFiles).filter(
          ([p]) => p.startsWith("src/server/"),
        );
        if (serverFiles.length === 0) break;
        const fixDesc =
          `The generated backend CRASHED on startup. Fix it and return the COMPLETE corrected file(s) — no diffs, no truncation.\n\n` +
          `Startup error:\n${errText}\n\n` +
          `Current backend files:\n` +
          serverFiles.map(([p, code]) => `\`\`\`filename:${p}\n${code}\n\`\`\``).join("\n\n");

        // This loop runs fire-and-forget AFTER the build session is already marked
        // "success" (writeFilesToSandbox/createPreviewSandbox above are not awaited
        // before that update). The cost ceiling here can only stop further spend —
        // it cannot fail or refund a build already recorded and delivered as complete.
        if (cumulativeCostUsd >= MAX_BUILD_COST_USD) {
          logger.warn(
            { sessionId, cumulativeCostUsd, ceiling: MAX_BUILD_COST_USD },
            "Build cost ceiling reached before preview-crash fix dispatch — skipping further auto-repair",
          );
          server?.emitToRoom(sessionId, "build:warning", {
            sessionId,
            message: "Backend crashed and the automatic fix budget for this build was reached. Try a follow-up prompt to fix it.",
          });
          break;
        }

        let fixedCount = 0;
        const repaired: string[] = [];
        try {
          const fix = await dispatcher.dispatch({
            agentType: "frontend",
            usageCategory: "backend_crash_fix",
            provider,
            task: {
              description: fixDesc,
              requirements: [
                "Return each backend file COMPLETE and runnable under tsx.",
                "Keep the server on Number(process.env.PORT) || 3001 and mount routes under /api.",
                "Handle all errors defensively — the server must never throw on startup.",
                "Use the exact format: ```filename:<path> for each file.",
              ],
              outputFormat: "code",
            },
            sessionId,
            userId,
            projectId,
          });
          cumulativeCostUsd += fix.costUsd;
          for (const f of parseFilesFromContent(fix.content)) {
            if (f.path.startsWith("src/server/")) { allFiles[f.path] = f.code; fixedCount++; repaired.push(f.path); }
          }
        } catch (fixErr) {
          logger.error({ sessionId, fixErr }, "Backend agentic fix dispatch failed");
          break;
        }
        if (fixedCount === 0) break;
        if (!(await applyRepairWriteToSandbox("backend-start", repaired))) return;
        repairedAfterCompletion = true;
        recorder.record({ type: "repair/applied", kind: "backend-start" });
        // The write completed and the backend can now be re-checked.
      }

      // Type-check the generated project against its real dependency graph and
      // tsconfig — both only exist inside the sandbox (see runTypeCheck() for
      // why this can't run in-memory in this process). Same shape as the
      // backend-crash loop above: bounded, fingerprinted, fire-and-forget
      // after the build is already marked "success" — a ceiling hit here can
      // only stop further spend, never fail/refund a build already delivered.
      {
        const MAX_TYPECHECK_ATTEMPTS = 2;
        let lastTypeFingerprint = "";
        for (let attempt = 0; attempt <= MAX_TYPECHECK_ATTEMPTS; attempt++) {
          const { ok, issues: allIssues, unavailable } = await runTypeCheck(projectId).catch((err: unknown) => gateFailedOpen("runTypeCheck", sessionId, projectId, err));
          // Drop errors in template-owned files. A rewrite of one is discarded
          // on the way into the sandbox, so reporting it to the user as "your
          // generated files have type errors" is wrong, and dispatching a fix
          // for it is spend that cannot change anything. This was live: the
          // baked tsconfig carried a `baseUrl` that current TypeScript rejects,
          // so every build surfaced that one config error — and, because tsc
          // stops at the config, surfaced nothing else. patchSandboxTsconfig
          // now removes it; this guard is what keeps the next such error from
          // costing anything.
          const issues = allIssues.filter((i) => !isTemplateOwnedFile(i.source));
          if (allIssues.length > issues.length) {
            logger.warn(
              { sessionId, projectId, skipped: allIssues.filter((i) => isTemplateOwnedFile(i.source)) },
              "Type errors in template-owned files — not fixable from here, ignoring",
            );
          }

          // Record the verdict of the type check that just ran.
          //
          // It was being thrown away. Until 2026-12-09 the `types` gate was
          // only ever recorded from the model calling `check_types`, and that
          // tool was deleted as a VERDICT tool — correctly, but nothing took
          // over the recording, so this loop ran a real type check on every
          // build, repaired real errors with it, and the user's receipt still
          // read `checkTypes: "never"`. Measured on build 88b79822
          // (2026-12-10): sixteen shell calls, the model's own report saying
          // TypeScript passed, and "not checked" on the card. Same disease as
          // bites 25 and 32 — the measurement happened and the record was
          // discarded.
          //
          // `unavailable` is NOT recorded as a pass: `gateFailedOpen` returns
          // `ok: true` so a broken sandbox cannot fail a build, and reading
          // that as a verdict would turn an unknown into a success, which is
          // the one thing the unknown-vs-none doctrine forbids. Recorded on
          // every attempt, so the LAST reading — after any repair — is the one
          // that stands, exactly as `revalidateStaleGates` does it.
          if (!unavailable) {
            recorder.record({
              type: "verification/result",
              gate: "types",
              status: issues.length === 0 ? "pass" : "fail",
            });
          }

          if (ok || issues.length === 0) break;

          const fingerprint = issues.map((i) => `${i.source}:${i.message}`).sort().join("|");
          if (attempt === MAX_TYPECHECK_ATTEMPTS || fingerprint === lastTypeFingerprint) {
            logger.warn({ sessionId, projectId, issues }, "Type errors remain after fix attempts");
            server?.emitToRoom(sessionId, "build:warning", {
              sessionId,
              message: `Some generated files still have type errors: ${[...new Set(issues.map((i) => i.source))].join(", ")}. Try a follow-up prompt to fix them.`,
              validationErrors: issues.map((i) => `${i.source}: ${i.message}`),
            });
            break;
          }
          lastTypeFingerprint = fingerprint;

          const affected = new Set(issues.map((i) => i.source));
          const affectedFiles = Object.entries(allFiles).filter(([p]) => affected.has(p));
          // Nothing we hold the source for — say nothing and stop, rather than
          // logging "dispatching fix" and telling the user we're fixing
          // something when the next line breaks out without dispatching.
          if (affectedFiles.length === 0) break;

          logger.warn({ sessionId, projectId, issues, attempt }, "Type errors — dispatching fix");
          server?.thinking(sessionId, {
            text: `Fixing a type error in ${[...new Set(issues.map((i) => i.source))].join(", ")}…`,
            sessionId,
          });

          if (cumulativeCostUsd >= MAX_BUILD_COST_USD) {
            logger.warn(
              { sessionId, cumulativeCostUsd, ceiling: MAX_BUILD_COST_USD },
              "Build cost ceiling reached before type-fix dispatch — skipping further auto-repair",
            );
            server?.emitToRoom(sessionId, "build:warning", {
              sessionId,
              message: "Type errors found and the automatic fix budget for this build was reached. Try a follow-up prompt to fix them.",
            });
            break;
          }

          const fixDesc =
            `These files have TypeScript type errors. Return the COMPLETE corrected file for EACH (no diffs, no truncation):\n\n` +
            affectedFiles
              .map(([p, code]) => {
                const fileIssues = issues.filter((i) => i.source === p).map((i) => i.message).join("; ");
                return `### ${p} — error: ${fileIssues}\n\`\`\`filename:${p}\n${code}\n\`\`\``;
              })
              .join("\n\n");

          let fixedCount = 0;
          const repaired: string[] = [];
          try {
            const fix = await dispatcher.dispatch({
              agentType: "frontend",
              usageCategory: "typecheck_fix",
              provider,
              task: {
                description: fixDesc,
                requirements: [
                  `Output the COMPLETE corrected file for each of: ${[...affected].join(", ")}.`,
                  "Fix ONLY the reported type errors — do not change unrelated logic.",
                  "Use the exact format: ```filename:<path> for each file.",
                ],
                outputFormat: "code",
              },
              sessionId,
              userId,
              projectId,
            });
            cumulativeCostUsd += fix.costUsd;
            for (const f of parseFilesFromContent(fix.content)) {
              if (affected.has(f.path)) { allFiles[f.path] = f.code; fixedCount++; repaired.push(f.path); }
            }
          } catch (fixErr) {
            logger.error({ sessionId, fixErr }, "Type-check fix dispatch failed");
            break;
          }
          if (fixedCount === 0) break;
          if (!(await applyRepairWriteToSandbox("type-check", repaired))) return;
          repairedAfterCompletion = true;
          recorder.record({ type: "repair/applied", kind: "type-check" });
        }
      }

      // Run the generated project's own test suite, once, and record what it
      // said.
      //
      // Nothing did. `run_tests` was the only thing that ever recorded this
      // gate and it was deleted on 2026-12-09 as a VERDICT tool — right for
      // the MODEL, which now runs `npx vitest run` itself and reads the real
      // output, and wrong for the RECEIPT, which was left with a row that
      // could never be anything but "not checked". A gate that is permanently
      // unknown teaches everyone to ignore the card, which is how the
      // unknown-vs-none doctrine decays into "always unknown".
      //
      // Costs no model money: it is `npx vitest run` inside the sandbox, after
      // the build is already marked success, and nothing here can fail or
      // refund it. "none" is kept as its own verdict — a suite that does not
      // exist has not passed — and an `unavailable` run records nothing at
      // all, because a gate that could not run is not a gate that passed.
      if (hasSandbox(projectId) && !sandboxWriteFailed) {
        const tests = await runTests(projectId).catch((err: unknown) => {
          logger.warn({ sessionId, projectId, err }, "Post-build test run errored — tests stay unverified");
          return null;
        });
        if (tests && tests.outcome !== "unavailable") {
          recorder.record({
            type: "verification/result",
            gate: "tests",
            status: tests.outcome === "none" ? "none" : tests.outcome === "passed" ? "pass" : "fail",
          });
          // WHICH tests failed, from the same run that decided the verdict.
          //
          // This site recorded the status and dropped `tests.failures` on the
          // floor — the whole list, already parsed out of vitest's JSON report
          // with each message summarised. Measured on build 9275a67b
          // (2026-12-14): `tests: "fail"` on a row whose other two gates
          // passed, and the receipt's entire account of it was "some tests
          // fail". The model had run one test file itself, read a pass, and
          // said so in its report; nothing could tell the two records apart.
          //
          // Written exactly as `pageFailure` is: cleared when the gate is not
          // failing, and on a failure never left blank — `summariseTestFailures`
          // returns a summary even when the run reported no per-test detail,
          // because "the suite failed and we recorded nothing" is a finding
          // about us and must not read like a clean run.
          if (outcomeDraft) {
            const summary = summariseTestFailures(tests);
            if (summary) outcomeDraft.testFailure = summary;
            else delete outcomeDraft.testFailure;
          }
        }
      }

      // Headless-Chromium render check — catches what the two checks above
      // structurally cannot: a page that compiles clean and type-checks clean
      // but crashes or renders blank at runtime (see verifyBrowserRender()).
      // Same bounded/fingerprinted/fire-and-forget shape as the type-check
      // loop above. There's no per-line diagnostic to attribute a render
      // failure to one file, so the fix prompt always includes src/App.tsx
      // (the render root) plus any other src/** file whose name is literally
      // mentioned in the console error text — bounded rather than dumping
      // every generated file into the prompt.
      {
        const MAX_BROWSER_FIX_ATTEMPTS = 2;
        let lastBrowserFingerprint = "";
        for (let attempt = 0; attempt <= MAX_BROWSER_FIX_ATTEMPTS; attempt++) {
          const { ok, issues, unavailable, reason } = await verifyBrowserRender(projectId).catch((err: unknown) => gateFailedOpen("verifyBrowserRender", sessionId, projectId, err));
          // Same distinction as the backend loop above. This one matters most:
          // a render gate that could not run used to break out as though the
          // page were fine, and the build then told the user the preview was
          // unavailable with no cause anywhere. The cause now travels on
          // `reason`, including the tail of what the dev server printed.
          if (unavailable) {
            logger.warn({ sessionId, projectId, reason }, "Render check could not run — NOT repaired, NOT verified");
            server?.emitToRoom(sessionId, "build:warning", {
              sessionId,
              message:
                `The page could not be checked in a browser, so the rendered app is unverified. ${reason ?? ""}`.trim(),
              validationErrors: reason ? [reason] : [],
            });
            break;
          }
          if (ok || issues.length === 0) break;

          const errText = issues.map((i) => i.message).join("\n");
          const fingerprint = errText;
          if (attempt === MAX_BROWSER_FIX_ATTEMPTS || fingerprint === lastBrowserFingerprint) {
            logger.warn({ sessionId, projectId, errText }, "Browser render issue remains after fix attempts");
            server?.emitToRoom(sessionId, "build:warning", {
              sessionId,
              message: `The app has a render issue: ${errText}. Try a follow-up prompt to fix it.`,
              validationErrors: [errText],
            });
            break;
          }
          lastBrowserFingerprint = fingerprint;

          logger.warn({ sessionId, projectId, errText, attempt }, "Browser render issue — dispatching fix");
          server?.thinking(sessionId, { text: "The preview didn't render correctly — fixing it automatically…", sessionId });

          if (cumulativeCostUsd >= MAX_BUILD_COST_USD) {
            logger.warn(
              { sessionId, cumulativeCostUsd, ceiling: MAX_BUILD_COST_USD },
              "Build cost ceiling reached before browser-render fix dispatch — skipping further auto-repair",
            );
            server?.emitToRoom(sessionId, "build:warning", {
              sessionId,
              message: "A render issue was found and the automatic fix budget for this build was reached. Try a follow-up prompt to fix it.",
            });
            break;
          }

          // Framework-agnostic on purpose. This used to look only for
          // `src/App.tsx` and paths under `src/`, and the DEFAULT build shape is
          // Next.js (bite #10), whose files live under `app/` — so the set came
          // back empty and this loop broke out without ever dispatching. The
          // browser-render repair had never run on a Next.js build.
          const targets = pickRenderFixFiles({
            files: allFiles,
            errText,
            isBaked: isTemplateOwnedFile,
          });
          if (targets.length === 0) {
            logger.warn(
              { sessionId, projectId, errText: errText.slice(0, 200) },
              "[build] render issue found but no file could be attributed to it — not dispatching a blind fix",
            );
            break;
          }
          const affectedFiles = targets.map((p) => [p, allFiles[p] as string] as const);

          const fixDesc =
            `The generated app has a RUNTIME RENDER problem in the browser (not a type error, not a crash on the backend). ` +
            `Return the COMPLETE corrected file for EACH file below — no diffs, no truncation:\n\n` +
            `Browser error(s):\n${errText}\n\n` +
            affectedFiles.map(([p, code]) => `\`\`\`filename:${p}\n${code}\n\`\`\``).join("\n\n");

          let fixedCount = 0;
          const repaired: string[] = [];
          try {
            const fix = await dispatcher.dispatch({
              agentType: "frontend",
              usageCategory: "browser_render_fix",
              provider,
              task: {
                description: fixDesc,
                requirements: [
                  `Output the COMPLETE corrected file for each of: ${targets.join(", ")}.`,
                  "Fix ONLY what's causing the reported browser error — do not change unrelated logic.",
                  "Use the exact format: ```filename:<path> for each file.",
                ],
                outputFormat: "code",
              },
              sessionId,
              userId,
              projectId,
            });
            cumulativeCostUsd += fix.costUsd;
            for (const f of parseFilesFromContent(fix.content)) {
              if (targets.includes(f.path)) { allFiles[f.path] = f.code; fixedCount++; repaired.push(f.path); }
            }
          } catch (fixErr) {
            logger.error({ sessionId, fixErr }, "Browser-render fix dispatch failed");
            break;
          }
          if (fixedCount === 0) break;
          if (!(await applyRepairWriteToSandbox("browser-render", repaired))) return;
          repairedAfterCompletion = true;
          recorder.record({ type: "repair/applied", kind: "browser-render" });
        }
      }

      server?.emitPreviewUrl(sessionId, { sessionId, url });

      // ── And WRITE IT DOWN ───────────────────────────────────────────────
      // Until now this socket event was the ONLY delivery of the preview URL.
      // `build_sessions.preview_url` existed as a column and was only ever set
      // to null, so a missed event — a reconnect, a tab switch, a workspace
      // that mounted a second late — lost the URL permanently, and the user
      // was told "no preview URL was returned" about a sandbox that was
      // running and serving. Measured 2026-10-23: the agent's own closing
      // message carried the URL while the preview pane showed that error.
      //
      // The frontend already polls /api/build/:id/files for exactly this, so
      // persisting here is what makes that fallback able to work at all.
      // Never fails the build: a preview that cannot be recorded is still a
      // preview the socket just delivered.
      try {
        await db.update(buildSessions).set({ previewUrl: url }).where(eq(buildSessions.id, sessionId));
      } catch (err) {
        logger.warn({ sessionId, projectId, err }, "Could not persist the preview URL — the socket event is now its only delivery");
      }

      // ── Reconcile what the repair loops above changed ─────────────────────
      // They ran after the build was recorded and delivered, and they mutate
      // allFiles. Two records are therefore wrong until this runs, and neither
      // announced it:
      //
      // 1. STORAGE. persistFilesAsWritten/uploadProjectFiles both ran before
      //    this function was ever called, so a fix made here reached the
      //    sandbox and nowhere else. Sandboxes are reclaimed; restore prefers a
      //    live sandbox and falls back to storage, so the user would get back
      //    the exact crashing / non-type-checking version these loops just
      //    fixed. Upserts are keyed on path, so re-persisting the whole set
      //    converges on the same stored project.
      // 2. usageUsd. Each loop adds its dispatch to cumulativeCostUsd, but
      //    usageUsd was computed from that variable earlier. The user IS
      //    charged for these dispatches — deductUsage runs per-dispatch inside
      //    dispatcher.ts — so this is a recording gap, not a billing hole: the
      //    column billing.ts sums for usage reporting under-reports the build.
      //
      // Only runs when a repair actually landed, and cannot fail the build —
      // the build is already complete and the user already has the app.
      if (repairedAfterCompletion) {
        await persistFilesAsWritten(projectId, allFiles);

        const repairCostUsd = cumulativeCostUsd - costBeforeRepairs;
        // Only when the record was already written — which, now that this chain
        // is awaited before that write, means the bounded wait below gave up on
        // it and the build finished without it. In the normal path there is
        // nothing to reconcile: usageUsd is computed from cumulativeCostUsd
        // after this returns, so it already includes these dispatches.
        try {
          if (!outcomeRecorded) {
            logger.info(
              { sessionId, projectId, repairCostUsd },
              "Post-generation repairs landed before the record was written — no reconciliation needed",
            );
            throw new SkipReconciliation();
          }
          // Read-modify-write rather than a blind set: this races the main
          // body's own finalizing update in principle. In practice the repair
          // dispatches above take seconds, so that write has long landed —
          // but reading it means an unexpected ordering under-reports by a
          // repair instead of discarding the whole build's figures.
          const [row] = await db
            .select({ usageUsd: buildSessions.usageUsd, buildOutcome: buildSessions.buildOutcome })
            .from(buildSessions)
            .where(eq(buildSessions.id, sessionId))
            .limit(1);
          if (row) {
            const prior = row.buildOutcome;
            await db
              .update(buildSessions)
              .set({
                usageUsd: row.usageUsd + repairCostUsd * config.USAGE_MARGIN_MULTIPLIER,
                ...(prior
                  ? { buildOutcome: { ...prior, costUsd: cumulativeCostUsd } }
                  : {}),
              })
              .where(eq(buildSessions.id, sessionId));
          }
        } catch (err) {
          if (!(err instanceof SkipReconciliation)) {
            logger.warn(
              { sessionId, projectId, err },
              "Post-completion repair cost reconciliation failed — usageUsd under-reports this build",
            );
          }
        }

        logger.info(
          { sessionId, projectId, repairCostUsd, files: Object.keys(allFiles).length },
          "Persisted post-completion repairs and reconciled their cost",
        );
      }

      // ── Click the delivered app's own controls ──────────────────────────────
      // Every other check in this build reads source. This one drives the
      // running preview, so it is the only evidence here about BEHAVIOUR rather
      // than about text — and it answers the question the wiring scan cannot: a
      // handler can be present, correctly wired, and still change nothing.
      //
      // Last thing in finishPreview on purpose. It needs a live sandbox, and it
      // has to run after the repair loops above have landed, or it reports on an
      // app the user no longer has. Costs no model spend; the script runs inside
      // the sandbox against the baked Playwright.
      // Every route the app declares, not just "/". The probe used to open the
      // home page alone, so a multi-page app's own buttons were never touched —
      // which is precisely the complaint it exists to answer.
      const interactionRoutes = routesToVisit(
        [...new Set(Object.values(allFiles).flatMap((code) => declaredRoutes(code)))],
      );
      const interaction = await checkInteractions(projectId, interactionRoutes);
      const interactionTally = tallyInteractions(interaction.findings);

      // Only said when the probe actually ran. A probe that could not run has
      // nothing to report, and "some controls need a closer look" from a check
      // that never happened would be worse than silence.
      if (interaction.ran) {
        for (const line of formatInteractionsForUser(interaction.findings)) {
          server?.thinking(sessionId, { text: line, sessionId });
        }
      }

      console.log(
        `[build] interactions session=${sessionId} ran=${interaction.ran} ` +
        `total=${interactionTally.total} buttons=${interactionTally.buttonsNoChange} ` +
        `links=${interactionTally.linksNoChange} forms=${interactionTally.formsNoChange} ` +
        `consoleErrors=${interactionTally.consoleErrors} routes=${interactionRoutes.length}`,
      );

      // Re-measured here, not carried from the main body, because the repair
      // loops above MUTATE allFiles — so a count taken before them describes
      // code the build no longer has. Measured on this build: deadCode recorded
      // orphanStylesheets=1 while the delivered files had the import and scanned
      // clean, which is the loop working and the record not keeping up. The
      // wiring scan already re-measures for exactly this reason; it just could
      // not reach past finishPreview. Free and deterministic, so re-running it
      // costs nothing but accuracy.
      const hollowNow = tallyHollowTests(findHollowTests(allFiles));

      // ── What the app had actually stored when the clicking stopped (F3) ────
      // The probe reads localStorage/sessionStorage/IndexedDB from inside the
      // page it just operated, because a browser of its own would start empty
      // and could never see what a CLICK persisted. Values are redacted in the
      // page before they reach stdout.
      //
      // `ran` is load-bearing here exactly as it is for the interaction counts:
      // zeros with ran=false mean nothing was read, which is not the same fact
      // as an app that stores nothing. The source is recorded too — a snapshot
      // from a fresh page load is weaker evidence than one taken after a click,
      // and conflating them would turn "the app writes a theme on mount" into
      // "the user's actions persist".
      if (interaction.ran && interaction.storage.ran) {
        previewEvidence.storage = interaction.storage;
        previewEvidence.storageSource = "interaction";
      } else {
        const loaded = await captureStorage(projectId, interactionRoutes[0] ?? "/");
        if (loaded.ran) {
          previewEvidence.storage = loaded;
          previewEvidence.storageSource = "page-load";
        }
      }
      const captured = previewEvidence.storage;
      if (captured) {
        console.log(
          `[build] storage session=${sessionId} ran=${captured.ran} source=${previewEvidence.storageSource} ` +
          `local=${captured.local.length} session=${captured.session.length} ` +
          `indexedDb=${captured.indexedDb.length}`,
        );
      } else {
        console.log(`[build] storage session=${sessionId} ran=false source=none`);
      }

      // Handed back rather than written from here. The record does not exist
      // yet — this chain is awaited before it — so the final outcome below
      // carries these, and the read-modify-write underneath is now only the
      // fallback for a chain that overran its bound.
      previewEvidence.interactions = { ran: interaction.ran, ...interactionTally };
      previewEvidence.hollow = hollowNow;
      if (!outcomeRecorded) return;

      // Read-modify-write, like the cost reconciliation above and for the same
      // reason: build_outcome was written when the build was recorded complete,
      // which is before this point. A blind set would discard every other field
      // in it. Cannot fail the build — the user already has the app — so a
      // failure here costs the record and nothing else.
      try {
        const [row] = await db
          .select({ buildOutcome: buildSessions.buildOutcome })
          .from(buildSessions)
          .where(eq(buildSessions.id, sessionId))
          .limit(1);
        if (row?.buildOutcome) {
          await db
            .update(buildSessions)
            .set({
              buildOutcome: {
                ...row.buildOutcome,
                hollowTests: hollowNow,
                interactions: { ran: interaction.ran, ...interactionTally },
              },
            })
            .where(eq(buildSessions.id, sessionId));
        }
      } catch (err) {
        logger.warn(
          { sessionId, projectId, err },
          "Could not record the interaction probe — build_outcome will not carry it for this build",
        );
      }
    };

    if (wantsE2BPreview) {
      // Computed once and SENT to the client, because the client has its own
      // deadline: it reads `timeoutMs` off build:preview_loading and only
      // falls back to 120 s when the server says nothing — which, until now,
      // it always did. A server budget the client does not know about is the
      // shorter of the two, so raising it here alone would have changed
      // nothing the user can see.
      const previewBudgetMs = previewTimeoutMs(fullstackFramework);
      const sandboxAlreadyRunning = hasSandbox(projectId);
      if (sandboxAlreadyRunning) {
        // Live in this process — push files straight in (Vite HMR refreshes).
        console.log(`[E2B] Follow-up build — writing files directly to running sandbox for project=${projectId}`);
        previewWork = writeFilesToSandbox(projectId, allFiles, (line) => {
          server?.emitToRoom(sessionId, "build:preview_log", { sessionId, line });
        })
          .then((url) => {
            noteSuccessfulSandboxRefresh();
            console.log(`[E2B] Sandbox files updated for project=${projectId} url=${url}`);
            return finishPreview(url);
          })
          .catch((err) => {
            // Race condition: prewarm sandbox was deleted (dev server timed out) between
            // hasSandbox() returning true and writeFilesToSandbox completing.
            // Fall back to a full cold-start rather than surfacing an error to the user.
            console.warn(`[E2B] Sandbox file write FAILED for project=${projectId} — falling back to full sandbox creation:`, err instanceof Error ? err.message : err);
            logger.warn({ sessionId, projectId, err }, "E2B sandbox file write failed — falling back to createPreviewSandbox");
            server?.emitPreviewLoading(sessionId, { sessionId, timeoutMs: previewBudgetMs });
            return withTimeout(
              createPreviewSandbox(sessionId, projectId, fullstackFramework, allFiles, (line) => {
                server?.emitToRoom(sessionId, "build:preview_log", { sessionId, line });
              }),
              previewBudgetMs,
              `createPreviewSandbox (fallback) exceeded ${previewBudgetMs}ms`,
            )
              .then((url) => {
                noteSuccessfulSandboxRefresh();
                console.log(`[E2B] Fallback sandbox ready for session=${sessionId} url=${url}`);
                return finishPreview(url);
              })
              .catch((fallbackErr) => {
                const message = fallbackErr instanceof Error ? fallbackErr.message : "Failed to start preview sandbox";
                console.error(`[E2B] Fallback sandbox FAILED for session=${sessionId}:`, message);
                logger.warn({ sessionId, fallbackErr }, "E2B fallback sandbox failed to start");
                server?.emitPreviewError(sessionId, { sessionId, message });
              });
          });
      } else {
        // Not live in-process — createPreviewSandbox resumes the paused
        // snapshot (or creates fresh for a brand-new fullstack build).
        console.log(`[E2B] Preview needed — queueing createPreviewSandbox for session=${sessionId} files=${Object.keys(allFiles).length} e2bKeyConfigured=${Boolean(config.E2B_API_KEY)}`);
        server?.emitPreviewLoading(sessionId, { sessionId, timeoutMs: previewBudgetMs });
        // Was setImmediate + void: the point was to let the main body run on
        // without waiting. The main body now waits on purpose, so the chain is
        // simply started and kept.
        previewWork = (async () => {
          console.log(`[E2B] calling createPreviewSandbox for session=${sessionId}`);
          return withTimeout(
            createPreviewSandbox(sessionId, projectId, fullstackFramework, allFiles, (line) => {
              server?.emitToRoom(sessionId, "build:preview_log", { sessionId, line });
            }),
            previewBudgetMs,
            `createPreviewSandbox exceeded ${previewBudgetMs}ms`,
          )
            .then((url) => {
              noteSuccessfulSandboxRefresh();
              console.log(`[E2B] Preview sandbox ready for session=${sessionId} url=${url}`);
              return finishPreview(url);
            })
            .catch((err) => {
              const message = err instanceof Error ? err.message : "Failed to start preview sandbox";
              console.error(`[E2B] Preview sandbox FAILED for session=${sessionId}:`, message);
              logger.warn({ sessionId, err }, "E2B preview sandbox failed to start");
              server?.emitPreviewError(sessionId, { sessionId, message });
            });
        })();
      }
    }

    // ── Wait for everything that can still change the delivered code ────────
    // This is the boundary the ShopHub build did not have. Past this line no
    // repair loop runs, so the observations, the audit, the record and the
    // user's "it is done" all describe the same files.
    //
    // Bounded, because a wedged sandbox must not hold a build open forever. On
    // a timeout the chain keeps running in the background — it is already
    // started and its own reconciliation path still works — and the build
    // completes with what it has, saying so. A bound that silently swallowed
    // the overrun would be the same lie in a different place.
    const POST_BUILD_WAIT_MS = 240_000;
    let postBuildOverran = false;
    try {
      await withTimeout(previewWork, POST_BUILD_WAIT_MS, `post-generation phase exceeded ${POST_BUILD_WAIT_MS}ms`);
    } catch (err) {
      postBuildOverran = true;
      logger.warn(
        { sessionId, projectId, err },
        "Post-generation phase did not finish in time — completing the build without its evidence",
      );
      recorder.record({ type: "repair/applied", kind: "post-generation-phase-overran" });
    }
    await recorder.flush();

    // ── A verdict is only about the code it looked at ───────────────────────
    // Every repair loop above mutates the delivered files, and each one emitted
    // a files/written event — so the projection already knows which gate
    // verdicts the build has outrun. This is where that is acted on instead of
    // reported: re-run what went stale, against the code that is actually
    // shipping, and record the fresh verdict through the same event stream.
    //
    // Re-running is better than reporting staleness, but only if it is real: a
    // gate needs a live sandbox, and without one the staleness stands and is
    // said out loud rather than quietly turned into a pass. The ShopHub run
    // showed "Checking app loads — Done" followed by later edits; this is the
    // half of that fix that produces evidence rather than a disclaimer.
    //
    // Note on what `checkPage`/`checkTypes`/`checkTests` now mean: the LAST
    // verdict anyone obtained, not only the model's own calls. "The model never
    // looked" stays derivable — `toolCalls` counts check_page, check_types and
    // run_tests — and the counters below only reset when a real run happened.
    //
    // A FUNCTION rather than a straight-line block because it has to run
    // twice: once here, and again after the completion-audit repair below,
    // which is the one repair loop that lands AFTER these gates. Calling it a
    // second time is free when nothing was written — the projection reports no
    // staleness, so nothing re-runs.
    // Hoisted: the closing message reports it, and the LAST call's answer is
    // the true one — so each run clears it rather than appending to history.
    const stillStale: string[] = [];
    const revalidateStaleGates = async (): Promise<void> => {
    stillStale.length = 0;
    const staleBefore = projectOutcome([
      ...recorder.events(),
      { type: "build/end", turnsExhausted: false, filesWritten: 0, costUsd: 0, durationMs: 0 },
    ]);
    const revalidated: string[] = [];
    if (hasSandbox(projectId) && !sandboxWriteFailed) {
      if ((staleBefore.staleCheckTypes ?? 0) > 0) {
        const types = await runTypeCheck(projectId).catch(() => null);
        if (types && !types.unavailable) {
          recorder.record({ type: "verification/result", gate: "types", status: types.ok ? "pass" : "fail" });
          revalidated.push("types");
        } else stillStale.push("types");
      }
      if ((staleBefore.staleCheckPage ?? 0) > 0) {
        const pageRoutes = routesToVisit(
          [...new Set(Object.values(allFiles).flatMap((code) => declaredRoutes(code)))],
        );
        const page = await checkRender(
          projectId,
          pageRoutes,
          shouldRequireInitialContent({
            agentType: "frontend",
            taskDescription,
            userPrompt: prompt,
            projectFiles: hasExistingCode ? existingFiles : undefined,
          }),
          shouldRequireCollectionSurface({
            agentType: "frontend",
            taskDescription,
            userPrompt: prompt,
          }),
        ).catch(() => null);
        if (page?.ran && page.report) {
          const pagePassed = allRoutesOk(page.report);
          recorder.record({
            type: "verification/result",
            gate: "page",
            status: pagePassed ? "pass" : "fail",
          });
          // The REASON, from the same report that decided the verdict.
          //
          // This site recorded the verdict and dropped the report on the
          // floor. The fold owns `checkPage`, `pageFailure` rides on
          // `outcomeDraft`, and nothing here touched the draft — so a build
          // whose page PASSED during the loop (which clears the reason, by
          // design in shared.ts) and then failed this re-run ended with
          // `checkPage: "fail"` beside `pageFailure: null`, and the receipt
          // fell back to "the page is blank, missing expected first-run
          // content, or reports a browser error": a three-way guess shown to
          // the user in place of the measurement we had in hand.
          //
          // Measured on build fc514b16 (2026-12-11, the habit tracker): the
          // row carried exactly that pair, while the engineering record
          // written mid-build said `page=pass`. One build, two records, and
          // the only thing that could have told them apart was discarded
          // here. Bite 32 in a third place.
          //
          // Written the same way as `tools/shared.ts` does it so the two can
          // never diverge: cleared on a pass, and on a fail never left blank —
          // a summary that comes back null is itself recorded, because "the
          // gate failed and the summary found nothing" is a finding about US.
          if (outcomeDraft) {
            if (pagePassed) {
              delete outcomeDraft.pageFailure;
            } else {
              outcomeDraft.pageFailure = summarisePageFailure(page.report) ?? {
                routes: [{
                  route: "(unknown)",
                  kinds: ["no-reason-recorded"],
                  reasons: ["the page was re-checked after a repair and failed, but the sweep summary found nothing to report"],
                }],
                routesOmitted: 0,
                kindCounts: { "no-reason-recorded": 1 },
                failingRoutes: 1,
                routesChecked: page.report.routes.length,
              };
            }
            // The advisory findings come from the fresh report too, for the
            // same reason the reason does: the stale ones describe the page
            // before the repair. Both are overwritten whatever the verdict,
            // because an absence here means "this re-run saw none", which is
            // true, rather than "the sweep never ran".
            const layout = summariseLayoutFindings(page.report);
            if (layout) outcomeDraft.layoutFindings = layout;
            else delete outcomeDraft.layoutFindings;
            const empties = summariseEmptyStateFindings(page.report);
            if (empties) outcomeDraft.emptyStateFindings = empties;
            else delete outcomeDraft.emptyStateFindings;
          }
          revalidated.push("page");
        } else stillStale.push("page");
      }
      if ((staleBefore.staleCheckTests ?? 0) > 0) {
        const tests = await runTests(projectId).catch(() => null);
        if (tests && tests.outcome !== "unavailable") {
          recorder.record({
            type: "verification/result",
            gate: "tests",
            // "none" is its own verdict and must survive: a suite that does not
            // exist has not passed.
            status: tests.outcome === "none" ? "none" : tests.outcome === "passed" ? "pass" : "fail",
          });
          // And the reason, for the same reason the page branch above carries
          // one: a revalidated verdict with a stale explanation beside it is
          // worse than no explanation, because the next reader trusts it.
          if (outcomeDraft) {
            const summary = summariseTestFailures(tests);
            if (summary) outcomeDraft.testFailure = summary;
            else delete outcomeDraft.testFailure;
          }
          revalidated.push("tests");
        } else stillStale.push("tests");
      }
    } else if (sandboxWriteFailed) {
      stillStale.push("page", "types", "tests");
    } else {
      for (const gate of ["page", "types", "tests"] as const) {
        const count =
          gate === "page" ? staleBefore.staleCheckPage
          : gate === "types" ? staleBefore.staleCheckTypes
          : staleBefore.staleCheckTests;
        if ((count ?? 0) > 0) stillStale.push(gate);
      }
    }
    console.log(
      `[build] freshness session=${sessionId} revalidated=[${revalidated.join(",")}] ` +
      `stillStale=[${stillStale.join(",")}] sandbox=${hasSandbox(projectId)}`,
    );
    if (revalidated.length > 0) await recorder.flush();
    };
    await revalidateStaleGates();

    // ── Update build session ────────────────────────────────────────────────
    // creditsUsed is deprecated (see schema.ts) and kept only additively,
    // still computed from just the main dispatch as it always was. usageUsd
    // is the new, accurate field — the real margined cost of the whole
    // build, main dispatch + every fix loop that ran.
    const creditsUsed = Math.ceil(result.costUsd * 1_000);

    // ── Completion audit, pass 2 of 2: did it do what was asked? ────────────
    // Runs last, over the final file set — after every repair loop, so it is
    // auditing what the user will actually get rather than a mid-build state.
    //
    // Everything above this line is the agent checking its own work: each gate
    // is a question the agent chose to ask about work it chose to do, so a
    // requirement it never understood produced no code AND no test, and nothing
    // failed. This compares the user's words against the delivered files, and
    // keeps `unverified` apart from `fail` — nothing else in the build can tell
    // the difference between "checked and fine" and "never checked".
    const extracted = extractedCriteria;
    // WHY there will be no audit, when there will be none. Computed here, where
    // the decision is actually made, rather than reconstructed at save time —
    // `extracted.noCriteria` is the extractor's own account and is the only
    // place the eight cases are still distinguishable. `audit-disabled` is
    // separated out because it is a deliberate setting, not a failure, and the
    // kill switch being off must not read as an extraction that broke.
    const auditUnavailableRecord: NonNullable<BuildOutcome["auditUnavailable"]> | undefined =
      extracted.criteria.length > 0
        ? undefined
        : {
            reason: extracted.noCriteria ?? (shouldAudit() ? "wrong-shape" : "audit-disabled"),
            ...(extracted.reason !== undefined && extracted.noCriteria === "dispatch-failed"
              ? { detail: extracted.reason }
              : {}),
            costUsd: extracted.costUsd,
          };
    let completionAudit: CompletionAudit | null = null;
    if (extracted.criteria.length > 0) {
      // A gate verdict is only evidence about the code that existed when it
      // ran, so a stale one is handed over labelled rather than quietly
      // counted — see staleCheckPage in BuildOutcome.
      const gateText = (
        verdict: string,
        staleWrites: number,
      ): string => (staleWrites > 0 ? `${verdict} (STALE — ${staleWrites} write(s) landed after it)` : verdict);

      if (cumulativeCostUsd >= MAX_BUILD_COST_USD) {
        // Honest rather than optimistic: the budget stopped the audit, so
        // nothing is proven. Recording a clean sheet here would hide exactly
        // the builds most likely to be incomplete.
        completionAudit = unverifiedAudit(
          extracted.criteria,
          "the build reached its cost ceiling before the audit could run",
        );
      } else {
        completionAudit = await auditCompletion({
          dispatcher,
          criteria: extracted.criteria,
          files: allFiles,
          gates: {
            checkPage: gateText(result.gateResults.checkPage ?? "never", result.gateResults.writesAfterCheckPage ?? 0),
            checkTypes: gateText(result.gateResults.checkTypes ?? "never", result.gateResults.writesAfterCheckTypes ?? 0),
            checkTests: gateText(result.gateResults.checkTests ?? "never", result.gateResults.writesAfterCheckTests ?? 0),
          },
          sessionId, userId, projectId, provider,
        });
      }

      // Carried onto the stored audit so the record cannot read as full
      // coverage when the extraction cap dropped requirements before it ran.
      if (extracted.dropped && extracted.dropped > 0) {
        completionAudit = { ...completionAudit, criteriaDropped: extracted.dropped };
      }

      // A requirement cited to a file that fakes it is not proven. Re-measured
      // over the FINAL file set rather than reusing the earlier result: the
      // removal dispatch above runs between the two, so a stand-in it took out
      // must not go on discounting a verdict that is now honestly proven.
      const fakedNow = fakePersistence(allFiles).map((f) => f.path);
      if (fakedNow.length > 0) {
        const before = completionAudit.proven;
        completionAudit = discountFakedEvidence(completionAudit, fakedNow);
        if (completionAudit.proven !== before) {
          console.log(
            `[build] audit discounted session=${sessionId} proven ${before} → ` +
            `${completionAudit.proven} (evidence in faked file(s))`,
          );
        }
      }

      cumulativeCostUsd += completionAudit.costUsd;
      console.log(
        `[build] audit session=${sessionId} proven=${completionAudit.proven} ` +
        `unverified=${completionAudit.unverified} contradicted=${completionAudit.contradicted} ` +
        `of=${completionAudit.criteria.length}`,
      );

      // Said in the chat again, in the USER's language this time.
      //
      // It was pulled on 2026-10-10 because what it said was written for a
      // maintainer — it named files, stores and exported functions, and a person
      // who asked for a habit tracker is not served by reading that their build
      // has a `deleteHabit` action with no caller. That was the right call about
      // the WORDING and the wrong one about the audience: this check is the only
      // thing in the product that compares what the person actually asked for
      // against what was delivered, and hiding it left them with the same
      // build-loop-and-hope every competitor ships.
      //
      // formatAuditForUser now shows only the criterion text — which is the
      // user's own words, lifted from their prompt by the acceptance pass — and
      // never the auditor's note or its file citations. Those stay in
      // build_outcome.completionAudit for the eval and for triage.
      // Chat lines only — no `build:completion_audit` event. The frontend's
      // handler and its card were removed with the old wording, and emitting to
      // nobody is the dead-path habit this repo keeps finding in its own code.
      // The thinking stream is where the user is already looking, and it needs
      // no frontend change to land.
      for (const line of formatAuditForUser(completionAudit)) {
        server?.thinking(sessionId, { text: line, sessionId });
      }
    }

    // ── Repair audit findings in bounded batches ─────────────────────────
    // Each dispatch handles at most five requirements. Larger audits are not
    // abandoned: after an accepted repair, the same independent audit runs
    // again and the next batch is selected from what remains unmet.
    const repairBaseline = completionAudit;
    const canRepair = hasSandbox(projectId) && !sandboxWriteFailed;

    // A rollback must restore both in-memory files and the actual E2B tree.
    // writeFilesToSandbox overwrites paths but does not remove newly-created
    // files, so explicitly delete additions before re-applying the snapshot.
    const restoreRepairSnapshot = async (
      snapshot: Record<string, string>,
      changedPaths: string[],
      restoreSandbox: boolean,
    ): Promise<boolean> => {
      Object.assign(allFiles, snapshot);
      for (const path of Object.keys(allFiles)) {
        if (!(path in snapshot)) delete allFiles[path];
      }
      if (!restoreSandbox) return true;
      if (sandboxWriteFailed) return false;

      try {
        for (const path of changedPaths) {
          if (!(path in snapshot)) await deleteProjectFileFromSandbox(projectId, path);
        }
        return await applyRepairWriteToSandbox("completion-audit-revert", changedPaths);
      } catch (err) {
        sandboxWriteFailed = true;
        logger.error(
          { sessionId, projectId, paths: changedPaths, err },
          "Could not restore the exact E2B file tree after an audit-repair regression",
        );
        server?.emitToRoom(sessionId, "build:warning", {
          sessionId,
          message: "A repair had to be reverted, but I could not restore the exact preview file tree. The preview is now treated as unverified.",
        });
        return false;
      }
    };

    let repairBatches = 0;
    let repairAttempted = 0;
    let repairCost = 0;
    let acceptedRepair = false;
    let lastRepairOutcome: RepairOutcome = "not-attempted";

    if (completionAudit && !canRepair) {
      console.log(`[build] audit repair session=${sessionId} skipped=no-live-sandbox`);
    }

    while (
      completionAudit &&
      canRepair &&
      repairBatches < MAX_REPAIR_BATCHES &&
      cumulativeCostUsd < MAX_BUILD_COST_USD
    ) {
      const repairPlan = planAuditRepair(completionAudit);
      if (!repairPlan) {
        if (repairBatches === 0) {
          console.log(`[build] audit repair session=${sessionId} skipped=${whyNoRepair(completionAudit)}`);
        }
        break;
      }

      repairBatches += 1;
      repairAttempted += repairPlan.items.length;
      const before = completionAudit;
      server?.thinking(sessionId, {
        sessionId,
        text: `Going back to finish ${repairPlan.items.length} missing part(s) (repair batch ${repairBatches}/${MAX_REPAIR_BATCHES})…`,
      });

      const typesBefore = await runTypeCheck(projectId).catch(() => null);
      const snapshot = { ...allFiles };
      const written: string[] = [];
      let writeApplied = false;
      let batchOutcome: RepairOutcome = "no-files";

      try {
        const fix = await dispatcher.dispatch({
          agentType: "fix",
          usageCategory: "build",
          provider,
          task: {
            description: `${auditRepairInstruction(repairPlan)}\n\nThe project as it stands:\n\n${formatFilesForRepair(allFiles)}`,
            outputFormat: "code",
          },
          sessionId,
          userId,
          projectId,
          enableTools: false,
          costGuard: { cumulativeUsd: cumulativeCostUsd, maxUsd: MAX_BUILD_COST_USD },
        });
        repairCost += fix.costUsd ?? 0;
        cumulativeCostUsd += fix.costUsd ?? 0;

        for (const file of parseFilesFromContent(fix.content ?? "")) {
          if (file.code.trim().length > 0 && !isTemplateOwnedFile(file.path)) {
            allFiles[file.path] = file.code;
            written.push(file.path);
          }
        }

        if (written.length === 0) {
          batchOutcome = "no-files";
        } else if (!(await applyRepairWriteToSandbox("completion-audit", written))) {
          batchOutcome = "no-files";
          await restoreRepairSnapshot(snapshot, written, true);
        } else {
          writeApplied = true;
          recorder.record({ type: "repair/applied", kind: "completion-audit" });
          let typesAfter = await runTypeCheck(projectId).catch(() => null);

          // ── ONE correction pass, and this is why it exists ──────────────
          // Measured 2026-12-05 on two live builds: BOTH ended
          // `outcome=reverted-types attempted=5 fixed=0` and
          // `attempted=2 fixed=0`. The repair wrote code, its own types came
          // back red, the loop reverted and stopped — WITHOUT ever showing the
          // repair what was wrong with it. No engineer works that way, and
          // `GateResult.reason` exists above for exactly this observation:
          // "an agent can only repair what it can observe".
          //
          // Bounded at one extra dispatch, in the same batch, against the same
          // cost guard — the same shape as the gateway's max_tokens correction:
          // it costs one corrected request, not a dead repair. If it is still
          // red afterwards the revert happens as before, so the worst case is
          // one dispatch worse than today and the best case is the difference
          // between a loop that fixes things and one that only tries.
          const asRepairCheck = (g: typeof typesAfter): RepairTypeCheck | null =>
            g === null ? null : { ok: g.ok, ...(g.unavailable ? { unavailable: true } : {}), issueCount: g.issues.length };

          // Bound to a const so the messages below are known to exist:
          // `typesAfter` is reassigned by the correction, so it cannot narrow.
          const redTypes = shouldCorrectTypes({
            typesWereGreen: typesBefore?.ok === true,
            typesAfter: asRepairCheck(typesAfter),
          })
            ? typesAfter
            : null;

          if (redTypes !== null) {
            const errText = redTypes.issues.map((i) => `${i.source}: ${i.message}`).join("\n");
            logger.info(
              { sessionId, batch: repairBatches, errors: redTypes.issues.length },
              "[build] audit repair broke types — one correction pass before reverting",
            );
            server?.thinking(sessionId, {
              sessionId,
              text: "My fix had type errors. Correcting them before I keep it…",
            });
            try {
              const correction = await dispatcher.dispatch({
                agentType: "fix",
                usageCategory: "build",
                provider,
                task: {
                  description:
                    "Your previous change introduced TypeScript errors. Fix ONLY these errors. " +
                    "Do not redesign anything, do not revert your change, and do not touch files " +
                    "unrelated to these messages — the change itself was wanted, only it does not " +
                    "compile.\n\nTYPE ERRORS\n" + errText +
                    "\n\nThe project as it stands:\n\n" + formatFilesForRepair(allFiles),
                  outputFormat: "code",
                },
                sessionId,
                userId,
                projectId,
                enableTools: false,
                costGuard: { cumulativeUsd: cumulativeCostUsd, maxUsd: MAX_BUILD_COST_USD },
              });
              repairCost += correction.costUsd ?? 0;
              cumulativeCostUsd += correction.costUsd ?? 0;

              const corrected: string[] = [];
              for (const file of parseFilesFromContent(correction.content ?? "")) {
                if (file.code.trim().length > 0 && !isTemplateOwnedFile(file.path)) {
                  allFiles[file.path] = file.code;
                  corrected.push(file.path);
                  if (!written.includes(file.path)) written.push(file.path);
                }
              }
              if (corrected.length > 0 && await applyRepairWriteToSandbox("completion-audit", corrected)) {
                typesAfter = await runTypeCheck(projectId).catch(() => null);
                logger.info(
                  { sessionId, batch: repairBatches, typesOk: typesAfter?.ok ?? null },
                  "[build] audit repair correction applied",
                );
              }
            } catch (err) {
              // A failed correction is not a failed build: the revert below is
              // still the outcome, exactly as it was before this existed.
              logger.warn({ sessionId, err }, "[build] audit repair correction could not run");
            }
          }

          // A re-audit cannot change a verdict that types already decided —
          // `judgeRepair` returns "reverted-types" whatever it says — so do not
          // pay for one. Both live builds above bought that audit and threw it
          // away with the repair.
          const typesDecidedIt = typesDecideOutcome({
            typesWereGreen: typesBefore?.ok === true,
            typesAfter: asRepairCheck(typesAfter),
          });

          // `costUsd: 0` matters: this stands in for an audit that was never
          // run, and `repairCost` adds `after.costUsd` below. Reusing `before`
          // as-is would charge the first audit a second time.
          const auditedAfter = typesDecidedIt ? { ...before, costUsd: 0 } : await auditCompletion({
            dispatcher,
            criteria: before.criteria,
            files: allFiles,
            gates: {
              checkPage: `${result.gateResults.checkPage ?? "never"} (STALE — a repair landed after it)`,
              checkTypes: typesAfter === null || typesAfter.unavailable
                ? "unavailable"
                : typesAfter.ok ? "pass" : "fail",
              checkTests: `${result.gateResults.checkTests ?? "never"} (STALE — a repair landed after it)`,
            },
            sessionId,
            userId,
            projectId,
            provider,
          });
          const after = before.criteriaDropped
            ? { ...auditedAfter, criteriaDropped: before.criteriaDropped }
            : auditedAfter;
          repairCost += after.costUsd;
          cumulativeCostUsd += after.costUsd;

          batchOutcome = judgeRepair({
            typesWereGreen: typesBefore?.ok === true,
            typesAreGreen: typesAfter ? typesAfter.ok : null,
            provenBefore: before.proven,
            provenAfter: after.proven,
          });

          if (batchOutcome === "kept") {
            completionAudit = after;
            acceptedRepair = true;
            if (typesAfter && !typesAfter.unavailable) {
              recorder.record({ type: "verification/result", gate: "types", status: typesAfter.ok ? "pass" : "fail" });
            }
          } else {
            const restored = await restoreRepairSnapshot(snapshot, written, true);
            if (restored) recorder.record({ type: "repair/applied", kind: "completion-audit-reverted" });
            else batchOutcome = "no-files";
          }
        }
      } catch (err) {
        logger.warn({ sessionId, projectId, err }, "Completion-audit repair batch failed");
        const restored = await restoreRepairSnapshot(snapshot, written, writeApplied && written.length > 0);
        if (restored && writeApplied) recorder.record({ type: "repair/applied", kind: "completion-audit-reverted" });
        batchOutcome = "no-files";
      }

      lastRepairOutcome = batchOutcome;
      console.log(
        `[build] audit repair batch session=${sessionId} batch=${repairBatches}/${MAX_REPAIR_BATCHES} ` +
        `outcome=${batchOutcome} attempted=${repairPlan.items.length} remainingBefore=${repairPlan.remaining} ` +
        `proven=${completionAudit.proven}/${completionAudit.criteria.length} cost=$${repairCost.toFixed(4)}`,
      );

      if (batchOutcome !== "kept") break;

      const unresolvedBefore = before.contradicted + before.unverified;
      const unresolvedAfter = completionAudit.contradicted + completionAudit.unverified;
      const madeProgress =
        completionAudit.proven > before.proven || unresolvedAfter < unresolvedBefore;
      if (!madeProgress) {
        console.log(`[build] audit repair session=${sessionId} stopping=no-measurable-progress`);
        break;
      }
    }

    if (repairBaseline && repairAttempted > 0) {
      const fixed = Math.max(0, completionAudit!.proven - repairBaseline.proven);
      const remaining =
        completionAudit!.contradicted +
        completionAudit!.unverified +
        (completionAudit!.criteriaDropped ?? 0);
      const outcome: RepairOutcome = acceptedRepair ? "kept" : lastRepairOutcome;
      auditRepair = { outcome, attempted: repairAttempted, fixed, remaining, costUsd: repairCost };
      console.log(
        `[build] audit repair complete session=${sessionId} batches=${repairBatches} ` +
        `outcome=${outcome} attempted=${repairAttempted} fixed=${fixed} ` +
        `remaining=${remaining} cost=$${repairCost.toFixed(4)}`,
      );
      const line = describeRepair(outcome, fixed, remaining);
      if (line) server?.thinking(sessionId, { sessionId, text: line });
      await revalidateStaleGates();
    }

    // ── The delivered app, photographed once ────────────────────────────────
    // Here because this is the last line in the build at which the files can
    // still change: every repair loop is behind us, and the journey below
    // reads the app without rewriting it. The same shot serves two purposes —
    // the picture on the project card, and the evidence on the build receipt,
    // which a CTO reviewing this product asked for by name.
    //
    // Started now and collected much later, where the card is built, so its
    // two or three seconds overlap the journey and the audits instead of being
    // added to them. Not awaited here and never retried: a receipt without a
    // picture is a small loss and a build that hangs for one is not.
    const screenshotCapture: Promise<{ path: string; capturedAtMs: number } | null> =
      (async () => {
        try {
          const png = await capturePreviewScreenshot(projectId);
          if (!png) return null;
          const path = await uploadPreviewScreenshot(projectId, png);
          if (!path) return null;
          const capturedAtMs = Date.now();
          await db.update(projects).set({ previewImage: path }).where(eq(projects.id, projectId));
          console.log(`[thumbnail] captured preview for project=${projectId} (${png.length} bytes)`);
          return { path, capturedAtMs };
        } catch (err) {
          logger.warn({ projectId, err }, "Preview screenshot capture failed");
          return null;
        }
      })();

    // ── Independent end-to-end journey on the final delivered files ─────────
    // The model-authored journey is re-run after every repair so its evidence
    // describes the exact code that will be handed to the user, not an earlier
    // draft. This mandatory mutation journey is restricted to browser-local
    // collection products; a live user-owned database must never receive test
    // records merely to satisfy a build gate.
    let journeyVerification: NonNullable<BuildOutcome["journey"]> | null = null;
    if (coreJourneyRequired) {
      const steps = result.journeyEvidence?.steps;
      if (!steps || !hasSandbox(projectId) || sandboxWriteFailed) {
        journeyVerification = {
          required: true,
          ran: false,
          passed: false,
          stepsRun: 0,
          stepsExpected: steps?.length ?? 0,
          reason: !steps
            ? "the agent did not provide a browser journey"
            : "the final preview sandbox was not available",
        };
      } else {
        try {
          const report = await runJourney(projectId, steps);
          const expected = report.totalSteps ?? steps.length;
          const failedStep = report.steps.find((step) => !step.ok);
          const passed =
            report.ran === true &&
            report.completed !== false &&
            report.steps.length === expected &&
            report.steps.every((step) => step.ok) &&
            report.consoleErrors.length === 0;
          journeyVerification = {
            required: true,
            ran: report.ran,
            passed,
            stepsRun: report.steps.length,
            stepsExpected: expected,
            ...(!passed
              ? {
                  reason: report.reason ||
                    (failedStep
                      ? `step ${failedStep.step} failed: ${failedStep.detail || failedStep.did}`
                      : report.consoleErrors.length > 0
                        ? `the journey produced ${report.consoleErrors.length} browser console error(s)`
                        : report.steps.length === 0
                          ? `the app was never exercised: not one of the ${expected} journey ` +
                            `step(s) executed, and the runner gave no cause`
                          : `only ${report.steps.length} of ${expected} journey step(s) completed`),
                }
              : {}),
          };
        } catch (err) {
          journeyVerification = {
            required: true,
            ran: false,
            passed: false,
            stepsRun: 0,
            stepsExpected: steps.length,
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      }
      server?.thinking(sessionId, {
        sessionId,
        text: journeyVerification.passed
          ? `The final browser journey passed (${journeyVerification.stepsRun} steps).`
          : `The final browser journey is not verified: ${journeyVerification.reason || "it did not pass"}.`,
      });
      console.log(
        `[build] journey session=${sessionId} required=true ran=${journeyVerification.ran} ` +
        `passed=${journeyVerification.passed} steps=${journeyVerification.stepsRun}/${journeyVerification.stepsExpected}`,
      );
    }

    // ── Dead code in what is actually being delivered ───────────────────────
    // Measured here rather than only when the model called find_dead_code, and
    // for the same reason build_outcome exists at all: a number nobody records
    // cannot answer a question later. It costs nothing — no model call, no
    // sandbox — and it runs over the final set, after every repair loop, so it
    // describes what the user gets. Advisory only: the analysis is textual, so
    // it reports and never blocks a build.
    // Re-measured over the final set rather than reusing the loop's last count,
    // for the reason this file keeps relearning: the repair loops between there
    // and here mutate `allFiles`, so a number carried forward describes code the
    // build no longer has. `repaired` is the one figure that has to be carried,
    // since it is a difference across the loop and cannot be recovered from the
    // end state.
    const wiringFindings = findWiringGaps(allFiles);
    const wiringTally = tallyWiringGaps(wiringFindings);

    // The same question wiring asks, one layer down: the app RENDERS, its
    // controls respond — and is there a database behind any of it?
    //
    // Measured 2026-10-17: the shared preview project holds no app tables at
    // all, because `schema.sql` is only ever applied to a Supabase the user
    // connected themselves. Without one, every read fails and the generated
    // error handling turns the failure into an empty list, so a hollow app
    // passes every gate looking finished. This is the only check that can tell
    // those apart, and like wiring it reports and never blocks.
    const dataLayerFindings = findDataLayerGaps(allFiles, {
      configured:
        ownSupabaseConnected ||
        Boolean(config.PREVIEW_SUPABASE_URL && config.PREVIEW_SUPABASE_ANON_KEY) ||
        Boolean(config.PREVIEW_MONGODB_URI),
      schemaApplied: schemaApply?.ok === true,
      ...(schemaApply?.ran === true && schemaApply.ok === false && schemaApply.error
        ? { schemaError: schemaApply.error }
        : {}),
    });
    for (const line of formatDataLayerForUser(dataLayerFindings)) {
      server?.thinking(sessionId, { text: line, sessionId });
    }
    if (dataLayerFindings.length > 0) {
      console.log(
        `[build] data layer session=${sessionId} findings=${dataLayerFindings.length} ` +
        `kinds=[${[...new Set(dataLayerFindings.map((f) => f.kind))].join(",")}] ` +
        `ownSupabase=${ownSupabaseConnected}`,
      );
    }

    // Said in the chat, in the USER's language.
    //
    // The repair loop declines two of the seven kinds on purpose — an endpoint
    // nothing calls and a "coming soon" label both need a product decision, so
    // they are left for the user's next prompt. Left unsaid, that decision is
    // indistinguishable from the check not working: the finding went into
    // build_outcome and the one person who could act on it never heard about
    // it. Chat lines only, no new event — the same choice the audit lines
    // landed on, for the same reason. The thinking stream is where the user is
    // already looking and it needs no frontend change.
    for (const line of formatWiringForUser(wiringFindings, wiringRepaired)) {
      server?.thinking(sessionId, { text: line, sessionId });
    }

    if (wiringTally.total > 0 || wiringRepaired > 0) {
      console.log(
        `[build] wiring final session=${sessionId} total=${wiringTally.total} ` +
        `repaired=${wiringRepaired} deadHandlers=${wiringTally.deadHandlers} ` +
        `bareButtons=${wiringTally.bareButtons} deadLinks=${wiringTally.deadLinks} ` +
        `missingEndpoints=${wiringTally.missingEndpoints}`,
      );
    }

    // ── Tests that pass while proving nothing ─────────────────────────────────
    // Free, deterministic, over the delivered files, for the same reason the
    // wiring scan above runs here: no model call, no sandbox, and it describes
    // what the user actually gets rather than some mid-build state.
    //
    // This is the check that guards the most misleading field in the record.
    // `checkTests: "pass"` on its own cannot tell a real green run from four
    // tests with no assertion in them, and a build handed that verdict has
    // proof of correctness it never earned. Advisory only — it reports and
    // never blocks, because a thin test is a reason to look, not a broken app.
    const hollowFindings = findHollowTests(allFiles);
    const hollowTally = tallyHollowTests(hollowFindings);

    // In the user's language, chat lines only — the same choice the wiring and
    // audit lines landed on, and for the same reason: the thinking stream is
    // where the user is already looking and it needs no frontend change. The
    // formatter emits counts and fixed prose only; no path or source text from
    // a finding crosses into the chat.
    for (const line of formatHollowTestsForUser(hollowFindings)) {
      server?.thinking(sessionId, { text: line, sessionId });
    }

    if (hollowTally.total > 0) {
      console.log(
        `[build] hollow tests session=${sessionId} total=${hollowTally.total} ` +
        `noAssertions=${hollowTally.noAssertions} literalAssertions=${hollowTally.literalAssertions} ` +
        `importsNothing=${hollowTally.importsNothing} skipped=${hollowTally.skippedTests} ` +
        `empty=${hollowTally.emptyTests} checkTests=${result.gateResults.checkTests ?? "never"}`,
      );
    }

    // ── Is the shape of this codebase going wrong? (E5) ─────────────────────
    // Four structural signals over the delivered files: import cycles, a
    // component reaching into the server or the database, a file that has grown
    // past being readable, and function bodies that are character-for-character
    // identical.
    //
    // ADVISORY, and that is a decision rather than an omission. Every other
    // repair loop in this file fixes something a USER would hit — a button that
    // does nothing, an import that points at nothing. These four are about how
    // the code reads, and a repair dispatch that rewrites working code to
    // satisfy a style rule is churn: it costs money, invalidates every gate
    // above it, and risks breaking an app that worked. `duplicate-logic` and
    // `file-too-large` are the clearest cases — "extract this into src/lib" is
    // a judgement about a codebase nobody has to maintain yet.
    //
    // Every finding carries its own remediation in `detail`, so the model (on a
    // follow-up) and the record both get the fix and not just the complaint.
    const architectureFindings = findArchitectureGaps(allFiles);
    const architectureTally = {
      circularImports: architectureFindings.filter((f) => f.kind === "circular-import").length,
      layerViolations: architectureFindings.filter((f) => f.kind === "layer-violation").length,
      filesTooLarge: architectureFindings.filter((f) => f.kind === "file-too-large").length,
      duplicateLogic: architectureFindings.filter((f) => f.kind === "duplicate-logic").length,
      total: architectureFindings.length,
    };
    // Logged on every build, including the clean one: "the gate ran and found
    // nothing" and "the gate never ran" are different facts, and only the first
    // is evidence. Same reason `interactions.ran` exists.
    console.log(
      `[build] architecture session=${sessionId} total=${architectureTally.total} ` +
      `cycles=${architectureTally.circularImports} layer=${architectureTally.layerViolations} ` +
      `large=${architectureTally.filesTooLarge} duplicate=${architectureTally.duplicateLogic} ` +
      `files=${Object.keys(allFiles).length}`,
    );
    if (architectureFindings.length > 0) {
      // The remediation goes with the finding — this is the formatter that
      // carries `detail`, so nothing reaches the record or a later round as a
      // bare complaint.
      logger.info(
        {
          sessionId,
          projectId,
          kinds: [...new Set(architectureFindings.map((f) => f.kind as ArchitectureKind))],
          findings: formatArchitectureGaps(architectureFindings),
        },
        "[build] architecture findings — advisory, each carries its fix",
      );
    }

    // ── Framework and payment rules ───────────────────────────────────────────
    // The bugs that are only bugs BECAUSE of the framework, and the four that
    // cost money. Free, deterministic, no sandbox and no model call.
    //
    // ADVISORY here, deliberately, and the reason is the same one the
    // architecture block gives: a repair dispatch costs money, invalidates
    // every gate above it, and can break an app that worked. Nothing in these
    // two packs has been measured driving a repair loop yet, and the right time
    // to wire one is after that measurement rather than before it. What they do
    // reach today is where it matters most: `prePass` hands each file its own
    // findings inside that file's review prompt, and `find_wiring_gaps` returns
    // them to the model during the build, which is a round the model is already
    // spending.
    //
    // Logged on every build including the clean one, for the reason the
    // architecture block states: a gate that found nothing and a gate that
    // never ran are different facts.
    const frameworkGaps = findFrameworkGaps(allFiles);
    const paymentGaps = findPaymentGaps(allFiles);
    const frameworkFindings = [...frameworkGaps, ...paymentGaps];
    const frameworkTally = {
      byKind: { ...tallyFrameworkGaps(frameworkGaps), ...tallyPaymentGaps(paymentGaps) },
      exact: frameworkFindings.filter((f) => f.confidence === "exact").length,
      likely: frameworkFindings.filter((f) => f.confidence === "likely").length,
      total: frameworkFindings.length,
    };
    console.log(
      `[build] framework-rules session=${sessionId} total=${frameworkTally.total} ` +
      `exact=${frameworkTally.exact} likely=${frameworkTally.likely} ` +
      `kinds=${Object.keys(frameworkTally.byKind).join(",") || "none"} ` +
      `files=${Object.keys(allFiles).length}`,
    );
    if (frameworkFindings.length > 0) {
      logger.warn(
        {
          sessionId,
          projectId,
          kinds: [...new Set(frameworkFindings.map((f) => f.kind))],
          framework: formatFrameworkGaps(frameworkGaps),
          payments: formatPaymentGaps(paymentGaps),
        },
        "[build] framework/payment rule findings — advisory, each carries its fix",
      );
    }

    const deadFindings = findDeadCode(allFiles);
    const deadTally = tallyDeadCode(deadFindings);
    if (deadFindings.length > 0) {
      console.log(
        `[build] dead code session=${sessionId} unusedImports=${deadTally.unusedImports} ` +
        `unreferencedExports=${deadTally.unreferencedExports} neverRendered=${deadTally.neverRendered} ` +
        `modelAsked=${result.deadCode.called}`,
      );
    }

    // Close out the evidence record: file count from what was actually written
    // to disk (the fence-parsing path writes files the dispatch never reported),
    // and cost across every dispatch this build made, not just the first.
    // Taken here, not before the audit: the acceptance-extraction and audit
    // dispatches add themselves to cumulativeCostUsd above, and computing this
    // first meant the column billing.ts sums for usage reporting excluded both
    // while buildOutcome.costUsd included them — one build with two figures
    // that disagreed by roughly the audit's own $0.06. The user is charged for
    // those dispatches either way; deductUsage runs per-dispatch in
    // dispatcher.ts. This only makes the record match what was spent.
    const usageUsd = cumulativeCostUsd * config.USAGE_MARGIN_MULTIPLIER;

    // ── What a fullstack request ACTUALLY got ───────────────────────────────
    // Measured 2026-10-18 on a real build: the closing message called a
    // "complete E-commerce Store" finished while the same build also said
    // "Login/Signup (mock authentication)" and "TanStack Query ready". Both
    // sentences came from the model. One of them was true.
    //
    // So the final status is assembled from evidence that already exists —
    // the build's own classification, the files it wrote, whether a database
    // was connected, what the data-layer scan found, and the fake-persistence
    // detector — rather than from another keyword heuristic over the model's
    // prose. Each part is proven or it is not, and the message below says which.
    // MEASURED 2026-10-19, the launch-proof build. The prompt asked for people
    // to "sign in" and for claims that "persist in the database so they survive
    // a reload". The classifier called it a frontend build, zero backend files
    // were written, the app kept everything in localStorage with four hardcoded
    // users — and the closing message read "now complete and fully functional".
    //
    // This block did not fire, because it only triggered on the build having a
    // backend. That is the wrong test: the case that most needs an honest
    // sentence is exactly the one where the request implied a server and the
    // build did not produce one. So the trigger is what was ASKED as well as
    // what was built, using the auth signal that already exists rather than a
    // new keyword list.
    //
    // (A follow-up edit is also never classified "fullstack" — that flag is
    // new-builds-only by design — so an edit to an app that HAS a backend has
    // always needed the second clause.)
    const authWanted = hasExistingCode ? needsAuth(prompt) : classification?.needsAuth === true;
    const fullstackRequested = isFullstackBuild || backendFileCount > 0 || authWanted;
    const fakeFiles = fullstackRequested ? fakePersistence(allFiles).map((f) => f.path) : [];
    const declared = fullstackRequested ? declaredTables(allFiles) : new Set<string>();
    const queried = fullstackRequested ? queriedTables(allFiles) : new Set<string>();
    // A real auth call, not a mocked one: the shapes the prompt actually tells
    // the model to use, and never counted from a file the fake detector flagged.
    const authReal = Object.entries(allFiles).some(
      ([path, code]) =>
        !fakeFiles.includes(path) &&
        /supabase\.auth\.|signInWithPassword|signInWithOAuth|auth\.getUser\(|getSession\(/.test(code),
    );
    // An observation of the DELIVERED CODE, not of the prompt: this app's data
    // lives in one browser. Said plainly because a person reading "complete and
    // fully functional" has no way to know their data is not on a server, will
    // not be on their phone, and is gone if they clear their browser.
    const writesBrowserStorage = Object.entries(allFiles).some(
      ([path, code]) => /\.(tsx?|jsx?)$/.test(path) && /\b(localStorage|sessionStorage)\s*\.\s*setItem\b/.test(code),
    );
    const fullstackEvidence = fullstackRequested
      ? {
          requested: isFullstackBuild,
          browserOnlyPersistence: writesBrowserStorage && backendFileCount === 0 && !ownSupabaseConnected,
          backendFiles: backendFileCount,
          // `ownSupabaseConnected` is decided at the TOP of the build, and the
          // database card can be answered while the build is still running —
          // which is exactly what happened on 2026-10-23 (session c777a195):
          // the schema applied to a real project and created a real `tasks`
          // table, while this block still said false, so the closing message
          // was ready to tell the user "Database: not connected, so nothing is
          // saved on a server" about a database it had just written to.
          //
          // A schema that applied is proof a database was connected, whatever
          // the flag captured minutes earlier.
          databaseConnected: ownSupabaseConnected || schemaApply?.ok === true,
          tablesDeclared: declared.size,
          tablesQueried: queried instanceof Set ? queried.size : new Set(queried.map((q) => q.table)).size,
          fakePersistenceFiles: fakeFiles.length,
          authRequested: authWanted,
          authReal: authWanted ? authReal : false,
          ...(schemaApply ? { schemaApply } : {}),
        }
      : null;
    if (fullstackEvidence) {
      console.log(
        `[build] fullstack evidence session=${sessionId} backendFiles=${fullstackEvidence.backendFiles} ` +
        `db=${fullstackEvidence.databaseConnected} declared=${fullstackEvidence.tablesDeclared} ` +
        `queried=${fullstackEvidence.tablesQueried} fake=${fullstackEvidence.fakePersistenceFiles} ` +
        `authWanted=${fullstackEvidence.authRequested} authReal=${fullstackEvidence.authReal} ` +
        `browserOnly=${fullstackEvidence.browserOnlyPersistence}`,
      );
    }

    // Shaped once here so the record's own narrowing is unambiguous.
    const snap: StorageSnapshot | null = previewEvidence.storage;
    const snapSource = previewEvidence.storageSource;
    const storageEvidence =
      snap && snapSource
        ? {
            ran: snap.ran,
            source: snapSource,
            localKeys: snap.local.length,
            sessionKeys: snap.session.length,
            indexedDbs: snap.indexedDb.length,
          }
        : null;

    // ── The outcome, folded from the event stream (C3) ──────────────────────
    // The CORE of this record is now derived rather than remembered. Rounds,
    // tool calls, gate verdicts and — the reason this exists — how many writes
    // landed after each verdict come from folding the ordered events, so
    // staleness is computed from what happened instead of being tracked by a
    // mutable object with one slot per gate.
    //
    // THE SECOND HALF IS NOT EVENT-DERIVED AND IS NOT PRESENTED AS IF IT WERE.
    // deadCode, wiring, hollowTests, architecture, interactions, storage,
    // review and the completion audit are single observations of the FINAL
    // state, measured once, just now, over the files that are shipping. Turning
    // each into an "evidence event" would have made the projection look purer
    // while adding a layer that invents an ordering nothing actually has.
    // They are attached, separately and deliberately, below the fold.
    //
    // `review` and the plan flags still come from outcomeDraft: the review
    // dispatches run inside the tool loop and the plan ran before it, and
    // neither is reconstructible from the events emitted today.
    recorder.record({
      type: "build/end",
      turnsExhausted: result.turnsExhausted,
      filesWritten: writtenPaths.length,
      costUsd: cumulativeCostUsd,
      durationMs: Date.now() - buildStartedMs,
      ...(result.churn === undefined ? {} : { churn: result.churn }),
    });
    await recorder.flush();

    const projected = projectOutcome(recorder.events());
    const dispatchFacts = dispatchSummary(sessionId);
    const outcome: BuildOutcome = {
      // Fields the events cannot carry, kept from the draft.
      ...outcomeDraft,
      // Everything the fold owns, over the top of it.
      ...projected,
      // Final-state observations. Not event-derived; see above.
      deadCode: deadTally,
      wiring: { ...wiringTally, repaired: wiringRepaired, costUsd: wiringCostUsd },
      hollowTests: previewEvidence.hollow ?? hollowTally,
      architecture: architectureTally,
      frameworkRules: frameworkTally,
      verification: result.verification,
      selfTools: result.selfTools,
      promptCache: result.promptCache,
      ...(previewEvidence.interactions ? { interactions: previewEvidence.interactions } : {}),
      ...(storageEvidence ? { storage: storageEvidence } : {}),
      ...(completionAudit
        ? { completionAudit, unverifiedCount: completionAudit.unverified }
        : auditUnavailableRecord
          ? { auditUnavailable: auditUnavailableRecord }
          : {}),
      ...(journeyVerification ? { journey: journeyVerification } : {}),
      ...(fullstackEvidence ? { fullstack: fullstackEvidence } : {}),
      ...(classification
        ? { classification: { buildType: classification.buildType, source: classification.source, reason: classification.reason } }
        : {}),
      ...(result.pseudoToolCalls.length > 0 ? { pseudoToolCalls: result.pseudoToolCalls } : {}),
      ...(stillStale.length > 0 ? { unverifiedGates: stillStale } : {}),
      ...(recorder.lostCount() > 0 ? { eventsLost: recorder.lostCount() } : {}),
      ...(auditRepair ? { auditRepair } : {}),
      // What this build actually dispatched on. Read HERE, at the latest
      // possible moment, rather than beside the loop's own fields in
      // `outcomeDraft`: the completion audit, the repair loops and the review
      // all dispatch after the loop ends, and a transport tally that stops at
      // the loop would describe part of the build while reading like all of it.
      //
      // Absent means NOT RECORDED — no dispatch reached the gateway with this
      // session id, or the record's session cap evicted it. It never means
      // "no transport".
      ...(dispatchFacts ? { dispatch: dispatchFacts } : {}),
    };

    // The REASON must follow the FOLD's verdict, not the draft's.
    //
    // `checkPage` above comes from `...projected` — the event fold owns every
    // gate verdict — while `pageFailure` arrives on `...outcomeDraft`. Nothing
    // made the two agree, so a row could carry `checkPage: "pass"` beside a
    // stale reason from a round the model has since fixed, or the fold could
    // raise a failure the draft had no reason for. A verdict and its
    // explanation disagreeing is worse than no explanation, because the next
    // reader trusts it.
    if (outcome.checkPage !== "fail" && outcome.pageFailure !== undefined) {
      delete outcome.pageFailure;
    }
    // Same reconciliation for the test gate, same reason. `checkTests` has a
    // fourth state the page gate does not — `"none"` — and it is the one that
    // makes this guard matter most: a build whose model deleted its last test
    // file after a failing run would otherwise carry "no tests" beside a list
    // of failing ones.
    if (outcome.checkTests !== "fail" && outcome.testFailure !== undefined) {
      delete outcome.testFailure;
    }
    // `layoutFindings` is deliberately NOT reconciled the same way. It is not
    // an explanation of the verdict, so it does not contradict one: a page
    // that renders perfectly can still be 73px too wide at 390px, and that
    // note is exactly the thing worth keeping on a PASSING build. Adding it
    // to the condition above would silently throw away every finding on every
    // build that passed — which is all of the ones worth reading.
    // `emptyStateFindings` is exempt for the same reason, and more strongly:
    // since 2026-12-11 it cannot cause a failure at all, so a build that
    // carries one is nearly always a build that PASSED.

    // ── What used to work, and does not now ─────────────────────────────────
    // The card is built HERE rather than at the emit below, for one reason:
    // its rows are the baseline the NEXT build compares against, so they have
    // to be in the same write that records this build. Building it twice —
    // once to store, once to show — would let the stored baseline and the card
    // the user reads drift apart silently.
    // THIS build's capture or nothing. Reading the project's stored
    // `previewImage` column here would be the obvious implementation and a
    // lie: on a build whose own capture failed it would show the previous
    // build's app as evidence for this one.
    const evidence: BuildEvidence = {};
    try {
      const shot = await readyWithin(screenshotCapture, EVIDENCE_WAIT_MS);
      if (shot) {
        const url = await signPreviewScreenshot(shot.path, EVIDENCE_URL_TTL_SECONDS);
        if (url) evidence.screenshot = screenshotEvidence(url, "desktop", shot.capturedAtMs);
      }
    } catch (err) {
      logger.warn({ sessionId, projectId, err }, "Could not attach the build's screenshot to its receipt");
    }

    const checksCard = buildChecksCard({
      checkPage: outcome.checkPage,
      // Name the routes and what went wrong on each, instead of the generic
      // three-way sentence the row used to show whatever the real cause was.
      pageFailure: outcome.pageFailure ?? null,
      // Advisory `warn` row. Null keeps the row off entirely rather than
      // printing a clean bill of health for a sweep that may not have run.
      layoutFindings: outcome.layoutFindings ?? null,
      // The other advisory row. Null for the same reason: a sweep that did not
      // run must not read as "nothing to report".
      emptyStateFindings: outcome.emptyStateFindings ?? null,
      checkTypes: outcome.checkTypes,
      checkTests: outcome.checkTests,
      // Name the failing tests and their messages, instead of the three words
      // "some tests fail" that were the whole row until 2026-12-14.
      testFailure: outcome.testFailure ?? null,
      turnsExhausted: outcome.turnsExhausted,
      budgetExhausted: outcome.budgetExhausted === true,
      wiring: wiringTally,
      wiringRepaired,
      ...(journeyVerification ? { journey: journeyVerification } : {}),
      schemaApply,
      // Only on a build that HAS a backend. A frontend-only app has no API
      // to verify, and four "not checked" rows about one would read as four
      // things that went wrong.
      ...(backendFileCount > 0 && outcome.verification
        ? { verification: outcome.verification }
        : {}),
      frameworkRules: frameworkTally,
      ...(outcome.selfTools ? { selfTools: outcome.selfTools } : {}),
      audit: completionAudit
        ? { criteria: completionAudit.criteria, verdicts: completionAudit.verdicts }
        : null,
      auditUnavailable: outcome.auditUnavailable ?? null,
      auditRepaired: auditRepair?.fixed ?? 0,
    });

    // The baseline is the most recent build of this project that got far
    // enough to produce rows — not necessarily the previous one. A build that
    // crashed before the card has none, and letting it erase the baseline
    // would mean one failed build hides every regression in the build after
    // it. Six rows back is enough for that and still one indexed query.
    let priorRows: readonly RowSnapshot[] | undefined;
    try {
      const recent = await db
        .select({ id: buildSessions.id, buildOutcome: buildSessions.buildOutcome })
        .from(buildSessions)
        .where(eq(buildSessions.projectId, projectId))
        .orderBy(desc(buildSessions.createdAt))
        .limit(6);
      priorRows = recent.find(
        (row) => row.id !== sessionId && (row.buildOutcome?.checkRows?.length ?? 0) > 0,
      )?.buildOutcome?.checkRows;
    } catch (err) {
      // A comparison nobody can make is reported as no comparison. It must
      // never fail the build, and it must never silently become "no
      // regressions found" — findRegressions with no baseline says
      // hadBaseline: false, and the summary then says nothing at all.
      logger.warn({ projectId, sessionId, err }, "Could not read a previous build's checks to compare against");
    }
    const regressionReport = findRegressions(priorRows, checksCard.rows);

    // The projection refuses to invent what it was not told, so a stream that
    // lost its rows would throw rather than report zeroes as measurements —
    // which is why the terminal event is flushed before this point and why a
    // short stream is recorded as `eventsLost` rather than smoothed over.
    console.log(
      `[build] outcome session=${sessionId} source=projection events=${recorder.events().length} ` +
      `rounds=${outcome.rounds} tools=${Object.keys(outcome.toolCalls).length} ` +
      `page=${outcome.checkPage}/${outcome.staleCheckPage ?? 0} ` +
      `types=${outcome.checkTypes}/${outcome.staleCheckTypes ?? 0} ` +
      `tests=${outcome.checkTests}/${outcome.staleCheckTests ?? 0} lost=${recorder.lostCount()}`,
    );

    // A build whose page does not render, or whose code does not compile, is
    // not a success — and saying so in the row is the difference between a
    // history the owner can trust and one that agrees with whatever the model
    // claimed. Measured 2026-10-23 (session df827368): checkPage=fail,
    // checkTypes=fail, both fresh, row written status="success".
    //
    // "completed" rather than "failed": the build DID produce an app, and the
    // frontend already maps completed and success to the same "complete" state
    // (extractBuildStatus), so the person still gets their preview. What
    // changes is that the record stops claiming the work is good.
    const gatesFailed = outcome.checkPage === "fail" || outcome.checkTypes === "fail";
    // A test suite that actually ran and failed is a real verification failure,
    // not an optional/unavailable check. Preserve the preview, but do not label
    // the build as successful.
    const testsFailed = outcome.checkTests === "fail";
    // Never call a build successful when a mandatory verification gate did
    // not run or could not run. A preview is still delivered as "completed",
    // but the record must not claim the app was verified.
    // `not-applicable` is deliberately NOT here, and that is the one behaviour
    // this whole state exists to produce. "The page gate does not apply to
    // this task" is not the same claim as "the page was never checked": the
    // second is a gap in the evidence, the first is that there was nothing to
    // have evidence about. Treating them alike meant an analysis task could
    // never be reported successful — not because anything was wrong with it,
    // but because a gate it had no page for read `never`.
    //
    // The protection against this becoming a loophole is upstream, not here:
    // `not-applicable` can only be recorded while the build has written no
    // page, route or component (`pageGateApplies`), it cannot be chosen after
    // a verdict exists, and a write that creates a page turns the gate back
    // on. By the time this line runs the decision is already evidence.
    const pageUnverified = outcome.checkPage === "never" || outcome.checkPage === "unavailable";
    const typesUnverified = outcome.checkTypes === "never" || outcome.checkTypes === "unavailable";
    const auditUnresolvedCount = completionAudit
      ? completionAudit.contradicted + completionAudit.unverified + (completionAudit.criteriaDropped ?? 0)
      : 0;
    // A build with no audit is incomplete UNLESS the extractor stated the
    // prompt asks for nothing checkable. That one case is a "not applicable",
    // the same distinction `check_page: "not-applicable"` draws — and unlike
    // the other seven it is a positive statement rather than an absence.
    //
    // It is deliberately NOT given the page gate's licence to make a build
    // `success` on its own: `wroteRenderableSurface` cross-checks that gate
    // mechanically against the files on disk, and there is no mechanical
    // equivalent for "the user asked for nothing checkable" — the only witness
    // is the extractor, which is the thing being relied on. So `none-stated`
    // stops counting as a GAP while still leaving the build's success to the
    // other gates. Raising it further needs a non-model cross-check first.
    const auditNoneStated =
      completionAudit === null && auditUnavailableRecord?.reason === "none-stated";
    const auditUnavailable = shouldAudit() && completionAudit === null && !auditNoneStated;
    const auditIncomplete = auditUnavailable || auditUnresolvedCount > 0;
    // These five findings mean a visible control cannot complete its labelled
    // action. Orphan endpoints and placeholder copy remain advisory because
    // each requires a product decision rather than one deterministic repair.
    const hollowControls =
      wiringTally.deadHandlers + wiringTally.bareButtons + wiringTally.formsNoSubmit +
      wiringTally.deadLinks + wiringTally.missingEndpoints;
    const dataLayerIncomplete = dataLayerFindings.length > 0;
    const journeyIncomplete = coreJourneyRequired && journeyVerification?.passed !== true;
    const buildIncomplete =
      gatesFailed || testsFailed || pageUnverified || typesUnverified ||
      result.turnsExhausted || result.budgetExhausted ||
      auditIncomplete || hollowControls > 0 ||
      dataLayerIncomplete || stillStale.length > 0 || postBuildOverran || journeyIncomplete;
    if (buildIncomplete) {
      console.log(
        `[build] honest-status session=${sessionId} status=completed ` +
        `page=${outcome.checkPage} ${pageFailureLine(outcome.pageFailure ?? null)} ` +
        `types=${outcome.checkTypes} testsFailed=${testsFailed} ` +
        `${testFailureLine(outcome.testFailure ?? null)} ` +
        `auditUnresolved=${auditUnresolvedCount} ` +
        `auditUnavailable=${auditUnavailable}${auditUnavailableRecord ? `(${auditUnavailableRecord.reason})` : ""} ` +
        `hollowControls=${hollowControls} ` +
        `dataLayerFindings=${dataLayerFindings.length} stale=${stillStale.length} ` +
        `postBuildOverran=${postBuildOverran} turnsExhausted=${result.turnsExhausted} budgetExhausted=${result.budgetExhausted} ` +
        // Which transport, which model, which effort. On build 9275a67b this
        // had to be inferred from two warnings that did NOT appear in the logs.
        `${dispatchSummaryLine(dispatchFacts)}`,
      );
    }

    // The tallies are on the row now, so the process does not need to keep
    // them. Best-effort by design: the record's own session cap is what covers
    // a build that throws past this line.
    clearDispatchRecord(sessionId);

    // Save memory from the final file set after preview/audit repairs.
    try {
      const newMemory = generateProjectMemory({ files: allFiles, prompt, existingMemory: projectMemory });
      const newManifest = generateFileManifest(allFiles);
      await db.update(projects).set({ projectMemory: newMemory, projectManifest: newManifest })
        .where(eq(projects.id, projectId));
      logger.info({ projectId, sessionId }, "Saved verified project memory and manifest");
    } catch (err) {
      logger.error({ projectId, sessionId, err }, "Could not save final project memory");
    }

    await db
      .update(buildSessions)
      .set({
        status: buildIncomplete ? "completed" : "success",
        phase: 2,
        outputDir,
        creditsUsed,
        usageUsd,
        buildOutcome: { ...outcome, checkRows: snapshotRows(checksCard.rows) },
        completedAt: new Date(),
      })
      .where(eq(buildSessions.id, sessionId));

    await db
      .update(projects)
      .set({ status: "live" })
      .where(eq(projects.id, projectId));
    outcomeRecorded = true;

    // ── Emit complete — the last word, and only now ─────────────────────────
    // Everything above has finished: generation, the deterministic audits, every
    // repair loop, the freshness re-runs over what those loops changed, the
    // final observations and the completion audit. This is the first point at
    // which "it is done" is true.
    //
    // The model's own summary is kept — it describes the app better than
    // anything generated from a file list — but it is no longer the only thing
    // said. What follows it is assembled from evidence, because the model's
    // prose is where "complete E-commerce Store" and "mock authentication"
    // appeared in the same build.
    const closingLines: string[] = [];

    // ── What the checks found, said FIRST and in plain words ────────────────
    // MEASURED 2026-10-23 on a real build (session df827368, "Build me a habit
    // tracker"): checkPage=fail, checkTypes=fail, BOTH FRESH (stale=0, so they
    // were re-run at the end and still failed) — and the user was told "Your
    // HabitFlow habit tracker is complete!". Nothing anywhere in this closing
    // block mentioned either failure, and the row was written status=success.
    //
    // The model's own summary is the last thing the person reads and it is
    // written by the thing being graded, so it cannot be the only account of
    // whether the app works. The gates have to speak for themselves, before
    // anything else, in words that describe what the person will SEE rather
    // than the name of the check that failed.
    //
    // "fail" only — "never" and "unavailable" are not failures, and claiming
    // they are would make every build that could not run a gate look broken.
    const pageFailed = outcome.checkPage === "fail";
    const typesFailed = outcome.checkTypes === "fail";
    if (
      pageFailed || typesFailed || pageUnverified || typesUnverified ||
      result.turnsExhausted || result.budgetExhausted ||
      auditIncomplete || hollowControls > 0 ||
      dataLayerIncomplete || stillStale.length > 0 || postBuildOverran || journeyIncomplete
    ) {
      closingLines.push("Before anything else — this build is NOT finished:");
      if (pageFailed) {
        closingLines.push(
          "• The preview did not pass its page-quality check. It may be blank, still showing " +
            "an initial empty state instead of populated content, or reporting a browser error.",
        );
      }
      if (typesFailed) {
        closingLines.push(
          "• The code does not compile — there are type errors. Even if the preview shows " +
            "something, this will not build for production in its current state.",
        );
      }
      if (pageUnverified) {
        closingLines.push(
          "• The full page-content check did not complete, so I cannot confirm that every declared screen or the first-run experience is correct.",
        );
      }
      if (typesUnverified) {
        closingLines.push(
          "• The TypeScript check did not complete, so production compile status is unverified.",
        );
      }
      if (result.turnsExhausted) {
        closingLines.push(
          "• The agent reached its work-turn limit while it still had work to do. This is a partial build, not a finished application; continue the build before treating it as ready.",
        );
      }
      if (result.budgetExhausted) {
        closingLines.push(
          "• The build budget was reached while the agent still had work to do. The app may be partially built; continue with a follow-up build before treating it as ready.",
        );
      }
      if (auditUnavailable) {
        closingLines.push(
          "• I could not extract and independently audit the user's requirements, so product completeness is unverified.",
        );
      } else if (auditUnresolvedCount > 0 && completionAudit) {
        const unresolvedCriteria = completionAudit.criteria
          .filter((criterion) => completionAudit!.verdicts.some(
            (verdict) => verdict.id === criterion.id && verdict.status !== "proven",
          ))
          .slice(0, 6)
          .map((criterion) => criterion.text);
        closingLines.push(
          `• Product completeness is not proven: ${completionAudit.contradicted} requirement(s) look missing, ${completionAudit.unverified} could not be confirmed, and ${completionAudit.criteriaDropped ?? 0} were not audited.`,
        );
        for (const criterion of unresolvedCriteria) closingLines.push(`  – ${criterion}`);
      }
      if (hollowControls > 0) {
        closingLines.push(
          `• ${hollowControls} visible button, form or link issue(s) remain unresolved; some user actions may not work.`,
        );
      }
      if (dataLayerIncomplete) {
        closingLines.push(
          `• The data layer still has ${dataLayerFindings.length} unresolved issue(s). Do not rely on saves or records until those are fixed.`,
        );
      }
      if (journeyIncomplete && journeyVerification) {
        closingLines.push(
          `• The main user workflow was not proven end to end: ${journeyVerification.reason || "the final browser journey did not pass"}.`,
        );
      }
      closingLines.push("Continue the build to finish the remaining work before publishing.");
    }

    if (fullstackEvidence) {
      const fs = fullstackEvidence;
      const real =
        fs.backendFiles > 0 &&
        fs.databaseConnected &&
        fs.tablesQueried > 0 &&
        fs.fakePersistenceFiles === 0 &&
        // A connected database with no tables in it is not a working one.
        fs.schemaApply?.ok !== false;
      closingLines.push(
        real
          ? "This has a real backend: server code, a connected database, and queries against it."
          : "What is real, and what is not, in this build:",
      );
      if (!real) {
        closingLines.push(
          fs.backendFiles > 0
            ? `• Backend code: written (${fs.backendFiles} file(s)).`
            : "• Backend: none was written — this is a frontend-only app.",
        );
        if (fs.browserOnlyPersistence) {
          closingLines.push(
            "• Your data is saved in this browser only. It will not be there on another device " +
              "or for another person, and clearing the browser clears it.",
          );
        }
        closingLines.push(
          fs.databaseConnected
            ? "• Database: your own Supabase is connected."
            : "• Database: not connected, so nothing is saved on a server. Connect one and I will wire it up.",
        );
        // The tables are the difference between a connected database and a
        // working one. A failure here used to reach a log line and nothing
        // else, while the closing message said the build was complete.
        if (fs.schemaApply?.ran === false && fs.schemaApply.error === "no Supabase connected") {
          closingLines.push(
            "• Tables: I wrote the schema but there was no database to create it in, so every save will fail until you connect one.",
          );
        } else if (fs.schemaApply?.ran && !fs.schemaApply.ok) {
          closingLines.push(
            "• Tables: I could NOT create them in your Supabase, so saving will not work yet. " +
              `The reason it gave: ${String(fs.schemaApply.error ?? "unknown").slice(0, 200)}`,
          );
        } else if (fs.schemaApply?.ok) {
          closingLines.push("• Tables: created in your Supabase, so the app has somewhere real to save.");
        }
        if (fs.tablesDeclared > 0 || fs.tablesQueried > 0) {
          closingLines.push(
            `• Tables: ${fs.tablesDeclared} declared, ${fs.tablesQueried} actually queried by the app.`,
          );
        }
        if (fs.fakePersistenceFiles > 0) {
          closingLines.push(
            `• ${fs.fakePersistenceFiles} file(s) fall back to demo data when the backend is missing — those screens are not reading real data.`,
          );
        }
        if (fs.authRequested) {
          closingLines.push(
            fs.authReal
              ? "• Sign-in: real — it calls the auth service."
              : "• Sign-in: not real yet. The screens are there; nothing checks a password.",
          );
        }
      }
    }
    // A table the app queried and never created is the difference between an
    // app that saves and one that looks like it saves, so the user is told it
    // was fixed rather than left to infer it from an app that now works.
    const emailConfirmationGuidance = formatPreviewEmailConfirmationGuidance(
      allFiles,
      fullstackEvidence?.databaseConnected === true,
    );
    if (emailConfirmationGuidance) closingLines.push(emailConfirmationGuidance);
    if (schemaTablesAdded > 0) {
      closingLines.push(
        schemaTablesAdded === 1
          ? "• The app was saving to a table that did not exist — I added it to the schema, with its access rules."
          : `• The app was saving to ${schemaTablesAdded} tables that did not exist — I added them to the schema, with their access rules.`,
      );
    }
    // What the build did about what the audit found. Said here as well as in
    // the live stream, because this block is what the user can scroll back to.
    if (auditRepair) closingLines.push(repairStatusLine(auditRepair));
    if (stillStale.length > 0) {
      closingLines.push(
        `• Not re-checked after the last fixes: ${stillStale.join(", ")}. The preview had already stopped, so I could not run those again — treat them as unverified.`,
      );
    }
    if (postBuildOverran) {
      closingLines.push(
        "• The preview checks ran out of time, so some of the usual verification is missing from this build.",
      );
    }

    // Before the summary is joined: a thing that used to work and does not now
    // outranks every other closing note, because it is the one line that says
    // THIS build is what changed.
    closingLines.unshift(...formatRegressionLines(regressionReport));

    const finalSummary = [buildSummary, ...closingLines].filter(Boolean).join("\n");

    // The build's verdict on its own work, in the user's words. Nothing here
    // is newly measured — see checks-card.ts. It is emitted BEFORE
    // build:complete on purpose: the client stops accepting chat events once
    // that arrives.
    server?.emitToRoom(
      sessionId,
      "build:checks",
      {
        sessionId,
        ...checksCard,
        // Omitted entirely when there is no shot, so the receipt renders
        // without a picture rather than with a broken one.
        ...(evidence.screenshot ? { evidence } : {}),
      },
    );

    server?.buildComplete(sessionId, {
      sessionId,
      files: frontendFiles,       // Sandpack-safe: no Node.js imports
      backendFiles: allFiles,
      backendFileCount,           // >0 signals fullstack build to the client
      previewUrl: null,
      totalFiles: Object.keys(allFiles).length,
      ...(finalSummary ? { summary: finalSummary } : {}),
    });

    server?.progress(sessionId, {
      sessionId,
      percent: 100,
      message: buildIncomplete ? "Partial build — verification or completion is still needed" : "Build complete",
      timestamp: new Date().toISOString(),
    });

    server?.phaseComplete(sessionId, {
      sessionId,
      phase: "BUILD",
      nextPhase: null,
      creditsUsed,
      timestamp: new Date().toISOString(),
    });

    logger.info({ sessionId, projectId, files: writtenPaths.length, creditsUsed }, "Fast build complete");

    // What the NEXT build should know, written last.
    //
    // Deliberately after everything the person sees. It records the delivered
    // state, so it has to run after every repair loop and both audit passes —
    // but it costs ~13 sequential queries (one load, then three per record in
    // createVersion), and until 2026-11-26 those sat ahead of the session-status
    // update and the completion events, so every build's "done" waited on a
    // write whose own failure is logged and ignored. Nothing below reads it,
    // and this build already read its own Brain at the top, so nothing written
    // here can contaminate the build that wrote it.
    try {
      await saveBrainSnapshot({
        projectId,
        sessionId,
        prompt,
        files: allFiles,
        audit: completionAudit,
        outcome,
        schemaApply,
      });
    } catch (err) {
      logger.warn({ projectId, sessionId, err }, "Could not save the Brain snapshot for this build");
    }
  } catch (err) {
    if (cancelledSessions.has(sessionId)) {
      cancelledSessions.delete(sessionId);
      return;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error({ sessionId, err: errorMsg }, "Fast build failed");

    // The stream gets its terminal event on this path too. Without one the
    // projection refuses to produce an outcome at all — deliberately, so a
    // half-recorded build can never be read as a measured one — and a failed
    // build is the case the evidence is most wanted for.
    recorder.record({
      type: "build/failed",
      reason: errorMsg,
      turnsExhausted: false,
      filesWritten: 0,
      costUsd: 0,
      durationMs: Date.now() - buildStartedMs,
    });
    await recorder.flush();

    await db
      .update(buildSessions)
      .set({
        status: "failed",
        error: errorMsg,
        // Null when the failure happened before the generation dispatch
        // returned — there is genuinely nothing to record in that case.
        ...(outcomeDraft
          ? { buildOutcome: { ...outcomeDraft, durationMs: Date.now() - buildStartedMs } }
          : {}),
        completedAt: new Date(),
      })
      .where(eq(buildSessions.id, sessionId));

    await db
      .update(projects)
      .set({ status: "failed" })
      .where(eq(projects.id, projectId));

    server?.buildFailed(sessionId, {
      sessionId,
      phase: "BUILD",
      reason: errorMsg,
      logs: "",
      timestamp: new Date().toISOString(),
    });
  } finally {
    runningSessions.delete(sessionId);
  }
}

// ── Router ────────────────────────────────────────────────────────────────────

export const buildRouter = new Hono();
buildRouter.use("/*", requireAuth);

// POST /api/build/clarify
buildRouter.post("/clarify", async (c) => {
  const bodyRaw = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });

  const parsed = clarifyBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    throw new AppError(
      400,
      parsed.error.issues.map(i => i.message).join("; "),
      "VALIDATION_ERROR",
    );
  }
  const { prompt } = parsed.data;

  if (!config.ANTHROPIC_API_KEY) {
    return c.json({ needsClarification: false, questions: [] });
  }

  try {
    const anthropic = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY });
    const response = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 1000,
      system: CLARIFY_SYSTEM,
      messages: [
        {
          role: "user",
          content: `Analyze this prompt and generate clarification questions if needed:\n\n${prompt}`,
        },
      ],
    });

    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map(b => b.text)
      .join("");

    try {
      const result = JSON.parse(text) as unknown;
      return c.json(result);
    } catch {
      return c.json({ needsClarification: false, questions: [] });
    }
  } catch (err) {
    logger.warn({ err }, "Clarify endpoint error — skipping clarification");
    return c.json({ needsClarification: false, questions: [] });
  }
});

// POST /api/build/fast
buildRouter.post("/fast", async (c) => {
  const t0 = Date.now();
  const authUser = c.get("authUser");

  // Pre-launch waitlist. The frontend already replaces the product with a
  // thank-you page, but that's a UI decision and this endpoint is the one that
  // spends real money on every call — Anthropic tokens and an E2B sandbox. A
  // gate that only exists in the client is not a gate. Admins stay exempt so
  // the product can still be tested while the waitlist is up.
  if (config.WAITLIST_MODE && !isAdmin(authUser.email)) {
    throw new AppError(
      403,
      "Lampcode is not open yet — you're on the waitlist and we'll email you when your access is ready.",
      "WAITLIST_ACTIVE",
    );
  }

  const bodyRaw = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });
  console.log(`[FAST t+${Date.now()-t0}ms] body parsed`);

  logger.info({
    route: "POST /api/build/fast",
    userId: authUser.id,
    bodyKeys: Object.keys(bodyRaw as object),
    projectId: (bodyRaw as Record<string, unknown>)["projectId"] ?? (bodyRaw as Record<string, unknown>)["project_id"],
    hasPrompt: !!(bodyRaw as Record<string, unknown>)["prompt"],
  }, "fast-build request received");

  const parsed = fastBuildBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
      .join("; ");
    logger.warn({ userId: authUser.id, validationError: msg, bodyKeys: Object.keys(bodyRaw as object) }, "fast-build validation failed");
    throw new AppError(400, msg, "VALIDATION_ERROR");
  }
  const { projectId, prompt, attachments } = parsed.data;

  // ── Verify project ownership ───────────────────────────────────────────────
  const projectRows = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, authUser.id)))
    .limit(1);
  const project = projectRows[0];
  console.log(`[FAST t+${Date.now()-t0}ms] project lookup done`);
  if (!project) throw new AppError(404, "Project not found", "NOT_FOUND");

  if (project.mode !== "fast") {
    throw new AppError(400, "Project is not in fast mode", "INVALID_MODE");
  }

  if (project.isArchived) {
    throw new AppError(400, "Project is archived", "PROJECT_ARCHIVED");
  }

  if (project.status === "building") {
    throw new AppError(409, "A build is already running for this project", "BUILD_IN_PROGRESS");
  }

  // ── Budget check (admins bypass entirely) ─────────────────────────────────
  // No flat pre-charge anymore — real usage is deducted per-dispatch as it's
  // actually incurred (see dispatcher.ts's deductUsage hook). This just
  // refuses to START a build with zero balance left.
  const adminBypass = isAdmin(authUser.email);
  if (adminBypass) {
    console.log("[CREDITS] Admin bypass for:", authUser.email);
  } else {
    await assertHasBudget(authUser.id);
  }
  console.log(`[FAST t+${Date.now()-t0}ms] budget ${adminBypass ? "bypassed" : "checked"}`);

  const sessionId = randomUUID();
  try {
    // ── Create build session ────────────────────────────────────────────────
    await db.insert(buildSessions).values({
      id: sessionId,
      projectId,
      userId: authUser.id,
      prompt,
      mode: "fast",
      status: "running",
      phase: 0,
      attachments: attachments ?? null,
    });
    console.log(`[FAST t+${Date.now()-t0}ms] session created id=${sessionId}`);

    // ── Fire-and-forget build ───────────────────────────────────────────────
    const userId = authUser.id;
    const refImgFlag = hasImageAttachment(attachments);
    const agentFlag = isAgentBuild(prompt);
    const animationFlag = isAnimationBuild(prompt);

    // Fetch project memory + manifest before kicking off the build.
    // Defensive: if project_manifest column doesn't exist yet (migration pending),
    // catch the DB error and fall back to querying projectMemory only so the build
    // still completes. Manifest will be null until the migration runs.
    let memoryFlag: string | null = null;
    let manifestFlag: string | null = null;
    try {
      const projectRow = await db.query.projects.findFirst({
        where: eq(projects.id, projectId),
        columns: { projectMemory: true, projectManifest: true },
      });
      memoryFlag = projectRow?.projectMemory ?? null;
      manifestFlag = projectRow?.projectManifest ?? null;
    } catch {
      // Column project_manifest doesn't exist yet — run: drizzle-kit migrate
      const memRow = await db.query.projects.findFirst({
        where: eq(projects.id, projectId),
        columns: { projectMemory: true },
      });
      memoryFlag = memRow?.projectMemory ?? null;
      console.warn("[build] project_manifest column missing — run migration 0007_project_manifest.sql");
    }

    setImmediate(() => {
      void (async () => {
        // No more upfront action-vs-build routing here — the main dispatch
        // inside runFastBuild() now decides for itself (via the MCP connector
        // + request_write_action tool) whether this is a build, an action on
        // a connected service, or both. See runFastBuild()'s post-dispatch
        // "zero files produced" branch for how a pure-action response is
        // handled without running the sandbox/fix-loop machinery.
        return runFastBuild(sessionId, projectId, prompt, userId, refImgFlag, agentFlag, animationFlag, memoryFlag, manifestFlag, attachments).catch((err) => {
          console.error(err);
          // Nothing to refund — whatever dispatches actually ran before this
          // failure already deducted their real usage via dispatcher.ts's
          // per-dispatch hook, and that stays charged regardless of whether
          // the overall build ultimately succeeded.
        });
      })();
    });
  } catch (err) {
    // Session creation itself failed (DB insert or project update) — no
    // dispatch could have run yet, so no usage was incurred either.
    throw err;
  }

  return c.json({ sessionId, status: "running", projectId });
});


// GET /api/build/:projectId/last-session
buildRouter.get("/:projectId/last-session", async (c) => {
  const authUser = c.get("authUser");
  const { projectId } = c.req.param();

  const rows = await db
    .select({ sessionId: buildSessions.id, status: buildSessions.status })
    .from(buildSessions)
    .where(and(eq(buildSessions.projectId, projectId), eq(buildSessions.userId, authUser.id)))
    .orderBy(desc(buildSessions.createdAt))
    .limit(1);

  if (!rows.length) return c.json({ sessionId: null });
  return c.json({ sessionId: rows[0]!.sessionId, status: rows[0]!.status });
});

// GET /api/build/:projectId/sessions — list recent sessions for a project (most recent first)
buildRouter.get("/:projectId/sessions", async (c) => {
  const authUser = c.get("authUser");
  const { projectId } = c.req.param();

  const rows = await db
    .select({
      id: buildSessions.id,
      status: buildSessions.status,
      prompt: buildSessions.prompt,
      creditsUsed: buildSessions.creditsUsed,
      createdAt: buildSessions.createdAt,
      completedAt: buildSessions.completedAt,
    })
    .from(buildSessions)
    .where(and(eq(buildSessions.projectId, projectId), eq(buildSessions.userId, authUser.id)))
    .orderBy(desc(buildSessions.createdAt))
    .limit(20);

  return c.json({ sessions: rows });
});

// GET /api/build/:sessionId/status
buildRouter.get("/:sessionId/status", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();

  const sessionRows = await db
    .select()
    .from(buildSessions)
    .where(
      and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)),
    )
    .limit(1);
  const session = sessionRows[0];
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");

  // Fetch agent tasks for this session
  const tasks = await db
    .select({
      agentType: agentTasks.agentType,
      status: agentTasks.status,
      inputTokens: agentTasks.inputTokens,
      outputTokens: agentTasks.outputTokens,
    })
    .from(agentTasks)
    .where(eq(agentTasks.sessionId, sessionId));

  const agents = tasks.map((t) => ({
    type: t.agentType,
    status: t.status,
    progress: t.status === "complete" ? 100 : t.status === "failed" ? 0 : 50,
    tokens: (t.inputTokens ?? 0) + (t.outputTokens ?? 0),
  }));

  return c.json({
    sessionId,
    phase: session.phase,
    status: session.status,
    agents,
    creditsUsed: session.creditsUsed,
    usageUsd: session.usageUsd,
    outputDir: session.outputDir,
    previewUrl: session.previewUrl,
    // What the build actually did — rounds, tool calls, and whether the model's
    // own gates passed. Null on every session built before this was recorded,
    // and on the pipeline path, which has no agent gates to report. The eval
    // harness (scripts/eval) scores builds from this.
    buildOutcome: session.buildOutcome,
    error: session.error,
    createdAt: session.createdAt,
    startedAt: session.startedAt,
    completedAt: session.completedAt,
  });
});

// POST /api/build/:sessionId/eval-journey
// The eval harness runs a fixed, validated browser journey independently of
// the generation agent. This accepts the same small no-JavaScript DSL used by
// browser_interact; it never accepts code, remote URLs or arbitrary commands.
buildRouter.post("/:sessionId/eval-journey", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();
  const bodyRaw = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });
  const body = z.object({
    steps: z.array(z.unknown()).min(1).max(MAX_JOURNEY_STEPS),
  }).safeParse(bodyRaw);
  if (!body.success) {
    throw new AppError(400, "Provide between 1 and 20 journey steps.", "VALIDATION_ERROR");
  }
  const journey = parseJourney(body.data.steps);
  if ("error" in journey) {
    throw new AppError(400, journey.error, "VALIDATION_ERROR");
  }

  const [session] = await db
    .select({ projectId: buildSessions.projectId, status: buildSessions.status })
    .from(buildSessions)
    .where(and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)))
    .limit(1);
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");
  if (session.status !== "success" && session.status !== "completed") {
    throw new AppError(409, "The build must finish before an eval journey can run.", "BUILD_NOT_READY");
  }

  // runJourney keeps infrastructure-unavailable separate from a journey that
  // ran and failed. The evaluator must never score a missing sandbox as a bug.
  return c.json(await runJourney(session.projectId, journey.steps));
});

// GET /api/build/:sessionId/eval-screenshot?viewport=desktop|mobile
// Returns a fresh screenshot from the session's live sandbox. It is streamed
// directly to the authenticated owner and is not persisted or made public.
buildRouter.get("/:sessionId/eval-screenshot", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();
  const requestedViewport = c.req.query("viewport") ?? "desktop";
  if (requestedViewport !== "desktop" && requestedViewport !== "mobile") {
    throw new AppError(400, "viewport must be desktop or mobile.", "VALIDATION_ERROR");
  }
  const viewport: PreviewScreenshotViewport = requestedViewport;

  const [session] = await db
    .select({ projectId: buildSessions.projectId, status: buildSessions.status })
    .from(buildSessions)
    .where(and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)))
    .limit(1);
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");
  if (session.status !== "success" && session.status !== "completed") {
    throw new AppError(409, "The build must finish before a screenshot can be captured.", "BUILD_NOT_READY");
  }

  const png = await capturePreviewScreenshot(session.projectId, viewport);
  if (!png) {
    return c.json({
      available: false,
      reason: "The preview sandbox or screenshot browser was unavailable.",
      viewport,
    }, 503);
  }
  // Copy Buffer into a plain Uint8Array so Hono's body overload receives
  // an ArrayBuffer-backed view rather than Node's ArrayBufferLike Buffer.
  return c.body(Uint8Array.from(png), 200, {
    "Content-Type": "image/png",
    "Cache-Control": "no-store",
    "X-Eval-Viewport": viewport,
  });
});

// POST /api/build/:sessionId/cancel
buildRouter.post("/:sessionId/cancel", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();

  const sessionRows = await db
    .select()
    .from(buildSessions)
    .where(
      and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)),
    )
    .limit(1);
  const session = sessionRows[0];
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");

  if (session.status !== "running") {
    throw new AppError(409, `Build is already ${session.status}`, "BUILD_NOT_RUNNING");
  }

  // Signal the background runner to stop before writing the next file
  cancelledSessions.add(sessionId);

  // Tear down any E2B preview sandbox tied to this session — otherwise it
  // keeps running (and billing) until E2B's own 30-minute idle timeout.
  killSandbox(session.projectId).catch((err) => {
    logger.warn({ sessionId, projectId: session.projectId, err }, "Failed to kill preview sandbox on cancel");
  });

  // Update DB immediately
  await db
    .update(buildSessions)
    .set({ status: "cancelled", completedAt: new Date() })
    .where(eq(buildSessions.id, sessionId));

  await db
    .update(projects)
    .set({ status: "live" })
    .where(eq(projects.id, session.projectId));

  // Best-effort: delete partial workspace files
  const partialDir = join(WORKSPACE_BASE, session.projectId, sessionId);
  rm(partialDir, { recursive: true, force: true }).catch(() => undefined);

  ws()?.buildFailed(sessionId, {
    sessionId,
    phase: "BUILD",
    reason: "Cancelled by user",
    logs: "",
    timestamp: new Date().toISOString(),
  });

  return c.json({ sessionId, status: "cancelled" });
});

// GET /api/build/:sessionId/files
buildRouter.get("/:sessionId/files", async (c) => {
  const authUser = c.get("authUser");
  const { sessionId } = c.req.param();

  const sessionRows = await db
    .select()
    .from(buildSessions)
    .where(
      and(eq(buildSessions.id, sessionId), eq(buildSessions.userId, authUser.id)),
    )
    .limit(1);
  const session = sessionRows[0];
  if (!session) throw new AppError(404, "Build session not found", "NOT_FOUND");

  if (session.outputDir === null) {
    return c.json({ sessionId, files: [], message: "No files written yet" });
  }

  const workspaceBase = join(WORKSPACE_BASE, session.projectId, sessionId);
  let files = await walkDirectory(workspaceBase, workspaceBase);

  // ── Disk miss → fall back to storage ────────────────────────────────────
  // WORKSPACE_BASE is local disk, and Railway's disk does not survive a
  // deploy. Without this the endpoint answered `groups: {}` for any project
  // built before the last deploy — measured 2026-10-10, two sessions that
  // returned 19 and 20 files in the morning returned 0 in the afternoon with
  // their files sitting untouched in Supabase Storage. Nothing was lost and
  // nothing said so; the file list simply went empty.
  //
  // The build path already does exactly this on a disk miss
  // (`downloadProjectFiles`), so this endpoint was the one reader that did
  // not. Read-only here on purpose — the build path restores to disk because
  // later steps read from it, and a GET has no reason to write.
  //
  // Storage is keyed by PROJECT, not by session, so this returns the
  // project's current files rather than that session's. For the latest
  // session they are the same thing; for an older one it is the closest
  // honest answer available, and better than claiming there are none.
  if (files.length === 0) {
    try {
      const stored = await downloadProjectFiles(session.projectId);
      const paths = Object.keys(stored);
      if (paths.length > 0) {
        console.log(
          `[files] disk miss for session=${sessionId} — served ${paths.length} file(s) from storage`,
        );
        files = paths.map((p) => {
          const content = stored[p] ?? "";
          return {
            path: p,
            content,
            sizeBytes: Buffer.byteLength(content, "utf8"),
            lines: content.split("\n").length,
          };
        });
      }
    } catch (err) {
      // Never fail the request over this: an empty list is what it returned
      // before, so the worst case is the behaviour that was already there.
      logger.warn({ sessionId, projectId: session.projectId, err }, "[files] storage fallback failed");
    }
  }

  // Group by subdirectory (frontend / backend)
  const grouped: Record<string, typeof files> = {};
  for (const f of files) {
    const segments = f.path.split("/");
    const bucket = segments.length > 1 ? (segments[0] ?? "root") : "root";
    const existing = grouped[bucket];
    if (existing) {
      existing.push(f);
    } else {
      grouped[bucket] = [f];
    }
  }

  return c.json({
    sessionId,
    // The frontend polls this endpoint every 3s when it has no preview URL,
    // and gives up after 120s with "no preview URL was returned". It was
    // polling an endpoint that never returned one, so that message was
    // guaranteed the moment the socket event was missed — about a sandbox
    // that was up and serving.
    previewUrl: session.previewUrl,
    totalFiles: files.length,
    totalSizeBytes: files.reduce((acc, f) => acc + f.sizeBytes, 0),
    groups: grouped,
  });
});

// POST /api/build/:projectId/memory — persist a project rule in the database.
buildRouter.post("/:projectId/memory", async (c) => {
  const authUser = c.get("authUser");
  const { projectId } = c.req.param();

  const body = await c.req.json().catch(() => {
    throw new AppError(400, "Invalid JSON body", "VALIDATION_ERROR");
  });
  const ruleSchema = z.object({ rule: z.string().min(1).max(1_000) });
  const parsed = ruleSchema.safeParse(body);
  if (!parsed.success) throw new AppError(400, "rule must be a non-empty string (max 1000 chars)", "VALIDATION_ERROR");

  const totalRules = await db.transaction(async (tx) => {
    // Lock the project row so concurrent rule writes cannot overwrite one
    // another. Fold any rules written by the older file-backed endpoint into
    // the durable settings field before appending the new rule.
    const [project] = await tx.select({ settings: projects.settings })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.userId, authUser.id)))
      .for("update")
      .limit(1);
    if (!project) throw new AppError(404, "Project not found", "NOT_FOUND");

    let existing = project.settings.memoryRules?.trim() ?? "";
    if (!existing) {
      try { existing = (await readFile(join(WORKSPACE_BASE, projectId, "MEMORY_RULES.md"), "utf8")).trim(); }
      catch { /* no legacy rules */ }
    }
    const newContent = existing
      ? `${existing}\n- ${parsed.data.rule}\n`
      : `# Project Memory Rules\n\n- ${parsed.data.rule}\n`;
    if (newContent.length > 20_000) {
      throw new AppError(400, "Project memory rules are full (20,000 character limit)", "VALIDATION_ERROR");
    }
    await tx.update(projects)
      .set({ settings: { ...project.settings, memoryRules: newContent }, updatedAt: new Date() })
      .where(and(eq(projects.id, projectId), eq(projects.userId, authUser.id)));
    return (newContent.match(/^- /gm) ?? []).length;
  });
  logger.info({ projectId, totalRules }, "Persistent project memory rule saved");
  return c.json({ ok: true, totalRules });
});

