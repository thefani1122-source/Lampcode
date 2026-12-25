import { sandboxDriver, isCommandExit, type SandboxHandle } from "./sandbox-driver.js";
import { protectedPathReason } from "./user-paths.js";
import { TurnJournal, type AbsentAtStart } from "./turn-journal.js";
import { randomUUID } from "node:crypto";
import { config } from "../server/config.js";
import {
  SANDBOX_CREATE_ATTEMPTS,
  SANDBOX_CREATE_BACKOFF_MS,
  isRetryableSandboxError,
} from "./sandbox-retry.js";
import {
  ARCHIVE_EXTRACT_SCRIPT,
  REPO_DIR,
  UPLOAD_PATH,
  extractUploadCommand,
  ingestRepository,
  listCommand,
  parseExtractReport,
  parseListing,
  type ArchiveExtractReport,
  type IngestOutcome,
} from "../ingest/clone.js";
import { planIngest, type IngestPlan } from "../ingest/filter.js";
import type { RepoRef } from "../ingest/source.js";
import { logger } from "../server/logger.js";
import { createRedis } from "../lib/redis.js";
import { downloadProjectFiles } from "../storage/project-files.js";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { projectEnvVars } from "../db/schema.js";
import { decrypt } from "../server/env-crypto.js";
import type { FullstackFramework } from "../agents/prompt-builder.js";
import { canReuseSandboxForFramework } from "./framework-compat.js";
import { BACKEND_PROBE_COMMAND, readBackendProbe, type BackendProbeResult } from "./backend-probe.js";
import { INTERACTION_SCRIPT, parseInteractionReport, parseInteractionTraffic,
  readProbeFailure } from "../verify/interactions.js";
import type { InteractionFinding } from "../verify/interactions.js";
import { RENDER_SCRIPT, parseRenderReport } from "../verify/render.js";
import { STORAGE_SCRIPT } from "../verify/storage-script.js";
import { JOURNEY_SCRIPT, parseJourneyReport, type JourneyReport, type JourneyStep } from "../verify/journey.js";
import { redactShellOutput } from "../verify/shell-policy.js";
import type { Exchange } from "../verify/http-shape.js";
import {
  AUTHZ_PROBE_SCRIPT,
  parseAuthzReport,
  planAuthzProbe,
  type AuthzReport,
} from "../verify/authz-probe.js";
import {
  INPUT_FUZZ_SCRIPT,
  parseFuzzReport,
  planInputFuzz,
  type FuzzReport,
} from "../verify/input-fuzz.js";
import { parseStorageSnapshot, type StorageSnapshot } from "../verify/storage.js";
import type { RenderReport } from "../verify/render.js";
import { SELF_TOOL_ROOT } from "../agents/tool-manifest.js";
import type { ToolRunPlan, ToolRunOutcome } from "../verify/tool-run-plan.js";
import { executeToolRun, blankToolOutcome } from "../verify/tool-run-exec.js";
import { shellQuote } from "./shell-quote.js";

/**
 * E2B cloud sandbox preview for fullstack builds.
 *
 * E2B runs a real Linux VM, separate from the LampCode platform and from
 * every other project. One authenticated projectId owns one sandbox lifecycle;
 * build sessions within that project reuse its files/sandbox, while a newly
 * created project receives a new ID and cannot inherit another project's VM.
 * Paused snapshots can be resumed for that same project, or rebuilt from that
 * project's private persisted file prefix if the snapshot has expired.
 */

export type PreviewLogCallback = (line: string) => void;

// PROJECT_DIR used to live here as `const PROJECT_DIR = "/home/user/app"`.
// It was removed on 2026-12-16: the project directory belongs to the substrate,
// not to this module, and is now read from `sandbox.projectDir`. E2B's value
// still exists — as `E2B_PROJECT_DIR` in `sandbox-driver.ts`, next to the
// template that bakes it in. The constant was DELETED rather than left as a
// fallback on purpose: a fallback would have let a missed site keep compiling
// and keep pointing at a path a local substrate does not have.
// Internal tooling, with its own node_modules holding playwright (template.ts).
// Any script that imports from it MUST be written INTO this directory: Node
// resolves a bare specifier like "playwright" relative to the importing FILE,
// not the process working directory, so a script left in /tmp fails with
// ERR_MODULE_NOT_FOUND however we cd beforehand. Verified — it is why
// fetch_reference and the preview thumbnail never once worked.
const TOOLS_DIR = "/home/user/.lampcode-tools";
// Where the template installed Chromium. playwright otherwise resolves it from
// the running user's home, and the image is built as root but run as `user`, so
// the default lands the binary somewhere the sandbox cannot see. template.ts
// sets the same value as a Docker ENV; prefixing it on the command too means
// this does not depend on that ENV surviving into E2B's runtime.
const TOOLS_ENV = `PLAYWRIGHT_BROWSERS_PATH=${TOOLS_DIR}/browsers`;
// Sandbox lifetime per session. Set on create AND resume, and refreshed every
// build turn (heartbeat). Generous so an active testing session never expires
// mid-use; idle sandboxes are paused on WS disconnect well before this.
const SANDBOX_TIMEOUT_MS = Number(process.env["SANDBOX_RUN_TIMEOUT_MS"] ?? 60 * 60 * 1000); // 1 hour

/**
 * Creating the sandbox had exactly one attempt, and everything downstream
 * depends on it. One transient refusal from E2B — a 503, a rate limit, a reset
 * socket — left the project with no sandbox, which makes every quality gate
 * report `unavailable` and the whole build UNVERIFIED. Redis in this codebase
 * has had a 20-attempt backoff since the beginning (src/lib/redis.ts); the
 * dependency that the preview, the gates and the repair loops all stand on had
 * none. The classification itself lives in sandbox-retry.ts, where it can be
 * tested.
 */

/** Create a sandbox, retrying a transient refusal with backoff. */
async function createSandboxWithRetry(
  templateId: string,
  projectId: string,
  log: PreviewLogCallback,
): Promise<SandboxHandle> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= SANDBOX_CREATE_ATTEMPTS; attempt++) {
    try {
      return await sandboxDriver().create(templateId, {
        ...(config.E2B_API_KEY ? { apiKey: config.E2B_API_KEY } : {}),
        timeoutMs: SANDBOX_TIMEOUT_MS,
      });
    } catch (err) {
      lastErr = err;
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableSandboxError(err);
      const delay = SANDBOX_CREATE_BACKOFF_MS[attempt - 1];
      if (!retryable) {
        // Say which way it was classified. A wrong call here is invisible
        // otherwise: a retryable error treated as permanent looks like a flaky
        // provider, and the reverse looks like a slow one.
        logger.warn({ projectId, templateId, attempt, err: message },
          "[e2b] sandbox create failed with a permanent error — not retrying");
        log(`Sandbox creation failed and retrying cannot help: ${message}`);
        break;
      }
      if (attempt === SANDBOX_CREATE_ATTEMPTS || delay === undefined) {
        logger.warn({ projectId, templateId, attempt, err: message },
          "[e2b] sandbox create failed on the last attempt");
        break;
      }
      logger.warn({ projectId, templateId, attempt, delayMs: delay, err: message },
        "[e2b] sandbox create failed — retrying");
      log(`Sandbox creation failed (attempt ${attempt} of ${SANDBOX_CREATE_ATTEMPTS}) — retrying in ${delay / 1000}s.`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastErr;
}

/**
 * Keep model-controlled data out of shell syntax. JSON.stringify protects JSON,
 * not a shell command: substitutions such as $(...) still expand inside quotes.
 * Each invocation gets a unique input file so concurrent checks cannot swap payloads.
 */
async function runSandboxScriptWithJsonInput(
  sandbox: SandboxHandle,
  filename: string,
  script: string,
  input: unknown,
  timeoutMs: number,
) {
  const scriptPath = `${TOOLS_DIR}/${filename}`;
  const inputPath = `${TOOLS_DIR}/${filename.replace(/\.mjs$/, "")}-input-${randomUUID()}.json`;
  await sandbox.files.write(scriptPath, script);
  try {
    await sandbox.files.write(inputPath, JSON.stringify(input));
    return await sandbox.commands.run(
      `${TOOLS_ENV} node ${scriptPath} ${inputPath}`,
      { timeoutMs },
    );
  } finally {
    await sandbox.files.remove(inputPath).catch(() => {});
  }
}

// Custom template that pre-installs Node, frontend deps, and a baseline
// Vite/React scaffold.
//
// Defined in `e2b-template/template.ts` and built by `e2b-template/build.ts`
// via Template.build(). NOT by either e2b.Dockerfile — both are orphans, and
// this comment used to point at them, which is the trap it now warns about:
// editing a Dockerfile here has no effect on the live image.
//
// Railway Env Var: E2B_TEMPLATE_ID=lampcode-vite
const TEMPLATE_ID = process.env["E2B_TEMPLATE_ID"] ?? "lampcode-vite";
const NEXTJS_TEMPLATE_ID_RE = /^lampcode-nextjs-ubuntu24(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?$/;

/**
 * Framework template selection is fail-closed. A stale legacy Next template
 * must never be used simply because NEXTJS_TEMPLATE_ID happens to be set.
 */
export function selectTemplate(framework: FullstackFramework): string {
  if (framework === "nextjs") {
    const configured = process.env["NEXTJS_TEMPLATE_ID"] ?? "";
    if (!NEXTJS_TEMPLATE_ID_RE.test(configured)) {
      throw new Error(
        "Next.js was requested, but NEXTJS_TEMPLATE_ID is not set to a verified Ubuntu candidate. " +
        "Build and verify lampcode-nextjs-ubuntu24, then set NEXTJS_TEMPLATE_ID to that exact template ID.",
      );
    }
    return configured;
  }
  if (framework === "tanstack") {
    throw new Error(
      "TanStack Start is not enabled in the current E2B runtime. Use Next.js App Router or React/Vite + Hono until a TanStack Ubuntu template is built and verified.",
    );
  }
  return TEMPLATE_ID;
}

/**
 * Whether the INSTALLED driver can start a sandbox with the configuration it
 * has. The one question every entry point here asks before doing work.
 *
 * It used to be `config.E2B_API_KEY` at each site, which is the right question
 * for E2B and the wrong one for every other substrate: `--driver local` builds
 * in a folder on the user's own machine and never reads that key, yet the CLI
 * reported "E2B_API_KEY is not configured on the server" and never reached the
 * local driver at all (measured 2026-12-20 against a mock model). The answer
 * belongs to the driver, so the driver is asked.
 */
export function sandboxCanStart(): boolean {
  return !sandboxDriver().requiresApiKey || Boolean(config.E2B_API_KEY);
}

/**
 * Whether opening a project should bring its preview back. The preview that
 * gets resumed is a TEMPLATE sandbox built from the project's stored files —
 * which a driver with no templates does not have: on the person's machine the
 * project IS their folder, nothing was uploaded to restore from, and starting
 * a template dev server there would write into it. Found 2026-12-25 when the
 * web UI first ran against `lampcode serve`: every open tried to read stored
 * files from Supabase and told the window "the saved project files could not
 * be read".
 */
export function resumesPreviewOnOpen(): boolean {
  return sandboxDriver().usesTemplates;
}

/**
 * The template id to hand `create()`. E2B validates it fail-closed through
 * `selectTemplate`, exactly as before. A driver with no templates gets a label
 * instead: its `create()` ignores the argument, and refusing a build because an
 * E2B template id is unset is a refusal about a substrate that is not in use.
 */
export function templateForDriver(framework: FullstackFramework): string {
  return sandboxDriver().usesTemplates ? selectTemplate(framework) : `${sandboxDriver().name}:${framework}`;
}

// E2B sandbox snapshots (created on pause) expire after 30 days. We key the
// Redis record's TTL slightly below that — 25 days — so we never hand back a
// sandboxId whose underlying snapshot has already been garbage-collected.
const SANDBOX_REDIS_TTL_SECONDS = 25 * 24 * 60 * 60;

const READY_POLL_INTERVAL_MS = 2_000;

/** Next.js/TanStack `next dev`/`vinxi dev` cold-compiles on first start (45–90 s). React/Vite is much faster (< 30 s). */
function readyPollTimeoutMs(framework: FullstackFramework): number {
  return framework === "nextjs" || framework === "tanstack" ? 90_000 : 30_000;
}

/**
 * Per-probe HTTP timeout. This is NOT a performance budget: it exists only so a
 * connection E2B's edge accepts for a still-booting sandbox cannot hang the poll
 * loop past its deadline. A value SHORTER THAN A LEGITIMATE RESPONSE makes the
 * probe lie — and did. Measured 2026-12-15 on build 320fe9cc: a generated
 * Next.js app answered `GET / 200 in 7.1s` (application-code 7.1s) twenty-five
 * times while the 3 s probe aborted every single one, so `waitForServerReady`
 * polled for the full 90 s, failed, and threw "Dev server did not respond …
 * Process: ALIVE" with those twenty-five 200s attached as its own diagnostic.
 * The check contradicted its own evidence, three times in five minutes, and the
 * sandbox was then marked dead — after which every `shell` call on that build
 * returned "no live sandbox" and the model spent twelve more minutes editing
 * files it could not verify.
 *
 * A server-rendered route runs the app's own data fetches before it answers, so
 * on nextjs/tanstack the first byte legitimately costs seconds. React/Vite
 * serves a static index.html and answers in milliseconds, so a slow answer there
 * really is a fault.
 *
 * Connection-refused does not wait for this timeout — it throws at once — so a
 * long bound costs nothing while the server is still booting. It is only spent
 * once something is listening, which is exactly the case worth waiting for.
 */
function readyProbeTimeoutMs(framework: FullstackFramework): number {
  return framework === "nextjs" || framework === "tanstack" ? 20_000 : 5_000;
}

const redis = createRedis();

// Redis is only a CACHE of projectId → sandboxId here, never the source of
// truth. But createRedis() sets maxRetriesPerRequest: null, which makes ioredis
// queue commands indefinitely while the connection is down rather than failing
// them — the same trap rate-limit.ts guards against. Unbounded, the redis.get()
// on acquireRunningSandbox()'s first line hung the entire preview path forever
// with no error and no log (confirmed against live Railway logs, where this
// deployment reconnects constantly). Bounded, a Redis blip degrades to "no
// cached sandbox" and we cold-start instead.
const REDIS_TIMEOUT_MS = 2_000;

class RedisTimeoutError extends Error {}

function withRedisTimeout<T>(promise: Promise<T>, op: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new RedisTimeoutError(`redis ${op} exceeded ${REDIS_TIMEOUT_MS}ms`)),
      REDIS_TIMEOUT_MS,
    );
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err as Error); },
    );
  });
}

function redisKey(projectId: string): string {
  return `e2b:sandbox:${projectId}`;
}

function frameworkRedisKey(projectId: string): string {
  return `e2b:framework:${projectId}`;
}

// Live Sandbox object references for the current process lifetime — needed so
// follow-up builds in the same process can write files directly without a
// network round-trip to resume. Lost on restart; Redis is the durable record.
const sandboxes = new Map<string, SandboxHandle>();
// Tracks which fullstack framework each live sandbox was created for, so
// framework-aware helpers (port/start-command) work without extra parameters
// at call sites that only have a projectId (resume-on-open, follow-up writes).
const sandboxFrameworks = new Map<string, FullstackFramework>();

/**
 * The secret VALUES this sandbox was handed, per project.
 *
 * Kept so `shell` output can have them taken out by exact value before it
 * becomes a tool result. The generic shapes in shell-policy.ts catch a key
 * nobody told us about; this catches the ones we put there ourselves —
 * including, for a user who connected their own Supabase, theirs.
 *
 * Values only, never names. Nothing here is ever logged.
 */
const sandboxSecrets = new Map<string, Set<string>>();

/** Port the dev server listens on inside the sandbox. */
function devPort(framework: FullstackFramework): number {
  return framework === "nextjs" || framework === "tanstack" ? 3000 : 5173;
}

/**
 * The framework this project's sandbox is actually running, for choosing the
 * port to drive a browser at.
 *
 * `sandboxFrameworks` is an in-memory Map, so it is EMPTY after every restart
 * of this process while the sandbox itself keeps running in E2B and is later
 * resumed. The old inline fallback was `?? "react"`, and `devPort("react")`
 * is 5173 — so after a redeploy every browser check on a Next.js project,
 * which is `DEFAULT_BUILD_FRAMEWORK` and listens on 3000, knocked on a port
 * with nothing behind it. The dev server logs `GET / 200` the whole time,
 * because it is fine; it is the checker that is looking in the wrong place.
 *
 * Redis already holds the answer — `saveSandboxId` writes it — and ONE path
 * (resume-on-open) already read it back, with a comment saying exactly why.
 * Every other caller kept the raw fallback. This is that one read, made
 * available to all of them, so the next caller cannot reintroduce it.
 *
 * "react" remains the last resort, for a project Redis has never heard of.
 */
async function resolveFramework(projectId: string): Promise<FullstackFramework> {
  const inMemory = sandboxFrameworks.get(projectId);
  if (inMemory) return inMemory;
  const persisted = await loadFramework(projectId);
  if (persisted) {
    // Repopulate, so the rest of this process's lifetime costs no Redis read.
    sandboxFrameworks.set(projectId, persisted);
    return persisted;
  }
  return "react";
}


/**
 * The ONLY writer of the sandbox/framework pair, and the only reader of it.
 *
 * `sandboxes` and `sandboxFrameworks` are two Maps describing one fact: which
 * sandbox this process holds for a project, and what runtime is inside it. They
 * were always written together — three `set` pairs, five `delete` pairs, each
 * on adjacent lines — but nothing MADE them be. Eight sites then read the
 * second Map as `sandboxFrameworks.get(projectId) ?? "react"`, and
 * `devPort("react")` is 5173 while `nextjs`, the default framework, listens on
 * 3000. Every one of those reads sits behind a live `sandboxes.get`, so today
 * the fallback is dead code and the port is right.
 *
 * It is dead code that comes back to life the day someone adds a fourth
 * `sandboxes.set` without its partner: eight silent reads of "react", a browser
 * gate knocking on an empty port, and a dev server logging `GET / 200` the
 * whole time because nothing is wrong with it. That is bite 32, and it cost
 * weeks of unexplained page failures the first time.
 *
 * So the pair is written here and nowhere else, read here and nowhere else,
 * and `sandbox-framework-pairing.test.ts` fails the build if another site
 * touches either Map directly.
 */
function rememberSandbox(projectId: string, sandbox: SandboxHandle, framework: FullstackFramework): void {
  sandboxes.set(projectId, sandbox);
  sandboxFrameworks.set(projectId, framework);
}

/** Drop both halves. Forgetting one is the same bug as setting one. */
function forgetSandbox(projectId: string): void {
  sandboxes.delete(projectId);
  sandboxFrameworks.delete(projectId);
}

// ── The user's own folder as the workspace (phase 2, M1 — 2026-12-21) ──────
//
// On E2B the sandbox is a COPY the preview runs from, and it only exists once a
// dev server is up — which is right there, because nothing else lives in it.
// On the local driver the "sandbox" is the user's repository, and tying its
// existence to a dev server meant every tool lost the disk whenever the
// preview did: in an empty folder the dev server dies at once, so
// `write_files` failed with "No live E2B sandbox" and the file never reached
// the user (the first end-to-end run, 2026-12-20).
//
// So the folder is registered as a WORKSPACE, apart from any preview, in a Map
// of its own: a preview that fails or is torn down cannot take the workspace
// with it, and `sandboxes`/`sandboxFrameworks` stay the pair their pairing
// test guards.
const userWorkspaces = new Map<string, SandboxHandle>();

/**
 * What this session last saw of each file in the user's folder — by reading it
 * or by writing it. The read-before-write rule below is only as good as this.
 *
 * On a user's repository the only safe overwrite is one made by something that
 * saw the file AS IT IS NOW. Without this, three routes replace a user's file
 * blind: the model writing a path it never read, a post-build sync replaying
 * an older copy of the project, and the user editing a file mid-build which
 * the build then writes over. Claude Code refuses an unread overwrite for the
 * same reason.
 */
const seenInWorkspace = new Map<string, Map<string, string>>();

/** The handle tools use: the user's folder when there is one, else the preview sandbox. */
function workspaceFor(projectId: string): SandboxHandle | undefined {
  return userWorkspaces.get(projectId) ?? sandboxes.get(projectId);
}

/** Whether this project's files live in the user's own folder. */
export function isUserWorkspace(projectId: string): boolean {
  return userWorkspaces.has(projectId);
}

/**
 * Registers the user's folder as this project's workspace, WITHOUT starting
 * anything. Returns false when the driver does not own the user's directory
 * (E2B), in which case nothing changes.
 */
export async function attachUserWorkspace(projectId: string): Promise<boolean> {
  const driver = sandboxDriver();
  if (!driver.userOwnsDirectory) return false;
  if (!userWorkspaces.has(projectId)) {
    userWorkspaces.set(projectId, await driver.create(`${driver.name}:workspace`, {} as never));
    seenInWorkspace.set(projectId, new Map());
  }
  return true;
}

/** The user's folder for a project attached as a workspace, or null. */
export function userWorkspaceDir(projectId: string): string | null {
  return userWorkspaces.get(projectId)?.projectDir ?? null;
}

/** Stops whatever the workspace's commands left running, and forgets it. */
export async function detachUserWorkspace(projectId: string): Promise<void> {
  const handle = userWorkspaces.get(projectId);
  userWorkspaces.delete(projectId);
  seenInWorkspace.delete(projectId);
  await endWorkspaceTurn(projectId).catch(() => {});
  await handle?.kill().catch(() => {});
}

/**
 * The undo record of the turn now running in the user's folder (phase 2, M3).
 * Every change below goes through it BEFORE it reaches a file; see
 * `turn-journal.ts` for why a change that cannot be recorded is not made.
 */
const turnJournals = new Map<string, TurnJournal>();

/** Starts recording a turn. Returns false when no user folder is attached. */
export function beginWorkspaceTurn(projectId: string, turnId: string, prompt: string): boolean {
  const dir = userWorkspaceDir(projectId);
  if (dir === null) return false;
  turnJournals.set(projectId, new TurnJournal(dir, turnId, prompt));
  return true;
}

/** Tells the open turn's undo record what the folder held when it began. */
export function knowWorkspaceTurnStart(projectId: string, absentAtStart: AbsentAtStart): void {
  turnJournals.get(projectId)?.knowStartingState(absentAtStart);
}

/** What the open turn has changed so far, without finishing it. Null when no
 *  turn is open. Read by the terminal agent's checks (M4), which run only
 *  once the turn has changed a file. */
export function peekWorkspaceTurn(
  projectId: string,
): { readonly files: readonly string[]; readonly commands: readonly string[] } | null {
  const journal = turnJournals.get(projectId);
  return journal ? { files: journal.changedPaths, commands: journal.commands } : null;
}

/** Finishes the turn's record and says what it covers. */
export async function endWorkspaceTurn(
  projectId: string,
): Promise<{ readonly files: readonly string[]; readonly commands: readonly string[] } | null> {
  const journal = turnJournals.get(projectId);
  if (!journal) return null;
  turnJournals.delete(projectId);
  await journal.close();
  return { files: journal.changedPaths, commands: journal.commands };
}

/**
 * A command about to run in the user's folder that may change it. Recorded so
 * `/undo` can say it was not reversed. A command whose record cannot be saved
 * is not run, for the same reason a file is not written.
 */
export async function noteWorkspaceCommand(projectId: string, command: string): Promise<void> {
  await turnJournals.get(projectId)?.noteCommand(command);
}

/**
 * Starts a long-running command (a dev server, a watcher, a game) in the
 * user's own folder and returns at once. Only the user's folder: the web
 * sandbox runs its own dev server and has no use for this. `marker` must be
 * unique — it is how `stopWorkspaceProcess` finds this one process and no
 * other, because the driver stops by matching the command it started.
 */
export async function startWorkspaceProcess(
  projectId: string,
  command: string,
  marker: string,
  onOutput: (text: string) => void,
): Promise<boolean> {
  const handle = userWorkspaces.get(projectId);
  if (!handle) return false;
  // The trailing line reports how it ended when it ends on its own; a process
  // stopped by stop_process is killed with its whole group and prints nothing.
  const wrapped = `${command}\necho "[lampcode] the process exited with code $?" # ${marker}`;
  await handle.commands.run(wrapped, { background: true, timeoutMs: 0, onStdout: onOutput, onStderr: onOutput });
  return true;
}

export async function workspaceProcessRunning(projectId: string, marker: string): Promise<boolean> {
  const handle = userWorkspaces.get(projectId);
  return handle ? handle.commands.running(marker) : false;
}

export async function stopWorkspaceProcess(projectId: string, marker: string): Promise<void> {
  await userWorkspaces.get(projectId)?.commands.stop(marker);
}

/** The values a command's output must never show, for redaction. */
export function workspaceSecrets(projectId: string): string[] {
  return [...(sandboxSecrets.get(projectId) ?? [])];
}

function noteSeen(projectId: string, path: string, content: string | null): void {
  const seen = seenInWorkspace.get(projectId);
  if (!seen) return;
  if (content === null) seen.delete(path);
  else seen.set(path, content);
}

/**
 * A file's content in the user's folder WITHOUT counting as having seen it —
 * for a tool deciding whether a path exists, which must not satisfy the
 * read-before-write rule on the model's behalf. Null when absent.
 */
export async function peekWorkspaceFile(projectId: string, path: string): Promise<string | null> {
  const handle = userWorkspaces.get(projectId);
  if (!handle) return null;
  const full = `${handle.projectDir}/${workspacePath(path)}`;
  if (!(await handle.files.exists(full))) return null;
  return handle.files.read(full).catch(() => null);
}

function workspacePath(raw: string): string {
  return raw.trim().replace(/^\.\//, "");
}

export interface WorkspaceRefusal {
  readonly path: string;
  readonly reason: string;
}

/**
 * Which of these changes the user's folder would refuse, and why — asked
 * BEFORE writing, so a tool can turn the whole batch down cleanly rather than
 * write half of it. `null` content means a deletion.
 *
 * A change is allowed when the path is not protected and either nothing is
 * there yet, the file already holds exactly this content, or what is on disk
 * is what this session last saw. Everything else is refused with a reason the
 * model can act on — read it first, or read it again.
 */
export async function refusedWorkspaceChanges(
  projectId: string,
  changes: Record<string, string | null>,
): Promise<WorkspaceRefusal[]> {
  const handle = userWorkspaces.get(projectId);
  if (!handle) return [];
  const seen = seenInWorkspace.get(projectId) ?? new Map<string, string>();
  const refused: WorkspaceRefusal[] = [];
  for (const [rawPath, content] of Object.entries(changes)) {
    const path = workspacePath(rawPath);
    if (!path || path.startsWith("/") || path.split(/[\\/]/).includes("..")) {
      refused.push({ path: rawPath, reason: "it is not a path inside the project" });
      continue;
    }
    const protectedReason = protectedPathReason(path);
    if (protectedReason !== null) {
      refused.push({ path, reason: protectedReason });
      continue;
    }
    const full = `${handle.projectDir}/${path}`;
    if (!(await handle.files.exists(full))) continue;
    let onDisk: string;
    try {
      onDisk = await handle.files.read(full);
    } catch {
      refused.push({ path, reason: "it exists but could not be read, so it cannot be safely replaced" });
      continue;
    }
    if (content !== null && onDisk === content) continue;
    const last = seen.get(path);
    if (last === undefined) {
      refused.push({
        path,
        reason:
          "it already exists in the user's folder and has not been read in this session. Call read_file on it first, so you change the file as it is now instead of replacing it blind",
      });
    } else if (last !== onDisk) {
      refused.push({
        path,
        reason:
          "it has changed on disk since you last read it (someone edited it). Call read_file on it again and work from what is there now",
      });
    }
  }
  return refused;
}

/** Thrown when a write reached the user's folder and some of it was refused. */
export class WorkspaceRefusedError extends Error {
  readonly refused: readonly WorkspaceRefusal[];
  readonly written: readonly string[];
  constructor(refused: readonly WorkspaceRefusal[], written: readonly string[]) {
    super(
      `${refused.length} file(s) were NOT written to the user's folder:\n` +
        refused.map((r) => `- ${r.path}: ${r.reason}`).join("\n") +
        (written.length > 0 ? `\nWritten: ${written.join(", ")}.` : "\nNothing was written."),
    );
    this.name = "WorkspaceRefusedError";
    this.refused = refused;
    this.written = written;
  }
}

/**
 * The local branch of `writeFilesToSandbox`: the files, and only the files.
 *
 * None of the template's repairs run here — no vite-config, stylesheet or
 * websocket patches, no tsconfig rewrite, no shims, no `npm install`, no dev
 * server. Each of those edits or installs something in the user's repository
 * that nobody asked for (the shims wrote `components/` into it on the first
 * end-to-end run), and `BAKED_FILES` does not apply: the template owns nothing
 * here, and the user's `package.json` is theirs to change.
 *
 * Writes what is allowed, and throws `WorkspaceRefusedError` naming what was
 * not. The tools ask `refusedWorkspaceChanges` first, so for them this is the
 * backstop; for a post-build sync it is the only check.
 */
async function writeUserWorkspace(
  projectId: string,
  handle: SandboxHandle,
  files: Record<string, string>,
  log: PreviewLogCallback,
): Promise<void> {
  const refused = await refusedWorkspaceChanges(projectId, files);
  const refusedPaths = new Set(refused.map((r) => r.path));
  // Decided first, written second: the undo record has to hold every change
  // before ANY of them reaches the folder (turn-journal.ts, rule 1).
  const changes: Array<[string, string, string]> = [];
  const unchanged: Array<[string, string]> = [];
  for (const [rawPath, content] of Object.entries(files)) {
    const path = workspacePath(rawPath);
    if (refusedPaths.has(path) || refusedPaths.has(rawPath)) continue;
    const full = `${handle.projectDir}/${path}`;
    const same =
      (await handle.files.exists(full)) && (await handle.files.read(full).catch(() => null)) === content;
    if (same) unchanged.push([path, content]);
    else changes.push([path, full, content]);
  }
  const journal = turnJournals.get(projectId);
  if (journal && changes.length > 0) {
    await journal.recordChanges(Object.fromEntries(changes.map(([path, , content]) => [path, content])));
  }
  const written: string[] = [];
  for (const [path, full, content] of changes) {
    await handle.files.write(full, content);
    written.push(path);
    noteSeen(projectId, path, content);
  }
  for (const [path, content] of unchanged) noteSeen(projectId, path, content);
  log(`Wrote ${written.length} file(s) to your project folder${refused.length ? `; ${refused.length} refused` : ""}.`);
  if (refused.length > 0) throw new WorkspaceRefusedError(refused, written);
}

/**
 * The runtime inside a sandbox this process is already holding.
 *
 * The caller passes the handle it just read, so this cannot be asked about a
 * project with nothing live — that question is `resolveFramework`'s, which goes
 * to Redis. If the pairing was bypassed the answer is still "react", because a
 * throw here would take down a preview that is otherwise working, but it is
 * logged at ERROR naming the project: an absence has to say why it is there
 * (bite 25), and a silent default is exactly what made the original bug
 * unreadable.
 */
function frameworkOfLive(projectId: string, _live: SandboxHandle): FullstackFramework {
  const framework = sandboxFrameworks.get(projectId);
  if (framework) return framework;
  logger.error(
    { projectId },
    "[e2b] a live sandbox has no recorded framework — rememberSandbox was bypassed; assuming react, so the dev-server port may be wrong",
  );
  return "react";
}

/** Shell command that starts the dev server. */
function devStartCommand(framework: FullstackFramework): string {
  switch (framework) {
    case "nextjs":
    case "tanstack":
      // package.json `dev` script already includes --port 3000 / --hostname 0.0.0.0
      return "npm run dev";
    default:
      return "npx vite --host 0.0.0.0 --port 5173";
  }
}

/** Process name pattern used to kill a stale dev-server before restarting. */
function devKillPattern(framework: FullstackFramework): string {
  return framework === "nextjs" ? "next" : framework === "tanstack" ? "vinxi" : "vite";
}

// Per-project preview Supabase override (the project owner's OWN connected
// Supabase). Set at build start; used by writePreviewEnv before Vite boots.
const projectPreviewEnv = new Map<string, { url: string; anonKey: string; serviceKey?: string }>();

/** Point a project's preview at the owner's connected Supabase (anon key only). */
export function setProjectPreviewEnv(
  projectId: string,
  creds: { url: string; anonKey: string; serviceKey?: string } | null,
): void {
  if (creds) projectPreviewEnv.set(projectId, creds);
  else projectPreviewEnv.delete(projectId);
}

// In-flight pre-warm promises, keyed by projectId. When a build starts we kick
// off sandbox boot in the background (parallel with AI generation); the
// preview-write path awaits this so it never races into creating a second
// sandbox for the same project.
const warmingSandboxes = new Map<string, Promise<SandboxHandle>>();
/** Framework each in-flight warm will produce; used to serialize runtime switches. */
const warmingFrameworks = new Map<string, FullstackFramework>();

/**
 * Why a project has no live sandbox, kept so the gates can say it.
 *
 * `skippedGate` reported "no live sandbox for this project" and stopped there.
 * The cause was always known — the create threw, the dev server never answered
 * — and was logged at the moment it happened, then dropped. The model was left
 * with the one fact it could do nothing with, which is the same failure fixed
 * at the gate boundary in 9d95fd5 and at the repair loops in e40a458, one level
 * further down.
 *
 * Time-limited: a reason from half an hour ago describes a different attempt,
 * and a confidently stale explanation is worse than none.
 */
const sandboxFailures = new Map<string, { reason: string; at: number }>();
const SANDBOX_FAILURE_TTL_MS = 30 * 60 * 1000;

function recordSandboxFailure(projectId: string, reason: string): void {
  sandboxFailures.set(projectId, { reason: reason.slice(0, 600), at: Date.now() });
}

function clearSandboxFailure(projectId: string): void {
  sandboxFailures.delete(projectId);
}

function lastSandboxFailure(projectId: string): string | undefined {
  const entry = sandboxFailures.get(projectId);
  if (!entry) return undefined;
  if (Date.now() - entry.at > SANDBOX_FAILURE_TTL_MS) {
    sandboxFailures.delete(projectId);
    return undefined;
  }
  return entry.reason;
}

/**
 * Polls the preview URL until it responds or the timeout elapses. The dev
 * server is started in the background with no readiness signal, so without
 * this we'd hand the user a URL that may still be 404ing/connection-refused.
 * Any HTTP response (even an error status) means the server is up and routing.
 */
/**
 * Did a DEV SERVER answer this request — whatever it thinks of the page?
 *
 * Only a gateway status means "nothing is listening yet": E2B's edge answers
 * 502 for a port no process has opened (e2b-dev/E2B#863), and 503/504 are the
 * same family. A 500 is the opposite: the server is up and the APP failed to
 * render — Next.js answers 500 for a component that throws. This used to read
 * `status < 500`, so a page that crashed made a running server look absent.
 * Measured on 2026-12-23 with the runFastBuild test-bed: every write waited
 * out the full readiness window (~90 s), the dev server was "restarted" twice
 * (which cannot fix an app bug and failed EADDRINUSE locally), a SECOND
 * sandbox was created as a fallback — a second bill on E2B — and the build
 * ended recording the page as "not checked" instead of the crash it was.
 */
export function devServerAnswered(status: number): boolean {
  return status !== 502 && status !== 503 && status !== 504;
}

async function waitForServerReady(url: string, framework: FullstackFramework): Promise<boolean> {
  const deadline = Date.now() + readyPollTimeoutMs(framework);
  while (Date.now() < deadline) {
    try {
      // The deadline above is only re-checked between iterations, so an
      // unbounded fetch here would hang this loop (and the whole sandbox
      // acquisition) indefinitely — E2B's edge can accept the connection for a
      // still-booting sandbox and then never respond. Bounded by the framework's
      // probe timeout AND by what is left of the overall budget, so a probe can
      // neither outlive the deadline nor abort before a legitimately slow
      // server-rendered route answers (see readyProbeTimeoutMs). A timeout just
      // means "not ready yet", which the catch below handles as keep-polling.
      const remainingMs = deadline - Date.now();
      const probeMs = Math.max(1_000, Math.min(readyProbeTimeoutMs(framework), remainingMs));
      const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(probeMs) });
      if (devServerAnswered(res.status)) return true;
    } catch {
      // Connection refused / not yet listening / probe timed out — keep polling
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_INTERVAL_MS));
  }
  return false;
}

const VITE_CONFIG_FILENAMES = ["vite.config.ts", "vite.config.js"];

// Injected into the generated vite.config.ts server block so the E2B preview
// works end to end:
//  - allowedHosts: Vite 5+ rejects requests from hosts it doesn't recognize,
//    but E2B serves the preview from a dynamic `*.e2b.app` subdomain.
//  - hmr.clientPort 443 + protocol wss: the preview iframe loads over HTTPS,
//    but Vite otherwise advertises `ws://localhost:5173` for HMR — the browser
//    can't reach that, so live-reload silently dies. Pinning the client to the
//    public HTTPS port makes HMR connect back through E2B's TLS endpoint.
const HMR_SNIPPET = "hmr: { clientPort: 443, protocol: 'wss' },";
const ALLOWED_HOSTS_SNIPPET = "allowedHosts: true,";

/**
 * Forces the generated vite.config.ts to be E2B-preview-safe. The LLM doesn't
 * reliably emit `allowedHosts`/`hmr` (it often writes a custom `server: {}`
 * block with just a proxy), so every write is patched in-place here, injecting
 * only the pieces that are missing and preserving everything else the LLM set.
 */
/**
 * Guarantee the app's entry point still loads the stylesheet.
 *
 * The template bakes an `src/index.tsx` that imports `./styles.css`, which is
 * where every Tailwind class and design token comes from. But `src/index.tsx`
 * is deliberately NOT in BAKED_FILES — the model has to be able to wrap the app
 * in providers (QueryClientProvider, AuthProvider, a router). So it rewrites
 * that file, and when its version omits the stylesheet import the whole app
 * renders completely unstyled: bare text stacked down the page, no layout.
 *
 * Adding it to BAKED_FILES would fix the styling and break the providers. So
 * the import is re-inserted instead, leaving everything else the model wrote
 * untouched. Same shape as patchViteConfig above: repair the generated file
 * rather than forbid it.
 */
function patchEntryStylesheet(
  files: Record<string, string>,
  log: PreviewLogCallback,
  /**
   * Which template this sandbox is running.
   *
   * Required rather than defaulted, so a new caller has to say. The four names
   * below are Vite entry points and nothing else: on `nextjs` the entry point
   * is `app/layout.tsx`, which imports `./globals.css` itself, and
   * `src/styles.css` does not exist in that template at all
   * (`template-nextjs-ubuntu.ts` writes `app/globals.css`). So on 2026-12-14
   * this function was adding a broken import to a file Next.js never compiles,
   * four times on one build. `src/index.tsx` existing on a Next.js project is
   * either the parser inventing it — now fixed at the source — or the model
   * ignoring a prompt that forbids it; neither is a reason to write a stylesheet
   * import for a stylesheet that is not there.
   */
  framework: FullstackFramework,
): void {
  if (framework !== "react") return;
  for (const filename of ["src/index.tsx", "src/main.tsx", "src/index.jsx", "src/main.jsx"]) {
    const content = files[filename];
    if (content === undefined) continue;
    // Any form of the stylesheet import counts — './styles.css', 'src/styles.css',
    // or a different sheet the model brought itself.
    if (/import\s+['"][^'"]*\.css['"]/.test(content)) return;

    const lines = content.split("\n");
    // Place it after the last top-level import so it can't land above a
    // directive like "use client" or inside a comment block.
    let lastImport = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*import\s/.test(lines[i] ?? "")) lastImport = i;
    }
    const importLine = "import './styles.css'";
    lines.splice(lastImport + 1, 0, importLine);
    files[filename] = lines.join("\n");
    log(`Re-added the stylesheet import to ${filename} — without it the app renders unstyled`);
    logger.warn({ filename }, "[e2b] generated entry point dropped the stylesheet import — re-added");
    return;
  }
}

function patchViteConfig(files: Record<string, string>, log: PreviewLogCallback): void {
  for (const filename of VITE_CONFIG_FILENAMES) {
    const content = files[filename];
    if (content === undefined) continue;

    const needsAllowedHosts = !/allowedHosts/.test(content);
    const needsHmr = !/\bhmr\s*:/.test(content);
    if (!needsAllowedHosts && !needsHmr) return;

    const additions = [
      needsAllowedHosts ? ALLOWED_HOSTS_SNIPPET : null,
      needsHmr ? HMR_SNIPPET : null,
    ].filter(Boolean);

    let patched: string;
    if (/server\s*:\s*\{/.test(content)) {
      patched = content.replace(
        /server\s*:\s*\{/,
        (m) => `${m}\n    ${additions.join("\n    ")}`,
      );
    } else if (/defineConfig\(\s*\{/.test(content)) {
      patched = content.replace(
        /defineConfig\(\s*\{/,
        (m) => `${m}\n  server: { ${additions.join(" ")} },`,
      );
    } else {
      continue;
    }

    log(`Patched ${filename} for E2B preview (${additions.length} setting(s) injected)`);
    files[filename] = patched;
    return;
  }
}

/**
 * Guarantee generated Node backend servers have WebSocket polyfill available.
 * Node.js < 22 (the E2B runtime) does not have native WebSocket support enabled
 * by default, which causes @supabase/supabase-js RealtimeClient to throw:
 * "Node.js 20 detected without native WebSocket support."
 */
function patchServerWebSocket(files: Record<string, string>, log: PreviewLogCallback): void {
  const serverIndex = files["src/server/index.ts"];
  if (!serverIndex) return;
  if (serverIndex.includes("globalThis.WebSocket") || serverIndex.includes("global.WebSocket")) return;

  const polyfillHeader = [
    "// Polyfill WebSocket for Node.js 20 runtime (required by @supabase/supabase-js RealtimeClient)",
    "if (typeof (globalThis as any).WebSocket === 'undefined') {",
    "  try {",
    "    const _wsModule = await import('ws');",
    "    (globalThis as any).WebSocket = (_wsModule as any).default || _wsModule;",
    "  } catch {",
    "    (globalThis as any).WebSocket = class WebSocket {};",
    "  }",
    "}",
    "",
  ].join("\n");

  files["src/server/index.ts"] = polyfillHeader + serverIndex;
  log("Injected WebSocket runtime polyfill into src/server/index.ts");
}

// The preview template already ships known-good versions of these files (with
// the right Vite host/allowedHosts/HMR config and pre-installed node_modules).
// Overwriting them with LLM-generated copies is what broke the preview: a bad
// vite.config restarts/crashes Vite, and a different package.json triggers a
// runtime `npm install` that disrupts the already-running dev server ("no
// service on port 5173"). So we never write these into the sandbox — the model
// only contributes src/** app files on top of the baked baseline.
const BAKED_FILES = new Set([
  "package.json",
  "package-lock.json",
  "bun.lockb",
  // React/Vite template config — must not be overwritten (allowedHosts/HMR would break)
  "vite.config.ts",
  "vite.config.js",
  "tsconfig.json",
  "tsconfig.node.json",
  "index.html",
  // Vitest config + its jest-dom setup file. The model writes test files, not
  // the harness they run in: a rewritten vitest.config.ts loses the jsdom
  // environment and the @ alias, and every component test then fails on
  // something that has nothing to do with the code under test.
  "vitest.config.ts",
  "vitest.config.js",
  "vitest.setup.ts",
  // Next.js template config and shadcn CLI contract
  "next.config.ts",
  "postcss.config.mjs",
  "components.json",
  "app/providers.tsx",
  "next.config.js",
  "next.config.mjs",
  // TanStack Start / Vinxi config (controls server port — must stay as baked)
  "app.config.ts",
  // The model emits an empty .env; we write the real one (with the preview
  // Supabase creds) ourselves, before the dev server starts, in writePreviewEnv().
  ".env",
  ".env.example",
  // Foundation utility files — the LLM imports these but must not overwrite them.
  "src/lib/utils.ts",
  "src/lib/queryClient.ts",
  // Tailwind v4 design token stylesheet — the LLM generates v3 syntax (@tailwind base)
  // which breaks the @tailwindcss/vite v4 plugin. Baked file has correct v4 CSS.
  "src/styles.css",
  // Next.js equivalent (root-level lib, no src/ prefix)
  "lib/utils.ts",
  "lib/queryClient.ts",
  // shadcn-style primitives are template-owned; add new ones with the shadcn CLI.
  "components/ui/avatar.tsx",
  "components/ui/badge.tsx",
  "components/ui/button.tsx",
  "components/ui/card.tsx",
  "components/ui/dialog.tsx",
  "components/ui/input.tsx",
  "components/ui/separator.tsx",
  "components/ui/table.tsx",
  "components/ui/tabs.tsx",
  "src/components/ui/avatar.tsx",
  "src/components/ui/badge.tsx",
  "src/components/ui/button.tsx",
  "src/components/ui/card.tsx",
  "src/components/ui/dialog.tsx",
  "src/components/ui/input.tsx",
  "src/components/ui/separator.tsx",
  "src/components/ui/table.tsx",
  "src/components/ui/tabs.tsx",
  // The Next.js root stylesheet owns Tailwind v4 imports and design tokens.
  "app/globals.css",
  "src/app/globals.css",
]);

/**
 * A project's own environment variables, decrypted.
 *
 * Values are AES-256-GCM at rest (see env-crypto). A row that cannot be
 * decrypted is skipped rather than failing the whole preview: one unreadable
 * variable should not cost the app the rest of its configuration.
 */
async function loadProjectEnvVars(projectId: string): Promise<{ key: string; value: string }[]> {
  try {
    const rows = await db
      .select({
        key: projectEnvVars.key,
        environment: projectEnvVars.environment,
        encryptedValue: projectEnvVars.encryptedValue,
        iv: projectEnvVars.iv,
        tag: projectEnvVars.tag,
      })
      .from(projectEnvVars)
      .where(eq(projectEnvVars.projectId, projectId));

    // The same key may exist per environment — the unique index is on
    // (projectId, environment, key) — so a project can hold three values for
    // one name. The preview runs the app as it would run live, so production
    // wins, then staging, then development. Without an explicit order this
    // came down to whichever row the database returned last.
    const RANK: Record<string, number> = { production: 3, staging: 2, development: 1 };
    const best = new Map<string, { rank: number; value: string }>();
    for (const row of rows) {
      let value: string;
      try {
        value = decrypt({ encrypted: row.encryptedValue, iv: row.iv, tag: row.tag });
      } catch (err) {
        logger.warn({ projectId, key: row.key, err }, "[e2b] could not decrypt a project variable");
        continue;
      }
      const rank = RANK[row.environment] ?? 0;
      const held = best.get(row.key);
      if (!held || rank > held.rank) best.set(row.key, { rank, value });
    }
    return [...best.entries()].map(([key, { value }]) => ({ key, value }));
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] could not read project variables");
    return [];
  }
}

/**
 * Preview variables handed to the dev and backend PROCESSES rather than written
 * to a file, keyed by sandbox id. Filled only for a driver whose directory is
 * the user's own folder (`SandboxDriver.userOwnsDirectory`); on E2B the `.env`
 * file is written exactly as before and this map stays empty.
 */
const processOnlyPreviewEnv = new Map<string, Record<string, string>>();

/** `KEY=value` lines → a record. `export KEY=value` is accepted; comments and blanks are not lines. */
export function parseEnvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (line === "" || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = line.slice(at + 1);
  }
  return out;
}

/**
 * The preview variables a process in the user's folder should receive: ours,
 * minus every name the user's own `.env` or `.env.local` already defines.
 *
 * A process variable OUTRANKS a `.env` file in both Vite and Next.js, so
 * passing ours unfiltered would silently replace the user's `JWT_SECRET` or
 * Supabase URL for as long as the preview runs. The user's file wins.
 */
export function previewEnvForUserDirectory(
  ours: Record<string, string>,
  userFiles: readonly string[],
): { vars: Record<string, string>; keptUserNames: string[] } {
  const userNames = new Set<string>();
  for (const text of userFiles) for (const k of Object.keys(parseEnvLines(text))) userNames.add(k);
  const vars: Record<string, string> = {};
  const keptUserNames: string[] = [];
  for (const [k, v] of Object.entries(ours)) {
    if (userNames.has(k)) keptUserNames.push(k);
    else vars[k] = v;
  }
  return { vars, keptUserNames };
}

/**
 * Writes the preview `.env` with the Supabase credentials the generated app
 * needs to initialise its client. Must run BEFORE the dev server starts — Vite
 * only reads VITE_* env at startup, so injecting after boot wouldn't take.
 * No-op if no preview Supabase project is configured.
 */
export async function writePreviewEnv(sandbox: SandboxHandle, projectId: string, log: PreviewLogCallback): Promise<void> {
  // Prefer the USER'S own connected Supabase project (set per-project at build
  // start) over the shared preview project — so each user's app runs on their
  // own database. The anon key is public/RLS-safe.
  const override = projectPreviewEnv.get(projectId);
  let url = override?.url ?? config.PREVIEW_SUPABASE_URL;
  let anon = override?.anonKey ?? config.PREVIEW_SUPABASE_ANON_KEY;
  if (override) log("Using the project owner's connected Supabase for the preview");

  // SAFETY: never point a generated preview app at Lampcode's OWN Supabase
  // project — test sign-ups/data would pollute the real product. Drop it.
  if (url && config.SUPABASE_URL && url === config.SUPABASE_URL) {
    logger.error({ url }, "[e2b] REFUSING preview Supabase = platform SUPABASE_URL (data-safety)");
    log("⚠️ Preview Supabase = platform Supabase — skipping Supabase env. Use a separate preview project.");
    url = undefined;
    anon = undefined;
  }

  // ONLY from the user's own connected project — never a shared one. G1,
  // 2026-10-17: a service-role key bypasses RLS, and the shared preview project
  // sits behind every user's preview at once, so handing that key to generated
  // code meant any app could reach any other user's preview rows. The shared
  // key no longer exists in config at all, so this can only ever be the key for
  // the same project `override.url` points at, which the person connected
  // themselves and whose schema we apply for them.
  const serviceKey = override?.serviceKey;
  const mongoUri = config.PREVIEW_MONGODB_URI;

  // VITE_* → frontend (import.meta.env); plain keys → Node backend (process.env
  // via tsx --env-file). SERVICE/JWT/MONGO keys have NO VITE_ prefix, so Vite
  // never exposes them to the browser. A JWT secret is always provided so
  // MongoDB apps can do custom auth.
  let env = "";
  if (url && anon) {
    env +=
      `VITE_SUPABASE_URL=${url}\nVITE_SUPABASE_ANON_KEY=${anon}\n` +
      // NEXT_PUBLIC_* is not a nicety: it is the ONLY way Next.js exposes a
      // value to the browser, and `nextjs` is DEFAULT_BUILD_FRAMEWORK. The
      // prompt has told every Next.js build to read
      // NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY
      // (NEXTJS_DATABASE_INSTRUCTIONS) while this writer emitted only the Vite
      // spelling, so a model that followed the contract exactly got an app
      // that could not see its own database and honestly rendered a "connect
      // Supabase" setup state instead. Prompt-vs-reality drift, bite 4, on the
      // default framework. Written for every framework rather than branching:
      // an unread variable costs nothing, and a missing one costs the build.
      `NEXT_PUBLIC_SUPABASE_URL=${url}\nNEXT_PUBLIC_SUPABASE_ANON_KEY=${anon}\n` +
      `SUPABASE_URL=${url}\nSUPABASE_ANON_KEY=${anon}\n` +
      (serviceKey ? `SUPABASE_SERVICE_KEY=${serviceKey}\nSUPABASE_SERVICE_ROLE_KEY=${serviceKey}\n` : "");
    if (serviceKey) log("Backend has service-role access to your own Supabase project");
  }
  if (mongoUri) {
    env += `MONGODB_URI=${mongoUri}\n`;
    log("Backend has a MongoDB connection (MONGODB_URI)");
  }
  // Stable per-project secret for custom (MongoDB) JWT auth.
  env += `JWT_SECRET=lampcode_${projectId}\n`;

  // The project's OWN variables, last so they win on a name clash: the person
  // set them deliberately for their own app, and the platform defaults are
  // only defaults.
  //
  // These were stored and never used. A key saved in project settings reached
  // the database and stopped there — e2b-service never read the table — so
  // every generated app that needed one ran without it, silently. That covers
  // the AI-agent path the template ships crewai, langgraph and
  // langchain-anthropic for: all installed, none of them able to authenticate.
  const ownVars = await loadProjectEnvVars(projectId);
  if (ownVars.length > 0) {
    for (const { key, value } of ownVars) env += `${key}=${value}\n`;
    log(`Injected ${ownVars.length} project variable(s) from your settings`);
  }

  if (!env.trim()) {
    log("No preview DB configured — skipping .env injection");
    return;
  }
  // Remember the values, not the names: `shell` redacts its output against
  // these by exact match. A short value is skipped by the redactor itself.
  const rememberSecrets = (values: Iterable<string>): void => {
    const injected = new Set<string>();
    for (const raw of values) {
      const value = raw.trim();
      if (value.length >= 8) injected.add(value);
    }
    sandboxSecrets.set(projectId, injected);
  };

  // The user's own folder: never write into it. See `userOwnsDirectory`.
  if (sandboxDriver().userOwnsDirectory) {
    const userFiles: string[] = [];
    for (const name of [".env", ".env.local"]) {
      const path = `${sandbox.projectDir}/${name}`;
      try {
        if (await sandbox.files.exists(path)) userFiles.push(await sandbox.files.read(path));
      } catch (err) {
        logger.warn({ err, path }, "[e2b] could not read the user's env file; its names are treated as unknown");
      }
    }
    const { vars, keptUserNames } = previewEnvForUserDirectory(parseEnvLines(env), userFiles);
    processOnlyPreviewEnv.set(sandbox.sandboxId, vars);
    rememberSecrets(Object.values(vars));
    log(
      `Preview variables passed to the dev server directly — your .env was not touched` +
        (keptUserNames.length > 0 ? ` (your own value kept for ${keptUserNames.join(", ")})` : ""),
    );
    return;
  }

  try {
    await sandbox.files.write(`${sandbox.projectDir}/.env`, env);
    rememberSecrets(Object.values(parseEnvLines(env)));
    log("Injected preview Supabase credentials into .env");
  } catch (err) {
    logger.warn({ err }, "[e2b] Failed to write preview .env");
  }
}

/**
 * Strip `baseUrl` from the sandbox's tsconfig.json.
 *
 * The template bakes `"baseUrl": "."`, and it installs TypeScript globally at
 * image-build time, which now resolves to a version where that option was
 * REMOVED. So `tsc --noEmit` fails on the config itself with TS5102 and never
 * reaches the app's code — which is why runTypeCheck has been reporting one
 * config error and nothing else on every build, missing real type errors
 * (including missing-module errors) entirely.
 *
 * `paths` still resolves without `baseUrl` under `moduleResolution: "bundler"`,
 * so dropping it is the whole fix. Done at runtime rather than only in
 * template.ts so it takes effect without an E2B template rebuild; template.ts
 * is corrected too, for the next rebuild.
 *
 * tsconfig.json is in BAKED_FILES, so this deliberately writes it directly
 * rather than going through writeFiles().
 */
async function patchSandboxTsconfig(sandbox: SandboxHandle, log: PreviewLogCallback): Promise<void> {
  const path = `${sandbox.projectDir}/tsconfig.json`;
  try {
    const raw = await sandbox.files.read(path);
    const parsed = JSON.parse(raw) as { compilerOptions?: Record<string, unknown> };
    if (parsed.compilerOptions?.["baseUrl"] === undefined) return; // already fine
    delete parsed.compilerOptions["baseUrl"];
    await sandbox.files.write(path, JSON.stringify(parsed, null, 2));
    log("Removed tsconfig baseUrl (removed in current TypeScript)");
  } catch (err) {
    // Never fail a build over this — the type check degrades to what it
    // already does today rather than the preview not coming up.
    logger.warn({ err }, "[e2b] could not patch tsconfig.json");
  }
}

/**
 * Ambient module declarations for non-code imports (CSS, images, fonts).
 *
 * The template's own `src/index.tsx` does `import './styles.css'`, which is
 * normal Vite and normal at runtime, but TypeScript has no idea what a `.css`
 * module is without a declaration and reports TS2882 for it. Nothing caught
 * this before because tsc was failing on the config (see patchSandboxTsconfig)
 * and never reached any code; with that fixed, this became the first error on
 * EVERY build — in a file the fix loop cannot repair, because the problem is a
 * missing declaration rather than anything wrong with the import.
 *
 * Lives under src/ because the baked tsconfig has `include: ["src"]`.
 */
const VITE_ENV_DTS = `/// <reference types="vite/client" />
declare module '*.css';
declare module '*.scss';
declare module '*.sass';
declare module '*.less';
declare module '*.svg';
declare module '*.png';
declare module '*.jpg';
declare module '*.jpeg';
declare module '*.gif';
declare module '*.webp';
declare module '*.avif';
declare module '*.woff';
declare module '*.woff2';
`;

/**
 * Vite's error overlay, taken off the screen and left in the DOM.
 *
 * MEASURED 2026-10-18. A person watching their build met a full-screen red
 * stack trace — "Failed to resolve import ./pages/HomePage" — next to a chat
 * message saying the app was complete. Raw Vite internals are not an answer to
 * give anybody.
 *
 * It must STAY IN THE DOM. `check_page` detects a module-resolution failure by
 * querying `vite-error-overlay` and reading its shadow root, and the comment
 * there records why: such a failure never reaches the console as an error, so
 * that element is the only evidence there is. `server.hmr.overlay: false`
 * removes the element and would blind the strongest page check in the product
 * in order to fix a cosmetic problem. `display: none` changes nothing for
 * `querySelector` or `textContent`.
 *
 * Written at RUNTIME rather than only baked into the image, for the same
 * reason `VITE_ENV_DTS` is: every sandbox already running gets it, and nothing
 * waits on a template rebuild. `template.ts` carries the identical rule so a
 * future image has it from the start — the two are kept in sync deliberately,
 * exactly as that file's own comment instructs.
 */
const OVERLAY_HIDE_STYLE = "<style>vite-error-overlay{display:none !important}</style>";

async function hideViteOverlay(sandbox: SandboxHandle, framework: FullstackFramework): Promise<void> {
  // A Next.js app has no index.html and no vite-error-overlay, so there is
  // nothing to hide. Without this check the read below threw ENOENT on EVERY
  // write to a Next.js sandbox and logged a warning about a failure that had
  // not happened — and DEFAULT_BUILD_FRAMEWORK is nextjs, so that was most
  // builds. A log line that fires on the normal path trains everyone to
  // ignore the log.
  if (framework === "nextjs") return;
  try {
    const path = `${sandbox.projectDir}/index.html`;
    const html = await sandbox.files.read(path);
    if (typeof html !== "string" || html.includes("vite-error-overlay")) return;
    await sandbox.files.write(path, html.replace("</head>", `  ${OVERLAY_HIDE_STYLE}\n  </head>`));
  } catch (err) {
    // Never fatal. The overlay showing is a bad experience; a sandbox that
    // fails to start because of a cosmetic patch is a worse one.
    logger.warn({ err }, "[e2b] could not hide the Vite error overlay");
  }
}

const PREBAKED_UI_PRIMITIVES: Record<string, string> = {"components/ui/avatar.tsx": "import * as React from 'react'\nimport * as AvatarPrimitive from '@radix-ui/react-avatar'\nimport { cn } from '@/lib/utils'\n\nconst Avatar = React.forwardRef<\n  React.ElementRef<typeof AvatarPrimitive.Root>,\n  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Root>\n>(({ className, ...props }, ref) => (\n  <AvatarPrimitive.Root\n    ref={ref}\n    className={cn('relative flex h-10 w-10 shrink-0 overflow-hidden rounded-full', className)}\n    {...props}\n  />\n))\nAvatar.displayName = AvatarPrimitive.Root.displayName\n\nconst AvatarImage = React.forwardRef<\n  React.ElementRef<typeof AvatarPrimitive.Image>,\n  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Image>\n>(({ className, ...props }, ref) => (\n  <AvatarPrimitive.Image\n    ref={ref}\n    className={cn('aspect-square h-full w-full', className)}\n    {...props}\n  />\n))\nAvatarImage.displayName = AvatarPrimitive.Image.displayName\n\nconst AvatarFallback = React.forwardRef<\n  React.ElementRef<typeof AvatarPrimitive.Fallback>,\n  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Fallback>\n>(({ className, ...props }, ref) => (\n  <AvatarPrimitive.Fallback\n    ref={ref}\n    className={cn(\n      'flex h-full w-full items-center justify-center rounded-full bg-muted font-medium text-xs',\n      className\n    )}\n    {...props}\n  />\n))\nAvatarFallback.displayName = AvatarPrimitive.Fallback.displayName\n\nexport { Avatar, AvatarImage, AvatarFallback }\n", "components/ui/badge.tsx": "import * as React from 'react'\nimport { cva, type VariantProps } from 'class-variance-authority'\nimport { cn } from '@/lib/utils'\n\nconst badgeVariants = cva(\n  'inline-flex items-center rounded-md border px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',\n  {\n    variants: {\n      variant: {\n        default: 'border-transparent bg-primary text-primary-foreground shadow hover:bg-primary/80',\n        secondary: 'border-transparent bg-secondary text-secondary-foreground hover:bg-secondary/80',\n        destructive: 'border-transparent bg-destructive text-destructive-foreground shadow hover:bg-destructive/80',\n        outline: 'text-foreground',\n        success: 'border-transparent bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/20',\n      },\n    },\n    defaultVariants: {\n      variant: 'default',\n    },\n  }\n)\n\nexport interface BadgeProps\n  extends React.HTMLAttributes<HTMLDivElement>,\n    VariantProps<typeof badgeVariants> {}\n\nfunction Badge({ className, variant, ...props }: BadgeProps) {\n  return <div className={cn(badgeVariants({ variant }), className)} {...props} />\n}\n\nexport { Badge, badgeVariants }\n", "components/ui/button.tsx": "import * as React from 'react'\nimport { Slot } from '@radix-ui/react-slot'\nimport { cva, type VariantProps } from 'class-variance-authority'\nimport { cn } from '@/lib/utils'\n\nconst buttonVariants = cva(\n  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0',\n  {\n    variants: {\n      variant: {\n        default: 'bg-primary text-primary-foreground shadow hover:bg-primary/90',\n        destructive: 'bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90',\n        outline: 'border border-input bg-background shadow-sm hover:bg-accent hover:text-accent-foreground',\n        secondary: 'bg-secondary text-secondary-foreground shadow-sm hover:bg-secondary/80',\n        ghost: 'hover:bg-accent hover:text-accent-foreground',\n        link: 'text-primary underline-offset-4 hover:underline',\n      },\n      size: {\n        default: 'h-9 px-4 py-2',\n        sm: 'h-8 rounded-md px-3 text-xs',\n        lg: 'h-10 rounded-md px-8',\n        icon: 'h-9 w-9',\n      },\n    },\n    defaultVariants: {\n      variant: 'default',\n      size: 'default',\n    },\n  }\n)\n\nexport interface ButtonProps\n  extends React.ButtonHTMLAttributes<HTMLButtonElement>,\n    VariantProps<typeof buttonVariants> {\n  asChild?: boolean\n}\n\nconst Button = React.forwardRef<HTMLButtonElement, ButtonProps>(\n  ({ className, variant, size, asChild = false, ...props }, ref) => {\n    const Comp = asChild ? Slot : 'button'\n    return (\n      <Comp\n        className={cn(buttonVariants({ variant, size, className }))}\n        ref={ref}\n        {...props}\n      />\n    )\n  }\n)\nButton.displayName = 'Button'\n\nexport { Button, buttonVariants }\n", "components/ui/card.tsx": "import * as React from 'react'\nimport { cn } from '@/lib/utils'\n\nconst Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(\n  ({ className, ...props }, ref) => (\n    <div\n      ref={ref}\n      className={cn('rounded-xl border border-border/80 bg-card text-card-foreground shadow-sm', className)}\n      {...props}\n    />\n  )\n)\nCard.displayName = 'Card'\n\nconst CardHeader = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(\n  ({ className, ...props }, ref) => (\n    <div ref={ref} className={cn('flex flex-col space-y-1.5 p-6', className)} {...props} />\n  )\n)\nCardHeader.displayName = 'CardHeader'\n\nconst CardTitle = React.forwardRef<HTMLHeadingElement, React.HTMLAttributes<HTMLHeadingElement>>(\n  ({ className, ...props }, ref) => (\n    <h3 ref={ref} className={cn('font-semibold leading-none tracking-tight text-lg', className)} {...props} />\n  )\n)\nCardTitle.displayName = 'CardTitle'\n\nconst CardDescription = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLParagraphElement>>(\n  ({ className, ...props }, ref) => (\n    <p ref={ref} className={cn('text-sm text-muted-foreground', className)} {...props} />\n  )\n)\nCardDescription.displayName = 'CardDescription'\n\nconst CardContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(\n  ({ className, ...props }, ref) => (\n    <div ref={ref} className={cn('p-6 pt-0', className)} {...props} />\n  )\n)\nCardContent.displayName = 'CardContent'\n\nconst CardFooter = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(\n  ({ className, ...props }, ref) => (\n    <div ref={ref} className={cn('flex items-center p-6 pt-0', className)} {...props} />\n  )\n)\nCardFooter.displayName = 'CardFooter'\n\nexport { Card, CardHeader, CardFooter, CardTitle, CardDescription, CardContent }\n", "components/ui/dialog.tsx": "import * as React from 'react'\nimport * as DialogPrimitive from '@radix-ui/react-dialog'\nimport { X } from 'lucide-react'\nimport { cn } from '@/lib/utils'\n\nconst Dialog = DialogPrimitive.Root\nconst DialogTrigger = DialogPrimitive.Trigger\nconst DialogPortal = DialogPrimitive.Portal\nconst DialogClose = DialogPrimitive.Close\n\nconst DialogOverlay = React.forwardRef<\n  React.ElementRef<typeof DialogPrimitive.Overlay>,\n  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>\n>(({ className, ...props }, ref) => (\n  <DialogPrimitive.Overlay\n    ref={ref}\n    className={cn(\n      'fixed inset-0 z-50 bg-black/80 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',\n      className\n    )}\n    {...props}\n  />\n))\nDialogOverlay.displayName = DialogPrimitive.Overlay.displayName\n\nconst DialogContent = React.forwardRef<\n  React.ElementRef<typeof DialogPrimitive.Content>,\n  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>\n>(({ className, children, ...props }, ref) => (\n  <DialogPortal>\n    <DialogOverlay />\n    <DialogPrimitive.Content\n      ref={ref}\n      className={cn(\n        'fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 border bg-background p-6 shadow-lg duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:slide-out-to-left-1/2 data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%] sm:rounded-lg',\n        className\n      )}\n      {...props}\n    >\n      {children}\n      <DialogPrimitive.Close className=\"absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground\">\n        <X className=\"h-4 w-4\" />\n        <span className=\"sr-only\">Close</span>\n      </DialogPrimitive.Close>\n    </DialogPrimitive.Content>\n  </DialogPortal>\n))\nDialogContent.displayName = DialogPrimitive.Content.displayName\n\nconst DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (\n  <div className={cn('flex flex-col space-y-1.5 text-center sm:text-left', className)} {...props} />\n)\nDialogHeader.displayName = 'DialogHeader'\n\nconst DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (\n  <div className={cn('flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2', className)} {...props} />\n)\nDialogFooter.displayName = 'DialogFooter'\n\nconst DialogTitle = React.forwardRef<\n  React.ElementRef<typeof DialogPrimitive.Title>,\n  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>\n>(({ className, ...props }, ref) => (\n  <DialogPrimitive.Title\n    ref={ref}\n    className={cn('text-lg font-semibold leading-none tracking-tight', className)}\n    {...props}\n  />\n))\nDialogTitle.displayName = DialogPrimitive.Title.displayName\n\nconst DialogDescription = React.forwardRef<\n  React.ElementRef<typeof DialogPrimitive.Description>,\n  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>\n>(({ className, ...props }, ref) => (\n  <DialogPrimitive.Description\n    ref={ref}\n    className={cn('text-sm text-muted-foreground', className)}\n    {...props}\n  />\n))\nDialogDescription.displayName = DialogPrimitive.Description.displayName\n\nexport {\n  Dialog,\n  DialogPortal,\n  DialogOverlay,\n  DialogTrigger,\n  DialogClose,\n  DialogContent,\n  DialogHeader,\n  DialogFooter,\n  DialogTitle,\n  DialogDescription,\n}\n", "components/ui/input.tsx": "import * as React from 'react'\nimport { cn } from '@/lib/utils'\n\nconst Input = React.forwardRef<HTMLInputElement, React.ComponentProps<'input'>>(\n  ({ className, type, ...props }, ref) => {\n    return (\n      <input\n        type={type}\n        className={cn(\n          'flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-sm',\n          className\n        )}\n        ref={ref}\n        {...props}\n      />\n    )\n  }\n)\nInput.displayName = 'Input'\n\nexport { Input }\n", "components/ui/separator.tsx": "import * as React from 'react'\nimport * as SeparatorPrimitive from '@radix-ui/react-separator'\nimport { cn } from '@/lib/utils'\n\nconst Separator = React.forwardRef<\n  React.ElementRef<typeof SeparatorPrimitive.Root>,\n  React.ComponentPropsWithoutRef<typeof SeparatorPrimitive.Root>\n>(({ className, orientation = 'horizontal', decorative = true, ...props }, ref) => (\n  <SeparatorPrimitive.Root\n    ref={ref}\n    decorative={decorative}\n    orientation={orientation}\n    className={cn(\n      'shrink-0 bg-border',\n      orientation === 'horizontal' ? 'h-[1px] w-full' : 'h-full w-[1px]',\n      className\n    )}\n    {...props}\n  />\n))\nSeparator.displayName = SeparatorPrimitive.Root.displayName\n\nexport { Separator }\n", "components/ui/table.tsx": "import * as React from 'react'\nimport { cn } from '@/lib/utils'\n\nconst Table = React.forwardRef<HTMLTableElement, React.HTMLAttributes<HTMLTableElement>>(\n  ({ className, ...props }, ref) => (\n    <div className=\"relative w-full overflow-auto\">\n      <table ref={ref} className={cn('w-full caption-bottom text-sm', className)} {...props} />\n    </div>\n  )\n)\nTable.displayName = 'Table'\n\nconst TableHeader = React.forwardRef<HTMLTableSectionElement, React.HTMLAttributes<HTMLTableSectionElement>>(\n  ({ className, ...props }, ref) => <thead ref={ref} className={cn('[&_tr]:border-b', className)} {...props} />\n)\nTableHeader.displayName = 'TableHeader'\n\nconst TableBody = React.forwardRef<HTMLTableSectionElement, React.HTMLAttributes<HTMLTableSectionElement>>(\n  ({ className, ...props }, ref) => (\n    <tbody ref={ref} className={cn('[&_tr:last-child]:border-0', className)} {...props} />\n  )\n)\nTableBody.displayName = 'TableBody'\n\nconst TableFooter = React.forwardRef<HTMLTableSectionElement, React.HTMLAttributes<HTMLTableSectionElement>>(\n  ({ className, ...props }, ref) => (\n    <tfoot ref={ref} className={cn('border-t bg-muted/50 font-medium [&>tr]:last:border-b-0', className)} {...props} />\n  )\n)\nTableFooter.displayName = 'TableFooter'\n\nconst TableRow = React.forwardRef<HTMLTableRowElement, React.HTMLAttributes<HTMLTableRowElement>>(\n  ({ className, ...props }, ref) => (\n    <tr\n      ref={ref}\n      className={cn(\n        'border-b transition-colors hover:bg-muted/50 data-[state=selected]:bg-muted',\n        className\n      )}\n      {...props}\n    />\n  )\n)\nTableRow.displayName = 'TableRow'\n\nconst TableHead = React.forwardRef<HTMLTableCellElement, React.ThHTMLAttributes<HTMLTableCellElement>>(\n  ({ className, ...props }, ref) => (\n    <th\n      ref={ref}\n      className={cn(\n        'h-10 px-4 text-left align-middle font-medium text-muted-foreground [&:has([role=checkbox])]:pr-0',\n        className\n      )}\n      {...props}\n    />\n  )\n)\nTableHead.displayName = 'TableHead'\n\nconst TableCell = React.forwardRef<HTMLTableCellElement, React.TdHTMLAttributes<HTMLTableCellElement>>(\n  ({ className, ...props }, ref) => (\n    <td ref={ref} className={cn('p-4 align-middle [&:has([role=checkbox])]:pr-0', className)} {...props} />\n  )\n)\nTableCell.displayName = 'TableCell'\n\nconst TableCaption = React.forwardRef<HTMLTableCaptionElement, React.HTMLAttributes<HTMLTableCaptionElement>>(\n  ({ className, ...props }, ref) => (\n    <caption ref={ref} className={cn('mt-4 text-sm text-muted-foreground', className)} {...props} />\n  )\n)\nTableCaption.displayName = 'TableCaption'\n\nexport {\n  Table,\n  TableHeader,\n  TableBody,\n  TableFooter,\n  TableHead,\n  TableRow,\n  TableCell,\n  TableCaption,\n}\n", "components/ui/tabs.tsx": "import * as React from 'react'\nimport * as TabsPrimitive from '@radix-ui/react-tabs'\nimport { cn } from '@/lib/utils'\n\nconst Tabs = TabsPrimitive.Root\n\nconst TabsList = React.forwardRef<\n  React.ElementRef<typeof TabsPrimitive.List>,\n  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>\n>(({ className, ...props }, ref) => (\n  <TabsPrimitive.List\n    ref={ref}\n    className={cn(\n      'inline-flex h-9 items-center justify-center rounded-lg bg-muted p-1 text-muted-foreground',\n      className\n    )}\n    {...props}\n  />\n))\nTabsList.displayName = TabsPrimitive.List.displayName\n\nconst TabsTrigger = React.forwardRef<\n  React.ElementRef<typeof TabsPrimitive.Trigger>,\n  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>\n>(({ className, ...props }, ref) => (\n  <TabsPrimitive.Trigger\n    ref={ref}\n    className={cn(\n      'inline-flex items-center justify-center whitespace-nowrap rounded-md px-3 py-1 text-sm font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow',\n      className\n    )}\n    {...props}\n  />\n))\nTabsTrigger.displayName = TabsPrimitive.Trigger.displayName\n\nconst TabsContent = React.forwardRef<\n  React.ElementRef<typeof TabsPrimitive.Content>,\n  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>\n>(({ className, ...props }, ref) => (\n  <TabsPrimitive.Content\n    ref={ref}\n    className={cn(\n      'mt-2 ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',\n      className\n    )}\n    {...props}\n  />\n))\nTabsContent.displayName = TabsPrimitive.Content.displayName\n\nexport { Tabs, TabsList, TabsTrigger, TabsContent }\n"};

async function patchSandboxTypeShims(
  sandbox: SandboxHandle,
  log: PreviewLogCallback,
  framework: FullstackFramework,
): Promise<void> {
  await hideViteOverlay(sandbox, framework);
  // vite-env.d.ts is Vite's own declaration file and means nothing to Next.js,
  // which brings its own next-env.d.ts. Writing it there was harmless; the
  // warning on failure was not, because it described a missing capability the
  // framework never needed.
  if (framework !== "nextjs") {
    try {
      await sandbox.files.write(`${sandbox.projectDir}/src/vite-env.d.ts`, VITE_ENV_DTS);
    } catch (err) {
      logger.warn({ err }, "[e2b] could not write src/vite-env.d.ts");
      log("Could not add asset type declarations — the type check may report CSS imports as errors");
    }
  }
  // WHERE the primitives belong depends on the framework, and this was
  // hard-coded to `src/`.
  //
  //   nextjs : `template-nextjs-ubuntu.ts` sets `"paths": { "@/*": ["./*"] }`
  //            and writes its own `cn()` to `/home/user/app/lib/utils.ts` —
  //            root-relative. So `@/components/ui/button` resolves to
  //            `./components/ui/button`, NOT `./src/...`.
  //   react  : `template.ts` sets `"paths": { "@/*": ["./src/*"] }`, so `src/`
  //            is correct there and stays.
  //
  // This mattered far more than the log line that led me here. The system
  // prompt tells the model on EVERY framework that `@/components/ui/*` is
  // pre-baked and free to import, and the Next.js template does NOT bake those
  // wrapper components — it installs the Radix dependencies and leaves the
  // shadcn wrappers to this repair. Writing them to `src/components/ui/` put
  // them where `@/` never looks, so on the DEFAULT framework a model that did
  // exactly what the prompt invited produced an import that could not resolve.
  // It also littered a `src/` tree into a project that has none, which
  // `detectFrameworkFromFiles` reads.
  //
  // tanstack is deliberately left on `src/`: its template defines no `@/` alias
  // at all and its tsconfig includes only `app/**/*`, so `@/components/ui/*`
  // resolves nowhere there. That is a separate bug in that template — the
  // prompt promises an alias the template never defines — and guessing a path
  // for it here would hide it rather than fix it.
  const uiRoot = framework === "nextjs" ? sandbox.projectDir : `${sandbox.projectDir}/src`;
  try {
    // Repair the shipped design foundation for existing and newly resumed sandboxes.
    for (const [relPath, content] of Object.entries(PREBAKED_UI_PRIMITIVES)) {
      const path = `${uiRoot}/${relPath}`;
      try {
        await sandbox.files.read(path);
      } catch {
        // Keep model-generated versions if present; supply only missing primitives.
        await sandbox.files.write(path, content);
      }
    }
  } catch (err) {
    logger.warn({ err }, "[e2b] could not write prebaked ui primitives");
  }
}

/** npm package name: optional @scope/, then the name. The first character is
 * deliberately narrower than the rest — a leading hyphen is not a legal npm
 * name, and a "package" called `-g` would be read by npm as a FLAG rather than
 * an operand. `--` is also passed on the command line below, so a name would
 * have to defeat both to be treated as an option.
 */
const NPM_NAME_RE = /^(@[a-z0-9~][a-z0-9-._~]*\/)?[a-z0-9~][a-z0-9-._~]*$/;
/** Most apps add a handful of libraries; a request for 30 is a runaway, not a build. */
const MAX_EXTRA_DEPS = 12;

/**
 * Install dependencies the generated app declares but the template doesn't ship.
 *
 * The model writes its package.json like any other file, but package.json is in
 * BAKED_FILES, so that declaration was silently dropped and nothing installed
 * it — an app importing `recharts` would build "successfully" and then fail to
 * resolve the import in the browser. The model was doing the right thing and
 * the system was throwing it away.
 *
 * Runtime `npm install` was removed from this service once before, because
 * installing into a RUNNING dev server crashed it ("no service on port 5173").
 * That reasoning still holds and is why this is called before the dev server
 * starts, never underneath a live one.
 *
 * Names are validated rather than passed through: they come from model output,
 * and npm's install syntax accepts URLs, git refs and local paths, none of
 * which should be reachable from here.
 */
/**
 * Bare package specifiers imported by the generated source.
 *
 * Reading the model's package.json was the only way a package got installed,
 * and on 2026-10-04 that proved too fragile to rely on: three builds imported
 * react-router-dom — which the prompt now asks for on any multi-view app — and
 * not one of them emitted a package.json to declare it. Vite then failed with
 * "Failed to resolve import", the preview never came up, and the app was dead
 * on arrival.
 *
 * So the declaration is no longer load-bearing. What the code actually imports
 * is the truth, and it is right there in the files we are about to write.
 *
 * Relative paths, the @/ alias and node: builtins are not packages. A scoped
 * name keeps two segments (@scope/pkg); everything else keeps one, so
 * "react-dom/client" resolves to the "react-dom" package.
 */
export function importedPackages(files: Record<string, string>): string[] {
  const found = new Set<string>();
  const SPEC_RE = /(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|(?:^|[^\w.])import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[^\w.])require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

  for (const [path, code] of Object.entries(files)) {
    if (!/\.(tsx?|jsx?|mts|mjs)$/.test(path)) continue;
    for (const m of code.matchAll(SPEC_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("@/")) continue;
      if (spec.startsWith("node:")) continue;
      const parts = spec.split("/");
      const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
      if (name && NPM_NAME_RE.test(name)) found.add(name);
    }
  }
  return [...found];
}

async function installExtraDependencies(
  sandbox: SandboxHandle,
  files: Record<string, string>,
  log: PreviewLogCallback,
): Promise<void> {
  // Two sources, union'd: what the model DECLARED, and what its code actually
  // IMPORTS. The second exists because the first is routinely absent — see
  // importedPackages. Either alone misses real cases, so take both.
  const declaredNames: string[] = [];
  const declared = files["package.json"];
  if (declared) {
    try {
      const parsed = JSON.parse(declared) as { dependencies?: Record<string, string> };
      declaredNames.push(...Object.keys(parsed.dependencies ?? {}));
    } catch {
      log("Generated package.json is not valid JSON — using its imports instead");
    }
  }
  const wantedNames = [...new Set([...declaredNames, ...importedPackages(files)])];
  if (wantedNames.length === 0) return;

  let already: Record<string, string> = {};
  try {
    const baked = JSON.parse(await sandbox.files.read(`${sandbox.projectDir}/package.json`)) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    // devDependencies count as installed. vitest, jsdom and testing-library all
    // live there, and a test file importing vitest would otherwise look like a
    // missing package on every single build that writes one.
    already = { ...baked.dependencies, ...baked.devDependencies };
  } catch {
    // Can't tell what's installed — installing everything the app asks for is
    // still better than installing nothing, and npm no-ops what's present.
  }

  const missing = wantedNames.filter((n) => !(n in already));
  const valid = missing.filter((n) => NPM_NAME_RE.test(n));
  const rejected = missing.filter((n) => !NPM_NAME_RE.test(n));
  if (rejected.length > 0) {
    logger.warn({ rejected }, "[e2b] refused to install packages with invalid names");
    log(`Skipped ${rejected.length} package(s) with unusable names.`);
  }
  if (valid.length === 0) return;

  const toInstall = valid.slice(0, MAX_EXTRA_DEPS);
  if (valid.length > toInstall.length) {
    log(`Installing the first ${MAX_EXTRA_DEPS} of ${valid.length} extra packages.`);
  }

  log(`Installing ${toInstall.length} extra package(s): ${toInstall.join(", ")}...`);
  try {
    await sandbox.commands.run(
      // --no-save keeps the baked package.json authoritative; --legacy-peer-deps
      // matches how the template installed its own deps (React 19 vs peers).
      // `--` ends option parsing, so everything after it is an operand even if
      // a name somehow got past NPM_NAME_RE.
      `npm install --no-save --legacy-peer-deps --prefer-offline --no-audit --no-fund --progress=false --loglevel=error -- ${toInstall.join(" ")}`,
      { cwd: sandbox.projectDir, timeoutMs: 180_000 },
    );
    log(`Installed: ${toInstall.join(", ")}`);
  } catch (err) {
    // A package that doesn't exist, or a registry hiccup. The app will fail on
    // that import and the user sees why, which beats failing the whole preview.
    logger.warn({ err, toInstall }, "[e2b] extra dependency install failed");
    log(`Could not install: ${toInstall.join(", ")}. Imports of those will fail.`);
  }
}

// NOTE: no runtime `npm install` follows this optional dependency installer.
// This bounded installer is the only post-generation npm install path; it does
// not replace template-owned manifests. Python requirements remain approval-gated.

/**
 * Runs inside the reference page. Kept as a source string because it is
 * serialised into a script that executes in the sandbox, not here.
 *
 * Verified against a realistic dark agency page before shipping: it recovered
 * the accent colour, both font families, the 76/42/22/17 type scale and the
 * section order — which is the whole vocabulary a "make it feel like this"
 * request actually needs.
 */
const PAGE_EXTRACTOR = `() => {
  const rgb = (s) => {
    const m = /rgba?\\(([\\d.]+),\\s*([\\d.]+),\\s*([\\d.]+)(?:,\\s*([\\d.]+))?\\)/.exec(s || "");
    if (!m) return null;
    if (m[4] !== undefined && parseFloat(m[4]) < 0.5) return null;   // ~transparent
    return [ +m[1], +m[2], +m[3] ];
  };
  const hex = (c) => "#" + c.map((n) => Math.round(n).toString(16).padStart(2, "0")).join("");
  const lum = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
  const bgCount = new Map(), fgCount = new Map(), fonts = new Set();
  let sampled = 0;
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;          // spacers and hidden nodes
    if (sampled++ > 1500) break;                        // cap work on huge pages
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") continue;
    const bg = rgb(cs.backgroundColor);
    // Area-weighted: a full-bleed section should outrank a hundred small chips.
    if (bg) bgCount.set(hex(bg), (bgCount.get(hex(bg)) ?? 0) + Math.min(r.width * r.height, 2000000));
    const fg = rgb(cs.color);
    if (fg && el.textContent && el.textContent.trim().length > 1) {
      fgCount.set(hex(fg), (fgCount.get(hex(fg)) ?? 0) + 1);
    }
    const fam = (cs.fontFamily || "").split(",")[0].replace(/["']/g, "").trim();
    if (fam) fonts.add(fam);
  }
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
  const headings = [];
  for (const h of document.querySelectorAll("h1, h2, h3")) {
    const t = (h.textContent || "").trim().replace(/\\s+/g, " ");
    if (t && t.length < 90) headings.push(h.tagName.toLowerCase() + ": " + t);
    if (headings.length >= 24) break;
  }
  const sizeOf = (s) => {
    const el = document.querySelector(s);
    return el ? Math.round(parseFloat(getComputedStyle(el).fontSize)) : null;
  };
  const bodyBg = rgb(getComputedStyle(document.body).backgroundColor) ?? [255,255,255];
  return {
    title: (document.title || "").slice(0, 120),
    theme: lum(bodyBg) < 0.5 ? "dark" : "light",
    backgrounds: top(bgCount, 5),
    textColors: top(fgCount, 5),
    fonts: [...fonts].slice(0, 6),
    typeScale: { h1: sizeOf("h1"), h2: sizeOf("h2"), h3: sizeOf("h3"), body: sizeOf("p") },
    sections: headings,
  };
}`;

/**
 * Reject URLs a reference fetch has no business loading.
 *
 * The fetch runs in the sandbox, so our own network is already out of reach —
 * but the sandbox can still reach its own localhost, where the generated app
 * and its dev server live. Honest about its limit: this blocks literal
 * internal addresses, not a public hostname that resolves to one.
 */
export function isFetchableReferenceUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return false;
  if (/^127\./.test(h) || /^0\./.test(h)) return false;
  if (/^10\./.test(h) || /^192\.168\./.test(h)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
  if (/^169\.254\./.test(h)) return false;              // cloud metadata
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(h)) return false;    // IPv6 unique-local
  return true;
}

/**
 * Load a reference page in the sandbox's headless browser and extract the
 * design vocabulary from it — palette, fonts, type scale, section order.
 *
 * Deliberately returns a BRIEF, not the page. What makes something "feel like"
 * a reference is colour, type and rhythm — not its copy, its images or its
 * exact layout. Handing back page source would invite reproducing it, which is
 * both a worse result and a problem for whoever's site is being cloned.
 *
 * Runs inside the sandbox rather than from this server, so a user-supplied URL
 * never becomes an outbound request from our own process and cannot be aimed at
 * anything on our network. The sandbox can still reach its own localhost, which
 * is why the caller validates the URL before this is reached.
 */
export async function fetchReferenceDesign(
  projectId: string,
  url: string,
): Promise<Record<string, unknown>> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) throw new Error("no live sandbox for this project");

  const script = [
    'import { chromium } from "playwright";',
    'const b = await chromium.launch();',
    'const p = await b.newPage({ viewport: { width: 1440, height: 900 } });',
    'let out;',
    'try {',
    '  await p.goto(' + JSON.stringify(url) + ', { waitUntil: "domcontentloaded", timeout: 25000 });',
    '  await p.waitForTimeout(2500);',
    '  out = await p.evaluate(' + PAGE_EXTRACTOR + ');',
    '} catch (e) {',
    '  out = { error: String(e).slice(0, 200) };',
    '}',
    'await b.close();',
    'process.stdout.write("JSON:" + JSON.stringify(out));',
  ].join("\n");

  await sandbox.files.write(`${TOOLS_DIR}/lampcode-ref.mjs`, script);
  const r = await sandbox.commands.run(
    `${TOOLS_ENV} node ${TOOLS_DIR}/lampcode-ref.mjs`,
    { timeoutMs: 60_000 },
  );
  const marker = r.stdout.indexOf("JSON:");
  if (marker === -1) {
    logger.warn(
      { projectId, url, stdoutHead: r.stdout.slice(0, 300), stderrHead: r.stderr.slice(0, 300) },
      "[e2b] fetchReferenceDesign produced no result — reference fetch is not working",
    );
    throw new Error("the reference page could not be read");
  }
  return JSON.parse(r.stdout.slice(marker + 5).trim()) as Record<string, unknown>;
}

/**
 * Read a public web page and return its text, for the `web_fetch` tool.
 *
 * Sibling of `fetchReferenceDesign` and deliberately NOT the same thing. That
 * one returns a design BRIEF — palette, fonts, section order — because its job
 * is "make something that feels like this" and handing back page source invites
 * reproducing someone's site. This one returns the page's readable text,
 * because its job is the other half of the work: reading a changelog, an error
 * message's documentation, a package's README. A model that has to design from
 * a brief and debug from a brief is only equipped for one of those.
 *
 * Runs INSIDE the sandbox, for the same reason its sibling does: a URL the
 * model chose never becomes an outbound request from this server, so it cannot
 * be aimed at anything on our network. The caller validates the URL first with
 * `isFetchableReferenceUrl`, which refuses loopback and private ranges.
 *
 * Script-side it strips script/style/nav/footer, collapses whitespace and
 * keeps heading structure as markdown. Clipping happens here rather than in the
 * tool so the full page never crosses the process boundary.
 */
const PAGE_TEXT_EXTRACTOR = `() => {
  for (const sel of ["script", "style", "noscript", "svg", "iframe"]) {
    document.querySelectorAll(sel).forEach((n) => n.remove());
  }
  const main = document.querySelector("main, article, [role=main]") || document.body;
  const parts = [];
  const walk = (node) => {
    for (const child of node.children) {
      const tag = child.tagName.toLowerCase();
      if (tag === "nav" || tag === "footer" || tag === "aside") continue;
      if (/^h[1-6]$/.test(tag)) {
        const t = (child.textContent || "").replace(/\\s+/g, " ").trim();
        if (t) parts.push("\\n" + "#".repeat(Number(tag[1])) + " " + t);
        continue;
      }
      if (tag === "pre" || tag === "code") {
        const t = (child.textContent || "").trim();
        if (t) parts.push("\\n\`\`\`\\n" + t + "\\n\`\`\`");
        continue;
      }
      if (child.children.length === 0) {
        const t = (child.textContent || "").replace(/\\s+/g, " ").trim();
        if (t) parts.push(tag === "li" ? "- " + t : t);
        continue;
      }
      walk(child);
    }
  };
  walk(main);
  return { title: document.title || "", text: parts.join("\\n") };
}`;

const PAGE_TEXT_MAX_CHARS = 20_000;

export async function fetchPageText(
  projectId: string,
  url: string,
): Promise<{ title: string; text: string; clipped: number } | { error: string }> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) throw new Error("no live sandbox for this project");

  const script = [
    'import { chromium } from "playwright";',
    "const b = await chromium.launch();",
    "const p = await b.newPage({ viewport: { width: 1280, height: 900 } });",
    "let out;",
    "try {",
    "  const resp = await p.goto(" + JSON.stringify(url) + ', { waitUntil: "domcontentloaded", timeout: 25000 });',
    "  await p.waitForTimeout(1200);",
    "  out = await p.evaluate(" + PAGE_TEXT_EXTRACTOR + ");",
    "  out.status = resp ? resp.status() : 0;",
    "} catch (e) {",
    "  out = { error: String(e).slice(0, 200) };",
    "}",
    "await b.close();",
    'process.stdout.write("JSON:" + JSON.stringify(out));',
  ].join("\n");

  await sandbox.files.write(`${TOOLS_DIR}/lampcode-fetch.mjs`, script);
  const r = await sandbox.commands.run(
    `${TOOLS_ENV} node ${TOOLS_DIR}/lampcode-fetch.mjs`,
    { timeoutMs: 60_000 },
  );
  const marker = r.stdout.indexOf("JSON:");
  if (marker === -1) {
    logger.warn(
      { projectId, url, stdoutHead: r.stdout.slice(0, 300), stderrHead: r.stderr.slice(0, 300) },
      "[e2b] fetchPageText produced no result",
    );
    return { error: "the page could not be read" };
  }
  const parsed = JSON.parse(r.stdout.slice(marker + 5).trim()) as Record<string, unknown>;
  if (typeof parsed["error"] === "string") return { error: parsed["error"] };

  const full = typeof parsed["text"] === "string" ? parsed["text"] : "";
  const status = typeof parsed["status"] === "number" ? parsed["status"] : 0;
  // A 404's body is a page too, and returning it as content without the status
  // is how a model "reads the docs" off an error page.
  if (status >= 400) {
    return { error: `the server answered HTTP ${status}` };
  }
  return {
    title: typeof parsed["title"] === "string" ? parsed["title"] : "",
    text: full.slice(0, PAGE_TEXT_MAX_CHARS),
    clipped: Math.max(0, full.length - PAGE_TEXT_MAX_CHARS),
  };
}

/**
 * Open every route the app declares and report what each one renders.
 *
 * Replaces a check that opened `/` alone and answered only "did it crash".
 * `ran` carries the same meaning it does for the interaction probe, and for
 * the same reason: a probe that never ran produces the identical empty result
 * as an app whose every page is fine, and reporting the first as the second is
 * how an agent ships a blank app believing it verified one.
 *
 * The timeout is the whole sweep, not one page. Each route costs a navigation
 * on an already-warm dev server, and the one expensive thing — launching
 * Chromium — happens once inside the script rather than once per route.
 */
/**
 * WHY THIS RETURNS A `reason` — added 2026-12-09, and it is a restoration, not
 * a new idea.
 *
 * Until today the model had a `check_page` tool, and its `unavailable` branch
 * was the one place that told the model WHY a gate could not run, in words, and
 * that the cause was infrastructure rather than its own code. That mattered:
 * bite 32 is a build that spent a production build, a type check, the suite and
 * a browser journey chasing a one-sentence failure it could not act on, and
 * `gate-evidence.test.ts` has pinned the "Why: " and "infrastructure, not your
 * code" wording ever since.
 *
 * `check_page` is deleted (see tools.ts) because a verdict cannot be acted on
 * and the sweep already rides along with every write. But the sweep returned a
 * bare `ran: false` with nothing to say, so deleting the tool would have taken
 * the explanation with it — a smaller version of exactly the discard this
 * codebase keeps finding (bite 25: an absence has to say why it is there).
 *
 * So the reason moves to where the measurement is. All three non-`ran` exits
 * name their cause, `runPageSweep` passes it on, and `write-files.ts` puts it in
 * front of the model in the same call. `lastSandboxFailure` is the same source
 * `skippedGate` uses, so the no-sandbox case says whether the start FAILED or
 * the sandbox was merely reclaimed — which are different facts with different
 * remedies.
 */
export async function checkRender(
  projectId: string,
  routes: string[],
  requireInitialContent = true,
  requireCollectionSurface = false,
): Promise<{ report: RenderReport | null; ran: boolean; reason?: string }> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) {
    const cause = lastSandboxFailure(projectId);
    return {
      report: null,
      ran: false,
      reason: cause
        ? `there is no live sandbox for this project, because starting one failed: ${cause}`
        : "there is no live sandbox for this project, and no start failure was recorded for " +
          "it — it was most likely paused or reclaimed rather than broken",
    };
  }
  try {
    const r = await runSandboxScriptWithJsonInput(
      sandbox, "lampcode-render.mjs", RENDER_SCRIPT,
      { base: `http://localhost:${devPort(await resolveFramework(projectId))}`, routes, requireInitialContent, requireCollectionSurface }, 90_000,
    );
    const report = parseRenderReport(r.stdout);
    // Unparseable output means the pages were never actually looked at. Saying
    // so is the whole point of the null; a caller that treats it as "fine"
    // reintroduces the bug this function exists to kill.
    if (!report) {
      logger.warn(
        { projectId, stdoutHead: r.stdout.slice(0, 300), stderrHead: r.stderr.slice(0, 300) },
        "[e2b] render check produced no parseable report — pages remain unverified",
      );
      return {
        report: null,
        ran: false,
        reason:
          "the browser sweep ran but produced no readable report, so no page was actually " +
          "looked at" +
          (r.stderr.trim() ? `. It wrote this to stderr: ${r.stderr.trim().slice(0, 400)}` : ""),
      };
    }
    return { report, ran: true };
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] render check unavailable — pages remain unverified");
    return {
      report: null,
      ran: false,
      reason:
        "the browser sweep itself failed to run: " +
        (err instanceof Error ? err.message : String(err)),
    };
  }
}

/**
 * Operate preview controls using a runtime-written script.
 *
 * `ran` is the whole point of the return shape. Failure is not a clean bill of
 * health, and an empty finding list carries no coverage claim — but a caller
 * that got back only `[]` could not tell "every control responded" from "there
 * was no sandbox" or "the probe threw". Recording the second as though it were
 * the first is the exact mistake `build_outcome` is built to avoid, where
 * absent and zero are deliberately different facts. So the two are kept apart
 * here, at the only place that knows which happened.
 */
export async function checkInteractions(
  projectId: string,
  routes: string[] = ["/"],
): Promise<{
  findings: InteractionFinding[];
  ran: boolean;
  storage: StorageSnapshot;
  /**
   * The app's API traffic while its controls were operated.
   *
   * The probe is the only thing here that CLICKS, so it is the only place a
   * POST or DELETE contract is ever observed from a page load alone. Recorded
   * at no extra cost: the clicks were happening anyway.
   */
  traffic: Exchange[];
}> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return { findings: [], ran: false, storage: EMPTY_STORAGE, traffic: [] };
  try {
    const r = await runSandboxScriptWithJsonInput(
      sandbox, "lampcode-interact.mjs", INTERACTION_SCRIPT,
      { base: `http://localhost:${devPort(await resolveFramework(projectId))}`, routes }, 90_000,
    );
    // The probe prints its findings, then — on a second line behind a marker —
    // what the app had persisted at the moment it finished clicking. Split
    // rather than parsed together, so the findings line keeps the exact shape
    // parseInteractionReport already has cases for.
    const { report, storage } = splitInteractionStdout(r.stdout);
    // The script catches its own failures, prints a report and exits 0 — so a
    // successful command is NOT evidence the probe ran. Without this, a
    // browser that never started was recorded as `ran: true, total: 0`, which
    // reads as "the controls were checked and they were fine".
    const probeFailure = readProbeFailure(report);
    if (probeFailure !== null) {
      logger.warn(
        { projectId, reason: probeFailure },
        "[e2b] interaction probe could not run — controls remain unverified",
      );
      return { findings: [], ran: false, storage, traffic: parseInteractionTraffic(r.stdout) };
    }
    return {
      findings: parseInteractionReport(report),
      ran: true,
      storage,
      traffic: parseInteractionTraffic(r.stdout),
    };
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] interaction probe unavailable — controls remain unverified");
    return { findings: [], ran: false, storage: EMPTY_STORAGE, traffic: [] };
  }
}

const EMPTY_STORAGE: StorageSnapshot = { local: [], session: [], indexedDb: [], ran: false };

/** Separate the findings line from the `STORAGE:`-marked snapshot line. */
export function splitInteractionStdout(stdout: string): { report: string; storage: StorageSnapshot } {
  if (typeof stdout !== "string") return { report: "", storage: EMPTY_STORAGE };
  const kept: string[] = [];
  let storage = EMPTY_STORAGE;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("STORAGE:")) {
      // Last one wins; the probe prints at most one, and a partial line parses
      // to ran:false rather than throwing.
      storage = parseStorageSnapshot(line.slice("STORAGE:".length));
      continue;
    }
    kept.push(line);
  }
  return { report: kept.join("\n"), storage };
}

/**
 * Read stored client state from a fresh page load.
 *
 * The interaction probe's snapshot is strictly better evidence — it sees what a
 * CLICK persisted — so this is the fallback for when that probe did not run. A
 * fresh browser only observes what the app writes on load, and the caller
 * records which of the two produced the snapshot rather than treating them as
 * the same fact. Never throws, never fails a build.
 */
export async function captureStorage(projectId: string, route = "/"): Promise<StorageSnapshot> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return EMPTY_STORAGE;
  try {
    const framework = await resolveFramework(projectId);
    const r = await runSandboxScriptWithJsonInput(
      sandbox, "lampcode-storage.mjs", STORAGE_SCRIPT,
      { base: `http://localhost:${devPort(framework)}`, route }, 60_000,
    );
    return parseStorageSnapshot(r.stdout.trim().split(/\r?\n/).at(-1) ?? "");
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] storage capture unavailable — client state remains unobserved");
    return EMPTY_STORAGE;
  }
}

/**
 * Drive a scripted journey through the running app (B6+).
 *
 * One browser for the whole journey, because that is the difference between a
 * journey and a series of unrelated clicks: what step 2 typed has to still be
 * there when step 5 looks for it.
 *
 * Never throws and never fails a build. `ran: false` with a reason is the
 * honest answer when the preview was not up — it is kept apart from "every
 * step ran and one of them failed", which is a finding about the app.
 */
export async function runJourney(
  projectId: string,
  steps: JourneyStep[],
): Promise<JourneyReport> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) {
    return {
      ran: false, steps: [], consoleErrors: [], finalUrl: "",
      reason: "there is no live preview for this project — the sandbox is gone or was never created",
    };
  }
  try {
    const framework = await resolveFramework(projectId);
    const r = await runSandboxScriptWithJsonInput(
      sandbox, "lampcode-journey.mjs", JOURNEY_SCRIPT,
      { base: `http://localhost:${devPort(framework)}`, steps }, 90_000,
    );
    // The process's own account of itself travels with its output. On every
    // path where the driver prints no usable report, this is the ONLY evidence
    // of what happened — and it used to be dropped here, which is how a build
    // told its owner the journey ran zero of eleven steps "and the runner gave
    // no cause" (build fc514b16, 2026-12-11). Redacted first: a node stack
    // trace prints the command line, and this sandbox was handed a live
    // Supabase URL and key.
    const secrets = [...(sandboxSecrets.get(projectId) ?? [])];
    return parseJourneyReport(r.stdout, {
      exitCode: typeof r.exitCode === "number" ? r.exitCode : undefined,
      stderr: redactShellOutput(r.stderr ?? "", secrets).text,
      stdout: redactShellOutput(r.stdout ?? "", secrets).text,
    });
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] journey could not run");
    return {
      ran: false, steps: [], consoleErrors: [], finalUrl: "",
      reason: "the browser could not be started in the sandbox" + previewEvidence(projectId),
    };
  }
}

/**
 * Run one command in the project directory of the sandbox.
 *
 * Deliberately thin: WHAT may run is decided by `shell-policy.ts` before this
 * is ever called, and what may come back out is redacted there too. This part
 * only runs it, bounds it, and reports honestly when it could not.
 *
 * The secrets this sandbox was given are returned alongside the output so the
 * caller can take them out by exact value — the preview `.env` holds a live
 * Supabase URL and key, and for a user who connected their own project, theirs.
 */
/**
 * Reads a chosen set of files out of the ingested repository, in ONE round trip.
 *
 * Not `sandbox.files.read` per path: at the 1,500-file cap that is 1,500 HTTP
 * round trips to E2B, which turns a two-second ingest into minutes. The same
 * script-plus-JSON-input pattern the render and interaction checks already use
 * reads them all in the sandbox and returns one object.
 *
 * A file that cannot be read is omitted rather than failing the batch — one
 * unreadable path in a repository of a thousand is not a reason to have none
 * of it — and the caller sees the shortfall as a smaller map.
 */
const REPO_READ_SCRIPT = String.raw`import { readFile } from "node:fs/promises"
const input = JSON.parse(await readFile(process.argv[2], "utf8"))
const out = {}
for (const p of input.paths) {
  try {
    out[p] = await readFile(input.root + "/" + p, "utf8")
  } catch {
    // omitted on purpose: see the comment on REPO_READ_SCRIPT
  }
}
process.stdout.write(JSON.stringify(out))
`;

async function readRepoFiles(
  sandbox: SandboxHandle,
  paths: string[],
  root: string,
): Promise<Record<string, string>> {
  if (paths.length === 0) return {};
  const r = await runSandboxScriptWithJsonInput(
    sandbox,
    "lampcode-repo-read.mjs",
    REPO_READ_SCRIPT,
    { root, paths },
    180_000,
  );
  try {
    const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [path, content] of Object.entries(parsed)) {
      if (typeof content === "string") out[path] = content;
    }
    return out;
  } catch {
    // The script prints one JSON object or nothing. Unparseable output means
    // the read failed, and an empty map is the honest answer — the caller
    // reports that rather than analysing a repository it does not have.
    logger.warn(
      { stdoutHead: r.stdout.slice(0, 300) },
      "[e2b] repository file read printed no parseable JSON",
    );
    return {};
  }
}

/**
 * Fetch a repository into this project's sandbox and read the files worth
 * holding back into memory.
 *
 * Lives here because it is the sandbox's business: it owns the live handle, the
 * shell and the file writes. The DECISIONS — what may be fetched, what is
 * source, what fits — are in src/ingest/, which is pure and tested on its own.
 */
export async function ingestRepo(
  projectId: string,
  repo: RepoRef,
  token: string | undefined,
  onLog?: PreviewLogCallback,
): Promise<{ outcome: IngestOutcome; files: Record<string, string> }> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) {
    return {
      outcome: {
        ok: false,
        repo,
        reason: `no live sandbox for this project${lastSandboxFailure(projectId) ? `, because starting one failed: ${lastSandboxFailure(projectId)}` : ""}`,
      },
      files: {},
    };
  }

  const outcome = await ingestRepository({
    repo,
    ...(token ? { token } : {}),
    deps: {
      run: async (command, timeoutMs) => {
        const r = await sandbox.commands.run(command, { timeoutMs: timeoutMs ?? 60_000 })
          .catch((err: unknown) => ({
            exitCode: 1,
            stdout: "",
            stderr: err instanceof Error ? err.message : String(err),
          }));
        return { ran: true, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      },
      write: async (path, contents) => {
        // The SDK takes an ArrayBuffer, not a view of one, and a Uint8Array is
        // a view: passing `contents.buffer` would write whatever else happens
        // to share that buffer. Slicing by the view's own offset and length
        // gives exactly these bytes.
        const exact = contents.buffer.slice(
          contents.byteOffset,
          contents.byteOffset + contents.byteLength,
        ) as ArrayBuffer;
        await sandbox.files.write(path, exact);
      },
      fetchArchive: async (url, headers) => {
        try {
          const res = await fetch(url, { headers, redirect: "follow" });
          if (!res.ok) return { ok: false, status: res.status };
          return { ok: true, status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
        } catch (err) {
          return { ok: false, status: 0, reason: `the archive could not be downloaded: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
      ...(onLog ? { onLog } : {}),
    },
  });

  if (!outcome.ok || !outcome.plan) return { outcome, files: {} };
  const files = await readRepoFiles(sandbox, outcome.plan.include, REPO_DIR);
  return { outcome, files };
}

/**
 * Extract an UPLOADED archive into the sandbox, refusing any member that would
 * escape the destination.
 *
 * The validation is in ARCHIVE_EXTRACT_SCRIPT and was tested against real
 * malicious archives — a zip and a tar each carrying `../../escape`, an
 * absolute path and (for tar) a symlink out of the tree. All six were refused
 * and nothing was written outside the destination.
 */
export async function ingestUpload(
  projectId: string,
  bytes: Uint8Array,
  onLog?: PreviewLogCallback,
): Promise<{ ok: boolean; report?: ArchiveExtractReport; reason?: string }> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return { ok: false, reason: "no live sandbox for this project" };

  const scriptPath = `${TOOLS_DIR}/lampcode-extract.py`;
  try {
    // The SDK takes an ArrayBuffer, not a view of one: see the note in ingestRepo.
    const exact = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    await sandbox.files.write(UPLOAD_PATH, exact);
    await sandbox.files.write(scriptPath, ARCHIVE_EXTRACT_SCRIPT);
  } catch (err) {
    return { ok: false, reason: `the upload could not be placed in the sandbox: ${err instanceof Error ? err.message : String(err)}` };
  }

  const r = await sandbox.commands
    .run(extractUploadCommand(scriptPath), { timeoutMs: 300_000 })
    .catch((err: unknown) => ({ exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) }));

  const report = parseExtractReport(r.stdout);
  if (r.exitCode !== 0 || !report) {
    onLog?.("The archive could not be extracted.");
    return {
      ok: false,
      reason: `the archive could not be extracted: ${(r.stderr || r.stdout).slice(0, 400) || "no output"}`,
    };
  }
  if (report.written === 0) {
    return {
      ok: false,
      report,
      reason: report.refusedCount > 0
        ? `every one of the ${report.refusedCount} member(s) in that archive was refused as unsafe or not a regular file`
        : "the archive contained no files",
    };
  }
  onLog?.(`Extracted ${report.written} file(s) from the upload.`);
  return { ok: true, report };
}

/**
 * Read whatever repository is already on the sandbox's disk into memory.
 *
 * Separate from fetching on purpose. An upload arrives through an HTTP route,
 * which has no agent turn to put files into, and a resumed sandbox still has
 * the checkout from an earlier turn — so "load what is there" is its own
 * question from "go and get it".
 */
export async function loadIngestedRepo(
  projectId: string,
): Promise<{ ok: boolean; plan?: IngestPlan; files: Record<string, string>; reason?: string }> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return { ok: false, files: {}, reason: "no live sandbox for this project" };

  const listed = await sandbox.commands
    .run(listCommand(REPO_DIR), { timeoutMs: 120_000 })
    .catch((err: unknown) => ({ exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) }));
  if (listed.exitCode !== 0) {
    return { ok: false, files: {}, reason: `nothing is ingested at ${REPO_DIR} yet` };
  }
  const entries = parseListing(listed.stdout);
  if (entries.length === 0) return { ok: false, files: {}, reason: `nothing is ingested at ${REPO_DIR} yet` };

  const plan = planIngest(entries);
  if (plan.include.length === 0) {
    return { ok: false, plan, files: {}, reason: `the ${entries.length} file(s) at ${REPO_DIR} are all build output, dependencies or binaries` };
  }
  const files = await readRepoFiles(sandbox, plan.include, REPO_DIR);
  return { ok: Object.keys(files).length > 0, plan, files };
}

/**
 * Replay observed GETs without credentials, inside the sandbox.
 *
 * The probe itself is in src/verify/authz-probe.ts, which is pure and tested;
 * this is the part that needs a live sandbox. It answers the question nothing
 * else in the harness can: does this app check WHO is asking.
 *
 * Bounded at 120 seconds. Each request inside the script already gives up
 * after six, and at most twelve endpoints with three id variants each is
 * forty-eight requests against localhost — fast unless the app is hanging, in
 * which case the cap is what keeps a build moving.
 */
export async function probeAuthorization(
  projectId: string,
  exchanges: Exchange[],
): Promise<AuthzReport | null> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return { findings: [], enforced: [], probed: 0, reason: "there is no live sandbox for this project" };

  const candidates = planAuthzProbe(exchanges);
  if (candidates.length === 0) return { findings: [], enforced: [], probed: 0 };

  try {
    const framework = await resolveFramework(projectId);
    const r = await runSandboxScriptWithJsonInput(
      sandbox,
      "lampcode-authz.mjs",
      AUTHZ_PROBE_SCRIPT,
      { base: `http://localhost:${devPort(framework)}`, candidates },
      120_000,
    );
    return parseAuthzReport(r.stdout);
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] authorization probe could not run");
    return {
      findings: [], enforced: [], probed: 0,
      reason: `the probe could not be started in the sandbox: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Replay observed GETs with malformed ids and query values, inside the sandbox.
 *
 * The planning and the judgement are in src/verify/input-fuzz.ts, which is
 * pure and tested; this is the part that needs a live sandbox.
 *
 * Bounded at 120 seconds. Eight endpoints with six mutations each is
 * forty-eight requests against localhost, each giving up after six seconds, so
 * the cap only matters when the app is hanging — which is exactly when a build
 * needs to keep moving.
 */
export async function fuzzInputs(
  projectId: string,
  exchanges: Exchange[],
): Promise<FuzzReport | null> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return { findings: [], validated: [], probed: 0, reason: "there is no live sandbox for this project" };

  const targets = planInputFuzz(exchanges);
  if (targets.length === 0) return { findings: [], validated: [], probed: 0 };

  try {
    const framework = await resolveFramework(projectId);
    const r = await runSandboxScriptWithJsonInput(
      sandbox,
      "lampcode-fuzz.mjs",
      INPUT_FUZZ_SCRIPT,
      { base: `http://localhost:${devPort(framework)}`, targets },
      120_000,
    );
    return parseFuzzReport(r.stdout);
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] input probe could not run");
    return {
      findings: [], validated: [], probed: 0,
      reason: `the probe could not be started in the sandbox: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function runShellCommand(
  projectId: string,
  command: string,
  timeoutMs = 60_000,
): Promise<{ ran: boolean; exitCode: number | null; stdout: string; stderr: string; secrets: string[]; timedOut?: boolean }> {
  await awaitWarming(projectId);
  const sandbox = workspaceFor(projectId);
  const secrets = [...(sandboxSecrets.get(projectId) ?? [])];
  if (!sandbox) {
    logger.warn({ projectId, gate: "runShellCommand" }, "[e2b] shell skipped — no live sandbox");
    return { ran: false, exitCode: null, stdout: "", stderr: "", secrets };
  }
  try {
    // Quoted: on a user's machine the folder can be `C:\Users\…` or contain a
    // space, and unquoted either one made every command fail (shell-quote.ts).
    const r = await sandbox.commands.run(`cd ${shellQuote(sandbox.projectDir)} && ${command}`, { timeoutMs });
    return { ran: true, exitCode: r.exitCode ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "", secrets };
  } catch (err) {
    // A command stopped by its deadline RAN. Reporting it as "the sandbox is
    // not available" sends the model chasing infrastructure for a command
    // that simply takes longer than the limit (or never ends, like a server).
    const t = err as { timedOut?: unknown; name?: unknown; stdout?: unknown; stderr?: unknown };
    if (t?.timedOut === true || t?.name === "TimeoutError") {
      return {
        ran: true, exitCode: null, timedOut: true, secrets,
        stdout: typeof t.stdout === "string" ? t.stdout : "",
        stderr: typeof t.stderr === "string" ? t.stderr : "",
      };
    }
    // A non-zero exit arrives here as a throw. That is a RESULT, not a
    // failure of the tool — a failing test run is exactly what the model asked
    // to see — so it is reported with whatever output came with it.
    const e = err as { exitCode?: number; stdout?: string; stderr?: string; message?: string };
    if (typeof e?.exitCode === "number" || typeof e?.stdout === "string") {
      return { ran: true, exitCode: e.exitCode ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? String(e.message ?? ""), secrets };
    }
    logger.warn({ projectId, err }, "[e2b] shell command could not run");
    return { ran: false, exitCode: null, stdout: "", stderr: "", secrets };
  }
}

// -- Self-authored tools ----------------------------------------------------

/**
 * Run one self-authored tool, under the limits its manifest declared.
 *
 * Plumbing only. `src/verify/tool-run-plan.ts` decided the files, the command,
 * the environment and the egress setting; this writes them, applies the
 * setting, runs, and puts the network back. Three things are done here that
 * are not negotiable and are easy to get wrong elsewhere:
 *
 *  - every path written is checked to be under SELF_TOOL_ROOT, here, again.
 *    The planner already builds them from a validated slug, but a write to an
 *    absolute path is the one operation in this file where being wrong is
 *    unrecoverable, so it does not inherit anyone else's validation.
 *  - the egress change is reported as a FACT (`networkEnforced`), not assumed.
 *    A run whose limits could not be applied must be reported as unverified
 *    rather than quietly treated as a normal run.
 *  - the restore runs in a `finally`, because a sandbox left with egress
 *    denied breaks the next `npm install` in the same build, and that failure
 *    is almost untraceable back to here.
 */
export async function runSelfAuthoredTool(
  projectId: string,
  materialise: Record<string, string>,
  plan: ToolRunPlan,
): Promise<ToolRunOutcome & { secrets: string[] }> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  const secrets = [...(sandboxSecrets.get(projectId) ?? [])];
  if (!sandbox) {
    logger.warn({ projectId, gate: "runSelfAuthoredTool" }, "[e2b] tool run skipped — no live sandbox");
    return { ...blankToolOutcome(plan), secrets };
  }

  // The ORDER of operations — limit before the command, restore in a finally,
  // a refused path, a non-zero exit as a result — lives in tool-run-exec.ts so
  // that a test can drive it with a fake sandbox and watch the sequence. This
  // function is only the plumbing that finds the real one. See bite #9: a test
  // cannot import this module at all.
  const outcome = await executeToolRun(sandbox, materialise, plan, logger, { projectId });
  return { ...outcome, secrets };
}

/** Remove a tool's materialised copy. Best effort: the sandbox is ephemeral anyway. */
export async function discardSelfAuthoredTool(projectId: string, slug: string): Promise<void> {
  const sandbox = sandboxes.get(projectId);
  if (!sandbox || !/^[a-z][a-z0-9-]*$/.test(slug)) return;
  try {
    await sandbox.commands.run(`rm -rf '${SELF_TOOL_ROOT}/${slug}'`, { timeoutMs: 15_000 });
  } catch (err) {
    logger.warn({ projectId, slug, err }, "[e2b] could not discard a tool's files");
  }
}

/**
 * Whether the template owns this path, so a generated copy of it is discarded
 * on the way into the sandbox. Exported because callers outside this module
 * need to know a rewrite of such a file can never take effect — asking a model
 * to fix one is spend with no possible result.
 */
export function isTemplateOwnedFile(path: string): boolean {
  return BAKED_FILES.has(path);
}

async function writeFiles(
  sandbox: SandboxHandle,
  files: Record<string, string>,
  log: PreviewLogCallback,
): Promise<void> {
  const writable = Object.entries(files).filter(
    ([path]) =>
      !BAKED_FILES.has(path) &&
      // LLM-controlled paths: block traversal/absolute escapes out of the project dir.
      !path.includes("..") &&
      !path.startsWith("/"),
  );
  const skipped = Object.keys(files).length - writable.length;
  log(`Writing ${writable.length} files...${skipped ? ` (${skipped} baked config file(s) skipped)` : ""}`);
  try {
    await Promise.all(
      writable.map(([path, content]) =>
        sandbox.files.write(`${sandbox.projectDir}/${path}`, content),
      ),
    );
  } catch (err) {
    logger.error({ err }, "[e2b] Failed to write files to sandbox");
    throw err;
  }
}

async function saveSandboxId(projectId: string, sandboxId: string, framework: FullstackFramework): Promise<void> {
  try {
    await withRedisTimeout(redis.set(redisKey(projectId), sandboxId, "EX", SANDBOX_REDIS_TTL_SECONDS), "set sandboxId");
    await withRedisTimeout(redis.set(frameworkRedisKey(projectId), framework, "EX", SANDBOX_REDIS_TTL_SECONDS), "set framework");
  } catch (err) {
    // The sandbox itself is already live and registered in-process — losing
    // only its durable record is not worth failing the build over. Worst
    // case it isn't resumable after a restart and cold-starts instead.
    // Every failure mode is handled the same way, not just the timeout: with
    // the offline queue disabled an unreachable Redis rejects immediately
    // rather than timing out, and re-throwing that would fail a build over a
    // cache write.
    logger.warn({ projectId, sandboxId, err }, "[e2b] Redis write failed — sandbox not persisted");
  }
}

async function loadFramework(projectId: string): Promise<FullstackFramework | null> {
  try {
    const f = await withRedisTimeout(redis.get(frameworkRedisKey(projectId)), "get framework");
    return f === "react" || f === "nextjs" || f === "tanstack" ? f : null;
  } catch {
    return null;
  }
}

async function loadSandboxId(projectId: string): Promise<string | null> {
  try {
    return await withRedisTimeout(redis.get(redisKey(projectId)), "get sandboxId");
  } catch (err) {
    // Treat any failure as a cache miss: the caller cold-starts a fresh
    // sandbox, which is strictly better than hanging or failing. Any orphaned
    // sandbox is bounded by its own SANDBOX_TIMEOUT_MS lifetime.
    logger.warn({ projectId, err }, "[e2b] Redis read failed — treating as no cached sandbox");
    return null;
  }
}

async function deleteSandboxId(projectId: string): Promise<void> {
  try {
    await withRedisTimeout(redis.del(redisKey(projectId)), "del sandboxId");
    await withRedisTimeout(redis.del(frameworkRedisKey(projectId)), "del framework");
  } catch (err) {
    // Same reasoning: the record carries a TTL, so a failed delete expires on
    // its own. Nothing here is worth propagating to a caller.
    logger.warn({ projectId, err }, "[e2b] Redis delete failed — stale record left to expire via TTL");
  }
}

/**
 * Tries to resume a previously-paused sandbox by ID. The E2B SDK exposes
 * resumption through `Sandbox.connect()` — if the sandbox is paused it is
 * automatically resumed; there is no separate `resume()` API. Returns `null`
 * if the snapshot is gone (expired/evicted) so the caller can fall back to
 * creating a fresh sandbox.
 */
async function tryResumeSandbox(projectId: string, sandboxId: string): Promise<SandboxHandle | null> {
  try {
    const sandbox = await sandboxDriver().connect(sandboxId, {
      ...(config.E2B_API_KEY ? { apiKey: config.E2B_API_KEY } : {}),
      // CRITICAL: connect/resume defaults the sandbox lifetime to 5 minutes
      // (same SDK default as create) — without this every resumed sandbox
      // died 5 minutes later, killing the preview mid-session.
      timeoutMs: SANDBOX_TIMEOUT_MS,
    });
    console.log("[E2B] Resumed sandbox:", sandboxId, "for project:", projectId);
    return sandbox;
  } catch (err) {
    logger.warn({ projectId, sandboxId, err }, "[e2b] Failed to resume sandbox — snapshot likely expired");
    await deleteSandboxId(projectId);
    return null;
  }
}

// Runtime npm installs are deliberately narrow: installExtraDependencies()
      // runs after generated files are written and before the preview health check,
      // using validated declared/static-import package names (max MAX_EXTRA_DEPS).
      // The template still owns package.json, lockfiles and node_modules layout;
      // generated manifests are never written over the baked runtime manifest.
      // Python requirements are not auto-installed: their shell install path is
      // approval-gated because pip packages execute third-party code.

/**
 * Wraps a PreviewLogCallback so each line is also captured in a rolling
 * in-memory buffer (last `maxLines` lines). Used to collect dev-server output
 * for diagnostics when waitForServerReady times out.
 */
/** Recent dev-server (Vite/Next) output per sandbox, for readSandboxLogs(). */
const devLogs = new Map<string, string[]>();

function makeDevLog(
  log: PreviewLogCallback,
  sandboxId?: string,
  maxLines = 80,
): { log: PreviewLogCallback; last: () => string[] } {
  const buf: string[] = [];
  // Registered per sandbox so the buffer outlives this call. It used to be
  // purely local, readable only by the one diagnostic that took it as an
  // argument — but "why is the page blank" is usually answered in this output,
  // and an agent that can't read it has to guess.
  if (sandboxId) devLogs.set(sandboxId, buf);
  return {
    log: (line: string) => {
      log(line);
      buf.push(line);
      if (buf.length > maxLines) buf.shift();
    },
    last: () => buf.slice(),
  };
}

/**
 * Runs a quick liveness probe (pgrep) and returns a diagnostic string
 * containing process status + the buffered last lines of dev-server output.
 * Never throws — if the probe itself fails we still return a useful partial
 * message so the original timeout error is enriched, not lost.
 */
async function fetchDevServerDiag(
  sandbox: SandboxHandle,
  framework: FullstackFramework,
  lastLines: string[],
): Promise<string> {
  let processStatus = "UNKNOWN";
  try {
    processStatus = (await sandbox.commands.running(devKillPattern(framework))) ? "ALIVE" : "DEAD";
  } catch {
    // probe command failed (sandbox may already be dead) — leave as UNKNOWN
  }
  const output = lastLines.join("\n").trim();
  return `Process: ${processStatus}. Last output:\n${output || "(no output captured)"}`;
}

export async function startDevServer(
  sandbox: SandboxHandle,
  log: PreviewLogCallback,
  framework: FullstackFramework,
): Promise<void> {
  const cmd = devStartCommand(framework);
  // Next.js blocks dev-only asset/HMR requests from unknown hostnames. Give
  // it this sandbox's exact public E2B hostname, never a provider-wide wildcard.
  const processEnv = processOnlyPreviewEnv.get(sandbox.sandboxId) ?? {};
  const envs: Record<string, string> | undefined = framework === "nextjs"
    ? { ...processEnv, LAMPCODE_PREVIEW_HOST: sandbox.getHost(devPort(framework)) }
    : Object.keys(processEnv).length > 0 ? processEnv : undefined;
  try {
    log(`Starting dev server (${framework})...`);
    await sandbox.commands.run(cmd, {
      cwd: sandbox.projectDir,
      ...(envs ? { envs } : {}),
      background: true,
      // CRITICAL: the SDK's default command timeout is 60s and it applies to
      // background commands too — without this, E2B killed the dev server one
      // minute after boot ("no service running on port …").
      // 0 = no timeout; the dev server lives as long as the sandbox.
      timeoutMs: 0,
      onStdout: log,
      onStderr: log,
    });
  } catch (err) {
    logger.error({ err }, "[e2b] Failed to start dev server");
    throw err;
  }
}

function previewUrlFor(sandbox: SandboxHandle, framework: FullstackFramework): string {
  // Use the handle's getHost() — on E2B it returns the correct public preview
  // host for this deployment (domain + region). A hardcoded "port-{id}.e2b.dev"
  // string is fragile and was the cause of preview URLs that never resolved.
  //
  // The SCHEME comes from the handle too, since 2026-12-16. It was `https://`
  // written here, which is right for E2B and wrong for any substrate serving on
  // loopback: a local driver would have returned `https://localhost:5173`, a URL
  // that never resolves, from a function reporting success. Same class of fault
  // as the hardcoded host above, one layer up.
  return `${sandbox.previewScheme}://${sandbox.getHost(devPort(framework))}`;
}

/**
 * Self-healing guard: makes sure Vite is actually listening before we hand the
 * preview URL to the client. Covers every "the sandbox exists" path — resumed
 * snapshots whose dev server died, processes killed by timeouts/OOM, etc.
 * Quick single probe when healthy (~one HTTP round-trip).
 */
async function ensureDevServer(
  sandbox: SandboxHandle,
  log: PreviewLogCallback,
  framework: FullstackFramework,
): Promise<void> {
  const url = previewUrlFor(sandbox, framework);
  let serverUp = false;
  try {
    // Framework-aware for the same reason as the poll: at 3 s this probe
    // declared a healthy Next.js dev server down and paid for a kill-and-restart
    // on every single acquisition (readyProbeTimeoutMs).
    const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(readyProbeTimeoutMs(framework)) });
    serverUp = devServerAnswered(res.status);
  } catch {
    // not listening — restart below
  }
  if (!serverUp) {
    log(`Dev server not responding — (re)starting ${framework} dev server...`);
    // Kill any half-dead process first so the restart won't lose a port conflict.
    // Scoped by the driver: `pkill -f` inside E2B, only our own children on
    // the user's machine (sandbox-driver.ts, `commands.stop`).
    await sandbox.commands.stop(devKillPattern(framework));
    const devLog = makeDevLog(log, sandbox.sandboxId);
    await startDevServer(sandbox, devLog.log, framework);
    const ready = await waitForServerReady(url, framework);
    if (!ready) {
      const diag = await fetchDevServerDiag(sandbox, framework, devLog.last());
      throw new Error(`Dev server did not respond at ${url} within ${readyPollTimeoutMs(framework) / 1000}s. ${diag}`);
    }
    log("Dev server is up");
  }
  // Also (re)start the app's own Hono/Node backend if it ships one — no-op for
  // Next.js/TanStack (Route Handlers / createServerFn are served by the framework).
  if (framework === "react") {
    // A frontend preview is not healthy when its declared backend failed to
    // start. Let the failure reach the build/repair flow instead of silently
    // handing out a URL whose /api requests cannot work.
    await ensureBackendServer(sandbox, log);
  }
}

/**
 * Starts the app's REAL backend inside the sandbox when it ships one
 * (src/server/index.ts). The backend (Hono/Node) listens on :3001 and Vite
 * proxies /api/* to it, so generated apps can serve real API routes
 * (/api/riders, /api/orders, Stripe webhooks, …) — not just Supabase-direct
 * calls. Always (re)started after a write so it runs the latest code; no-op for
 * frontend-only / Supabase-direct apps. Runs under tsx (baked in the template).
 */
async function ensureBackendServer(sandbox: SandboxHandle, log: PreviewLogCallback): Promise<void> {
  // Detect the backend's runtime by its entry file: Node/Hono (src/server/index.ts)
  // or Python/FastAPI (src/server/main.py). Either runs on :3001.
  let runtime: "node" | "python" | null = null;
  let envText = "";
  const detected = await sandbox.commands.run(
    "test -f src/server/index.ts && echo NODE; test -f src/server/main.py && echo PY; cat .env 2>/dev/null || true",
    { cwd: sandbox.projectDir, timeoutMs: 10_000 },
  );
  if (detected.stdout.includes("PY")) runtime = "python";
  else if (detected.stdout.includes("NODE")) runtime = "node";
  envText = detected.stdout;
  if (!runtime) return;

  // Parse .env (KEY=VALUE lines) so we can pass Supabase creds to BOTH runtimes
  // uniformly via the process env (Python's uvicorn doesn't read --env-file).
  // Ours first, so a line from the folder's own `.env` (read just above) wins.
  const envs: Record<string, string> = { PORT: "3001", ...(processOnlyPreviewEnv.get(sandbox.sandboxId) ?? {}) };
  for (const line of envText.split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && m[1] && m[2] !== undefined) envs[m[1]] = m[2];
  }
  if (runtime === "node") {
    envs.NODE_OPTIONS = envs.NODE_OPTIONS
      ? envs.NODE_OPTIONS + " --experimental-websocket"
      : "--experimental-websocket";
  }

  await sandbox.commands.stop("src/server/index");
  await sandbox.commands.stop("uvicorn");
  log("Starting " + runtime + " backend server on :3001...");
  const buf: string[] = [];
  backendLogs.set(sandbox.sandboxId, buf);
  const capture = (line: string): void => {
    log(line);
    buf.push(line);
    if (buf.length > 80) buf.shift();
  };

  // Node: tsx runs the Hono server. Python: use the dedicated Ubuntu venv
  // explicitly so non-login E2B command shells cannot fall back to system Python.
  const cmd =
    runtime === "python"
      ? "cd src/server && /opt/lampcode-python/bin/python3 -m uvicorn main:app --host 0.0.0.0 --port 3001"
      : "NODE_OPTIONS='--experimental-websocket' tsx src/server/index.ts";
  try {
    await sandbox.commands.run(cmd, {
      cwd: sandbox.projectDir,
      background: true,
      timeoutMs: 0, // lives as long as the sandbox (default 60s would kill it)
      envs,
      onStdout: capture,
      onStderr: capture,
    });
  } catch (err) {
    const detail = extractBackendError(buf);
    logger.warn({ err, projectLog: detail }, "[e2b] Failed to start backend server");
    throw new Error("Failed to start the " + runtime + " backend on port 3001. " + detail);
  }

  // A background command being accepted does not prove the process survived
  // startup. Wait for an HTTP response (any status, including 404) so apps are
  // not reported preview-ready while their /api proxy points at a dead port.
  let readyOutput = "";
  try {
    const ready = await sandbox.commands.run(
      "for i in $(seq 1 20); do code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 1 http://127.0.0.1:3001/ 2>/dev/null || true); if [ -n \"$code\" ] && [ \"$code\" != \"000\" ]; then echo \"BACKEND_READY_HTTP_$code\"; exit 0; fi; sleep 1; done; echo BACKEND_NOT_READY; exit 1",
      { cwd: sandbox.projectDir, timeoutMs: 45_000 },
    );
    readyOutput = ready.stdout + "\n" + ready.stderr;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    readyOutput = detail;
  }

  if (!readyOutput.includes("BACKEND_READY_HTTP_")) {
    const detail = extractBackendError(buf) || readyOutput || "No HTTP response on port 3001.";
    logger.warn({ runtime, projectLog: detail, probe: readyOutput }, "[e2b] Backend did not become ready");
    throw new Error("The " + runtime + " backend did not respond on port 3001 after startup. " + detail);
  }
  log(runtime + " backend is responding on port 3001 (" + (readyOutput.match(/BACKEND_READY_HTTP_\d+/)?.[0] ?? "HTTP response") + ")");
}

// Recent backend stdout/stderr per sandbox, for the agentic verify-and-fix step.
const backendLogs = new Map<string, string[]>();

function extractBackendError(lines: string[]): string {
  const text = lines.join("\n");
  // Pull the most informative error lines (stack header + message).
  const errLines = lines.filter((l) => /error|exception|cannot|undefined|not a function|ENOENT|throw|SyntaxError|TypeError|ReferenceError/i.test(l));
  return (errLines.slice(-12).join("\n") || text.slice(-1200)).trim();
}

export interface PreviewIssue {
  source: string;
  message: string;
}

/**
 * Result of a sandbox quality gate. `ok` keeps its original meaning — "do not
 * trigger the auto-fix loop" — so every existing caller that destructures
 * `{ ok, issues }` behaves exactly as before.
 *
 * `unavailable` is the state that was previously unrepresentable: the gate
 * could not run at all (no sandbox, unreachable, tooling missing, unparseable
 * output). That has always been reported as `ok: true`, because failing a
 * delivered build on our own infrastructure trouble would be worse. But it
 * makes "not run" and "passed" identical to the caller, and a caller that
 * cannot tell them apart cannot be honest about it — which matters most for
 * anything that reports a verdict onward, to a user or to a model deciding
 * whether its work is done. Telling an agent "no type errors" when tsc never
 * ran is how it ships broken code believing it checked.
 */
export interface GateResult {
  ok: boolean;
  issues: PreviewIssue[];
  /** True when the gate could not run. `ok` is still true — see above. */
  unavailable?: boolean;
  /**
   * WHY it could not run, when `unavailable` is true.
   *
   * Added 2026-11-29 after a real build. `check_page` reported "the sandbox
   * did not respond" and nothing else, and the model said so in its own
   * report: *"The reported check_page failure still needs its actual error
   * output to diagnose."* It then attempted a blind fix, broke compilation
   * and reverted — a wasted round that the cause alone would have prevented.
   *
   * The cause was never unknown. Every site below already logged it and then
   * dropped it on the way out. `runTests` has carried a `reason` for exactly
   * this purpose all along; the render and type gates simply never did.
   * An agent can only repair what it can observe.
   */
  reason?: string;
}

/**
 * What the servers actually said, for a gate that could not run.
 *
 * WHY THIS EXISTS — from a real build, 2026-11-29. `check_page` was
 * unavailable and the journey ran zero of ten steps, and the model's own
 * report said: *"The reported check_page failure still needs its actual error
 * output to diagnose."* It then guessed, broke compilation and reverted.
 *
 * The evidence was already in this process the whole time. `devLogs` and
 * `backendLogs` hold exactly what Vite and the generated backend printed —
 * the crash, the port conflict, the missing import — and `read_logs` serves
 * them to the model on request. Nothing attached them to the gate that
 * failed, so the model had to know to go and look, at the one moment it had
 * been told nothing was wrong with the code.
 *
 * Bounded on purpose: the tail is where a crash is, and an unbounded dump
 * here would undo the tool-result ceiling (see tool-result-limit.ts).
 * Never throws — it runs on the error path, where throwing would replace a
 * poor diagnosis with none at all.
 */
function previewEvidence(projectId: string, maxLines = 25): string {
  try {
    const sandbox = sandboxes.get(projectId);
    if (!sandbox) return "";
    const dev = (devLogs.get(sandbox.sandboxId) ?? []).slice(-maxLines);
    const backend = (backendLogs.get(sandbox.sandboxId) ?? []).slice(-maxLines);
    const parts: string[] = [];
    if (dev.length > 0) parts.push(`Last ${dev.length} line(s) the dev server printed:\n${dev.join("\n")}`);
    if (backend.length > 0) parts.push(`Last ${backend.length} line(s) the backend printed:\n${backend.join("\n")}`);
    if (parts.length === 0) {
      return "\n\nThe servers printed nothing at all, which usually means the process never started.";
    }
    return "\n\n" + parts.join("\n\n");
  } catch {
    return "";
  }
}

function skippedGate(projectId: string, gate: string): GateResult {
  const cause = lastSandboxFailure(projectId);
  logger.warn({ projectId, gate, cause }, "[e2b] gate skipped — no live sandbox; build is UNVERIFIED");
  return {
    ok: true,
    issues: [],
    unavailable: true,
    reason: cause
      ? `no live sandbox for this project, because starting one failed: ${cause}`
      : "no live sandbox for this project, and no start failure was recorded for it — " +
        "it was most likely paused or reclaimed rather than broken",
  };
}

/**
 * Agentic verification: after the app is written and the servers (re)started,
 * checks whether the REAL backend actually came up. If the Hono server crashed
 * on startup (bad import, runtime error, etc.) the preview's /api calls would
 * silently fail — instead we capture its error so the build flow can re-prompt
 * the model to fix src/server and try again. No-op for frontend-only apps.
 */
export async function verifyPreview(projectId: string): Promise<GateResult> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return skippedGate(projectId, "verifyPreview");

  let probe: BackendProbeResult = "unknown";
  try {
    const r = await sandbox.commands.run(BACKEND_PROBE_COMMAND, {
      cwd: sandbox.projectDir,
      timeoutMs: 10_000,
    });
    probe = readBackendProbe(r.stdout);
  } catch (err) {
    // Now this really does mean the sandbox could not answer. It used to mean
    // "there is no backend" as well, because the old `test ... && echo y`
    // exited 1 in that case and the SDK throws on a non-zero exit — which is
    // how a frontend-only app came to be reported as an unverified backend.
    logger.warn({ projectId, err }, "[e2b] backend probe did not answer");
    return {
      ok: true, issues: [], unavailable: true,
      reason: "the sandbox did not answer a probe for a backend entrypoint",
    };
  }
  if (probe === "unknown") {
    return {
      ok: true, issues: [], unavailable: true,
      reason: "the probe for a backend entrypoint returned nothing we could read",
    };
  }
  // No separate backend process to verify. This is the common case — a
  // frontend-only app, or a Next.js app whose Route Handlers the Next dev
  // server serves itself — and it is a clean pass, not an unverified one.
  if (probe === "no-backend") return { ok: true, issues: [] };

  // Give the backend a moment, then check it's listening. Any HTTP status
  // (even 404) means it's up; a refused connection means it crashed.
  await new Promise((r) => setTimeout(r, 2_500));
  let up = false;
  try {
    const probe = await sandbox.commands.run(
      "curl -s -o /dev/null -w '%{http_code}' -m 5 http://localhost:3001/ || echo DOWN",
      { timeoutMs: 12_000 },
    );
    const code = probe.stdout.trim();
    up = code !== "" && code !== "DOWN" && code !== "000";
  } catch {
    up = false;
  }

  if (up) return { ok: true, issues: [] };
  const message = extractBackendError(backendLogs.get(sandbox.sandboxId) ?? []) || "backend did not start on port 3001";
  return { ok: false, issues: [{ source: "src/server/index.ts", message }] };
}

/**
 * What a test run actually found.
 *
 * Deliberately not a GateResult. A GateResult has two states plus
 * "unavailable", and a test run has four that matter: the tests passed, the
 * tests failed, there are no tests, or the runner could not run. Collapsing
 * "no tests" into a pass is the failure mode worth designing against — an
 * agent that writes nothing and is told "tests passed" has been handed proof
 * of correctness it never earned.
 */
export type TestRunResult = {
  outcome: "passed" | "failed" | "none" | "unavailable";
  total: number;
  passed: number;
  failed: number;
  failures: Array<{ test: string; message: string }>;
  /** Why it couldn't run, when outcome is "unavailable". */
  reason?: string;
};

// Vitest's JSON reporter is jest-compatible. Only the fields used here are
// declared; the report carries a great deal more.
type VitestJsonReport = {
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  /**
   * SUITE counts, which are not test counts and are the only place a file that
   * could not be loaded shows up. Measured against vitest 2.1.9 (the template
   * pins ^2.1.8) on 2026-12-18: a test file with an unresolvable import gives
   * `numTotalTests: 0, numPassedTests: 0, numFailedTests: 0,
   * numFailedTestSuites: 1, success: false`, and its `testResults` entry has
   * `status: "failed"`, a `message` naming the import, and an EMPTY
   * `assertionResults`. Reading test counts alone therefore sees a run with
   * nothing failed in it.
   */
  numTotalTestSuites?: number;
  numFailedTestSuites?: number;
  /** vitest's own verdict on the whole run; false whenever anything failed. */
  success?: boolean;
  testResults?: Array<{
    name?: string;
    /** "passed" | "failed"; "failed" with no assertionResults is a collection failure. */
    status?: string;
    /** The suite-level error — why the file could not be loaded or run. */
    message?: string;
    assertionResults?: Array<{
      fullName?: string;
      title?: string;
      status?: string;
      failureMessages?: string[];
    }>;
  }>;
};

const VITEST_RESULT_PATH = "/tmp/lampcode-vitest.json";
const VITEST_EXIT_MARKER = "__LAMPCODE_VITEST_EXIT__";

/**
 * Reduce one vitest failure message to the part the model can act on.
 *
 * A raw message is the assertion ("expected 120 to be 108") followed by a
 * stack, most of which is absolute paths inside the sandbox's node_modules.
 * Those frames cost context and tell the model nothing it can use — but the
 * ONE frame that points at the project's own file is exactly what it needs to
 * find the failing line, so that is kept and the rest dropped.
 */
function summarizeFailure(raw: string): string {
  const lines = raw.split("\n");
  const assertion: string[] = [];
  let projectFrame: string | null = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith("at ")) {
      // Collect prose until the project's own frame is found, capped at 8
      // lines. The cap is what keeps @testing-library's failure report — which
      // prints the whole rendered DOM — from running away, while still keeping
      // its first few lines, where it says what it could not find.
      if (projectFrame === null && assertion.length < 8) assertion.push(t);
      continue;
    }
    if (projectFrame === null && !t.includes("node_modules")) projectFrame = t;
  }
  return [...assertion, ...(projectFrame ? [projectFrame] : [])]
    .filter((l) => l.length > 0)
    .join("\n")
    .trim();
}

/**
 * Run the project's vitest suite inside its sandbox and report what happened.
 *
 * vitest, jsdom and @testing-library live in the generated app's OWN
 * devDependencies (template.ts), not in .lampcode-tools like playwright: a
 * test file does `import { describe } from "vitest"`, and Node resolves a bare
 * specifier relative to the IMPORTING FILE, so a vitest installed anywhere
 * else is invisible to the tests that need it.
 *
 * The JSON reporter writes to a file under /tmp rather than stdout: the run's
 * own console output (a test's own logs, vite's warnings) shares stdout and
 * there is no reliable way to tell where the report begins. /tmp also keeps it
 * out of the project directory, where Vite's polling watcher would see it
 * appear and the file would end up in the user's project.
 */
export async function runTests(projectId: string): Promise<TestRunResult> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) {
    logger.warn({ projectId, gate: "runTests" }, "[e2b] gate skipped — no live sandbox");
    return { outcome: "unavailable", total: 0, passed: 0, failed: 0, failures: [], reason: "no live sandbox" };
  }

  // `;` not `&&`: a failing suite exits non-zero, which is the normal path
  // here, and the report still has to be read. The marker carries the real
  // exit code through, since the shell's own status is now always 0.
  const command =
    `rm -f ${VITEST_RESULT_PATH}; ` +
    `npx vitest run --reporter=json --outputFile=${VITEST_RESULT_PATH} 2>&1; ` +
    `echo "${VITEST_EXIT_MARKER}$?"; ` +
    `cat ${VITEST_RESULT_PATH} 2>/dev/null`;

  let output = "";
  try {
    const r = await sandbox.commands.run(command, {
      cwd: sandbox.projectDir,
      // Generously above the per-test 10s in vitest.config.ts: a cold first
      // run pays for vite's transform of every imported module.
      timeoutMs: 180_000,
    });
    output = r.stdout;
  } catch (err) {
    if (isCommandExit(err)) {
      output = err.stdout;
    } else {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn({ projectId, err: reason }, "[e2b] runTests could not run");
      return { outcome: "unavailable", total: 0, passed: 0, failed: 0, failures: [], reason };
    }
  }

  const result = parseVitestOutput(output);
  if (result.outcome === "unavailable") {
    // Logged here rather than in the parser, which stays pure so it can be
    // tested. Without this, a run that never produced a report left no trace
    // of why — missing vitest, a crash on startup and a timeout all read the
    // same from outside.
    logger.warn({ projectId, reason: result.reason }, "[e2b] runTests produced no parseable report");
  }
  return result;
}

/**
 * Pull a TestRunResult out of what the sandbox command printed.
 *
 * Separate and exported so it can be checked against real vitest output
 * (scripts/vitest-parse.test.ts) rather than trusted. Each branch here stands
 * for a specific way a run goes wrong, and a parser that reads a failing run
 * as a pass would be worse than having no test tool at all.
 */
export function parseVitestOutput(output: string): TestRunResult {
  const markerAt = output.indexOf(VITEST_EXIT_MARKER);
  const consoleOutput = markerAt === -1 ? output : output.slice(0, markerAt);
  const afterMarker = markerAt === -1 ? "" : output.slice(markerAt + VITEST_EXIT_MARKER.length);
  // The marker line is "<exit code>\n"; the report follows it.
  const newlineAt = afterMarker.indexOf("\n");
  const reportText = newlineAt === -1 ? "" : afterMarker.slice(newlineAt + 1).trim();

  let report: VitestJsonReport | null = null;
  if (reportText.startsWith("{")) {
    try {
      report = JSON.parse(reportText) as VitestJsonReport;
    } catch {
      // Fall through to the text-based readings below — a half-written report
      // is no worse than no report.
    }
  }

  if (!report) {
    // Two cases that are NOT "the tests failed", and must not be reported as
    // though they were.
    if (/No test files found/i.test(consoleOutput)) {
      return { outcome: "none", total: 0, passed: 0, failed: 0, failures: [] };
    }
    const reason =
      /not found|could not determine executable|ERR_MODULE_NOT_FOUND|Cannot find package/i.test(consoleOutput)
        ? "vitest is not installed in this sandbox — its template predates the test tooling"
        : `vitest produced no report. Output:\n${consoleOutput.slice(-1_500)}`;
    return { outcome: "unavailable", total: 0, passed: 0, failed: 0, failures: [], reason };
  }

  const total = report.numTotalTests ?? 0;
  const passed = report.numPassedTests ?? 0;
  const failed = report.numFailedTests ?? 0;

  const failedSuites = report.numFailedTestSuites ?? 0;

  const failures: Array<{ test: string; message: string }> = [];
  for (const suite of report.testResults ?? []) {
    let reportedFromThisSuite = 0;
    for (const a of suite.assertionResults ?? []) {
      if (a.status !== "failed") continue;
      const name = a.fullName || a.title || suite.name || "unnamed test";
      const message = (a.failureMessages ?? []).map(summarizeFailure).join("\n").trim();
      failures.push({ test: name, message: message || "failed with no message" });
      reportedFromThisSuite += 1;
    }
    // A suite that FAILED but produced no failed assertion never ran a test at
    // all: the file could not be loaded (a bad import, a syntax error, a throw
    // at module scope). That is the most actionable failure vitest reports and
    // the one the test counts cannot see, so it is named here as the FILE
    // rather than as a test — there is no test name to give.
    if (suite.status === "failed" && reportedFromThisSuite === 0) {
      failures.push({
        test: suite.name || "a test file",
        message:
          summarizeFailure(suite.message ?? "").trim()
          || "the file failed before any test ran, and vitest gave no reason",
      });
    }
  }

  // Order matters, and each branch is a claim about the run.
  //
  // A failed SUITE is a failure even when every test that managed to run
  // passed. Measured 2026-12-18 against vitest 2.1.9: one broken file beside
  // one good one reports `numTotalTests: 1, numPassedTests: 1,
  // numFailedTests: 0, numFailedTestSuites: 1, success: false` — which the
  // old `failed > 0 ? "failed" : "passed"` read as PASSED, and a broken test
  // file in the project then went on the user's receipt as a clean test gate.
  // Alone, the same file reported `total: 0` and so read as "none", i.e. "this
  // project has no tests" — and `none` is exempt from the gate nudge
  // (bite 28), so the model was never told either.
  if (failed > 0 || failedSuites > 0 || failures.length > 0) {
    return { outcome: "failed", total, passed, failed, failures };
  }
  if (total === 0) return { outcome: "none", total: 0, passed: 0, failed: 0, failures: [] };
  // Nothing we can read failed, yet vitest says the run did. We cannot call
  // that passed — the unknown-vs-none doctrine applied to a verdict we did not
  // produce — so it is reported as a failure that names its own opacity.
  if (report.success === false) {
    return {
      outcome: "failed",
      total,
      passed,
      failed,
      failures: [{
        test: "the test run as a whole",
        message:
          "vitest reported the run as failed but the report named no failing test or suite. "
          + "Run the suite directly to see the reason.",
      }],
    };
  }
  return { outcome: "passed", total, passed, failed, failures };
}


// tsc --pretty false emits one line per diagnostic:
//   src/components/Header.tsx(12,5): error TS2339: Property 'foo' does not exist on type 'Bar'.
const TSC_DIAGNOSTIC_RE = /^(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.+)$/gm;

/**
 * Type-check the generated project inside its own sandbox, where the real
 * dependency graph (react, hono, supabase, etc — the template's baked
 * node_modules) and the real tsconfig.json already live. Checking in-memory
 * in the Lampcode process instead would need a duplicate copy of every
 * package the template installs just to resolve types, and would report
 * "cannot find module" on all of them — not real errors, just noise.
 * typescript is globally installed in the template (no install step, no
 * network dependency), so this runs immediately after files are written.
 * No-op (ok:true) if no live in-process sandbox exists for this project —
 * same silent-skip behavior as verifyPreview.
 */
export async function runTypeCheck(projectId: string): Promise<GateResult> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return skippedGate(projectId, "runTypeCheck");

  let stdout = "";
  let exitCode = 0;
  try {
    const r = await sandbox.commands.run("tsc --noEmit --pretty false", {
      cwd: sandbox.projectDir,
      timeoutMs: 60_000,
    });
    stdout = r.stdout;
    exitCode = r.exitCode ?? 0;
  } catch (err) {
    if (isCommandExit(err)) {
      // Non-zero exit is the EXPECTED path when there are type errors —
      // the diagnostics are on stdout regardless of exit code. The exit code
      // is kept too: see typeCheckVerdict for what it alone can tell.
      stdout = err.stdout;
      exitCode = err.exitCode;
      if (!stdout.trim() && typeof err.stderr === "string") stdout = err.stderr;
    } else {
      // Sandbox unreachable, timed out, or tsc itself missing — don't block
      // the build on infrastructure trouble unrelated to the generated code,
      // but don't report it as a clean type check either: nothing was checked.
      return {
        ok: true, issues: [], unavailable: true,
        reason: `the type check could not run: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const issues: PreviewIssue[] = [];
  TSC_DIAGNOSTIC_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TSC_DIAGNOSTIC_RE.exec(stdout)) !== null) {
    const [, file, line, , code, text] = m;
    if (!file || !code || !text) continue;
    issues.push({ source: file, message: `${code}: ${text.trim()} (line ${line})` });
  }

  return typeCheckVerdict(exitCode, stdout, issues);
}

/**
 * The verdict of one `tsc --noEmit` run, from its exit code AS WELL AS its
 * located diagnostics.
 *
 * Exported and pure so it can be tested without a sandbox. It used to be
 * `ok: issues.length === 0`, which read every failure tsc reports WITHOUT a
 * `file(line,col)` prefix as a pass: `error TS18003: No inputs were found`,
 * a tsconfig tsc cannot read, and exit 127 — tsc not installed at all — all
 * came back `pass`. A gate that did not run, or ran and refused, is not a gate
 * that passed (measured 2026-12-23: TS18003 exits 2 with nothing locatable).
 */
export function typeCheckVerdict(
  exitCode: number,
  output: string,
  issues: PreviewIssue[],
): GateResult {
  if (issues.length > 0) return { ok: false, issues };
  if (exitCode === 0) return { ok: true, issues: [] };
  const global = output.split("\n").map((l) => l.trim()).filter((l) => /^error TS\d+:/.test(l));
  if (global.length > 0) {
    return {
      ok: false,
      issues: global.slice(0, 20).map((line) => ({ source: "tsc", message: line.replace(/^error /, "") })),
    };
  }
  const said = output.trim().split("\n").slice(-3).join(" ").slice(0, 300);
  return {
    ok: true, issues: [], unavailable: true,
    reason: exitCode === 127
      ? "the type check could not run: tsc is not installed in the sandbox"
      : `the type check could not run: tsc exited ${exitCode} without reporting a type error${said ? ` (${said})` : ""}`,
  };
}

/**
 * Headless-Chromium render check: loads the live Vite dev server INSIDE the
 * sandbox (localhost:5173 — never the external preview URL) and reports
 * console/page errors or an empty #root. Catches what verifyPreview() and
 * runTypeCheck() structurally cannot — a page that compiles clean and
 * type-checks clean but crashes or renders blank at runtime.
 *
 * check-render.mjs and its own Playwright install are baked into the image
 * at /home/user/.lampcode-tools (see template.ts) — deliberately outside the
 * generated app's own package.json/node_modules. No-op (ok:true) if no live
 * in-process sandbox exists, same silent-skip behavior as the other checks.
 */
export async function verifyBrowserRender(projectId: string): Promise<GateResult> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return skippedGate(projectId, "verifyBrowserRender");

  let stdout = "";
  try {
    const r = await sandbox.commands.run(
      `${TOOLS_ENV} node ${TOOLS_DIR}/check-render.mjs http://localhost:${devPort(await resolveFramework(projectId))}`,
      { timeoutMs: 30_000 },
    );
    stdout = r.stdout;
  } catch (err) {
    // Sandbox unreachable, timed out, or the check tooling itself missing —
    // don't block the build on infrastructure trouble unrelated to the
    // generated code (same policy as runTypeCheck's catch above), but the
    // page was never actually opened, so say so.
    //
    // Logged, not swallowed: this catch used to discard the error entirely,
    // so a browser check that kept failing across a whole session left no
    // trace of WHY — unreachable sandbox, missing script and timeout all
    // looked identical from outside.
    logger.warn(
      { projectId, err: err instanceof Error ? err.message : String(err) },
      "[e2b] verifyBrowserRender could not run",
    );
    return {
      ok: true, issues: [], unavailable: true,
      reason:
        `the render check threw before reporting: ${err instanceof Error ? err.message : String(err)}` +
        previewEvidence(projectId),
    };
  }

  let parsed: { ok: boolean; blank: boolean; errors: string[] };
  try {
    // The script prints exactly one JSON line on success or on its own
    // caught failure — but stdout could still have leading noise (e.g. an
    // npm/node warning), so parse the last line rather than the whole blob.
    const lastLine = stdout.trim().split("\n").pop() ?? "";
    parsed = JSON.parse(lastLine);
  } catch {
    // Unparseable output — infra noise, not a real render failure. Nothing
    // was learned about the page either way. The head of stdout is logged
    // because what the script actually printed is the only clue to why.
    logger.warn(
      { projectId, stdoutHead: stdout.slice(0, 300) },
      "[e2b] verifyBrowserRender output could not be parsed",
    );
    return {
      ok: true, issues: [], unavailable: true,
      reason:
        "the render script ran but printed no parseable report. What it did print: " +
        (stdout.trim().slice(0, 600) || "(nothing)") +
        previewEvidence(projectId),
    };
  }

  if (parsed.ok) return { ok: true, issues: [] };

  // Vite's HMR client is configured for the EXTERNAL e2b.app preview domain,
  // but check-render.mjs opens the page on localhost INSIDE the sandbox, so its
  // websocket is always refused there. It says nothing about the generated app,
  // and on every build it made this gate report failure on a page that rendered
  // fine — costing a repair dispatch and inviting the model to change working
  // code to satisfy a complaint about the environment.
  //
  // Matched narrowly: a localhost websocket failure and Vite's own two
  // messages. An app's websocket to its real backend does not match.
  const HMR_NOISE = [
    /^WebSocket connection to 'wss?:\/\/localhost[:/][^']*' failed/i,
    /^\[vite\] failed to connect to websocket/i,
    /^Error: WebSocket closed without opened\.?$/i,
  ];
  const errors = parsed.errors.filter(
    (e) => !HMR_NOISE.some((re) => re.test(e.trim())),
  );

  // Nothing left but that noise, and the page did render — it passed.
  if (!parsed.blank && errors.length === 0) return { ok: true, issues: [] };

  const message = parsed.blank
    ? `The app rendered a blank page (#root has no children)${errors.length > 0 ? ": " + errors.join("; ") : ""}`
    : `Console errors on load: ${errors.join("; ")}`;
  return { ok: false, issues: [{ source: "src/App.tsx", message }] };
}

// ── Agent observation reads ─────────────────────────────────────────────────
// These exist so the model can investigate the project it is working on rather
// than guessing from whatever was inlined into its prompt.

/** `.env`, `.env.local`, `src/.env.production`, … at any depth. */
const SECRET_FILE_RE = /(^|\/)\.env(\.|$)/i;

/**
 * Validate a model-chosen path before it reaches the filesystem.
 *
 * Returns the cleaned project-relative path, or null to refuse. Two things are
 * refused: anything that could escape the project dir (absolute paths, `..`), and
 * the preview env files. The env refusal is not about this project's own
 * secrets — it holds the shared preview Supabase and MongoDB credentials that
 * every generated app in the fleet uses. The agent never needs them: it writes
 * code that reads `import.meta.env.VITE_SUPABASE_URL` at runtime.
 */
function safeProjectPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const p = raw.trim().replace(/^\.\//, "");
  if (!p || p.startsWith("/") || p.includes("..") || p.includes("\0")) return null;
  if (SECRET_FILE_RE.test(p)) return null;
  return p;
}

/** Read one project file out of the live sandbox. Throws with a readable reason. */
export async function readProjectFile(projectId: string, path: string): Promise<string> {
  await awaitWarming(projectId);
  const sandbox = workspaceFor(projectId);
  if (!sandbox) throw new Error("no live sandbox for this project");
  const safe = safeProjectPath(path);
  if (!safe) throw new Error(`refused to read "${path}"`);
  const content = await sandbox.files.read(`${sandbox.projectDir}/${safe}`);
  // What was read is what a later write may replace — see seenInWorkspace.
  noteSeen(projectId, safe, content);
  return content;
}

/** Remove one validated project file from the live sandbox. */
export async function deleteProjectFileFromSandbox(projectId: string, path: string): Promise<void> {
  await awaitWarming(projectId);
  const sandbox = workspaceFor(projectId);
  if (!sandbox) throw new Error("no live sandbox for this project");
  const safe = safeProjectPath(path);
  if (!safe) throw new Error(`refused to delete "${path}"`);
  const fullPath = `${sandbox.projectDir}/${safe}`;
  if (isUserWorkspace(projectId)) {
    const refused = await refusedWorkspaceChanges(projectId, { [safe]: null });
    if (refused.length > 0) throw new WorkspaceRefusedError(refused, []);
    // Recorded before the removal, and only if there is something to remove.
    if (await sandbox.files.exists(fullPath)) await turnJournals.get(projectId)?.recordChanges({ [safe]: null });
    noteSeen(projectId, safe, null);
  }
  // E2B remove is not a no-op for missing paths; checking first keeps a retry idempotent.
  if (await sandbox.files.exists(fullPath)) await sandbox.files.remove(fullPath);
}

/** List the project's source files (excludes deps, build output and env files). */
export async function listProjectFiles(projectId: string): Promise<string[]> {
  await awaitWarming(projectId);
  const sandbox = workspaceFor(projectId);
  if (!sandbox) throw new Error("no live sandbox for this project");
  const r = await sandbox.commands.run(
    "find . -type f " +
      "-not -path './node_modules/*' -not -path './.git/*' -not -path './dist/*' " +
      "-not -path './.next/*' -not -name '.env*' | sed 's|^\\./||' | sort | head -400",
    { cwd: sandbox.projectDir, timeoutMs: 15_000 },
  );
  return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * Recent dev-server and app-backend output for this project's sandbox.
 * Both are ring buffers captured as the processes run — nothing is re-executed.
 */
export async function readSandboxLogs(projectId: string): Promise<{ dev: string[]; backend: string[] } | null> {
  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return null;
  return {
    dev: devLogs.get(sandbox.sandboxId) ?? [],
    backend: backendLogs.get(sandbox.sandboxId) ?? [],
  };
}

/** Whether a live, in-process sandbox is currently held for this project. */
export function hasSandbox(projectId: string): boolean {
  return sandboxes.has(projectId);
}

/**
 * Whether this project has ANY sandbox record (live in-process OR a paused
 * snapshot saved in Redis). Used to route follow-up edits of a fullstack
 * project back to the E2B preview instead of falling through to Sandpack.
 */
export async function hasSandboxRecord(projectId: string): Promise<boolean> {
  if (sandboxes.has(projectId)) return true;
  try {
    return (await loadSandboxId(projectId)) !== null;
  } catch {
    return false;
  }
}

/**
 * Resumes (or, failing that, creates) a running sandbox for the project and
 * makes sure its Vite dev server is up — WITHOUT writing any app files. The
 * template already ships a baked baseline scaffold, so a fresh sandbox serves a
 * "Loading…" page immediately; the real files are streamed in later via HMR.
 * Registers the sandbox in the in-process map and Redis.
 */
async function acquireRunningSandbox(
  projectId: string,
  log: PreviewLogCallback,
  framework: FullstackFramework = "react",
): Promise<SandboxHandle> {
  // Validate the requested template before resuming or disposing of any
  // existing sandbox. A missing Next.js candidate must never destroy a working
  // Vite preview before the fail-closed configuration error is reported.
  const templateId = templateForDriver(framework);
  const savedSandboxId = await loadSandboxId(projectId);
  if (savedSandboxId) {
    const savedFramework = await loadFramework(projectId);
    if (canReuseSandboxForFramework(savedFramework, framework)) {
      const resumed = await tryResumeSandbox(projectId, savedSandboxId);
      if (resumed) {
        rememberSandbox(projectId, resumed, framework);
        // A resumed snapshot's dev server may not have survived the pause —
        // verify and restart it if needed rather than assuming.
        await ensureDevServer(resumed, log, framework);
        clearSandboxFailure(projectId);
        log("Resumed existing sandbox");
        return resumed;
      }
    } else {
      log(`Replacing stored ${savedFramework ?? "legacy/unknown"} sandbox with ${framework} runtime`);
      const stale = await tryResumeSandbox(projectId, savedSandboxId);
      if (stale) await stale.kill().catch(() => {});
      await deleteSandboxId(projectId);
    }
  }

  log("Creating fresh sandbox from template...");
  let sandbox: SandboxHandle;
  try {
    sandbox = await createSandboxWithRetry(templateId, projectId, log);
  } catch (err) {
    recordSandboxFailure(
      projectId,
      `E2B would not create a sandbox: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
  console.log("[E2B] Sandbox created:", sandbox.sandboxId);
  rememberSandbox(projectId, sandbox, framework);
  await saveSandboxId(projectId, sandbox.sandboxId, framework);

  try {
    // Inject preview env BEFORE the dev server boots (env is only read at startup).
    await writePreviewEnv(sandbox, projectId, log);
    await patchSandboxTsconfig(sandbox, log);
    await patchSandboxTypeShims(sandbox, log, framework);
    // Baked scaffold already has node_modules — this is just dev-server startup.
    const devLog = makeDevLog(log, sandbox.sandboxId);
    await startDevServer(sandbox, devLog.log, framework);
    const ready = await waitForServerReady(previewUrlFor(sandbox, framework), framework);
    if (!ready) {
      // One restart before giving up. The common reasons a dev server misses
      // its first window — a port still held by a half-dead process, a cold
      // cache pushing boot past the poll timeout — are exactly the ones a
      // restart fixes, and the alternative is killing the sandbox and failing
      // every gate on the build.
      const firstDiag = await fetchDevServerDiag(sandbox, framework, devLog.last());
      logger.warn(
        { projectId, framework, firstDiag },
        "[e2b] dev server missed its first readiness window — restarting it once",
      );
      log(
        `Dev server did not answer within ${readyPollTimeoutMs(framework) / 1000}s — ` +
        "restarting it once before giving up.",
      );
      // ensureDevServer already re-probes, kills a half-dead process, restarts
      // and waits, and throws with its own diagnosis. Reused, not reimplemented.
      await ensureDevServer(sandbox, log, framework).catch((err: unknown) => {
        throw new Error(
          "Dev server did not become ready after two attempts. " +
          `First attempt: ${firstDiag} Second attempt: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    clearSandboxFailure(projectId);
    return sandbox;
  } catch (err) {
    recordSandboxFailure(
      projectId,
      `the sandbox was created but could not be made ready: ${err instanceof Error ? err.message : String(err)}`,
    );
    // Don't leave a dead sandbox registered as "live" — the completion path
    // would reuse it and hand the client a broken preview URL. Clean up fully
    // so it does a fresh cold start instead.
    forgetSandbox(projectId);
    await deleteSandboxId(projectId).catch(() => {});
    await sandbox.kill().catch(() => {});
    throw err;
  }
}

/**
 * Kicks off sandbox boot in the BACKGROUND at build start so it warms up in
 * parallel with AI code generation (the "ensure sandbox first" pattern). By the
 * time files are ready, Vite is already running and we only stream the files in.
 * Idempotent: a no-op if the sandbox is already live or already warming.
 */
export function prewarmSandbox(projectId: string, framework: FullstackFramework = "react", onLog?: PreviewLogCallback): void {
  if (!sandboxCanStart()) return;

  const log = (line: string): void => {
    onLog?.(line);
    logger.debug({ projectId, line }, "[e2b:prewarm]");
  };

  const live = sandboxes.get(projectId);
  const liveFramework = live ? frameworkOfLive(projectId, live) : null;
  const activeWarm = warmingSandboxes.get(projectId);
  if (activeWarm && warmingFrameworks.get(projectId) === framework) return;
  if (!activeWarm && live && liveFramework === framework) return;

  // Validate the target before killing or replacing a healthy preview. A
  // missing candidate template must fail the build immediately; silently
  // returning here could leave tools attached to an old, incompatible runtime.
  if (activeWarm || !live || liveFramework !== framework) {
    const templateId = templateForDriver(framework);
    log(`Selected ${framework} runtime template: ${templateId}`);
  }

  if (activeWarm) {

    // A different framework is already warming. Queue this runtime switch
    // behind it, rather than returning and letting the agent use the wrong VM.
    let queued!: Promise<SandboxHandle>;
    queued = activeWarm
      .then(() => undefined, (err: unknown) => {
        logger.warn({ projectId, err }, "[e2b] previous prewarm failed before runtime switch");
        return undefined;
      })
      .then(async () => {
        const current = sandboxes.get(projectId);
        const currentFramework = current ? frameworkOfLive(projectId, current) : null;
        if (current && currentFramework === framework) return current;
        if (current) {
          log(`Replacing warmed ${currentFramework} sandbox with ${framework} runtime`);
          await killSandbox(projectId);
        }
        return acquireRunningSandbox(projectId, log, framework);
      })
      .catch((err) => {
        logger.warn({ projectId, framework, err }, "[e2b] queued prewarm failed (completion will retry)");
        throw err;
      })
      .finally(() => {
        // An earlier warm must not delete a newer queued replacement.
        if (warmingSandboxes.get(projectId) === queued) {
          warmingSandboxes.delete(projectId);
          warmingFrameworks.delete(projectId);
        }
      });

    warmingSandboxes.set(projectId, queued);
    warmingFrameworks.set(projectId, framework);
    void queued.catch(() => {});
    return;
  }

  let promise!: Promise<SandboxHandle>;
  promise = (async () => {
    const current = sandboxes.get(projectId);
    const currentFramework = current ? frameworkOfLive(projectId, current) : null;
    if (current && currentFramework !== framework) {
      log(`Replacing live ${currentFramework} sandbox with ${framework} runtime`);
      await killSandbox(projectId);
    }
    return acquireRunningSandbox(projectId, log, framework);
  })()
    .catch((err) => {
      // Don't let a prewarm failure kill anything — the complete path will
      // fall back to a full create. Just surface it and clear the entry.
      logger.warn({ projectId, framework, err }, "[e2b] prewarm failed (will cold-start on complete)");
      // Backstop. acquireRunningSandbox names the causes it knows; anything
      // else that threw on the way here — an unusable template, a failed
      // Redis write — would otherwise leave the gates with no explanation at
      // all. Never overwrite a more precise reason that is already recorded.
      if (lastSandboxFailure(projectId) === undefined) {
        recordSandboxFailure(
          projectId,
          `starting the sandbox failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      throw err;
    })
    .finally(() => {
      if (warmingSandboxes.get(projectId) === promise) {
        warmingSandboxes.delete(projectId);
        warmingFrameworks.delete(projectId);
      }
    });

  warmingSandboxes.set(projectId, promise);
  warmingFrameworks.set(projectId, framework);
  void promise.catch(() => {});
}

/** Awaits an in-flight prewarm (if any) so we never race into a 2nd sandbox. */
async function awaitWarming(projectId: string): Promise<void> {
  // A framework switch can replace an in-flight warm with a queued promise.
  // Keep waiting until the promise currently registered for this project is
  // the one that just settled; otherwise callers may resume the stale runtime.
  while (true) {
    const warming = warmingSandboxes.get(projectId);
    if (!warming) return;
    try {
      await warming;
    } catch (err) {
      // prewarm failed — fall through; caller's own create path handles it.
      // Logged (was previously silent) so a stuck/failed warm is visible
      // in Railway logs instead of looking like an unexplained hang.
      logger.warn({ projectId, err }, "[e2b] awaited prewarm failed");
    }
    if (warmingSandboxes.get(projectId) === warming) return;
  }
}

/**
 * Pushes new files straight into a project's already-running sandbox and
 * returns its preview URL — no install, no dev-server (re)start, no
 * readiness poll. Used for follow-up builds: Vite's HMR picks up the file
 * changes and refreshes the preview automatically.
 *
 * Throws if no live sandbox is held for the project — callers should guard
 * with `hasSandbox(projectId)` first.
 */
export async function writeFilesToSandbox(
  projectId: string,
  files: Record<string, string>,
  onLog?: PreviewLogCallback,
): Promise<string> {
  const log = (line: string): void => {
    onLog?.(line);
    logger.debug({ projectId, line }, "[e2b]");
  };

  // The user's own folder: write the files and nothing else. There is no
  // preview URL on this machine yet, and saying "" is honest where inventing
  // one would not be.
  const workspace = userWorkspaces.get(projectId);
  if (workspace) {
    await writeUserWorkspace(projectId, workspace, files, log);
    return "";
  }

  await awaitWarming(projectId);
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) {
    throw new Error(`No live E2B sandbox for project ${projectId}`);
  }

  // `resolveFramework`, not the raw `sandboxFrameworks.get(...) ?? "react"`
  // this line used to be. The in-memory Map is EMPTY after every restart of
  // this process while the sandbox keeps running in E2B and is later resumed
  // (bite 32), so the raw read hands a Next.js project the word "react" — and
  // since 2026-12-14 that word decides whether a stylesheet import is written
  // into one of its files. A guard is only as safe as the check behind it
  // (bite 28), so the check had to go to Redis. Seven other raw-fallback reads
  // remain in this file; they are named in HISTORY and are NOT touched here,
  // because nothing in this change makes them decide anything new.
  const framework = await resolveFramework(projectId);
  patchViteConfig(files, log);
  patchEntryStylesheet(files, log, framework);
  patchServerWebSocket(files, log);
  // Heartbeat: every follow-up write extends the sandbox lifetime so an
  // actively-used session never hits the timeout set at create/resume.
  await sandbox.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
  await writeFiles(sandbox, files, log);
  // Before ensureDevServer, which is what makes this safe: on a follow-up the
  // dev server may already be running, and installing underneath a live one is
  // exactly what broke previews before. ensureDevServer restarts it if the
  // install disturbed it, so new deps are picked up either way.
  await installExtraDependencies(sandbox, files, log);
  await patchSandboxTsconfig(sandbox, log);
  await patchSandboxTypeShims(sandbox, log, framework);
  await ensureDevServer(sandbox, log, framework);
  const url = previewUrlFor(sandbox, framework);
  log(`Preview updated at ${url} (HMR will refresh automatically)`);
  return url;
}

/**
 * Resume-on-open: when a user re-opens a project (no new build), bring its
 * preview back to life and return a FRESH URL. Resume-only — it never creates a
 * brand-new sandbox, because a fresh sandbox wouldn't contain the user's
 * generated files (those live in the paused snapshot). Returns null when there
 * is nothing to resume (no prior build, or the snapshot expired) so the caller
 * simply leaves the preview as-is until the next build.
 */
/**
 * Bring a project's preview back when there is nothing left to resume.
 *
 * ensurePreviewForProject is resume-only by design and returns null once E2B
 * has reclaimed the sandbox — which is what a user hits whenever they close
 * the tab and come back later. Nothing downstream distinguished that from "no
 * preview exists", so the client was left on a dead pane with no explanation.
 *
 * This rebuilds from the files already in storage: a cold sandbox written with
 * the project as it was last saved. Deliberately NOT called on open — it costs
 * a fresh sandbox every time, so it runs only when the user asks for it.
 *
 * Returns null if the project has no stored files, i.e. there is genuinely
 * nothing to restore, which the caller should say rather than retry.
 */
export async function restorePreviewForProject(
  projectId: string,
  sessionId: string,
  onLog?: PreviewLogCallback,
): Promise<string | null> {
  if (!sandboxCanStart() || !resumesPreviewOnOpen()) return null;

  // A sandbox that is still alive or still resumable beats rebuilding one.
  const existing = await ensurePreviewForProject(projectId, onLog);
  if (existing) return existing;

  let files: Record<string, string>;
  try {
    files = await downloadProjectFiles(projectId);
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] restore: could not read stored project files");
    throw new Error("the saved project files could not be read");
  }

  const count = Object.keys(files).length;
  if (count === 0) {
    logger.info({ projectId }, "[e2b] restore: project has no stored files");
    return null;
  }

  // createPreviewSandbox, NOT writeFilesToSandbox: the latter requires a live
  // sandbox and throws "No live E2B sandbox" when there is none, which is
  // exactly the case this function exists to handle. It did, in production.
  const framework = (await loadFramework(projectId)) ?? "react";
  onLog?.(`Restoring preview from ${count} saved file(s)...`);
  logger.info({ projectId, count, framework }, "[e2b] restore: rebuilding sandbox from stored files");
  return await createPreviewSandbox(sessionId, projectId, framework, files, onLog);
}

/**
 * Re-write a running preview's `.env` and restart its dev server.
 *
 * WHY THIS EXISTS. `writePreviewEnv` runs exactly once, at sandbox CREATION
 * (`createPreviewSandbox`), because env is only read at process startup. Every
 * other path — `ensurePreviewForProject`'s reuse branch, a resumed snapshot, a
 * follow-up build — keeps the sandbox it already has and never rewrites the
 * file. So a key the user stored AFTER their first build never reached the
 * running app at all, however many builds followed.
 *
 * Measured 2026-12-05: a build authored a TMDB client, the user was told a
 * credential was needed, and the generated app still ran without it. The
 * storage path was fine (`loadProjectEnvVars` is read by `writePreviewEnv`);
 * the refresh was missing.
 *
 * It restarts the dev server on purpose. Writing `.env` alone changes nothing
 * a running Vite or Node process can see, and a "stored" toast over an app that
 * still cannot authenticate is worse than no toast.
 *
 * Returns what actually happened, so a caller can tell the user the truth:
 * `"restarted"` the app is now running with the new value, `"no-sandbox"` there
 * is nothing running yet and the next build will pick it up, `"failed"` the file
 * was written but the restart did not come back up.
 */
export async function refreshProjectEnv(
  projectId: string,
  onLog?: PreviewLogCallback,
): Promise<"restarted" | "no-sandbox" | "failed"> {
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return "no-sandbox";

  const log = (line: string): void => {
    onLog?.(line);
    logger.debug({ projectId, line }, "[e2b:env-refresh]");
  };
  const framework = frameworkOfLive(projectId, sandbox);

  try {
    await writePreviewEnv(sandbox, projectId, log);
    // Same restart shape as ensureDevServer: kill first so the new process
    // cannot lose a race for the port against the old one.
    // Scoped by the driver: `pkill -f` inside E2B, only our own children on
    // the user's machine (sandbox-driver.ts, `commands.stop`).
    await sandbox.commands.stop(devKillPattern(framework));
    await sandbox.commands.stop("src/server/index");
    await sandbox.commands.stop("uvicorn");
    const devLog = makeDevLog(log, sandbox.sandboxId);
    await startDevServer(sandbox, devLog.log, framework);
    const ready = await waitForServerReady(previewUrlFor(sandbox, framework), framework);
    if (!ready) {
      logger.warn({ projectId }, "[e2b] env refreshed but the dev server did not come back up");
      return "failed";
    }
    return "restarted";
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] could not refresh the preview environment");
    return "failed";
  }
}

export async function ensurePreviewForProject(
  projectId: string,
  onLog?: PreviewLogCallback,
): Promise<string | null> {
  if (!sandboxCanStart() || !resumesPreviewOnOpen()) return null;

  const log = (line: string): void => {
    onLog?.(line);
    logger.debug({ projectId, line }, "[e2b:resume-on-open]");
  };

  await awaitWarming(projectId);

  // Already live in this process — just make sure the dev server is up.
  const live = sandboxes.get(projectId);
  if (live) {
    const framework = frameworkOfLive(projectId, live);
    try {
      await ensureDevServer(live, log, framework);
      await live.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
      return previewUrlFor(live, framework);
    } catch {
      // live ref is dead — drop it and try to resume the snapshot below.
      forgetSandbox(projectId);
    }
  }

  const savedId = await loadSandboxId(projectId);
  if (!savedId) return null; // never built / snapshot gone — nothing to resume.

  // Load the framework from Redis so the correct port (3000 vs 5173) is used
  // after a server restart when the in-memory sandboxFrameworks map is empty.
  const persistedFramework = await loadFramework(projectId);

  let warm = warmingSandboxes.get(projectId);
  if (!warm) {
    warm = (async () => {
      const resumed = await tryResumeSandbox(projectId, savedId);
      if (!resumed) throw new Error("resume-on-open: snapshot unavailable");
      // The only place the framework is DECIDED rather than read: this process
      // holds nothing yet, so it takes Redis's answer, and "react" here is a
      // genuine last resort for a project Redis has never heard of.
      const framework = sandboxFrameworks.get(projectId) ?? persistedFramework ?? "react";
      rememberSandbox(projectId, resumed, framework);
      await ensureDevServer(resumed, log, framework);
      return resumed;
    })().finally(() => {
      if (warmingSandboxes.get(projectId) === warm) {
        warmingSandboxes.delete(projectId);
        warmingFrameworks.delete(projectId);
      }
    });
    warmingSandboxes.set(projectId, warm);
    warmingFrameworks.set(projectId, persistedFramework ?? "react");
  }

  try {
    const sb = await warm;
    await sb.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
    const framework = frameworkOfLive(projectId, sb);
    return previewUrlFor(sb, framework);
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] resume-on-open failed — preview needs a rebuild");
    return null;
  }
}

/**
 * Returns the live preview URL for a project's sandbox, creating, resuming,
 * or reusing one as needed (the "Lovable" get-or-create pattern):
 *
 *   1. Already running in this process?  → write files, verify Vite, return URL.
 *   2. A prewarm/acquire in flight?       → await the SAME promise (no 2nd sandbox).
 *   3. Otherwise → acquireRunningSandbox: resume the paused snapshot or create
 *      fresh from TEMPLATE_ID, inject preview env, start Vite, wait until ready.
 *
 * Every turn refreshes the sandbox lifetime (setTimeout heartbeat).
 * Never kills an existing sandbox — reuse, not replace.
 */
export async function createPreviewSandbox(
  sessionId: string,
  projectId: string,
  framework: FullstackFramework,
  files: Record<string, string>,
  onLog?: PreviewLogCallback,
): Promise<string> {
  console.log("[E2B] Starting sandbox creation for session:", sessionId, "project:", projectId);
  console.log("[E2B] Driver:", sandboxDriver().name, "API key present:", !!config.E2B_API_KEY);
  console.log("[E2B] File count:", Object.keys(files).length);

  if (!sandboxCanStart()) {
    console.error("[E2B] E2B_API_KEY is not configured — cannot start preview sandbox");
    throw new Error("E2B_API_KEY is not configured on the server");
  }

  // Fail closed before touching a currently working preview if the requested
  // framework has no verified template configured.
  templateForDriver(framework);

  const log = (line: string): void => {
    onLog?.(line);
    logger.debug({ sessionId, projectId, line }, "[e2b]");
  };

  patchViteConfig(files, log);
  patchEntryStylesheet(files, log, framework);
  patchServerWebSocket(files, log);

  let sandbox: SandboxHandle | undefined;
  try {
    // ── Acquire (race-proof): live → in-flight warm → resume-or-create ──────
    // All acquisition funnels through the warmingSandboxes promise-cache, so
    // concurrent callers (prewarm vs completion, double builds) always share
    // ONE sandbox instead of leaking a second one.
    await awaitWarming(projectId);
    let warm = warmingSandboxes.get(projectId);
    if (!warm) {
      const live = sandboxes.get(projectId);
      const liveFramework = live ? frameworkOfLive(projectId, live) : null;
      if (live && liveFramework === framework) {
        sandbox = live;
        console.log("[E2B] Reusing live in-process sandbox for project:", projectId);
      } else {
        // Put framework replacement inside the same promise lock as cold
        // creation. Concurrent build turns then share one kill/recreate cycle
        // rather than racing into multiple new E2B sandboxes.
        warm = (async () => {
          if (live) {
            log(`Replacing live ${liveFramework} sandbox with ${framework} runtime`);
            await killSandbox(projectId);
          }
          return acquireRunningSandbox(projectId, log, framework);
        })().finally(() => {
          if (warmingSandboxes.get(projectId) === warm) {
            warmingSandboxes.delete(projectId);
            warmingFrameworks.delete(projectId);
          }
        });
        warmingSandboxes.set(projectId, warm);
        warmingFrameworks.set(projectId, framework);
      }
    }
    if (!sandbox) {
      const activeWarm = warm ?? warmingSandboxes.get(projectId);
      if (!activeWarm) throw new Error("Preview sandbox acquisition lost its in-flight promise");
      sandbox = await activeWarm;
    }

    // Each build turn extends the sandbox lifetime — a long iterate session
    // must not die at the timeout set when the sandbox was first created.
    await sandbox.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});

    await writeFiles(sandbox, files, log);
    // Same ordering as the follow-up write path: install before the dev server
    // is (re)started, never underneath a running one.
    await installExtraDependencies(sandbox, files, log);
    await patchSandboxTsconfig(sandbox, log);
    await patchSandboxTypeShims(sandbox, log, framework);
    await ensureDevServer(sandbox, log, framework);

    const url = previewUrlFor(sandbox, framework);
    console.log("[E2B] Dev server is ready:", url);
    log(`Preview ready at ${url}`);
    return url;
  } catch (err) {
    console.error("[E2B] FULL ERROR:", err);
    console.error("[E2B] Error name:", err instanceof Error ? err.name : typeof err);
    console.error("[E2B] Error message:", err instanceof Error ? err.message : String(err));
    console.error("[E2B] Error stack:", err instanceof Error ? err.stack : undefined);
    forgetSandbox(projectId);
    await sandbox?.kill().catch(() => {});
    throw err;
  }
}

/**
 * Pauses a project's sandbox: snapshots its state on E2B's side and drops the
 * in-process reference, but keeps the Redis record (the saved sandboxId is
 * exactly what `createPreviewSandbox` needs to resume it later). No-op if no
 * live sandbox is held in this process.
 */
export async function pauseSandbox(projectId: string): Promise<void> {
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return;

  try {
    await sandbox.pause();
    forgetSandbox(projectId);
    console.log("[E2B] Paused sandbox for project:", projectId);
  } catch (err) {
    logger.error({ projectId, err }, "[e2b] Failed to pause sandbox");
    throw err;
  }
}

/**
 * Tears down the sandbox for a project entirely — removes both the in-process
 * reference and the Redis record (unlike pause, there is nothing to resume
 * afterwards). Use only on project delete or explicit user cancel; never on
 * follow-up builds — those should reuse the existing sandbox.
 */
export async function killSandbox(projectId: string): Promise<void> {
  // The workspace's own commands (a server the model started with `shell`)
  // are this project's processes too; an interrupt must not leave them behind.
  await detachUserWorkspace(projectId);
  try {
    const existing = sandboxes.get(projectId);
    forgetSandbox(projectId);
    if (existing) {
      await existing.kill().catch((err) => {
        logger.warn({ projectId, err }, "Failed to kill E2B sandbox");
      });
    }
    await deleteSandboxId(projectId);
  } catch (err) {
    logger.error({ projectId, err }, "[e2b] Failed to kill sandbox");
    throw err;
  }
}

/**
 * Tears down every active in-process sandbox. Used on process shutdown
 * (SIGTERM) so we don't leak running E2B VMs when the server restarts/
 * redeploys — without this, sandboxes only die via their own 30-minute idle
 * timeout on E2B's side.
 */
export async function killAllSandboxes(): Promise<void> {
  const projectIds = [...sandboxes.keys()];
  if (projectIds.length === 0) return;
  logger.info({ count: projectIds.length }, "Killing all active E2B sandboxes");
  await Promise.all(projectIds.map((projectId) => killSandbox(projectId)));
}

/**
 * Capture a screenshot of the running preview, for the project card thumbnail.
 *
 * Playwright and Chromium are already baked into the template (they back
 * verifyBrowserRender), so this writes a tiny capture script into /tmp at
 * runtime rather than requiring a template rebuild. The PNG comes back as
 * base64 through stdout because that is the one channel guaranteed to work for
 * binary data across the sandbox boundary without a second round trip.
 *
 * Returns null on any failure. A missing thumbnail is a cosmetic gap; it must
 * never fail a build that otherwise succeeded — same policy as the other
 * sandbox-side gates.
 */
export type PreviewScreenshotViewport = "desktop" | "mobile";

/**
 * Capture the running preview at a fixed evaluation viewport.
 *
 * The default remains the existing project-card thumbnail size. Eval callers
 * can request a phone-sized viewport without installing another browser or
 * changing the generated project.
 */
export async function capturePreviewScreenshot(
  projectId: string,
  viewport: PreviewScreenshotViewport = "desktop",
): Promise<Buffer | null> {
  const sandbox = sandboxes.get(projectId);
  if (!sandbox) return null;

  const framework = await resolveFramework(projectId);
  const port = devPort(framework);
  const dimensions = viewport === "mobile"
    ? { width: 390, height: 844 }
    : { width: 1280, height: 800 };
  const script = `
import { chromium } from "playwright";
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: ${dimensions.width}, height: ${dimensions.height} } });
let navError = null;
try {
  await p.goto("http://localhost:${port}", { waitUntil: "networkidle", timeout: 20000 });
} catch (err) {
  navError = String(err && err.message ? err.message : err).slice(0, 300);
}
await p.waitForTimeout(1200);
const buf = await p.screenshot({ type: "png" });
await b.close();
if (navError) { process.stdout.write("NAVFAIL:" + navError); }
else { process.stdout.write("B64:" + buf.toString("base64")); }
`;

  try {
    await sandbox.files.write(`${TOOLS_DIR}/lampcode-shot.mjs`, script);
    const r = await sandbox.commands.run(
      `${TOOLS_ENV} node ${TOOLS_DIR}/lampcode-shot.mjs`,
      { timeoutMs: 45_000 },
    );
    // A screenshot taken after a failed navigation is a picture of a blank
    // tab, and it was being handed to the user captioned "what the app looked
    // like when I finished". The script now refuses to encode one and says
    // why instead; without this line the reason would be dropped here exactly
    // as it was dropped in the render sweep.
    const navFail = r.stdout.indexOf("NAVFAIL:");
    if (navFail !== -1) {
      logger.warn(
        { projectId, framework, port, reason: r.stdout.slice(navFail + 8, navFail + 308).trim() },
        "[e2b] preview screenshot: the browser could not open the dev server — no screenshot taken",
      );
      return null;
    }
    const marker = r.stdout.indexOf("B64:");
    if (marker === -1) return null;
    const b64 = r.stdout.slice(marker + 4).trim();
    if (!b64) return null;
    const buf = Buffer.from(b64, "base64");
    // A PNG under ~1KB is a blank or failed render, not a screenshot worth showing.
    return buf.length > 1024 ? buf : null;
  } catch (err) {
    logger.warn({ projectId, err }, "[e2b] preview screenshot failed");
    return null;
  }
}
