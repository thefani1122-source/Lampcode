/**
 * The trusted build shape, and the small helpers that derive it.
 *
 * Nothing here calls a model. Every value is read from the classifier or from
 * the project's own files, which is the whole point: these are the facts the
 * builder's prompt may rely on without checking.
 *
 * The file's NAME is historical. It used to hold a separate planning dispatch
 * as well; that was removed on 2026-12-09 and the note at the bottom says why.
 * Nothing here plans anything any more — the model does that itself, with the
 * files in front of it.
 */
/**
 * Trusted build context shared by the planner and the code generator.
 * Existing-project edits are distinct from new frontend builds because the
 * fresh-build classifier deliberately does not run on edits.
 */
export type PlanningBuildShape = {
  projectMode: "new-frontend" | "new-fullstack" | "existing-project";
  framework: "react" | "nextjs" | "tanstack" | "unknown";
  database: "browser" | "supabase" | "mongodb" | "none" | "unknown";
  backendRuntime: "none" | "node" | "python" | "unknown";
  databaseAccess:
    | "not-applicable"
    | "user-connected"
    | "declined"
    | "not-confirmed"
    | "preserve-existing"
    | "unknown";
  auth: "required" | "not-required" | "not-applicable" | "preserve-existing";
  existingBackendArtifacts: boolean;
};

/** An existing project uses the full-stack edit path only when its source
 *  contains server/data artifacts. Next.js can also be a frontend-only app. */
export function shouldUseFullstackEdit(opts: {
  hasExistingCode: boolean;
  framework: PlanningBuildShape["framework"];
  existingBackendArtifacts: boolean;
}): boolean {
  return opts.hasExistingCode && opts.existingBackendArtifacts;
}

/** Infer only what loaded source proves. Missing keywords do not prove a browser-only app. */
export function inferExistingDatabase(
  files: Record<string, string>,
): "supabase" | "mongodb" | "unknown" {
  const source = Object.entries(files)
    .map(([path, content]) => path + "\n" + content)
    .join("\n");
  if (/MONGODB_URI|mongodb(?:\+srv)?:\/\/|from\s+["']mongoose["']|mongoose\.connect/i.test(source)) {
    return "mongodb";
  }
  if (/@supabase\/supabase-js|SUPABASE_URL|SUPABASE_ANON_KEY|supabase\.from\(/i.test(source)) {
    return "supabase";
  }
  return "unknown";
}

/** State authoritative build/runtime facts without inventing persistence guarantees. */
export function formatBuildShapeForPrompt(shape: PlanningBuildShape): string {
  const lines = [
    "",
    "TRUSTED BUILD CONTEXT — architecture selected by the build-intent model and validated by runtime policy",
  ];

  if (shape.projectMode === "new-frontend") {
    lines.push(
      "- Project mode: model-selected frontend-only application.",
      "- Framework: " + shape.framework + ".",
      "- No application server or database is part of this build. Do not add one just because it seems more professional.",
      "- Data scope: browser-local only when the user's requested behaviour needs persistence. Do not describe browser storage as multi-user or cross-device storage.",
    );
  } else if (shape.projectMode === "new-fullstack") {
    lines.push(
      "- Project mode: model-selected full-stack application. A real server-side implementation is required; do not generate a browser-only substitute.",
      "- Framework: " + shape.framework + ".",
      "- Backend runtime: " + shape.backendRuntime + ".",
      "- Database provider selected by the build-intent model: " + shape.database + ". Do not silently switch providers.",
      "- Authentication requirement: " + shape.auth + ".",
    );
    if (shape.database === "none") {
      lines.push("- No application database is required for this build. Implement the requested server routes without inventing a Supabase/MongoDB schema, connection gate, or browser-storage substitute.");
    } else if (shape.databaseAccess === "user-connected") {
      lines.push("- The user's own database connection is confirmed. Use the selected provider and keep the real database as the source of truth.");
    } else if (shape.databaseAccess === "declined") {
      lines.push(
        "- The user explicitly declined database setup. Be truthful: do not claim entered data persists, do not fabricate database rows, and do not silently substitute localStorage as if it were the requested database. Keep persistence-limited states explicit.",
      );
    } else if (shape.databaseAccess === "not-confirmed") {
      lines.push(
        "- A user-owned database connection is not confirmed. Do not claim database writes work. Preserve the selected server/data architecture, use only credentials genuinely available to the runtime, and show an honest unconfigured/error state if the database cannot be reached. Do not fake persistence with localStorage.",
      );
    } else {
      lines.push(
        "- Database access was not established by this planning context. Do not infer that it is connected; preserve the selected provider and avoid claims of persistence without runtime evidence.",
      );
    }
  } else {
    lines.push(
      "- Project mode: edit an existing application, not a new app.",
      "- Existing framework: " + shape.framework + ". Preserve the current framework and project conventions.",
      "- Existing backend artifacts in the loaded project files: " + (shape.existingBackendArtifacts ? "yes" : "not found") + ". Not found does NOT prove the whole application is frontend-only; it may use remote APIs or files outside the selected context.",
      "- Existing data provider: " + shape.database + ". If unknown, inspect the existing data client and project files before deciding. Preserve the current data source; do not switch to localStorage or another provider unless the user explicitly requests a migration.",
      "- Backend runtime in the loaded project: " + shape.backendRuntime + ". Preserve it where present; do not introduce a parallel server.",
      "- Authentication and authorization: preserve the existing implementation and its security boundaries unless the user explicitly asks to change them.",
    );
  }

  lines.push(
    "- Priority: the user's original request and the existing project's proven architecture outrank any assumptions made by the planner.",
  );
  return lines.join("\n");
}


/** Budget for the planning dispatch alone. It writes a short JSON object, so
 *  this is generous; it exists so a planner that rambles cannot eat the
 *  build's budget before any code is written. */
const PLAN_COST_CEILING_USD = 0.25;

/**
 * WHAT WAS BELOW THIS LINE, AND WHY IT IS GONE — removed 2026-12-09.
 *
 * `shouldPlan`, `parsePlan`, `hasCompleteProductBlueprint`, `formatPlanForPrompt`
 * and `planBuild` — the separate planning pass. A cheap dispatch ran before the
 * build, returned a product blueprint and a file-by-file map, and that map went
 * into the builder's prompt as the shape to execute against.
 *
 * The owner's instruction is that the MODEL should plan and that a separate
 * planning system was never asked for. The full reasoning, including the three
 * measured problems with it, is in the long note in `src/build/run-fast-build.ts`
 * where the pass used to run (it was in `src/server/routes/build.ts` until the
 * loop was lifted out of the HTTP route on 2026-12-18). The short version: it planned blind, before any
 * file had been read; a planner returning unparsable JSON could mark a build
 * that rendered, compiled and passed its tests as incomplete; and the planning
 * that actually helps is the model's own, done with the files in front of it,
 * which is now step 1 of HOW TO BUILD in `prompt-builder.ts`.
 *
 * WHAT STAYS, and why it is not the planner: everything above. `PlanningBuildShape`
 * and `formatBuildShapeForPrompt` carry TRUSTED FACTS about the build — framework,
 * database, runtime, whether auth is required — derived here from the classifier
 * and the existing files, never from a model. They still go into the builder's
 * prompt, and they are the reason an existing backend edit is not mislabelled
 * frontend-only. The name of this file is now historical, like `modal-gateway`.
 *
 * `BuildPlan` stays in `db/schema.ts` and `plan/ready` stays in
 * `outcome-projection.ts`: builds from before today hold real plans and must
 * still read back.
 */
