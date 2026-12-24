/** Regression coverage for model-first intent routing and query-mode isolation. */
import { readFileSync } from "node:fs";
import { classifyPromptIntent } from "../src/agents/prompt-intent.js";
import type { AgentDispatcher } from "../src/agents/dispatcher.js";
import { QUERY_MODE_READONLY_TOOL_NAMES } from "../src/agents/tool-disclosure.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log("✔ " + name);
    return;
  }
  failures++;
  console.log("✘ " + name + "\n    got:  " + JSON.stringify(got) + "\n    want: " + JSON.stringify(want));
}

// Ensure every request reaches the intent model before semantic classification.
const intentSource = readFileSync("src/agents/prompt-intent.ts", "utf8");
check("intent router has no keyword-regex decision variables", /const\s+is(?:ExplicitBuild|ServiceCheck|CodeQuestion|Research|Greeting)\s*=\s*\//.test(intentSource), false);
check("intent router dispatches to the model", intentSource.includes("opts.dispatcher.dispatch({"), true);
check("intent model is explicitly given no tools", intentSource.includes("enableTools: false"), true);

// Query mode policy is tested at the policy boundary, not by relying on a
// particular source-code layout inside dispatcher.ts.
const dispatcherSource = readFileSync("src/agents/dispatcher.ts", "utf8");
const disclosureSource = readFileSync("src/agents/tool-disclosure.ts", "utf8");
check("dispatcher delegates query filtering to ToolDisclosure", dispatcherSource.includes("ToolDisclosure.filterForTask("), true);
check("query allowlist is explicit and exported", disclosureSource.includes("QUERY_MODE_READONLY_TOOL_NAMES"), true);
// shell is offered to a question since 2026-12-24, gated to reading commands
// in its handler — harness-tools.test.ts holds the refusals that make that safe.
for (const forbidden of ["write_files", "edit_file", "delete_file", "deploy_app", "vercel_write", "install_plugin_from_github", "manage_plugin"]) {
  check(`queryMode excludes ${forbidden}`, QUERY_MODE_READONLY_TOOL_NAMES.has(forbidden), false);
}
// `list_files` and `search_code` were here until 2026-12-09, when they were
// replaced by `glob` and `grep` (the note in `tools.ts`). `web_fetch` joins
// them: a query turn is where someone asks about a library or an error, and a
// five-line search snippet is enough to FIND the page and never enough to
// follow it. It writes nothing of the user's and cannot reach localhost or any
// private address, which `isFetchableReferenceUrl` enforces — so it belongs on
// the read-only side by the same reasoning `fetch_reference` already does.
for (const required of ["glob", "grep", "web_fetch", "read_file", "read_project_file", "review_code", "web_search", "github_query", "vercel_query"]) {
  check(`queryMode includes ${required}`, QUERY_MODE_READONLY_TOOL_NAMES.has(required), true);
}

function mockDispatcher(response: Record<string, unknown>): AgentDispatcher {
  return {
    dispatch: async (options: Record<string, unknown>) => {
      // The classification call must not include tools or credentials that enable side effects.
      check("classifier model call does not enable tools", options["enableTools"] ?? false, false);
      return { finalContent: JSON.stringify(response), content: JSON.stringify(response) } as never;
    },
  } as unknown as AgentDispatcher;
}

const ctx = { sessionId: "s", userId: "u", projectId: "p" };
const service = await classifyPromptIntent("checks my github repos kon kon si repos hain github pe", {
  ...ctx,
  dispatcher: mockDispatcher({ intent: "query", category: "service_check", reason: "service inspection" }),
});
check("Roman Urdu GitHub question follows model query decision", service.type, "query");

const review = await classifyPromptIntent("review this code and find any bugs", {
  ...ctx,
  dispatcher: mockDispatcher({ intent: "query", category: "code_question", reason: "review request" }),
});
check("code review follows model query decision", review.type, "query");

const build = await classifyPromptIntent("build me a calorie tracker", {
  ...ctx,
  dispatcher: mockDispatcher({ intent: "build", category: "build", reason: "app creation" }),
});
check("app creation follows model build decision", build.type, "build");

const empty = await classifyPromptIntent("   ");
check("empty prompt has safe query classification", empty.type, "query");

// The deterministic backstop only fires when the classifier is unavailable.
const backstopListing = await classifyPromptIntent(
  "thefani1122-source/Lampcode ke open issues list karo",
  {} as Parameters<typeof classifyPromptIntent>[1],
);
check("classifier-unavailable listing prompt falls back to query", backstopListing.type, "query");

const backstopBuild = await classifyPromptIntent(
  "build me a calorie tracker",
  {} as Parameters<typeof classifyPromptIntent>[1],
);
check("classifier-unavailable build prompt stays build", backstopBuild.type, "build");

const serviceWordBuild = await classifyPromptIntent(
  "add github issues integration to my app",
  {} as Parameters<typeof classifyPromptIntent>[1],
);
check("code-change prompt mentioning a service stays build", serviceWordBuild.type, "build");

const throwingDispatcher = {
  dispatch: async () => {
    throw new Error("classifier down");
  },
} as unknown as AgentDispatcher;
const afterFailure = await classifyPromptIntent("meri vercel deployments dikhao", {
  ...ctx,
  dispatcher: throwingDispatcher,
});
check("failed classification sends listing prompts to query", afterFailure.type, "query");
const afterFailureBuild = await classifyPromptIntent("fix the login form validation error", {
  ...ctx,
  dispatcher: throwingDispatcher,
});
check("failed classification keeps real builds on the build path", afterFailureBuild.type, "build");

if (failures) {
  console.error(`\n${failures} test(s) failed.`);
  process.exit(1);
}
console.log("\nAll model-first intent routing and query-mode isolation tests passed.");


// ── End-to-End Route Lifecycle Guarantees for Query vs Build ───────────────
const buildSrc = readFileSync("src/build/run-fast-build.ts", "utf-8");

// Locate the query handler inside runFastBuild (in src/build/run-fast-build.ts
// since 2026-12-18; it was in the HTTP route file before that)
const queryMatch = buildSrc.match(/if\s*\(promptIntent\.type === "query"\)\s*\{([\s\S]*?)return;\s*\}/);
check("build route has an explicit query execution branch that returns early", Boolean(queryMatch), true);

const queryBody = queryMatch?.[1] ?? "";

check("query branch does NOT call createPreviewSandbox", queryBody.includes("createPreviewSandbox("), false);
check("query branch does NOT call writeFilesToSandbox", queryBody.includes("writeFilesToSandbox("), false);
check("query branch does NOT invoke repair or fix loops", queryBody.includes("fixPreviewErrors(") || queryBody.includes("findDeadCodeHandler("), false);
check("query branch does NOT invoke E2B runtime backend verification", queryBody.includes("e2bCanRunNonNodeBackend"), false);

check("query branch completes with previewUrl set to null", queryBody.includes("previewUrl: null"), true);
check("query branch completes with files set to empty object", queryBody.includes("files: {}"), true);
check("query branch completes with totalFiles 0", queryBody.includes("totalFiles: 0"), true);
// Repointed 2026-12-07. This used to match the literal `status: "success"`,
// which the query branch no longer contains unconditionally: a turn that ran
// its checks and produced NO answer was being written `success`, which is the
// same claim-without-evidence the build path already stopped making. Measured
// 2026-12-06 — a repo review emitted "I finished the checks but couldn't write
// the answer out" and the row said success.
//
// The case's intent was that the branch marks the session rather than leaving
// it running, and that still holds; what follows is strictly stronger than the
// string it replaces, because it pins BOTH outcomes.
check(
  "query branch marks the session as success when it actually answered",
  queryBody.includes('status: answered ? "success"'),
  true,
);
check(
  "and as completed when it did not, rather than claiming an answer the user never saw",
  queryBody.includes(': "completed",'),
  true,
);
// Fifteenth case this month to pin HOW instead of WHAT (bite #35): the literal
// `status: "live"` left build.ts for `BuildStore` on 2026-12-17 and this went
// red while the query branch still flipped the project live. The property is
// that it flips it — asserted by the call it now makes, with the write itself
// covered by scripts/build-store.test.ts.
check(
  "query branch resets project status to live",
  queryBody.includes("buildStore().markProjectLive(projectId)"),
  true,
);

// ── THE GATE, at the END of the file ─────────────────────────────────────
// It used to sit mid-file (or be missing), with assertions appended after it,
// so the last 10 case(s) here were counted and never checked: they printed a
// failure mark and the process exited 0, which means CI was green on a real
// regression. Found 2026-12-02 when two of them genuinely broke and the suite
// still passed. A check that cannot fail is not a check — so this goes last,
// and the success line below is conditional on it.
if (failures > 0) {
  console.error(`\n${failures} intent-routing case(s) failed.`);
  process.exit(1);
}
console.log("\nAll intent-routing cases passed.");
