/**
 * Cases for the build lifecycle. Run by `npm test`.
 *
 * THE PRODUCTION FAILURE, a real build on 2026-10-18 (ShopHub). The user was
 * told, in order:
 *
 *     "Maine aapke liye … build kar di hai"
 *     "App ab chal raha hai!"
 *     Wiring in 31 component(s) that aren't used anywhere…
 *     2 control(s) render but don't do anything yet…
 *     Removing 21 leftover(s) from earlier edits…
 *
 * The success message came FIRST and three mutating repair steps came after it.
 * The cause was structural, not a misplaced line: the whole preview phase was
 * fire-and-forget (`void …then()`, `setImmediate`), and `finishPreview` said so
 * in its own first comment — "Everything in here runs AFTER the build session
 * has been recorded success." The frontend latches the first `build:complete`
 * it receives, so that one was final.
 *
 * These cases are structural too, because the thing to protect is an ORDER
 * inside one 4,000-line function: nothing that can change the delivered code
 * may run after the user has been told the build is done. They read the source
 * and compare positions — crude, but it fails loudly if someone moves the
 * completion emit back up, and that is exactly the regression to catch.
 */

import { readFileSync } from "node:fs";

const build = readFileSync(new URL("../src/build/run-fast-build.ts", import.meta.url), "utf8");
// The HTTP surface, which stayed behind when the loop was lifted out of it on
// 2026-12-18. One case below is about an ENDPOINT, so it reads this, not the loop.
const route = readFileSync(new URL("../src/server/routes/build.ts", import.meta.url), "utf8");

/**
 * The same source with its comments removed, for the assertions that must be
 * about CODE.
 *
 * Needed the moment an assertion says something is ABSENT. Every other case
 * here looks for a fragment that is present, and a comment mentioning it is
 * harmless. "Nothing reads this flag any more" is the opposite: the note
 * explaining why the flag is gone contains the flag's name, so the check fails
 * on its own documentation. That happened on 2026-12-09, in the case below,
 * written the same hour — bite 27 in both of its directions, and it still
 * caught the author out.
 *
 * LINE BY LINE, never `/\/\*[\s\S]*?\*\//`. This file carries prompt text with
 * glob patterns like `app/**\/route.ts` in string literals, so a `/*` inside one
 * string pairs with a `*\/` thousands of lines later and everything between is
 * eaten: measured at 361,155 chars down to 118,054, with six source assertions
 * going green on code that had simply vanished.
 */
const buildCode = build
  .split("\n")
  .filter((line) => {
    const t = line.trim();
    return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
  })
  .join("\n");

let checks = 0;
function check(name: string, condition: boolean): void {
  checks++;
  if (!condition) throw new Error(`FAIL ${name}`);
  console.log(`ok ${name}`);
}

/** Position of a marker, asserted to exist exactly once. */
function at(needle: string): number {
  const first = build.indexOf(needle);
  if (first === -1) throw new Error(`FAIL marker missing: ${needle}`);
  if (build.indexOf(needle, first + 1) !== -1) throw new Error(`FAIL marker is not unique: ${needle}`);
  return first;
}

// ── The boundary exists at all ──────────────────────────────────────────────

check("the post-generation phase is a promise, not fire-and-forget", build.includes("let previewWork: Promise<void> = Promise.resolve();"));
check("it is awaited", build.includes("await withTimeout(previewWork, POST_BUILD_WAIT_MS"));
check("the setImmediate that used to detach it is gone", !build.includes("setImmediate(() => {\n          console.log(`[E2B] setImmediate fired"));
check("neither branch drops the chain on the floor", !build.includes("void writeFilesToSandbox(projectId, allFiles"));

// ── Order: every mutating step precedes the user being told ─────────────────

const completeEmit = at("server?.buildComplete(sessionId, {\n      sessionId,\n      files: frontendFiles,");
const awaitChain = at("await withTimeout(previewWork, POST_BUILD_WAIT_MS");
const freshness = at("const staleBefore = projectOutcome([");
const audit = at("── Completion audit, pass 2 of 2");
const architecture = at("const architectureFindings = findArchitectureGaps(allFiles);");
// The status is decided by the gates, so this anchors on the write itself
// rather than on the literal it used to contain — and as of 2026-12-17 on the
// CALL rather than on the statement, because the loop's persistence moved
// behind `BuildStore` and the old anchor carried eight spaces of Drizzle
// indentation with it. Eleventh case this month to pin HOW instead of WHAT
// (bite #35); an anchor that breaks when a write is moved, with the same write
// still happening in the same place in the order, was never pinning the order.
const dbSuccess = at("await buildStore().finishBuild(projectId, sessionId, {");
const terminalEvent = at('      type: "build/end",');

check("the repair chain is awaited before the completion audit", awaitChain < audit);
check("stale gates are re-run before the audit", freshness < audit);
check("the architecture gate reads the final files, after the chain", awaitChain < architecture);
check("the authoritative DB success is written after the audit", audit < dbSuccess);
check("the terminal event is recorded before the record is written", terminalEvent < dbSuccess);
check("the user is told last of all", dbSuccess < completeEmit);
check("and after the freshness re-runs", freshness < completeEmit);

// Every repair loop that mutates allFiles must sit before that boundary.
for (const [label, marker] of [
  ["fake-removal", "── Take the fake out before anyone sees it"],
  ["wiring", "── Wire up what renders but does nothing"],
  ["broken-imports", "── Imports that point at nothing"],
  ["dead-code-cut", "── Cut what the edits left behind"],
] as const) {
  check(`${label} repair runs before completion is emitted`, at(marker) < completeEmit);
}

// The three loops inside the chain are the ones that used to run after the
// record. They are still inside it — which is now before the boundary.
for (const kind of ["backend-start", "type-check", "browser-render"]) {
  const marker = `recorder.record({ type: "repair/applied", kind: "${kind}" });`;
  check(`the ${kind} repair is inside the awaited chain`, at(marker) < awaitChain);
}

// ── Freshness: re-run, or say it is unverified. Never upgrade to pass ──────

check("the re-run only happens with a live, known sandbox state", build.includes("if (hasSandbox(projectId) && !sandboxWriteFailed) {"));
check("a gate that could not be re-run is listed as still stale", build.includes("stillStale.push("));
check("and that reaches the record", build.includes("unverifiedGates: stillStale"));
check("and the user is told in plain words", build.includes("treat them as unverified"));
check("a re-run emits a real verdict through the event stream", build.includes('recorder.record({ type: "verification/result", gate: "types"'));
check("tests keep their own \"none\" verdict instead of becoming a pass", build.includes('tests.outcome === "none" ? "none"'));
check("freshness is logged either way", build.includes("[build] freshness session="));

// ── The outcome is projected, and says which half is which ────────────────

check("the core outcome comes from the fold", build.includes("const projected = projectOutcome(recorder.events());"));
check("the projection is spread over the draft, not under it", build.indexOf("...projected,") > build.indexOf("...outcomeDraft,"));
check(
  "the final observations are labelled as observations, not event-derived",
  build.includes("THE SECOND HALF IS NOT EVENT-DERIVED AND IS NOT PRESENTED AS IF IT WERE"),
);
check("a short stream is recorded rather than smoothed over", build.includes("eventsLost: recorder.lostCount()"));
check("a failed build still gets its terminal event", build.includes('type: "build/failed",'));
check("events are flushed at boundaries, not only in the catch", (build.match(/await recorder\.flush\(\)/g) ?? []).length >= 4);

// ── Fullstack honesty ─────────────────────────────────────────────────────

check("the closing status is built from evidence", build.includes("const fullstackEvidence = fullstackRequested"));
check(
  "'real' requires backend, a connected database, queries, no faking — and tables",
  build.includes("fs.backendFiles > 0 &&") &&
    build.includes("fs.databaseConnected &&") &&
    build.includes("fs.tablesQueried > 0 &&") &&
    build.includes("fs.fakePersistenceFiles === 0 &&") &&
    // A connected database with no tables in it is not a working one.
    build.includes("fs.schemaApply?.ok !== false"),
);
check("a missing database is said in plain words", build.includes("Database: not connected, so nothing is saved on a server"));
check("a mocked sign-in is not called real", build.includes("Sign-in: not real yet"));
check("demo-data fallbacks are named", build.includes("fall back to demo data when the backend is missing"));
check("the evidence reaches the record too", build.includes("fullstack: fullstackEvidence"));
check("auth is only claimed real when it was asked for and found", build.includes("authReal: authWanted ? authReal : false"));
check("a file the fake detector flagged cannot prove auth", build.includes("!fakeFiles.includes(path) &&"));

// ── An overrun is reported, not swallowed ─────────────────────────────────

check("an overrun is recorded", build.includes('kind: "post-generation-phase-overran"'));
check("and told to the user", build.includes("The preview checks ran out of time"));


// ── What the real build exposed, 2026-10-19 ─────────────────────────────────
// The launch-proof build asked for sign-in and for claims that "persist in the
// database". It got four hardcoded users and localStorage, and the closing
// message said "now complete and fully functional". Two defects, both here:

check(
  "new-build auth intent comes from the model; existing edits retain the compatibility intent check",
  build.includes("classification?.needsAuth === true") &&
    build.includes("hasExistingCode ? needsAuth(prompt)") &&
    build.includes("the case that most needs an honest"),
);
check(
  "browser-only persistence is measured from the delivered code",
  build.includes("const writesBrowserStorage = Object.entries(allFiles).some(") &&
    build.includes("browserOnlyPersistence: writesBrowserStorage && backendFileCount === 0"),
);
check(
  "and the user is told their data lives in one browser",
  build.includes("Your data is saved in this browser only"),
);

// Every repair loop that mutates allFiles must emit files/written, or its
// writes invalidate a gate verdict silently. Pre-preview repairs still record
// directly; post-preview repairs use the shared fail-closed apply helper so a
// successful write and a failed partial write both invalidate prior gates.
check(
  "pre-preview repairs and the shared post-preview helper record their writes",
  (build.match(/recorder\.record\(\{ type: "files\/written"/g) ?? []).length >= 6 &&
    build.includes("const applyRepairWriteToSandbox = async"),
);
for (const [label, marker] of [
  ["fake-removal", "paths: rewritten,"],
  ["wiring", "paths: wired,"],
  ["broken-imports", "paths: created,"],
  ["dead-code-cut", 'applyRepairWriteToSandbox("dead-code-cut", cutPaths)'],
] as const) {
  check(`${label} says which files it changed`, build.includes(marker));
}
check(
  "and the measurement that forced it is written down",
  build.includes("the record still said staleCheckPage=0"),
);

// ── The preview URL has to SURVIVE, not just be announced ───────────────────
// Measured 2026-10-23 on the first real build after the AWS move: the agent's
// own closing message carried "The app is running at https://5173-….e2b.app"
// while the preview pane said "Build finished, but no preview URL was
// returned". The sandbox was up and serving the whole time.
//
// The cause was structural, not a race. `build_sessions.preview_url` existed
// as a column and was only ever written as null, so the socket event was the
// ONLY delivery the URL ever had — and the fallback the frontend polls every
// 3s, /api/build/:id/files, did not return a preview URL either. Missing one
// websocket event therefore lost the preview permanently, and the message
// shown to the user was guaranteed rather than diagnostic.

// Twelfth of the month (bite #35): the Drizzle statement moved behind
// `BuildStore` on 2026-12-17 and this went red while the URL still reached the
// row. The property is that the socket emit is FOLLOWED by a durable write of
// the same url, so a lost websocket event does not lose the preview — checked
// on both sides, since the write itself now lives in the implementation.
check(
  "the preview URL is persisted where the poll can find it",
  /emitPreviewUrl\(sessionId[\s\S]{0,1400}buildStore\(\)\.setPreviewUrl\(sessionId, url\)/.test(build) &&
    /set\(\{ previewUrl: url \}\)\.where\(eq\(buildSessions\.id, sessionId\)\)/.test(
      readFileSync("src/server/build-store-postgres.ts", "utf8"),
    ),
);
check(
  "and failing to persist it never fails the build",
  build.includes("the socket event is now its only delivery"),
);
check(
  "the files endpoint returns it, which is what the frontend polls for",
  /return c\.json\(\{[\s\S]{0,600}previewUrl: session\.previewUrl/.test(route),
);
// The bug in one line: every write to this column set it to null.
// Thirteenth of the month (bite #35) — `previewUrl: url` left build.ts for the
// store on 2026-12-17 while still being written. The property is that a REAL
// url is written somewhere, not only null, so it is checked where each now
// lives: the null writes in the loop, the real one in the implementation.
check(
  "the column is no longer only ever set to null",
  (build.match(/previewUrl: null/g) ?? []).length > 0 &&
    readFileSync("src/server/build-store-postgres.ts", "utf8").includes("previewUrl: url"),
);

// ── A failing gate has to reach the person, not just the record ────────────
// MEASURED 2026-10-23 (session df827368, "Build me a habit tracker"):
// checkPage=fail, checkTypes=fail, both FRESH — re-run at the end and still
// failing — and the closing message said nothing about either. The model's own
// summary said "Your HabitFlow habit tracker is complete!".
//
// The summary is written by the thing being graded, so it cannot be the only
// account of whether the app works.

check(
  "a failing page check is said out loud",
  build.includes('const pageFailed = outcome.checkPage === "fail"') &&
    build.includes("The preview did not pass its page-quality check"),
);
check(
  "a failing type check is said out loud",
  build.includes('const typesFailed = outcome.checkTypes === "fail"') &&
    build.includes("will not build for production"),
);
check(
  "it is the FIRST thing in the closing message, before the backend block",
  build.indexOf("const closingLines: string[] = []") < build.indexOf("this build is NOT finished") &&
    build.indexOf("this build is NOT finished") < build.indexOf("What is real, and what is not"),
);
// "never" and "unavailable" are not failures, and treating them as such would
// make every build that could not run a gate look broken.
check(
  "only `fail` counts — not `never`, not `unavailable`",
  !build.includes('outcome.checkPage !== "pass"') && !build.includes('outcome.checkTypes !== "pass"'),
);
check(
  "and it offers the next step rather than just the bad news",
  build.includes("Continue the build to finish the remaining work before publishing"),
);

// Measured 2026-10-23 (session c777a195): schemaApply {ran:true, ok:true} —
// a real `tasks` table with RLS and four policies was created in a real
// project — while the same record said databaseConnected:false, because the
// flag is captured at the top of the build and the database card was answered
// while it was still running. The closing message was ready to say "nothing is
// saved on a server" about a database it had just written to.
check(
  "a schema that applied counts as a connected database",
  build.includes("databaseConnected: ownSupabaseConnected || schemaApply?.ok === true"),
);

// The row has to agree with the gates, not with the model's summary.
//
// Asserted against the TERMS of the expression, each one independently, rather
// than against three quoted fragments of it. The middle fragment used to read
// "planningUnverified || auditIncomplete || hollowControls > 0" and went red on
// 2026-12-09 when the planning pass was deleted — a change that removed one
// term and left the other nine exactly where they were. Quoting a run of terms
// makes every neighbour load-bearing, so the case fails for edits that cannot
// break what it protects, and the next person's cheapest way out is to re-quote
// whatever the line now says, which proves nothing.
const incomplete = build.match(/const buildIncomplete =([\s\S]*?);/)?.[1] ?? "";
for (const term of [
  "gatesFailed", "testsFailed", "pageUnverified", "typesUnverified",
  "result.turnsExhausted", "result.budgetExhausted", "auditIncomplete",
  "hollowControls > 0", "dataLayerIncomplete", "stillStale.length > 0",
  "postBuildOverran", "journeyIncomplete",
]) {
  check(`buildIncomplete still counts ${term}`, incomplete.includes(term));
}
check(
  "a failing gate is not recorded as success",
  incomplete.length > 0 && build.includes('status: buildIncomplete ? "completed" : "success"'),
);
check(
  "missing or unavailable mandatory page/type gates are not success",
  build.includes('outcome.checkPage === "never" || outcome.checkPage === "unavailable"') &&
    build.includes('outcome.checkTypes === "never" || outcome.checkTypes === "unavailable"'),
);
check(
  "turn and budget exhaustion also make the build incomplete",
  build.includes("result.turnsExhausted || result.budgetExhausted"),
);
check(
  "unresolved or unavailable completion audits cannot be recorded as success",
  build.includes("const auditUnavailable = shouldAudit() && completionAudit === null") &&
    build.includes("const auditIncomplete = auditUnavailable || auditUnresolvedCount > 0"),
);
// WAS: "a missing product blueprint keeps the build partial", asserting
// `let planningUnverified = false` and its place in `buildIncomplete`.
//
// Deleted 2026-12-09 with the separate planning pass, and NOT replaced — unlike
// every other case touched that day, which moved to wherever its property went.
// This one has no property left to protect, and that is the point of the
// change: a planner returning unparsable JSON used to mark a build that
// rendered, compiled and passed its tests as "scope not fully verified". An
// optional pass could downgrade a finished app, which is the opposite of an
// honest status. The reasoning is in the long note in `build.ts` where the pass
// used to run.
//
// What replaces it is in `planner.test.ts`: an assertion that the pass has not
// come back, paired with one that the trusted build shape still reaches the
// builder's prompt. The second is there because the cheap way to satisfy the
// first is to delete the shape as well.
check(
  "stripping comments leaves most of build.ts — otherwise an absence check is vacuous",
  buildCode.length > build.length * 0.6,
);
check(
  "the planning pass is gone and nothing in the route still reads its flag",
  !buildCode.includes("planningUnverified") && !buildCode.includes("planBuild("),
);
check(
  "hollow controls and unresolved data-layer issues keep the build partial",
  build.includes("const hollowControls =") &&
    build.includes("const dataLayerIncomplete = dataLayerFindings.length > 0"),
);
check(
  "stale gates and post-build timeouts keep the build partial",
  build.includes("stillStale.length > 0 || postBuildOverran"),
);
check(
  "browser-local collection builds require a scripted core journey",
  build.includes("const coreJourneyRequired = agenticBuild && shouldRequireCoreJourney") &&
    build.includes("const journeyIncomplete = coreJourneyRequired && journeyVerification?.passed !== true"),
);
const dispatcher = readFileSync("src/agents/dispatcher.ts", "utf8");
const journeyHandler = readFileSync("src/agents/tools/browser-interact.ts", "utf8");
const plannerPrompt = readFileSync("src/agents/prompt-builder.ts", "utf8");
check(
  "the dispatcher preserves model-authored journey steps for the final gate",
  dispatcher.includes("journeyEvidence.value ? { journeyEvidence: journeyEvidence.value }") &&
    dispatcher.includes("journeyEvidence,"),
);
check(
  "browser_interact records the actual report and validated steps",
  journeyHandler.includes("ctx.journeyEvidence.value =") &&
    journeyHandler.includes("steps: parsed.steps") &&
    journeyHandler.includes("report,"),
);
check(
  "the build prompt requires a browser journey for browser-local collection workflows",
  plannerPrompt.includes("call ") &&
    plannerPrompt.includes("browser_interact exactly once after the final page and wiring checks") &&
    plannerPrompt.includes("request promises persistence reload and assert the record remains"),
);
check(
  "the build prompt forbids creating test records in live user-owned databases",
  plannerPrompt.includes("NEVER create, update or delete real user") &&
    plannerPrompt.includes("only for a read-only journey"),
);
check(
  "the model's journey is re-run against the final delivered files after repairs",
  build.includes("const steps = result.journeyEvidence?.steps") &&
    build.includes("const report = await runJourney(projectId, steps)") &&
    build.includes("Independent end-to-end journey on the final delivered files"),
);
check(
  "journey evidence is stored in build_outcome and shown in the checks card",
  build.includes("...(journeyVerification ? { journey: journeyVerification } : {})") &&
    build.includes("journey: journeyVerification } : {})"),
);
check(
  "an unrun or failed journey prevents a success status and is explained to the user",
  build.includes("journeyIncomplete") &&
    build.includes("The main user workflow was not proven end to end"),
);
check(
  "automated mutation journeys are explicitly not required for live full-stack databases",
  build.includes("shouldRequireCoreJourney") &&
    build.includes("a live user-owned database must never receive test"),
);
check(
  "the final message explains incomplete requirements instead of only logging them",
  build.includes("Product completeness is not proven") &&
    build.includes("I could not extract and independently audit"),
);
check(
  "the original hard-failure condition remains explicit",
  build.includes('const gatesFailed = outcome.checkPage === "fail" || outcome.checkTypes === "fail"'),
);
// "completed", not "failed": the build did produce an app, and the frontend
// maps both completed and success to the same "complete" state, so the person
// still gets their preview — only the claim changes.
check(
  "it still counts as finished, so the preview is not taken away",
  !build.includes('status: gatesFailed ? "failed"'),
);
check(
  "and the downgrade is logged",
  build.includes("[build] honest-status session="),
);

console.log(`\n${checks} lifecycle checks passed`);
