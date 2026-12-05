/**
 * Cases for the build planner's pure parts: who gets a planning pass, and what
 * survives parsing a model's answer.
 *
 * No test runner in this repo, so this is a plain script — `npm test` runs it.
 * Non-zero exit if a case fails.
 *
 * Both functions decide things silently. `shouldPlan` spends money when it says
 * yes and leaves a long build unplanned when it says no; `parsePlan` is handed
 * free-form model output and has to refuse a plan that would make the build
 * worse — one naming template-owned files, or an empty one that would put a
 * "planned files" heading with nothing under it into the build prompt.
 */

import { shouldPlan, parsePlan, formatPlanForPrompt, formatBuildShapeForPrompt, inferExistingDatabase, shouldUseFullstackEdit, type PlanningBuildShape } from "../src/agents/build-planner.js";
import { readFileSync } from "node:fs";
import { PromptBuilder, loadRelevantSkillsForPrompt } from "../src/agents/prompt-builder.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) {
    failures++;
    console.log(`✘ ${name}\n    got:  ${g}\n    want: ${w}`);
  } else {
    console.log(`✔ ${name}`);
  }
}

// ── shouldPlan ────────────────────────────────────────────────────────────────

// EVERY agentic build plans now. Two things used to stand in the way and both
// are gone, each for a reason worth keeping:
//
//  - An EDIT never planned, on the reasoning that it already has a layout. True
//    about layout, beside the point about understanding: "add a camera so
//    people can photograph a dish and get its calories" skipped the only pass
//    that works out what a feature needs, and the agent improvised it for ten
//    minutes.
//  - A SHORT build never planned, on a word count that had been retuned twice
//    (60, then 38) and patched with three keyword lists. "build me a calorie
//    tracker" is five words and matches none of them, so the request that most
//    needed working out — who logs the calories, what is stored, is a database
//    needed at all — got nothing.
//
// The 2026-10-03 measurement that drove those patches is why they were never
// going to work: across twenty eval prompts, length CANNOT separate complexity
// (hard 41-62 words, core 38-51, smoke 29-50). A heuristic retuned twice and
// patched three times is a guess, not a threshold.
//
// So the only questions left are the two real exclusions.

const longPrompt = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");

check(
  "a new agentic build is planned",
  shouldPlan({ prompt: longPrompt, hasExistingCode: false, agenticBuild: true }),
  true,
);

check(
  "an edit is planned too — that is where the request gets understood",
  shouldPlan({ prompt: longPrompt, hasExistingCode: true, agenticBuild: true }),
  true,
);

// The two prompts that were measured failing in production, named so a future
// threshold cannot quietly exclude them again.
check(
  "the five-word first build that used to get nothing",
  shouldPlan({ prompt: "build me a calorie tracker", hasExistingCode: false, agenticBuild: true }),
  true,
);

check(
  "the one-line edit that used to get nothing",
  shouldPlan({ prompt: "add a camera", hasExistingCode: true, agenticBuild: true }),
  true,
);

check(
  "a trivial prompt plans as well — length decides nothing any more",
  shouldPlan({ prompt: "build me a counter app", hasExistingCode: false, agenticBuild: true }),
  true,
);

// The pipeline emits one shot of fenced files and never reads a plan, so
// planning for it would be paid for and thrown away. This is a real exclusion
// and must stay.
check(
  "the pipeline path is never planned",
  shouldPlan({ prompt: longPrompt, hasExistingCode: false, agenticBuild: false }),
  false,
);

check(
  "the pipeline is not planned on an edit either",
  shouldPlan({ prompt: longPrompt, hasExistingCode: true, agenticBuild: false }),
  false,
);

// ── parsePlan ─────────────────────────────────────────────────────────────────

const bare = parsePlan(JSON.stringify({
  summary: "A client tracker.",
  files: [
    { path: "src/types.ts", purpose: "shared types" },
    { path: "src/views/Dashboard.tsx", purpose: "KPI cards" },
  ],
  outOfScope: ["email notifications"],
}));
check("bare JSON parses", bare?.files.length, 2);
check("summary is kept", bare?.summary, "A client tracker.");
check("order is preserved", bare?.files.map((f) => f.path), ["src/types.ts", "src/views/Dashboard.tsx"]);
check("outOfScope is kept", bare?.outOfScope, ["email notifications"]);

// Models fence and preamble their JSON however firmly the prompt says not to.
check(
  "a ```json fence parses",
  parsePlan('```json\n{"summary":"x","files":[{"path":"src/App.tsx","purpose":"shell"}]}\n```')?.files.length,
  1,
);
check(
  "prose around the JSON parses",
  parsePlan('Here is the plan:\n{"summary":"x","files":[{"path":"src/a.ts","purpose":"p"}]}\nHope that helps!')
    ?.files.length,
  1,
);

// Refusals. Each of these would make the build worse than no plan at all.
const validBlueprintApproach = [
  "SCREENS: a dashboard view with habit summary cards and a weekly progress section",
  "JOURNEYS: a user adds a habit, marks it complete, and sees the streak update",
  "DATA: habits and completions are the source of truth, persisted in browser storage",
  "FIRST RUN: show preview records locally; for a real backend show clear loading, error and empty states",
  "VISUAL: use a distinct fitness-product layout with responsive sidebar and progress hierarchy",
  "VERIFICATION: add a habit, complete it, reload and verify the dashboard and weekly progress update",
];
const blueprintFiles = [{ path: "src/App.tsx", purpose: "application shell and route composition" }];

check(
  "a new-app file list without an approach is not an accepted blueprint",
  parsePlan(JSON.stringify({ summary: "Habit tracker", files: blueprintFiles }), {
    requireApproach: true, requireBlueprint: true,
  }),
  null,
);
check(
  "an approach without all six product decisions is not a complete new-app blueprint",
  parsePlan(JSON.stringify({
    summary: "Habit tracker",
    approach: validBlueprintApproach.slice(0, 3),
    files: blueprintFiles,
  }), { requireApproach: true, requireBlueprint: true }),
  null,
);
check(
  "a complete labelled blueprint is accepted for a new app",
  parsePlan(JSON.stringify({
    summary: "Habit tracker",
    approach: validBlueprintApproach,
    files: blueprintFiles,
  }), { requireApproach: true, requireBlueprint: true })?.approach?.length,
  6,
);
check(
  "an existing-project edit can use one scoped approach decision",
  parsePlan(JSON.stringify({
    summary: "Add habit completion",
    approach: ["JOURNEY: a user marks one existing habit complete and its streak updates"],
    files: blueprintFiles,
  }), { requireApproach: true, requireBlueprint: false })?.approach?.length,
  1,
);
check("malformed JSON is refused", parsePlan("{not json at all"), null);
check("empty output is refused", parsePlan(""), null);
check("prose with no JSON is refused", parsePlan("I think you should start with the types."), null);
check(
  "a plan with neither files nor approach is refused",
  parsePlan(JSON.stringify({ summary: "x", files: [] })),
  null,
);

// ── A read-only request plans NO files, and that is a complete plan ──────────
// This cost a real build on 2026-12-05. "Find the dead code and report it"
// produced valid JSON whose summary said only findings would be reported and
// nothing deleted — correct for the task — and `parsePlan` threw it away for
// having an empty `files` array. The build then ran with no plan and the user
// was shown a PARTIAL delivery for a prompt the model had understood.
{
  const auditApproach = [
    "SCREENS: no screen changes — this is an audit of the existing app.",
    "VERIFICATION: list each unused file with the evidence that nothing imports it.",
  ];
  const audit = parsePlan(JSON.stringify({
    summary: "Audit the existing app for dead code and report verified findings only.",
    files: [],
    approach: auditApproach,
  }), { requireApproach: true });
  check("a read-only plan with no files is VALID", audit !== null, true);
  check("and it keeps its approach", audit?.approach?.length ?? 0, 2);
  check("and reports no files, rather than inventing one", audit?.files.length ?? -1, 0);

  const prompt = audit ? formatPlanForPrompt(audit) : "";
  check(
    "the build prompt says no file changes are needed, in words",
    /NO file changes/.test(prompt) && /read-only task/.test(prompt),
    true,
  );
  check(
    "and never prints an empty file-decomposition block",
    /Suggested file decomposition/.test(prompt),
    false,
  );
  check(
    "and tells the builder not to edit files to satisfy the plan",
    /Do not write or edit files to satisfy the plan/.test(prompt),
    true,
  );
}

// The converse still holds: a plan WITH files prints its decomposition.
{
  const withFiles = parsePlan(JSON.stringify({
    summary: "x",
    files: [{ path: "src/App.tsx", purpose: "shell" }],
    approach: ["SCREENS: one view"],
  }));
  const prompt = withFiles ? formatPlanForPrompt(withFiles) : "";
  check("a plan with files still prints its decomposition",
    /Suggested file decomposition/.test(prompt) && /src\/App\.tsx/.test(prompt), true);
  check("and does not claim the task is read-only", /NO file changes/.test(prompt), false);
}
check(
  "a plan whose only files are template-owned is refused",
  parsePlan(JSON.stringify({ summary: "x", files: [{ path: "src/styles.css", purpose: "styles" }] })),
  null,
);

// Template-owned files are dropped rather than failing the whole plan — a plan
// that names one would otherwise have the build try to write it, be refused,
// and read that refusal as a failure.
const withTemplate = parsePlan(JSON.stringify({
  summary: "x",
  files: [
    { path: "src/styles.css", purpose: "styles" },
    { path: "vite.config.ts", purpose: "config" },
    { path: "package.json", purpose: "deps" },
    { path: "src/App.tsx", purpose: "shell" },
  ],
}));
check("template-owned files are dropped", withTemplate?.files.map((f) => f.path), ["src/App.tsx"]);

check(
  "a leading ./ or / is normalised away",
  parsePlan(JSON.stringify({ summary: "x", files: [{ path: "./src/a.ts", purpose: "p" }] }))
    ?.files[0]?.path,
  "src/a.ts",
);
check(
  "duplicate paths are collapsed",
  parsePlan(JSON.stringify({
    summary: "x",
    files: [
      { path: "src/a.ts", purpose: "first" },
      { path: "src/a.ts", purpose: "second" },
    ],
  }))?.files.length,
  1,
);
check(
  "a file with no purpose still counts, with a stated placeholder",
  parsePlan(JSON.stringify({ summary: "x", files: [{ path: "src/a.ts" }] }))?.files[0]?.purpose,
  "no stated purpose",
);
check(
  "entries with no usable path are skipped",
  parsePlan(JSON.stringify({
    summary: "x",
    files: [{ path: "" }, { purpose: "orphan" }, "a string", { path: "src/a.ts", purpose: "p" }],
  }))?.files.map((f) => f.path),
  ["src/a.ts"],
);
check(
  "a runaway plan is truncated to 25 files",
  parsePlan(JSON.stringify({
    summary: "x",
    files: Array.from({ length: 200 }, (_, i) => ({ path: `src/f${i}.ts`, purpose: "p" })),
  }))?.files.length,
  25,
);
check(
  "a missing summary gets a stated placeholder",
  parsePlan(JSON.stringify({ files: [{ path: "src/a.ts", purpose: "p" }] }))?.summary,
  "no summary given",
);
check(
  "a non-array outOfScope is ignored rather than crashing",
  parsePlan(JSON.stringify({
    summary: "x", files: [{ path: "src/a.ts", purpose: "p" }], outOfScope: "nope",
  }))?.outOfScope,
  undefined,
);

// ── formatPlanForPrompt ───────────────────────────────────────────────────────

const block = formatPlanForPrompt({
  summary: "A client tracker.",
  approach: ["the primary workflow creates and updates client records"],
  files: [
    { path: "src/types.ts", purpose: "shared types" },
    { path: "src/views/Dashboard.tsx", purpose: "KPI cards" },
  ],
  outOfScope: ["email notifications"],
});
check("the block numbers the files in order", /1\. src\/types\.ts — shared types/.test(block), true);
check("the block lists every file", /2\. src\/views\/Dashboard\.tsx/.test(block), true);
check("planner out-of-scope stays subordinate to explicit user requirements", /Do not add these unless the original user request explicitly requires them/.test(block), true);
// The planner saw only the prompt; the builder can see the running app. A plan
// presented as binding would make the model follow it past learning better.
check("the plan is treated as product direction while file paths remain adaptable", /Planned product decisions/.test(block) && /Suggested file decomposition/.test(block), true);
check("the builder is told to implement the named product screens", /implement its named screens/.test(block), true);
check("the primary journeys are treated as a required deliverable", /primary user journeys/.test(block), true);
check("the first screen must have meaningful product-specific content and a primary action", /first screen meaningful, product-specific content and a clear primary action/.test(block), true);
check("loading, failures and genuinely empty data are kept distinct", /loading, failure\/error, and genuinely empty data states/.test(block), true);
check("the one-file habit is still ruled out", /one large file/.test(block), true);
check("business logic and persistence require focused tests", /focused unit\/integration tests/.test(block), true);
check("the builder must execute tests rather than only create them", /test file that was never executed is not verification/.test(block), true);

const noScope = formatPlanForPrompt({ summary: "s", files: [{ path: "src/a.ts", purpose: "p" }] });
check("no out-of-scope section when there is nothing to exclude", /Planner-suggested out-of-scope items/.test(noScope), false);



// ── approach: the decisions a file list cannot carry ─────────────────────────

{
  const plan = parsePlan(JSON.stringify({
    summary: "A calorie tracker.",
    approach: [
      "calories come from a built-in food table, no model call",
      "entries persist in localStorage; no database needed",
      "",
    ],
    files: [{ path: "src/App.tsx", purpose: "shell" }],
  }));
  check("approach is parsed", plan?.approach?.length, 2);
  check("and blank entries are dropped", plan?.approach?.includes(""), false);

  const text = formatPlanForPrompt(plan!);
  // Ahead of the paths on purpose: a builder that reads only the file list
  // rebuilds the shell and leaves the middle of the app empty.
  check(
    "the decisions come before the file list",
    text.indexOf("built-in food table") < text.indexOf("src/App.tsx"),
    true,
  );
  check(
    "product outcomes are required unless higher-priority user/runtime constraints conflict",
    text.includes("Treat the approach above as the planned product outcome") &&
      text.includes("authoritative runtime/framework context"),
    true,
  );
  check(
    "the file list is a proposed decomposition, not an exhaustive manifest",
    text.includes("file list is a proposed decomposition"),
    true,
  );
  check(
    "planner out-of-scope cannot override explicit user requirements",
    text.includes("must never be used to drop something the user explicitly requested"),
    true,
  );
  check(
    "the formatter no longer contradicts itself about whether the plan is binding",
    !text.includes("they are not suggestions") && !text.includes("This is a starting point, not a contract"),
    true,
  );
}

check(
  "a plan with no approach still formats",
  typeof formatPlanForPrompt({ summary: "x", files: [{ path: "src/App.tsx", purpose: "shell" }] }),
  "string",
);


// ── authoritative shape passed to both planner and generator ──────────────────

check(
  "existing React projects with backend artifacts use the full-stack edit route",
  shouldUseFullstackEdit({
    hasExistingCode: true,
    framework: "react",
    existingBackendArtifacts: true,
  }),
  true,
);
check(
  "existing React frontend-only projects keep the frontend edit route",
  shouldUseFullstackEdit({
    hasExistingCode: true,
    framework: "react",
    existingBackendArtifacts: false,
  }),
  false,
);
check(
  "a frontend-only Next.js App Router project keeps the frontend edit route",
  shouldUseFullstackEdit({
    hasExistingCode: true,
    framework: "nextjs",
    existingBackendArtifacts: false,
  }),
  false,
);
check(
  "a Next.js project with Route Handlers uses the full-stack edit route",
  shouldUseFullstackEdit({
    hasExistingCode: true,
    framework: "nextjs",
    existingBackendArtifacts: true,
  }),
  true,
);
check(
  "a new app never enters the existing-project full-stack edit route",
  shouldUseFullstackEdit({
    hasExistingCode: false,
    framework: "react",
    existingBackendArtifacts: true,
  }),
  false,
);

const existingMongoShape: PlanningBuildShape = {
  projectMode: "existing-project",
  framework: "react",
  database: "mongodb",
  backendRuntime: "node",
  databaseAccess: "preserve-existing",
  auth: "preserve-existing",
  existingBackendArtifacts: true,
};
const existingMongoContext = formatBuildShapeForPrompt(existingMongoShape);
check(
  "existing full-stack edits are identified as an existing project, not a new frontend",
  existingMongoContext.includes("edit an existing application") &&
    !existingMongoContext.includes("Project mode: new frontend-only application"),
  true,
);
check(
  "existing backend artifacts are explicitly preserved",
  existingMongoContext.includes("Existing backend artifacts in the loaded project files: yes") &&
    existingMongoContext.includes("Preserve it where present"),
  true,
);
check(
  "existing MongoDB provider is not replaced with browser storage",
  existingMongoContext.includes("Existing data provider: mongodb") &&
    existingMongoContext.includes("do not switch to localStorage"),
  true,
);

const noBackendFilesShape: PlanningBuildShape = {
  ...existingMongoShape,
  database: "unknown",
  backendRuntime: "unknown",
  existingBackendArtifacts: false,
};
const noBackendFilesContext = formatBuildShapeForPrompt(noBackendFilesShape);
check(
  "absence of a backend file in selected context is not treated as proof of frontend-only architecture",
  noBackendFilesContext.includes("Not found does NOT prove the whole application is frontend-only"),
  true,
);

const declinedDatabaseShape: PlanningBuildShape = {
  projectMode: "new-fullstack",
  framework: "react",
  database: "supabase",
  backendRuntime: "node",
  databaseAccess: "declined",
  auth: "required",
  existingBackendArtifacts: false,
};
const declinedContext = formatBuildShapeForPrompt(declinedDatabaseShape);
check(
  "a declined database setup is distinct from a connected or browser-persisted database",
  declinedContext.includes("explicitly declined database setup") &&
    declinedContext.includes("do not claim entered data persists"),
  true,
);
check(
  "a full-stack database decline does not silently tell the agent to use localStorage",
  !declinedContext.includes("Data scope: browser-local") &&
    declinedContext.includes("do not silently substitute localStorage"),
  true,
);

const unconfirmedShape: PlanningBuildShape = {
  ...declinedDatabaseShape,
  databaseAccess: "not-confirmed",
};
const unconfirmedContext = formatBuildShapeForPrompt(unconfirmedShape);
const nextNoDatabaseShape: PlanningBuildShape = {
  projectMode: "new-fullstack",
  framework: "nextjs",
  database: "none",
  backendRuntime: "node",
  databaseAccess: "not-applicable",
  auth: "not-required",
  existingBackendArtifacts: false,
};
const nextNoDatabaseContext = formatBuildShapeForPrompt(nextNoDatabaseShape);
check(
  "Next.js planner context names the App Router as its framework",
  nextNoDatabaseContext.includes("Framework: nextjs"),
  true,
);
check(
  "Next.js server runtime without a database does not invent a Supabase setup",
  nextNoDatabaseContext.includes("No application database is required") &&
    nextNoDatabaseContext.includes("without inventing a Supabase/MongoDB schema"),
  true,
);

check(
  "an unconfirmed database connection is not falsely reported as declined",
  unconfirmedContext.includes("not confirmed") &&
    !unconfirmedContext.includes("explicitly declined"),
  true,
);

const frontendShape: PlanningBuildShape = {
  projectMode: "new-frontend",
  framework: "react",
  database: "browser",
  backendRuntime: "none",
  databaseAccess: "not-applicable",
  auth: "not-applicable",
  existingBackendArtifacts: false,
};
const frontendContext = formatBuildShapeForPrompt(frontendShape);
check(
  "new frontend-only builds receive an explicit no-backend shape",
  frontendContext.includes("model-selected frontend-only application") &&
    frontendContext.includes("No application server or database"),
  true,
);

check(
  "existing MongoDB package/configuration is detected",
  inferExistingDatabase({
    "package.json": '{"dependencies":{"mongoose":"^8.0.0"}}',
    "src/db/client.ts": 'mongoose.connect(process.env.MONGODB_URI)',
  }),
  "mongodb",
);
check(
  "existing Supabase package/configuration is detected",
  inferExistingDatabase({
    "package.json": '{"dependencies":{"@supabase/supabase-js":"^2.0.0"}}',
    "src/lib/db.ts": 'createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY)',
  }),
  "supabase",
);
check(
  "an unidentified existing database is left unknown rather than guessed",
  inferExistingDatabase({ "src/lib/api.ts": 'fetch("/api/tasks")' }),
  "unknown",
);

// Integration guard: the exact same trusted shape must reach the planning call
// and the generation dispatch, even when planning returned null.
const plannerSource = readFileSync("src/agents/build-planner.ts", "utf8");
check(
  "the actual planner call requires an approach for every planned build",
  plannerSource.includes("requireApproach: true"),
  true,
);
check(
  "new apps require all six labelled product-blueprint decisions",
  plannerSource.includes("requireBlueprint: Object.keys(existing).length === 0") &&
    plannerSource.includes("REQUIRED_BLUEPRINT_SECTIONS"),
  true,
);
const promptBuilderSource = readFileSync("src/agents/prompt-builder.ts", "utf8");
check(
  "the planning prompt explicitly asks for all six labels",
  ["SCREENS:", "JOURNEYS:", "DATA:", "FIRST RUN:", "VISUAL:", "VERIFICATION:"]
    .every((label) => promptBuilderSource.includes(label)),
  true,
);

const buildRouteSource = readFileSync("src/server/routes/build.ts", "utf8");
check(
  "planBuild receives the authoritative planningShape",
  buildRouteSource.includes("shape: planningShape"),
  true,
);
check(
  "the generator receives build-shape context independently of whether a plan exists",
  buildRouteSource.includes("formatBuildShapeForPrompt(planningShape)"),
  true,
);
check(
  "existing React backend edits are routed through buildFullstackEditPrompt",
  buildRouteSource.includes("fullstackEditMode") &&
    buildRouteSource.includes("buildFullstackEditPrompt(contextFiles, prompt, editDetectedFramework, agenticBuild)"),
  true,
);
check(
  "the feature-addition shortcut does not bypass the full-stack edit mode",
  buildRouteSource.includes("!fullstackEditMode && isAdditionPrompt(prompt)"),
  true,
);
check(
  "agentic full-stack edits are directed to sandbox tools, not fenced code or pipeline markers",
  buildRouteSource.includes("Use the agentic sandbox tools to modify the existing full-stack project") &&
    buildRouteSource.includes("Prefer edit_file for existing files and write_files for new files"),
  true,
);
check(
  "pipeline full-stack edits retain complete filename-fenced output",
  buildRouteSource.includes("Output each changed file using the exact format: ```filename:<path>") &&
    buildRouteSource.includes("Output complete file contents for changed files"),
  true,
);
check(
  "full-stack edit prompt helper varies its write instruction by agentic mode",
  buildRouteSource.includes("const writeInstruction = agenticBuild") &&
    buildRouteSource.includes("Use the agentic sandbox tools to make the change") &&
    buildRouteSource.includes("Output complete updated files using filename fences"),
  true,
);

check(
  "MongoDB full-stack builds are not sent through the Supabase-only database connection gate",
  buildRouteSource.includes('fullstackDb === "supabase" && !isConnected && !userSupa && server && shouldAskForDatabase(userId)'),
  true,
);

// ── full-stack edit prompt mode ───────────────────────────────────────────────

async function runPromptModeChecks(): Promise<void> {
  const builder = new PromptBuilder();
  const mongoSkills = await loadRelevantSkillsForPrompt(
    [
      "Add login and row-level protection to this MongoDB app.",
      "LAMPCode_SELECTED_FRAMEWORK: react",
      "LAMPCode_SELECTED_BACKEND_RUNTIME: node",
      "LAMPCode_SELECTED_DATABASE: mongodb",
    ].join("\n"),
    "fullstack-mongodb",
  );
  check(
    "MongoDB full-stack projects do not receive the Supabase-specific Hono skill",
    !mongoSkills.includes("## Skill: fullstack-hono"),
    true,
  );
  check(
    "MongoDB security requests retain generic database guidance but skip Supabase RLS guidance",
    mongoSkills.includes("## Skill: database-rls") &&
      !mongoSkills.includes("## Skill: supabase-rls"),
    true,
  );
  check(
    "MongoDB full-stack projects still receive core production and product UI skills",
    mongoSkills.includes("## Skill: react-production") &&
      mongoSkills.includes("## Skill: product-ui-design"),
    true,
  );

  const supabaseSkills = await loadRelevantSkillsForPrompt(
    [
      "Build a Supabase-backed task app.",
      "LAMPCode_SELECTED_FRAMEWORK: react",
      "LAMPCode_SELECTED_BACKEND_RUNTIME: node",
      "LAMPCode_SELECTED_DATABASE: supabase",
    ].join("\n"),
    "fullstack",
  );
  check(
    "Supabase full-stack projects retain the Hono skill for the React/Vite Hono runtime",
    supabaseSkills.includes("## Skill: fullstack-hono"),
    true,
  );

  const nextSkills = await loadRelevantSkillsForPrompt(
    [
      "FULLSTACK BUILD: Build a Next.js app with Supabase and protected API routes.",
      "LAMPCode_SELECTED_FRAMEWORK: nextjs",
      "LAMPCode_SELECTED_BACKEND_RUNTIME: node",
      "LAMPCode_SELECTED_DATABASE: supabase",
    ].join("\n"),
    "fullstack",
  );
  check(
    "Next.js builds do not receive the React/Hono architecture skill",
    !nextSkills.includes("## Skill: fullstack-hono"),
    true,
  );
  const tanstackSkills = await loadRelevantSkillsForPrompt(
    [
      "FULLSTACK BUILD: Build a TanStack Start app with Supabase server functions.",
      "LAMPCode_SELECTED_FRAMEWORK: tanstack",
      "LAMPCode_SELECTED_BACKEND_RUNTIME: node",
      "LAMPCode_SELECTED_DATABASE: supabase",
    ].join("\n"),
    "fullstack",
  );
  check(
    "TanStack builds do not receive the React/Hono architecture skill",
    !tanstackSkills.includes("## Skill: fullstack-hono"),
    true,
  );
  const pythonSkills = await loadRelevantSkillsForPrompt(
    [
      "FULLSTACK BUILD: Build a React frontend with a Python FastAPI backend and Supabase.",
      "LAMPCode_SELECTED_FRAMEWORK: react",
      "LAMPCode_SELECTED_BACKEND_RUNTIME: python",
      "LAMPCode_SELECTED_DATABASE: supabase",
    ].join("\n"),
    "fullstack",
  );
  check(
    "FastAPI builds do not receive the React/Hono architecture skill",
    !pythonSkills.includes("## Skill: fullstack-hono"),
    true,
  );
  const frontendSkills = await loadRelevantSkillsForPrompt(
    [
      "Build a single-user task tracker.",
      "LAMPCode_SELECTED_BUILD_TYPE: frontend",
      "LAMPCode_SELECTED_FRAMEWORK: react",
      "LAMPCode_SELECTED_BACKEND_RUNTIME: none",
      "LAMPCode_SELECTED_DATABASE: none",
      "LAMPCode_SELECTED_PERSISTENCE: browser-local",
    ].join("\n"),
    "frontend",
  );
  check(
    "browser-only frontend builds receive the current E2B runtime rules, not obsolete Sandpack restrictions",
    frontendSkills.includes("real browser preview") &&
      !frontendSkills.includes("no fetch/localStorage/Node APIs") &&
      !frontendSkills.includes("localStorage, sessionStorage → React state"),
    true,
  );
  check(
    "E2B frontend skill permits browser storage when it is the selected persistence architecture",
    frontendSkills.includes("localStorage"),
    true,
  );

  const newSupabaseBuild = await builder.build(
    "frontend",
    {
      description: [
        "FULLSTACK BUILD: Build a Supabase-backed task app with real API routes.",
        "LAMPCode_SELECTED_BUILD_TYPE: fullstack",
        "LAMPCode_SELECTED_FRAMEWORK: react",
        "LAMPCode_SELECTED_BACKEND_RUNTIME: node",
        "LAMPCode_SELECTED_DATABASE: supabase",
      ].join("\n"),
      outputFormat: "code",
    },
    {
      projectId: "planner-prompt-new-build-test",
      userId: "planner-prompt-new-build-test",
      mode: "fast",
      prompt: "Build a Supabase-backed task app.",
    },
  );
  check(
    "new full-stack builds retain their required scaffolding and provider instructions",
    newSupabaseBuild.systemPrompt.includes("GENERATE THESE FILES IN THIS EXACT ORDER") &&
      newSupabaseBuild.systemPrompt.includes("DATABASE: Supabase") &&
      newSupabaseBuild.systemPrompt.includes("Never turn a database/API failure into a successful empty result"),
    true,
  );

  const built = await builder.build(
    "frontend",
    {
      description:
        "EXISTING FULLSTACK EDIT:\nreact\n\nEXISTING PROJECT FILES:\n" +
        "```filename:src/server/index.ts\nexport const server = true;\n```\n" +
        "USER REQUEST: Add a reporting endpoint.",
      outputFormat: "code",
      agenticBuild: true,
    },
    {
      projectId: "planner-prompt-test",
      userId: "planner-prompt-test",
      mode: "fast",
      prompt: "Add a reporting endpoint.",
    },
  );
  check(
    "full-stack edit prompt still includes the edit-mode preservation contract",
    built.systemPrompt.includes("EDIT MODE — You are modifying an existing app") &&
      built.systemPrompt.includes("Preserve all working functionality and state management"),
    true,
  );
  check(
    "agentic full-stack edits use complete-file writes rather than pipeline surgical markers",
    built.systemPrompt.includes("write_files replaces each file ENTIRELY") &&
      !built.systemPrompt.includes("SURGICAL EDITS — use for small, targeted changes"),
    true,
  );
  const pipelineEdit = await builder.build(
    "frontend",
    {
      description:
        "EXISTING FULLSTACK EDIT:\nreact\n\nEXISTING PROJECT FILES:\n" +
        "```filename:src/server/index.ts\nexport const server = true;\n```\n" +
        "USER REQUEST: Add a reporting endpoint.",
      outputFormat: "code",
      agenticBuild: false,
    },
    {
      projectId: "planner-prompt-pipeline-test",
      userId: "planner-prompt-pipeline-test",
      mode: "fast",
      prompt: "Add a reporting endpoint.",
    },
  );
  check(
    "non-agentic full-stack edits also use complete files and do not inherit generic surgical markers",
    pipelineEdit.systemPrompt.includes("FULL-FILE EDITS") &&
      !pipelineEdit.systemPrompt.includes("SURGICAL EDITS — use for small, targeted changes"),
    true,
  );
  check(
    "existing React/Hono edits carry the real existing project files into the generation message",
    built.userMessage.includes("EXISTING FULLSTACK EDIT:") &&
      built.userMessage.includes("src/server/index.ts"),
    true,
  );
  check(
    "existing-project edits do not receive fresh Supabase or MongoDB schema scaffolding",
    !built.systemPrompt.includes("DATABASE: Supabase") &&
      !built.systemPrompt.includes("DATABASE: MongoDB"),
    true,
  );
  check(
    "existing full-stack edits do not receive new-app scaffold/rewrite instructions",
    !built.systemPrompt.includes("GENERATE THESE FILES IN THIS EXACT ORDER") &&
      !built.systemPrompt.includes("BACKEND FILES MUST BE FULLY GENERATED (NEVER EMPTY)"),
    true,
  );

  const unknownProviderSkills = await loadRelevantSkillsForPrompt(
    [
      "Add login and row-level protection to the existing app.",
      "LAMPCode_SELECTED_BUILD_TYPE: fullstack",
      "LAMPCode_SELECTED_FRAMEWORK: react",
      "LAMPCode_SELECTED_BACKEND_RUNTIME: node",
      "LAMPCode_SELECTED_DATABASE: unknown",
    ].join("\n"),
    "fullstack-existing",
  );
  check(
    "existing projects skip the Supabase-only full-stack scaffolding skill",
    !unknownProviderSkills.includes("## Skill: fullstack-hono"),
    true,
  );
  check(
    "existing-project security edits keep generic DB rules without assuming Supabase RLS",
    unknownProviderSkills.includes("## Skill: database-rls") &&
      !unknownProviderSkills.includes("## Skill: supabase-rls"),
    true,
  );
  const unknownProviderBuild = await builder.build(
    "frontend",
    {
      description:
        "EXISTING FULLSTACK EDIT:\nreact\n\nEXISTING PROJECT FILES:\n" +
        "USER REQUEST: Add an API field.\n" +
        "LAMPCode_SELECTED_BUILD_TYPE: fullstack\n" +
        "LAMPCode_SELECTED_FRAMEWORK: react\n" +
        "LAMPCode_SELECTED_BACKEND_RUNTIME: node\n" +
        "LAMPCode_SELECTED_DATABASE: unknown\n" +
        "AUTHORITATIVE BUILD CONTEXT\n- Project mode: edit an existing application.\n" +
        "- Existing data provider: unknown.",
      outputFormat: "code",
      agenticBuild: true,
    },
    {
      projectId: "planner-prompt-unknown-test",
      userId: "planner-prompt-unknown-test",
      mode: "fast",
      prompt: "Add an API field.",
    },
  );
  check(
    "unknown existing database providers do not silently receive Supabase DB instructions",
    !unknownProviderBuild.systemPrompt.includes("DATABASE: Supabase") &&
      !unknownProviderBuild.systemPrompt.includes("DATABASE: MongoDB"),
    true,
  );
}

await runPromptModeChecks();

console.log(failures === 0 ? "\nall cases passed" : `\n${failures} case(s) failed`);
process.exit(failures === 0 ? 0 : 1);
