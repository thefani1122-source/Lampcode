/**
 * Cases for the TRUSTED BUILD SHAPE — the facts a build is given about itself,
 * and which prompt they reach.
 *
 * No test runner in this repo, so this is a plain script — `npm test` runs it.
 * Non-zero exit if a case fails.
 *
 * The file is named after a planner that no longer exists (removed 2026-12-09;
 * see the note where its cases were). What is left decides things silently and
 * expensively when it is wrong: `shouldUseFullstackEdit` picks which contract an
 * edit carries, `inferExistingDatabase` decides whether a project is told it has
 * Supabase, and `formatBuildShapeForPrompt` is now the ONLY build context the
 * builder is handed before it starts reading files.
 */

import { formatBuildShapeForPrompt, inferExistingDatabase, shouldUseFullstackEdit, type PlanningBuildShape } from "../src/agents/build-planner.js";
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

// ── THE PLANNER'S OWN CASES WERE HERE, and went with the planner ────────────
//
// Removed 2026-12-09 along with `shouldPlan`, `parsePlan`,
// `hasCompleteProductBlueprint`, `formatPlanForPrompt` and `planBuild`. They
// were good cases for code that no longer exists: who got a planning pass, what
// survived parsing a model's answer, and whether a plan naming template-owned
// files was refused. The reasoning for the removal is in the long note in
// `src/build/run-fast-build.ts` where the pass used to run (it was in
// `src/server/routes/build.ts` until the loop was extracted on 2026-12-18).
//
// What is asserted INSTEAD is at the bottom of this file: that the separate
// pass has not come back, and that the trusted build shape — the part that was
// never the planner — still reaches the builder's prompt. That second one
// matters more now than it did, because it used to be one of two things the
// builder was given and is now the only one.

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

// ── The separate planning pass stays gone, and the shape still arrives ───────
//
// Two assertions in opposite directions, which is the point. The first stops the
// pass being reintroduced by accident — it was added once by an AI nobody asked,
// and a second copy would be invisible in a 7,000-line route. The second is the
// one that would quietly break if someone "cleaned up" the first: removing the
// planner must NOT take the trusted shape with it, because that shape is what
// keeps an existing backend edit from being prompted as frontend-only.
//
// Comments are stripped line by line before matching, for bite 27's reason in
// both of its directions: this route file carries prompt text with `/*` inside
// string literals, so the usual block-comment regex eats a third of it and the
// assertions go green on code that has vanished.
const plannerSource = readFileSync("src/agents/build-planner.ts", "utf8");
const buildRouteSource = readFileSync("src/build/run-fast-build.ts", "utf8");

function stripComments(source: string): string {
  return source
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}
const plannerCode = stripComments(plannerSource);
const buildRouteCode = stripComments(buildRouteSource);

check(
  "stripping comments leaves most of the source — otherwise every check below is vacuous",
  buildRouteCode.length > buildRouteSource.length * 0.6,
  true,
);
check(
  "there is no separate planning dispatch any more",
  plannerCode.includes("planBuild") || plannerCode.includes("parsePlan") ||
    buildRouteCode.includes("planBuild("),
  false,
);
check(
  "and nothing dispatches on the planning agent type from the build route",
  /agentType:\s*"planning"/.test(buildRouteCode),
  false,
);
check(
  "the builder still receives the trusted build shape",
  buildRouteCode.includes("formatBuildShapeForPrompt(planningShape)"),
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
