import {
  pgTable,
  pgEnum,
  text,
  boolean,
  timestamp,
  integer,
  jsonb,
  doublePrecision,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";

// ── Better-Auth required tables ─────────────────────────────────────────────

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  role: text("role").notNull().default("user"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { mode: "date" }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { mode: "date" }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  createdAt: timestamp("created_at", { mode: "date" }),
  updatedAt: timestamp("updated_at", { mode: "date" }),
});

// ── Domain types for JSONB columns ───────────────────────────────────────────

export type PlanQuestion = {
  id: string;
  text: string;
  type: "text" | "choice" | "multiChoice";
  options?: string[] | undefined;
  required?: boolean | undefined;
};

export type PlanAnswer = {
  questionId: string;
  answer: string;
};

export type InterviewData = {
  questions: PlanQuestion[];
  answers: PlanAnswer[];
};

/**
 * A long build's file-by-file plan, produced by one cheap dispatch before the
 * build starts (`src/agents/build-planner.ts`).
 *
 * Why this exists: a big build was one long improvisation. The ForgeFlow build
 * died mid-repair at round 14 with no statement anywhere of what it had set out
 * to make, so there was nothing to resume against and no way to tell which of
 * its fifteen files were the ones it still needed.
 *
 * This REPLACES an older `PlanTask` type ({agent, task, estimatedTokens,
 * phase}) from a multi-agent design that was never built. Its column,
 * `plan_tasks`, was NULL in all 309 rows and had no reader or writer anywhere,
 * so the column is reused rather than migrated — hence the name.
 */
export type PlannedFile = {
  /** Project-relative path, e.g. "src/views/Dashboard.tsx". */
  path: string;
  /** One line on what it contains and why it exists. */
  purpose: string;
};

export type BuildPlan = {
  /** One or two sentences: what is being built, in the planner's own words. */
  summary: string;
  /** The files to write, in the order they should be written. */
  files: PlannedFile[];
  /** How the thing actually works, decided before any file was listed: what
   *  the user does step by step, what has to be stored, what has to be
   *  computed, and WHO does the work — for a calorie tracker, whether the
   *  calories come from a lookup table the app ships, something the user types
   *  in, or a model call. A file list cannot express any of that, and a build
   *  that never decided it produces an app that looks right and does nothing. */
  approach?: string[];
  /** Anything the planner judged out of scope, so the build does not drift
   *  into it and the user can see what was deliberately left out. */
  outOfScope?: string[];
};

/**
 * One checkable claim taken out of the user's own prompt, by a pass that never
 * writes code — see `src/verify/completion-audit.ts` for why the extraction
 * reads the RAW prompt and not the plan.
 */
export type AcceptanceCriterion = {
  /** R1, R2 … Renumbered by the parser, never taken from the model. */
  id: string;
  /** The requirement in the user's terms, not the builder's. */
  text: string;
  kind: "visual" | "behaviour" | "data" | "logic";
};

/** `unverified` is NOT a soft pass. It means nothing in the build covers the
 *  requirement — the state that produced Finding 4, where every gate passed
 *  over an app with no persistence because the missing feature produced
 *  neither code nor a test to fail. */
export type CriterionStatus = "proven" | "contradicted" | "unverified";

export type CriterionVerdict = {
  id: string;
  status: CriterionStatus;
  /** Where the evidence is — a generated file path, or a gate name. Empty for
   *  anything not proven. Checked against the real file list, so an invented
   *  citation cannot carry a verdict. */
  evidence: string;
  /** One line, shown to the user for anything not proven. */
  note: string;
};

export type CompletionAudit = {
  criteria: AcceptanceCriterion[];
  verdicts: CriterionVerdict[];
  proven: number;
  contradicted: number;
  unverified: number;
  costUsd: number;
  /** Requirements the extraction cap discarded before the audit ran. These are
   *  not in `criteria` and therefore not in any tally above, so a non-zero
   *  value means `unverified === 0` describes only part of what was asked. */
  criteriaDropped?: number;
  /** What the auditor was NOT shown, from the excerpt budget.
   *
   *  Added 2026-12-14. Build 9275a67b's R3 came back `unverified` with the note
   *  *"The supplied CSS is truncated before any mobile layout rules can be
   *  checked"* — a true and useful sentence that lived only inside a model's
   *  prose, where nothing can query it. An `unverified` caused by OUR clip is a
   *  different finding from one caused by missing code: the first is a budget
   *  to raise, the second is a build to fix.
   *
   *  ABSENT means the field predates the build, not that nothing was clipped.
   *  Present with two empty arrays means the auditor saw every file whole. */
  excerpt?: {
    clipped: Array<{ path: string; shown: number; total: number }>;
    omitted: string[];
  };
};

export type VerifyCheck = {
  name: string;
  passed: boolean;
  severity?: string | undefined;
  detail: string;
};

export type VerifyReport = {
  passed: boolean;
  round: number;
  checks: VerifyCheck[];
};

/**
 * What actually happened in a build, recorded so it can be compared.
 *
 * Nothing stored this before: after a build finished, there was no record of
 * whether the agent verified its own work, how hard it had to try, or what it
 * cost — only that the row said "success". That makes every change to the
 * prompt or the harness a matter of opinion, which is how both of yesterday's
 * prompt changes were judged, on one build each.
 */
import type { EmptyStateFinding, LayoutFinding, PageFailureSummary } from "../verify/page-failure.js";
import type { TestFailureSummary } from "../verify/test-failure.js";
import type { NoCriteriaReason } from "../verify/completion-audit.js";

export type BuildOutcome = {
  /** Tool-loop rounds the model used. */
  rounds: number;
  /** True if the loop stopped at AGENTIC_MAX_TURNS rather than the model finishing. */
  turnsExhausted: boolean;
  /** True if the spend ceiling stopped a round that still requested more tool work. */
  budgetExhausted?: boolean;
  filesWritten: number;
  /** How many times each tool was called, e.g. { write_files: 2, check_page: 3 }. */
  toolCalls: Record<string, number>;
  /** Result of the last call to each gate. "never" means the model did not call it,
   *  which is a different and worse thing than calling it and failing. */
  /** `not-applicable` is a FOURTH state, distinct from `never`: the gate does
   *  not apply to this task, as against "it applies and did not run". Only set
   *  when the task declared it produces no renderable app AND the build wrote
   *  no renderable surface. Unlike `never`, it does not block a verified
   *  success — see the comment on `pageUnverified` in routes/build.ts. The
   *  precedent is `PlanningBuildShape["databaseAccess"]`, which has carried
   *  `not-applicable` separately from `unknown` for the same reason. */
  checkPage: "pass" | "fail" | "unavailable" | "never" | "not-applicable";
  checkTypes: "pass" | "fail" | "unavailable" | "never";
  /** run_tests has one extra state: "none" means it ran and the project has no
   *  tests. Kept apart from "pass" on purpose — an agent that writes no tests
   *  and is told they passed has proof of correctness it never earned. */
  checkTests: "pass" | "fail" | "unavailable" | "none" | "never";
  /** The terminal agent only (phase 2, M4): the project's OWN checks, run by
   *  Lampcode in the user's folder after the turn's last change. Absent on
   *  every other build and on every row older than 2026-12-21 — absent means
   *  the feature did not exist, not that nothing ran (bite 28). An EMPTY
   *  array means the project declares no check, and `projectChecksNone` says
   *  why. */
  projectChecks?: Array<{
    kind: "typecheck" | "lint" | "test";
    command: string;
    verdict: "pass" | "fail" | "unavailable";
    exitCode: number | null;
    ms: number;
  }>;
  projectChecksNone?: string;
  /** A gate verdict is only evidence about the code that existed when it ran.
   *  These count the writes that landed AFTER each gate, so a non-zero value
   *  means the verdict above describes code the build no longer has. Measured
   *  2026-10-04: a build wrote, checked the page, wrote again, and reported
   *  "renders without errors" about the version it had looked at. */
  staleCheckPage?: number;
  staleCheckTypes?: number;
  staleCheckTests?: number;
  /** WHY the page gate failed, when it did.
   *
   *  Added 2026-12-07 because "fail" on its own could not be acted on. Five
   *  consecutive production builds carried `checkPage: "fail"` with
   *  `checkTypes: "pass"` across unrelated prompts and nothing anywhere said
   *  what the browser saw: `verify_report` was null, this object kept only the
   *  verdict, and the build_messages tool rows cap at 28 characters. The
   *  sweep's own account lived in one model's conversation and was lost.
   *
   *  ABSENT means no reason was recorded — which is NOT the same as the page
   *  being fine. Only a `checkPage` of "pass" means that. Every row written
   *  before this field existed has none, so a reader must treat it as unknown
   *  rather than assume a clean page. */
  pageFailure?: PageFailureSummary;
  /** WHICH tests failed, when the test gate did.
   *
   *  Added 2026-12-14 for exactly the reason `pageFailure` was, in the other
   *  gate. Build 9275a67b finished `tests: "fail"` and the whole receipt said
   *  "some tests fail" — no file, no test name, no message — while the model
   *  had run the suite itself and reported a pass. `runTests` builds the list
   *  (`parseVitestOutput` → `failures`), and both of its call sites recorded
   *  the status and dropped it.
   *
   *  ABSENT means no detail was recorded, which is NOT the same as the tests
   *  being fine: only `checkTests: "pass"` means that, and `"none"` means
   *  there were no tests at all. Every row written before this field existed
   *  has none. */
  testFailure?: TestFailureSummary;
  /** Files a post-loop repair changed and the repair guard put back, because
   *  the suite had passed on the loop's version and failed on the repaired
   *  one (src/build/repair-guard.ts). Absent: nothing was reverted. Every row
   *  written before 2026-12-23 has none. */
  repairsReverted?: string[];
  /** Layout notes from the page sweep. Advisory: these do NOT decide
   *  `checkPage`. Until 2026-12-07 they did, and both of the commonest shapes
   *  a generated app has — a data table and a centred auth card — failed the
   *  page gate with nothing wrong in the markup. Reported, not enforced. */
  layoutFindings?: LayoutFinding[];
  /** The first-run empty state each route showed. Advisory, like
   *  `layoutFindings`: present on PASSING builds too, and never the reason a
   *  gate failed. Absent means none was seen OR the sweep never ran. */
  emptyStateFindings?: EmptyStateFinding[];
  /** What kind of task this build was, as classified from the user's prompt
   *  BEFORE the build ran. Recorded so a row that skipped the page gate can be
   *  audited for WHY, and so the rate of each kind is measurable. Absent on
   *  every row written before 2026-12-07, which is why absent must read as
   *  "app-build". */
  taskKind?: "app-build" | "analysis";
  /** Whether a planning pass ran and produced a usable plan, and how many
   *  files it planned.
   *
   *  OPTIONAL SINCE 2026-12-09, and absent on every row written after it: the
   *  separate planning dispatch is gone (the long note where it used to run, in
   *  `build.ts`) and the model plans in its own reasoning instead, which leaves
   *  nothing here to count. The fields stay because rows written BEFORE that
   *  date hold real values and the eval still reads them.
   *
   *  So absent means "this build had no separate planning pass", and
   *  `planned: false` means "it had one and the planner returned nothing
   *  usable". Those are different facts and the type keeps them apart —
   *  bite 25: an absence has to say why it is there. */
  planned?: boolean;
  plannedFiles?: number;
  /** How much code the build added and removed. `filesWritten` counted FILES
   *  and nothing counted SIZE, so "do repeated edits grow a project without
   *  cutting anything?" was not a question the data could answer — and the
   *  owner had observed exactly that behaviour. On an edit, `removed` near zero
   *  while `added` climbs is an edit bolting a new path on beside the old one.
   *  Absent on builds from before it existed. */
  churn?: { added: number; removed: number; created: number; replaced: number; edited: number; deleted: number };
  /** What is left unreachable in the delivered files, measured deterministically
   *  at the end of every build — not only when the model asked. Separate from
   *  `deadCodeCalled`, which records whether it asked, because a model that
   *  never looks and a project that is genuinely clean are different facts. */
  deadCode?: {
    unusedImports: number;
    unreferencedExports: number;
    neverRendered: number;
    /** A generated stylesheet no file imports. Optional because outcomes stored
     *  before 2026-10-10 do not carry it — absent and zero are different facts.
     *  Non-zero usually means a written `theme.css` was never wired in, so the
     *  app silently kept the template's greyscale tokens. */
    orphanStylesheets?: number;
  };
  deadCodeCalled?: boolean;
  /** What renders but does nothing, in the delivered files. Separate from
   *  `deadCode`, which asks whether a file is reachable: these are elements the
   *  user can see and click that will not respond — a button with no handler, a
   *  link to an undeclared route, a fetch against an endpoint the backend never
   *  defined. Counted AFTER the repair loop, so it describes what shipped, and
   *  `repaired` is how many the loop cleared on the way. Absent on builds from
   *  before it existed; absent and zero are different facts. */
  wiring?: {
    deadHandlers: number;
    bareButtons: number;
    formsNoSubmit: number;
    deadLinks: number;
    missingEndpoints: number;
    orphanEndpoints: number;
    placeholders: number;
    total: number;
    /** Findings present before the repair loop and gone after it. A build with
     *  a high `repaired` and a low `total` is the loop working; both high means
     *  the fixes are not landing. */
    repaired?: number;
    /** What the repair loop spent. Recorded here rather than as a
     *  `usageCategory` because that column is a Postgres enum and migrations in
     *  this repo are applied by hand — so a new category would have broken every
     *  dispatch in the loop until someone ran db:migrate. */
    costUsd?: number;
  };
  /** Tests that run and pass while proving nothing — no assertion at all, an
   *  assertion against a literal, a file that imports no application code, a
   *  check left skipped or empty. Recorded because `checkTests: "pass"` is the
   *  single most misleading field in this record on its own: a build that
   *  writes four hollow tests and is told they passed has proof of correctness
   *  it never earned, and nothing here could previously tell that apart from a
   *  real green run. Free and deterministic, measured over the delivered files.
   *  Absent on builds from before it existed. */
  /** The shape of the codebase, not its behaviour (E5). Import cycles, a
   *  component reaching into the server or the database, a file past being
   *  readable, and function bodies that are identical character for character.
   *
   *  ADVISORY by design. Every other repair loop fixes something a user would
   *  hit; these four are about how the code reads, and rewriting working code
   *  to satisfy a style rule is churn that invalidates every gate above it.
   *  Recorded so the question "is a long project rotting as it grows?" has data
   *  behind it instead of an opinion. Absent on builds from before it existed —
   *  absent and zero are different facts, as everywhere else in this record. */
  /** Client state the delivered app had actually stored, observed in the
   *  preview (F3). `ran` first, as everywhere else: zeros with ran=false mean
   *  nothing was read, which is not the same fact as an app that stores
   *  nothing. `source` matters as much — "interaction" was taken from inside
   *  the page after its own controls were clicked, which is evidence that a
   *  USER ACTION persisted something; "page-load" only saw what the app writes
   *  on mount. Counts of keys, never the keys or their values: this record goes
   *  to the eval and to triage, and a localStorage value can be a token. */
  storage?: {
    ran: boolean;
    source: "interaction" | "page-load";
    localKeys: number;
    sessionKeys: number;
    indexedDbs: number;
  };
  /** What a FULLSTACK request actually got, each part proven separately.
   *
   *  Measured 2026-10-18 on a real build: the model's closing message called a
   *  "complete E-commerce Store" done while the same build also said
   *  "Login/Signup (mock authentication)". Both sentences were the model's; one
   *  of them was true. This record exists so the final message can be built
   *  from evidence rather than from prose, and so the question "did fullstack
   *  builds actually get a backend?" has an answer that is not a search through
   *  chat logs. Absent on frontend-only requests. */
  fullstack?: {
    /** The request was classified as needing a backend. */
    requested: boolean;
    /** Server-side files were written. */
    backendFiles: number;
    /** A database the USER connected was in play for this build. */
    databaseConnected: boolean;
    /** Tables the generated code declares, and tables it actually queries. */
    tablesDeclared: number;
    tablesQueried: number;
    /** Files that fake persistence — a demo-mode branch, a mock fallback. */
    fakePersistenceFiles: number;
    /** The delivered code writes to localStorage/sessionStorage and there is no
     *  backend and no connected database — so the app's data lives in one
     *  browser. Measured on the delivered files, not inferred from the prompt.
     *  This is the state a request for "saved data" most often actually got.
     *
     *  (Dropped by accident in fcb64a3 while that commit edited this file for
     *  an unrelated reason; build.ts never stopped writing it. Restored.) */
    browserOnlyPersistence: boolean;
    /** What happened when the generated schema met the user's database.
     *  `ran: false` with "no Supabase connected" is the most common reason a
     *  fullstack app saves nothing: the tables were written and had nowhere to
     *  go. Absent on builds that generated no schema. */
    schemaApply?: { ran: boolean; ok: boolean; error?: string };
    /** Auth was asked for, and a real auth call was found rather than a mock. */
    authRequested: boolean;
    authReal: boolean;
  };
  /** How this build was classified, and by what.
   *
   *  Recorded because this is the decision everything else depends on, and
   *  because it was wrong silently. MEASURED 2026-10-19: a request for sign-in
   *  and database persistence was classified "frontend", so no backend was
   *  written, the database gate never fired, and the app shipped localStorage
   *  while reporting success. Probing the classifier afterwards, eight of nine
   *  backend-shaped prompts came back frontend — "signs in" and "logs in" both
   *  missed, and a bare "database" was not a server signal at all.
   *
   *  `source` is the honest part: "explicit-server"/"explicit-client" means a
   *  word in the request decided it, "model" means the request was read, and
   *  "lean-*" means nothing decided and a default was taken. A build whose
   *  promise depends on a lean is a build to look at. */
  classification?: {
    buildType: "frontend" | "fullstack";
    source: "explicit-client" | "explicit-server" | "model" | "lean-server" | "lean-client";
    reason: string;
  };
  /** Tool names the model TYPED as text instead of calling. Normally absent.
   *  Present means a round produced another harness's tool syntax as prose —
   *  it was kept out of the user's chat and nothing ran. See pseudo-tools.ts. */
  pseudoToolCalls?: string[];
  /** Gates whose verdict was outrun by a later write and COULD NOT be re-run,
   *  because the sandbox was gone. The matching `check*` field is the old
   *  verdict and the matching `stale*` count says how many writes passed it.
   *  Listed here so "we could not check this again" is a fact in the record
   *  rather than something a reader has to infer from two other fields. */
  unverifiedGates?: string[];
  /** Events the recorder could not persist. Non-zero means the stored stream is
   *  incomplete, so a projection recomputed from the database will not match
   *  this record. Absent is the normal case. */
  eventsLost?: number;
  /** What happened when the build went back to finish what the completion
   *  audit said was missing. Absent means no repair was attempted — which is
   *  the normal case, and a DIFFERENT fact from one attempted and reverted.
   *  `fixed` is the increase in `proven` after the re-audit, so a loop that
   *  spent money and achieved nothing is visible in the record rather than
   *  hidden behind an unchanged audit. */
  auditRepair?: {
    outcome: "kept" | "reverted-types" | "reverted-worse" | "no-files" | "not-attempted";
    attempted: number;
    fixed: number;
    remaining: number;
    costUsd: number;
  };
  architecture?: {
    circularImports: number;
    layerViolations: number;
    filesTooLarge: number;
    duplicateLogic: number;
    total: number;
  };
  /**
   * Framework and payment rule findings, counted per kind. Recorded on EVERY
   * build including the clean one, because "the pack ran and found nothing" and
   * "the pack never ran" are different facts and only the first is evidence —
   * same reason `interactions.ran` exists. `exact` counts the findings whose
   * evidence is the code itself; `likely` the ones resting partly on a name, on
   * Python indentation, or on the absence of a guard.
   */
  frameworkRules?: {
    byKind: Record<string, number>;
    exact: number;
    likely: number;
    total: number;
  };
  /** What the runtime verification tools did, if the model called them. The
   *  `called` flags are the point: these are tools the model chooses to call,
   *  so a build where nobody checked the API is a RECORDED state, not a
   *  silence — and a check missing from a report reads as one that passed. */
  /** What the self-authored tool path did. Optional: jsonb rows written before
   *  this existed have no such member, and the card must not throw on them. */
  selfTools?: {
    authored: number; testFailed: number; ran: number; unverifiedRuns: number;
    /** Runs stopped because an approved limit could not be applied. Added
     *  later than its siblings, so an older row has no such field. */
    refused?: number;
  };
  /** What the provider's prompt cache did for the MAIN build dispatch — the
   *  longest conversation of the build, and the only one where prefix reuse
   *  is worth money. Optional: rows written before this existed have none,
   *  and `hitRatio: null` means the provider did not report it, which is not
   *  the same as nothing being cached. */
  promptCache?: {
    inputTokens: number; cachedInputTokens: number; hitRatio: number | null;
    compactions: number; rounds: number; unknownReason: string | null; note: string;
  };
  /** What this build actually dispatched on: the transport, the model and the
   *  reasoning effort that really left the building, tallied across every
   *  dispatch including the audit, the repair loops and the review.
   *
   *  Added 2026-12-14 because build 9275a67b could not be asked a simple
   *  question — did it reason, and on which transport? The only evidence was
   *  two warnings that did NOT appear in the logs, and
   *  `MODAL_REASONING_EFFORT` cannot be read back through the Railway
   *  connector (names only, values redacted).
   *
   *  It records the EFFECTIVE value, not the configured one. Those differ by
   *  design: on `/v1/chat/completions` a tool-carrying request to a model that
   *  refused tools-with-reasoning is pinned to `none` from the provider's own
   *  refusal, whatever the environment says, and on `/v1/responses` a
   *  configured `"none"` is read as the default effort. `"(none sent)"` in
   *  `reasoningEfforts` means no reasoning field was sent at all, which is not
   *  `"none"` — bite 16 exists because those two were confused once.
   *
   *  ABSENT means not recorded, NOT "no transport". */
  dispatch?: {
    dispatches: number;
    transports: Partial<Record<"chat" | "responses" | "anthropic", number>>;
    models: Record<string, number>;
    reasoningEfforts: Record<string, number>;
    withTools: number;
  };
  verification?: {
    api: { called: boolean; mismatches: number; endpointsMissed: number };
    authz: { called: boolean; openEndpoints: number; probed: number };
    inputs: { called: boolean; findings: number; probed: number };
    tenancy: { called: boolean; findings: number };
    /** Whether a recorded write was found again in a later read of the same
     *  collection. `neverReadBack` is counted apart from `findings` on
     *  purpose: a write nothing read back is unknown, not a fault. */
    persistence: {
      called: boolean;
      findings: number;
      neverReadBack: number;
      confirmed: number;
      truncated: boolean;
    };
  };
  /** This build's checks-card verdicts, so the NEXT build can say what used
   *  to work and does not now. Only id + status: labels are wording and get
   *  reworded, the id is the contract between two builds. Absent on builds
   *  that ended before the card was built, which is why a missing baseline
   *  must read as "nothing to compare", never as "nothing regressed". */
  checkRows?: Array<{ id: string; status: "pass" | "fail" | "warn" | "skip" }>;
  hollowTests?: {
    noAssertions: number;
    literalAssertions: number;
    importsNothing: number;
    skippedTests: number;
    emptyTests: number;
    total: number;
  };
  /** What happened when the delivered preview's own controls were clicked.
   *  Every other check here reads source; this one drives the running app, so
   *  it is the only evidence about behaviour rather than about text.
   *
   *  `ran` is load-bearing and must be read before the counts. The probe needs
   *  a live sandbox and can be unavailable, and a probe that never ran reports
   *  the same zeroes as an app whose every control responded. Counts mean
   *  nothing unless `ran` is true. Even then the check is brief and a working
   *  control can look inert, so these are a prompt to look rather than a
   *  verdict. Absent on builds from before it existed. */
  interactions?: {
    ran: boolean;
    buttonsNoChange: number;
    linksNoChange: number;
    formsNoChange: number;
    consoleErrors: number;
    total: number;
  };
  /** What a `review_code` call did, when one happened. `deep` out of `total` is
   *  the point: a review that looked at four of forty files is not a review of
   *  the project, and before this nothing recorded the difference. `dropped`
   *  counts claims thrown away because the line they quoted was not in the file
   *  they named — a high number means the reviewer was hallucinating. */
  review?: {
    deep: number; total: number; unreviewed: number;
    findings: number; dropped: number; costUsd: number;
  };
  /** The outside check: what the user asked for, and which of it this build can
   *  actually prove. Lives inside build_outcome rather than in a column of its
   *  own so no migration is needed; the trade-off is that it is persisted when
   *  the outcome is (build end, or the failure handler) rather than up front
   *  like the plan. Absent on builds from before it existed, and on builds
   *  where COMPLETION_AUDIT_ENABLED is off. */
  completionAudit?: CompletionAudit;
  /** WHY there is no `completionAudit`, when there is none.
   *
   *  Added 2026-12-07 for the same reason `pageFailure` was: the absence was
   *  unreadable. `completionAudit: null` was written for eight structurally
   *  different situations — the extractor saying the prompt asks for nothing
   *  checkable, an outage, a cut-off reply, prose instead of JSON, a shape
   *  mismatch, entries with no text, the extraction dispatch throwing, and the
   *  kill switch being off — and the row kept none of them. Three production
   *  rows from 2026-11-16, 2026-11-21 and 2026-11-29 carry a null audit and
   *  cannot be told apart. The reason existed in `ExtractResult.reason` the
   *  whole time and only ever reached the logger.
   *
   *  `reason: "none-stated"` is the only value that means there was nothing to
   *  audit. Every other value means the build was NOT audited and we do not
   *  know what the user asked for, which is a gap in the evidence.
   *
   *  ABSENT means no reason was recorded — NOT that the audit ran. Only a
   *  present `completionAudit` means that. Every row written before this field
   *  existed has none. */
  auditUnavailable?: {
    reason: NoCriteriaReason;
    /** The provider's message, for `dispatch-failed`. */
    detail?: string;
    /** What the extraction attempt cost before producing nothing. Money spent
     *  for no coverage is the thing worth seeing in a tally. */
    costUsd: number;
  };
  /** Final independent browser journey for an interactive browser-local collection app. */
  journey?: {
    required: boolean;
    ran: boolean;
    passed: boolean;
    stepsRun: number;
    stepsExpected: number;
    reason?: string;
  };
  /** The headline number, lifted out so a query can find the builds that
   *  shipped something unproven without unpacking the audit. "Done" means this
   *  is 0 — not that no check failed. */
  unverifiedCount?: number;
  costUsd: number;
  durationMs: number;
};

export type ProjectSettings = {
  buildCommand?: string | undefined;
  outputDir?: string | undefined;
  nodeVersion?: string | undefined;
  envVars?: Record<string, string> | undefined;
  memoryRules?: string | undefined;
  /**
   * The LAST deploy of this project, so the URL survives a page reload.
   *
   * Kept here rather than in a `project_deployments` table on purpose: the
   * numbered SQL files in `drizzle/` are hand-applied and `meta/_journal.json`
   * only knows about `0000`, so a new table would need a migration someone has
   * to remember to run — and until they did, the route would 500 on a missing
   * relation. This column already exists and already round-trips jsonb.
   *
   * The cost is honest and deliberate: there is no deploy HISTORY, only the
   * most recent one. If history is ever wanted, that is the table, with a
   * migration, not another field here.
   */
  lastDeploy?: LastDeploy | undefined;
};

/**
 * `ok` and `url` are separate facts. A deploy can hold a URL and still not be
 * ok — Vercel accepted the upload and the live URL did not answer. Never
 * collapse them for display.
 *
 * `smokeOk` ABSENT means the smoke checks did not run (the deploy never
 * reached a URL to check). That is not the same as `false`, which means they
 * ran and the app did not answer.
 */
export type LastDeploy = {
  ok: boolean;
  url?: string | undefined;
  /** Vercel's own state: READY, ERROR, CANCELED, BUILDING… */
  state?: string | undefined;
  shape: string;
  smokeOk?: boolean | undefined;
  /** ISO timestamp of when LampCode finished this deploy attempt. */
  at: string;
  error?: string | undefined;
};

export type ProjectBranding = {
  primaryColor?: string | undefined;
  logoUrl?: string | undefined;
  faviconUrl?: string | undefined;
};

export type BusinessContext = {
  appDescription?: string | undefined;
  userType?: string | undefined;
  isMultiTenant?: boolean | undefined;
  hasPaidFeatures?: boolean | undefined;
  industry?: string | undefined;
};

// ── Enums ────────────────────────────────────────────────────────────────────

export const projectModeEnum = pgEnum("project_mode", ["fast", "plan"]);

export const projectStatusEnum = pgEnum("project_status", [
  "idle",
  "building",
  "verifying",
  "deploying",
  "live",
  "failed",
  "archived",
]);

export const buildStatusEnum = pgEnum("build_status", [
  "queued",
  "running",
  "success",
  "failed",
  "cancelled",
]);

export const memberRoleEnum = pgEnum("member_role", ["owner", "admin", "editor", "viewer"]);

export const auditSeverityEnum = pgEnum("audit_severity", [
  "info",
  "warning",
  "error",
  "critical",
]);

// ── BuildForge tables (dependency order) ─────────────────────────────────────

export const projects = pgTable("projects", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  description: text("description"),
  mode: projectModeEnum("mode").notNull(),
  status: projectStatusEnum("status").notNull().default("idle"),
  techStack: jsonb("tech_stack").$type<string[]>().notNull().default([]),
  settings: jsonb("settings").$type<ProjectSettings>().notNull().default({}),
  branding: jsonb("branding").$type<ProjectBranding>().notNull().default({}),
  businessContext: jsonb("business_context").$type<BusinessContext>().notNull().default({}),
  projectMemory: text("project_memory"),
  projectManifest: text("project_manifest"),
  // Storage object path of the last captured preview screenshot (not a URL —
  // the bucket is private, so the projects route signs it on read).
  previewImage: text("preview_image"),
  isArchived: boolean("is_archived").notNull().default(false),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
});

export const memberStatusEnum = pgEnum("member_status", [
  "pending",
  "accepted",
  "declined",
]);

export const projectMembers = pgTable("project_members", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  invitedBy: text("invited_by").references(() => user.id, { onDelete: "set null" }),
  role: memberRoleEnum("role").notNull().default("viewer"),
  status: memberStatusEnum("status").notNull().default("pending"),
  invitedAt: timestamp("invited_at", { mode: "date" }).notNull().defaultNow(),
  joinedAt: timestamp("joined_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
});

export const buildJobs = pgTable("build_jobs", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  status: buildStatusEnum("status").notNull().default("queued"),
  projectName: text("project_name").notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  startedAt: timestamp("started_at", { mode: "date" }),
  completedAt: timestamp("completed_at", { mode: "date" }),
  durationMs: integer("duration_ms"),
});

export const auditLog = pgTable("audit_log", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id").notNull(),
  details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  severity: auditSeverityEnum("severity").notNull().default("info"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
});

export const buildSessionStatusEnum = pgEnum("session_status", [
  "running",
  "paused",
  "success",
  "completed",
  "failed",
  "cancelled",
]);

export const buildSessions = pgTable("build_sessions", {
  // ── Core columns (from DB) ────────────────────────────────────────────────
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  mode: projectModeEnum("mode").notNull().default("fast"),
  phase: integer("phase").notNull().default(0),
  status: buildSessionStatusEnum("status").notNull().default("running"),
  // DB native columns
  contractMd: text("contract_md"),
  currentStateMd: text("current_state_md"),
  agentStates: jsonb("agent_states").$type<Record<string, unknown>>().notNull().default({}),
  totalInputTokens: integer("total_input_tokens").notNull().default(0),
  totalOutputTokens: integer("total_output_tokens").notNull().default(0),
  estimatedCostUsd: doublePrecision("estimated_cost_usd").notNull().default(0),
  actualCostUsd: doublePrecision("actual_cost_usd").notNull().default(0),
  startedAt: timestamp("started_at", { mode: "date" }),
  completedAt: timestamp("completed_at", { mode: "date" }),
  failedAt: timestamp("failed_at", { mode: "date" }),
  failureReason: text("failure_reason"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  // ── Added columns (to match schema/code expectations) ────────────────────
  prompt: text("prompt"),
  attachments: jsonb("attachments").$type<string[]>(),
  outputDir: text("output_dir"),
  previewUrl: text("preview_url"),
  // Deprecated: computed from only the main dispatch's cost, undercounts
  // fix-loop spend. Kept in place (additive change) but no longer the
  // source of truth for display — see usageUsd below.
  creditsUsed: integer("credits_used").notNull().default(0),
  // Real margined dollar cost for the whole build (main dispatch + every fix
  // loop that ran), matching the new usage_usd billing unit.
  usageUsd: doublePrecision("usage_usd").notNull().default(0),
  error: text("error"),
  // Plan-mode columns
  planStatus: text("plan_status"),
  currentPlanPhase: text("current_plan_phase"),
  interviewData: jsonb("interview_data").$type<InterviewData>(),
  contractContent: text("contract_content"),
  // Column name is historical — see BuildPlan above. Holds the build's
  // file-by-file plan, or null when the build did not earn a planning pass.
  buildPlan: jsonb("plan_tasks").$type<BuildPlan>(),
  verifyRound: integer("verify_round").notNull().default(0),
  verifyReport: jsonb("verify_report").$type<VerifyReport>(),
  buildOutcome: jsonb("build_outcome").$type<BuildOutcome>(),
});

export const agentTaskStatusEnum = pgEnum("task_status", [
  "pending",
  "running",
  "complete",
  "done",
  "failed",
  "skipped",
]);

// Billing/analytics category — separate from agentType, which drives model-tier
// routing and prompt-builder behavior and must keep its existing meaning.
// agentType answers "which side of the stack" (frontend/backend/db/...);
// usageCategory answers "which kind of dispatch, for the usage breakdown UI."
// Nullable: older rows predate this column and have no category.
export const usageCategoryEnum = pgEnum("usage_category", [
  "build",
  "empty_output_fix",
  "missing_files_retry",
  "syntax_fix",
  "security_fix",
  "backend_crash_fix",
  "typecheck_fix",
  "browser_render_fix",
]);

export const agentTasks = pgTable("agent_tasks", {
  // ── Core columns (from DB) ────────────────────────────────────────────────
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  agentType: text("agent_type").notNull(),
  usageCategory: usageCategoryEnum("usage_category"),
  taskName: text("task_name").notNull().default("agent-task"),
  status: agentTaskStatusEnum("status").notNull().default("running"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  modelUsed: text("model_used"),
  startedAt: timestamp("started_at", { mode: "date" }),
  completedAt: timestamp("completed_at", { mode: "date" }),
  errorMessage: text("error_message"),
  outputSummary: text("output_summary"),
  filesModified: text("files_modified").array().notNull().default([]),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  // ── Added columns (to match code expectations) ────────────────────────────
  tierUsed: integer("tier_used").notNull().default(1),
  error: text("error"),
});

// ── MCP Integrations ─────────────────────────────────────────────────────────

export const mcpProviderEnum = pgEnum("mcp_provider", [
  "vercel",
  "supabase",
  "github",
  "railway",
]);

export const providerTypeEnum = pgEnum("provider_type", [
  "deploy",
  "database",
  "code",
  "payment",
  "email",
  "analytics",
  "auth",
  "ai",
]);

export const connectionTypeEnum = pgEnum("connection_type", [
  "mcp",
  "oauth",
  "api_key",
]);

export const integrationStatusEnum = pgEnum("integration_status", [
  "connected",
  "disconnected",
  "error",
  "refreshing",
]);

export type IntegrationCredentials = {
  token?: string | undefined;
  apiKey?: string | undefined;
  teamId?: string | undefined;
  orgId?: string | undefined;
  projectRef?: string | undefined;
  serviceId?: string | undefined;
  repoOwner?: string | undefined;
};

export const integrations = pgTable("integrations", {
  id: text("id").primaryKey(),
  userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  providerType: providerTypeEnum("provider_type").notNull().default("deploy"),
  connectionType: connectionTypeEnum("connection_type").notNull().default("api_key"),
  config: jsonb("config").$type<IntegrationCredentials>().notNull().default({}),
  status: integrationStatusEnum("status").notNull().default("disconnected"),
  lastTestedAt: timestamp("last_tested_at", { mode: "date" }),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
});

// ── Shared Brain ─────────────────────────────────────────────────────────────

export const brainFileTypeEnum = pgEnum("brain_file_type", [
  "CONTRACT",
  "DB_SCHEMA",
  "API_CONTRACTS",
  "CURRENT_STATE",
  "DEPLOY_CHECKLIST",
  "SECURITY_CHECKLIST",
  "CONNECTION_CHECKLIST",
  "PROVENANCE_LOG",
]);

export const sharedBrainFiles = pgTable("shared_brain_files", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  fileType: brainFileTypeEnum("file_type").notNull(),
  fileName: text("file_name").notNull().default("brain-file"),
  content: text("content").notNull(),
  version: integer("version").notNull().default(1),
  previousVersionId: text("previous_version_id"),
  agentType: text("agent_type"),
  modelUsed: text("model_used"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
});

// ── Relations ────────────────────────────────────────────────────────────────

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  projects: many(projects),
  projectMembers: many(projectMembers),
  buildJobs: many(buildJobs),
  auditLogs: many(auditLog),
  agentTasks: many(agentTasks),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, { fields: [session.userId], references: [user.id] }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, { fields: [account.userId], references: [user.id] }),
}));

export const projectsRelations = relations(projects, ({ one, many }) => ({
  owner: one(user, { fields: [projects.userId], references: [user.id] }),
  members: many(projectMembers),
  buildJobs: many(buildJobs),
  auditLogs: many(auditLog),
}));

export const projectMembersRelations = relations(projectMembers, ({ one }) => ({
  project: one(projects, { fields: [projectMembers.projectId], references: [projects.id] }),
  user: one(user, { fields: [projectMembers.userId], references: [user.id] }),
}));

export const buildJobsRelations = relations(buildJobs, ({ one }) => ({
  user: one(user, { fields: [buildJobs.userId], references: [user.id] }),
  project: one(projects, { fields: [buildJobs.projectId], references: [projects.id] }),
}));

export const auditLogRelations = relations(auditLog, ({ one }) => ({
  user: one(user, { fields: [auditLog.userId], references: [user.id] }),
  project: one(projects, { fields: [auditLog.projectId], references: [projects.id] }),
}));

export const buildSessionsRelations = relations(buildSessions, ({ one }) => ({
  project: one(projects, { fields: [buildSessions.projectId], references: [projects.id] }),
  user: one(user, { fields: [buildSessions.userId], references: [user.id] }),
}));

export const agentTasksRelations = relations(agentTasks, ({ one }) => ({
  user: one(user, { fields: [agentTasks.userId], references: [user.id] }),
  project: one(projects, { fields: [agentTasks.projectId], references: [projects.id] }),
}));

export const sharedBrainFilesRelations = relations(sharedBrainFiles, ({ one }) => ({
  project: one(projects, { fields: [sharedBrainFiles.projectId], references: [projects.id] }),
}));

export const integrationsRelations = relations(integrations, ({ one }) => ({
  project: one(projects, { fields: [integrations.projectId], references: [projects.id] }),
  user: one(user, { fields: [integrations.userId], references: [user.id] }),
}));

// ── User preferences ──────────────────────────────────────────────────────────

export type UserPreferenceData = {
  theme?: "light" | "dark" | "system" | undefined;
  emailNotifications?: boolean | undefined;
  buildNotifications?: boolean | undefined;
  weeklyDigest?: boolean | undefined;
  defaultModel?: string | undefined;
  timezone?: string | undefined;
};

export const userPreferences = pgTable("user_preferences", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  theme: text("theme").notNull().default("system"),
  emailNotifications: boolean("email_notifications").notNull().default(true),
  buildNotifications: boolean("build_notifications").notNull().default(true),
  weeklyDigest: boolean("weekly_digest").notNull().default(false),
  defaultModel: text("default_model"),
  timezone: text("timezone"),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
});

// ── User-level MCP / service integrations ────────────────────────────────────

export const userIntegrationProviderEnum = pgEnum("user_integration_provider", [
  "supabase",
  "vercel",
  "github",
  "railway",
  "wordpress",
  "shopify",
  "make",
  "n8n",
  "zapier",
]);

export const userIntegrationStatusEnum = pgEnum("user_integration_status", [
  "connected",
  "disconnected",
  "error",
]);

export type UserIntegrationConfig = {
  // Supabase
  supabaseUrl?: string | undefined;
  encryptedServiceKey?: string | undefined;
  encryptedServiceKeyIv?: string | undefined;
  encryptedServiceKeyTag?: string | undefined;
  projectRef?: string | undefined;
  // Supabase MCP: Personal Access Token (admin, backend-only) + the project's
  // public anon key (RLS-safe; injected into previews).
  encryptedToken?: string | undefined;
  encryptedTokenIv?: string | undefined;
  encryptedTokenTag?: string | undefined;
  encryptedAnonKey?: string | undefined;
  encryptedAnonKeyIv?: string | undefined;
  encryptedAnonKeyTag?: string | undefined;
  // Vercel / GitHub / Railway — extend as needed
  teamId?: string | undefined;
  // Generic provider creds (WordPress/Shopify/Make/n8n/Zapier): the full params
  // object encrypted as one blob, plus a few non-secret fields for display.
  encryptedCreds?: string | undefined;
  encryptedCredsIv?: string | undefined;
  encryptedCredsTag?: string | undefined;
  meta?: Record<string, string> | undefined;
};

export const userIntegrations = pgTable("user_integrations", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  provider: userIntegrationProviderEnum("provider").notNull(),
  status: userIntegrationStatusEnum("status").notNull().default("disconnected"),
  config: jsonb("config").$type<UserIntegrationConfig>().notNull().default({}),
  lastTestedAt: timestamp("last_tested_at", { mode: "date" }),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
},
(t) => [uniqueIndex("user_integrations_user_provider_idx").on(t.userId, t.provider)],
);

// ── MCP provider connections (new flexible table, text slug not enum) ─────────

export const userMcpConnections = pgTable("user_mcp_connections", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  providerSlug: text("provider_slug").notNull(),
  encryptedCreds: text("encrypted_creds").notNull(),
  encryptedCredsIv: text("encrypted_creds_iv").notNull(),
  encryptedCredsTag: text("encrypted_creds_tag").notNull(),
  meta: jsonb("meta").$type<Record<string, string>>().default({}),
  isCustom: boolean("is_custom").default(false),
  connectedAt: timestamp("connected_at", { mode: "date" }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("user_mcp_connections_user_provider_idx").on(t.userId, t.providerSlug),
]);

export type UserMcpConnection = typeof userMcpConnections.$inferSelect;

/** One-use, encrypted state for the MCP OAuth browser round trip. */
export const mcpOAuthTransactions = pgTable("mcp_oauth_transactions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  providerSlug: text("provider_slug").notNull(),
  serverUrl: text("server_url").notNull(),
  stateHash: text("state_hash").notNull(),
  encryptedData: text("encrypted_data").notNull(),
  encryptedDataIv: text("encrypted_data_iv").notNull(),
  encryptedDataTag: text("encrypted_data_tag").notNull(),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
}, (t) => [uniqueIndex("mcp_oauth_transactions_state_hash_idx").on(t.stateHash)]);

export type McpOAuthTransaction = typeof mcpOAuthTransactions.$inferSelect;

// ── Encrypted project env vars ────────────────────────────────────────────────

export const envEnvironmentEnum = pgEnum("env_environment", [
  "development",
  "staging",
  "production",
]);

// Composite unique: (projectId, environment, key) enforced at the application layer.
export const projectEnvVars = pgTable(
  "project_env_vars",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    environment: envEnvironmentEnum("environment").notNull().default("production"),
    key: text("key").notNull(),
    encryptedValue: text("encrypted_value").notNull(),
    iv: text("iv").notNull(),
    tag: text("tag").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("env_vars_unique_key").on(t.projectId, t.environment, t.key)],
);

// ── User billing ──────────────────────────────────────────────────────────────

export const billingPlanEnum = pgEnum("billing_plan", ["free", "pro", "max", "power", "enterprise"]);

// Monthly usage_usd allotment per self-serve tier ($19/$49/$99 price points
// for pro/max/power respectively; free is $0). "enterprise" is not a
// self-serve dollar tier — it's custom/negotiated, represented here as a very
// large practical ceiling so the same remaining-balance arithmetic works
// without special-casing it; real enterprise limits are set via the admin
// grant endpoint, same as today.
export const PLAN_USAGE_USD: Record<"free" | "pro" | "max" | "power" | "enterprise", number> = {
  free:       3,
  pro:        15,
  max:        45,
  power:      100,
  enterprise: 1_000_000,
};

// Power is the only tier with rollover today: unused balance carries into the
// next period, capped at one extra month's allotment (2x monthly = $200 max
// banked). Free/Pro/Max reset to 0 every period. Keyed by plan so a future
// tier's policy is a one-line addition, not a new conditional somewhere else.
export const PLAN_ROLLOVER_CAP_USD: Record<"free" | "pro" | "max" | "power" | "enterprise", number> = {
  free:       0,
  pro:        0,
  max:        0,
  power:      PLAN_USAGE_USD.power,
  enterprise: 0,
};

export const userBilling = pgTable("user_billing", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  plan: billingPlanEnum("plan").notNull().default("free"),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  // Paddle runs alongside Stripe — additive, neither replaces the other.
  paddleCustomerId: text("paddle_customer_id"),
  paddleSubscriptionId: text("paddle_subscription_id"),
  // Real dollar-denominated usage metering — replaces the old flat integer
  // credits system. monthlyLimitUsd is the tier's base allotment;
  // rolloverUsd is banked unused balance from a prior period (Power only,
  // see PLAN_ROLLOVER_CAP_USD); usageUsd is what's been spent this period,
  // capped at monthlyLimitUsd + rolloverUsd (overflow draws from
  // topUpBalanceUsd instead, see credits.ts:deductUsage). topUpBalanceUsd is
  // already-paid top-up money, drawn down only after the plan allotment is
  // exhausted; unlike the other three fields it is NEVER reset by
  // ensureCurrentPeriod's period rollover — it persists until spent.
  // Available balance = monthlyLimitUsd + rolloverUsd - usageUsd + topUpBalanceUsd.
  monthlyLimitUsd: doublePrecision("monthly_limit_usd").notNull().default(3),
  usageUsd: doublePrecision("usage_usd").notNull().default(0),
  rolloverUsd: doublePrecision("rollover_usd").notNull().default(0),
  topUpBalanceUsd: doublePrecision("top_up_balance_usd").notNull().default(0),
  currentPeriodStart: timestamp("current_period_start", { mode: "date" }),
  currentPeriodEnd: timestamp("current_period_end", { mode: "date" }),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
});

// Idempotency guard for Paddle billing events. A "claim" can be either a
// webhook envelope id (evt_...) or, for the money-critical top-up path, a
// Paddle transaction id — see src/billing/paddle.ts. Whichever caller
// (webhook handler or the sync-after-checkout endpoint) inserts the row
// first wins; the other becomes a safe no-op via onConflictDoNothing. This
// exists because Paddle retries webhook delivery, and addTopUp() is an
// additive increment — replaying it would double-credit a user.
export const paddleProcessedEvents = pgTable("paddle_processed_events", {
  claimKey: text("claim_key").primaryKey(),
  processedAt: timestamp("processed_at", { mode: "date" }).notNull().defaultNow(),
});

// ── New relations ─────────────────────────────────────────────────────────────

export const userPreferencesRelations = relations(userPreferences, ({ one }) => ({
  user: one(user, { fields: [userPreferences.userId], references: [user.id] }),
}));

export const projectEnvVarsRelations = relations(projectEnvVars, ({ one }) => ({
  project: one(projects, { fields: [projectEnvVars.projectId], references: [projects.id] }),
}));

export const userBillingRelations = relations(userBilling, ({ one }) => ({
  user: one(user, { fields: [userBilling.userId], references: [user.id] }),
}));

// ── Inferred types ───────────────────────────────────────────────────────────

export type User = typeof user.$inferSelect;
export type NewUser = typeof user.$inferInsert;
export type Session = typeof session.$inferSelect;
export type Account = typeof account.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type ProjectMember = typeof projectMembers.$inferSelect;
export type BuildJob = typeof buildJobs.$inferSelect;
export type AuditLog = typeof auditLog.$inferSelect;
export type AuditSeverity = (typeof auditSeverityEnum.enumValues)[number];
export type BuildStatus = (typeof buildStatusEnum.enumValues)[number];
export type ProjectMode = (typeof projectModeEnum.enumValues)[number];
export type ProjectStatus = (typeof projectStatusEnum.enumValues)[number];
export type MemberRole = (typeof memberRoleEnum.enumValues)[number];
export type MemberStatus = (typeof memberStatusEnum.enumValues)[number];
export type AgentTask = typeof agentTasks.$inferSelect;
export type AgentTaskStatus = (typeof agentTaskStatusEnum.enumValues)[number];
export type BuildSession = typeof buildSessions.$inferSelect;
export type NewBuildSession = typeof buildSessions.$inferInsert;
export type BuildSessionStatus = (typeof buildSessionStatusEnum.enumValues)[number];
export type Integration = typeof integrations.$inferSelect;
export type NewIntegration = typeof integrations.$inferInsert;
export type McpProvider = (typeof mcpProviderEnum.enumValues)[number];
export type IntegrationStatus = (typeof integrationStatusEnum.enumValues)[number];
export type ProviderType = (typeof providerTypeEnum.enumValues)[number];
export type ConnectionType = (typeof connectionTypeEnum.enumValues)[number];
export type SharedBrainFile = typeof sharedBrainFiles.$inferSelect;
export type NewSharedBrainFile = typeof sharedBrainFiles.$inferInsert;
export type BrainFileType = (typeof brainFileTypeEnum.enumValues)[number];
export type UserPreferences = typeof userPreferences.$inferSelect;
export type ProjectEnvVar = typeof projectEnvVars.$inferSelect;
export type NewProjectEnvVar = typeof projectEnvVars.$inferInsert;
export type UserBilling = typeof userBilling.$inferSelect;
export type BillingPlan = (typeof billingPlanEnum.enumValues)[number];
export type UsageCategory = (typeof usageCategoryEnum.enumValues)[number];
export type EnvEnvironment = (typeof envEnvironmentEnum.enumValues)[number];

// ── Build chat history ──────────────────────────────────────────────────────
// The conversation was only ever in two places: React state, and a Redis event
// buffer with a one-hour TTL. sessionStorage made a refresh look like it
// persisted, but closing the tab lost everything — reopening a project showed
// an empty chat for work that had really happened.
//
// These rows are the durable record. Deliberately SEMANTIC messages rather
// than an archive of socket events: an event log welds the schema to today's
// wire protocol, and replaying it would also replay things that are wrong
// later, like a preview URL pointing at a sandbox that no longer exists. The
// live preview is resolved from the sandbox on open and never from here.
export const buildMessageRoleEnum = pgEnum("build_message_role", [
  "user",
  "thinking",
  "tool",
  "assistant",
  "error",
]);

export const buildMessages = pgTable(
  "build_messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => buildSessions.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // Monotonic within a session: the order the user saw, independent of
    // timestamp collisions between messages written in the same millisecond.
    seq: integer("seq").notNull(),
    role: buildMessageRoleEnum("role").notNull(),
    content: text("content").notNull(),
    // Role-specific extras the chat needs to render: a tool's name and whether
    // it finished, a hint under an assistant summary.
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("build_messages_session_seq_idx").on(t.sessionId, t.seq)],
);

export const buildMessagesRelations = relations(buildMessages, ({ one }) => ({
  session: one(buildSessions, { fields: [buildMessages.sessionId], references: [buildSessions.id] }),
  project: one(projects, { fields: [buildMessages.projectId], references: [projects.id] }),
}));

// ── The ordered record of what a build did (C1/C2) ──────────────────────────
//
// `build_outcome` says how a build ENDED. This says in what order it happened,
// and that difference is the whole point: every stale-verdict bug in this
// product has been an ordering bug — a gate passed, a file was written after
// it, and the record kept only the verdict. `projectOutcome()` folds these rows
// into the outcome shape, so staleness is DERIVED from the order rather than
// remembered by a mutable object.
//
// Note on build_messages' own comment above, which argues against an event log
// as the chat's durable record: that argument still holds and this is not that.
// These rows are never replayed to a user and carry no preview URL; they are
// evidence about the build, for the projection and for triage.
//
// Payloads stay narrow on purpose — tool NAMES, counts, gate verdicts, paths.
// A tool result can contain an access token, so no tool result goes in here.
export const buildEvents = pgTable(
  "build_events",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => buildSessions.id, { onDelete: "cascade" }),
    // Monotonic within a session, assigned by the recorder rather than the
    // database: timestamps collide inside a millisecond and the projection
    // needs a total order it can trust.
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("build_events_session_seq_idx").on(t.sessionId, t.seq)],
);

export const buildEventsRelations = relations(buildEvents, ({ one }) => ({
  session: one(buildSessions, { fields: [buildEvents.sessionId], references: [buildSessions.id] }),
}));

// ── User-installed Agent Skills ───────────────────────────────────────────────
//
// Content is stored as inert text. Skills are only exposed to the model through
// metadata and the authenticated load_skill tool; scripts/hooks are never run.
export const userSkills = pgTable(
  "user_skills",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    version: text("version").notNull().default("1.0.0"),
    revision: integer("revision").notNull().default(1),
    content: text("content").notNull(),
    resources: jsonb("resources").$type<Record<string, string>>().notNull().default({}),
    resourcePaths: jsonb("resource_paths").$type<string[]>().notNull().default([]),
    contentHash: text("content_hash").notNull(),
    source: text("source").notNull().default("manual"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("user_skills_user_slug_idx").on(t.userId, t.slug),
    index("user_skills_user_updated_idx").on(t.userId, t.updatedAt),
  ],
);


// User-installed declarative plugin packages. Files are immutable inert text;
// runtime loaders expose only validated capability paths. No hooks or scripts run.
export const userPlugins = pgTable(
  "user_plugins",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    pluginId: text("plugin_id").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    version: text("version").notNull(),
    revision: integer("revision").notNull().default(1),
    publisher: text("publisher").notNull(),
    license: text("license").notNull(),
    repository: text("repository").notNull(),
    sourceCommit: text("source_commit").notNull(),
    manifest: jsonb("manifest").$type<Record<string, unknown>>().notNull().default({}),
    files: jsonb("files").$type<Record<string, string>>().notNull().default({}),
    capabilities: jsonb("capabilities").$type<Array<{
      kind: "skill" | "agent" | "command" | "mcp";
      id: string; name: string; description: string; path: string; resourcePaths?: string[];
    }>>().notNull().default([]),
    previousVersions: jsonb("previous_versions").$type<Array<Record<string, unknown>>>().notNull().default([]),
    contentHash: text("content_hash").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    installedAt: timestamp("installed_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("user_plugins_user_plugin_idx").on(t.userId, t.pluginId),
    index("user_plugins_user_updated_idx").on(t.userId, t.updatedAt),
  ],
);

// Persistent structured engineering decisions and architectural memory
export const engineeringDecisions = pgTable(
  "engineering_decisions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    buildSessionId: text("build_session_id"),
    changeType: text("change_type").notNull(),
    userRequirement: text("user_requirement").notNull(),
    observedFailure: text("observed_failure"),
    rootCause: text("root_cause"),
    rationale: text("rationale").notNull(),
    decision: text("decision").notNull(),
    implementation: text("implementation").notNull(),
    affectedFiles: jsonb("affected_files").$type<string[]>().notNull().default([]),
    affectedSymbols: jsonb("affected_symbols").$type<string[]>().notNull().default([]),
    diffSummary: text("diff_summary"),
    verificationResult: text("verification_result"),
    verificationStatus: text("verification_status").notNull().default("unverified"),
    confidence: text("confidence").notNull().default("medium"),
    provenance: text("provenance").notNull().default("agent_execution"),
    supersededBy: text("superseded_by"),
    supersedes: jsonb("supersedes").$type<string[]>().notNull().default([]),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    index("engineering_decisions_project_idx").on(t.projectId),
    index("engineering_decisions_project_created_idx").on(t.projectId, t.createdAt),
  ],
);
