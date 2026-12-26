/**
 * The terminal's local agent — phase 2, M2 (2026-12-21).
 *
 * A second ENTRY next to `runFastBuild`, sharing its dispatcher and tools.
 * What this suite pins, each because it is the way this goes wrong:
 *
 *   1. the entry reaches none of the app generator's stages — classifier,
 *      planner, template, the build loop itself — and does reach the SAME
 *      dispatcher (the only reason a second entry is not a second loop);
 *   2. the agent is offered an ALLOW-LIST of tools that work in a folder, the
 *      dispatcher enforces it at execution as well as at offer, and the prompt
 *      names no tool it was not offered (bite 4, prompt versus reality);
 *   3. the prompt is the repository agent's: no template contract, no skills,
 *      and the task is not paid for twice;
 *   4. the repository map respects ignores, says what it left out, and is
 *      bounded by construction;
 *   5. a turn records itself honestly — a turn that changed files is
 *      "completed", never "success" — and fails loudly without a folder;
 *   6. the terminal defaults to it, and a repeated summary is printed once;
 *   7. the free in-loop checks do not judge a repository from the slice of it
 *      one turn wrote.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

delete process.env["E2B_API_KEY"];

const { LOCAL_AGENT_TOOLS, locallyAllowed, notOfferedLocally } = await import("../src/agents/local-agent-tools.js");
const { TOOL_DEFINITIONS, AGENTIC_BUILD_TOOLS, LOCAL_ONLY_TOOLS, SELF_AUTHORED_TOOLS } = await import("../src/agents/tools.js");
const { MODEL_TIERS } = await import("../src/agents/model-gateway.js");
const { isSmallAgentType } = await import("../src/agents/model-routing.js");
const { PromptBuilder } = await import("../src/agents/prompt-builder.js");
const { buildRepoMap } = await import("../src/agents/repo-map.js");
const local = await import("../src/build/run-local-agent.js");
const { setBuildStore } = await import("../src/server/build-store.js");
const { setBuildReporter } = await import("../src/websocket/build-reporter.js");
const { isolateHome, openTempRecords } = await import("./support/temp-records.js");
const { startTurnRow } = await import("../src/cli/project-records.js");
isolateHome();
const { setSandboxDriver } = await import("../src/preview/sandbox-driver.js");
const { TerminalReporter, summaryAlreadySaid } = await import("../src/cli/terminal-reporter.js");
const { CLI_DEFAULT_DRIVER, turnRunner } = await import("../src/cli/main.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

/** Line-by-line comment stripping (bite 27). */
function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

/** Every module specifier a file imports, static and dynamic. */
function importsOf(src: string): string[] {
  const code = stripComments(src);
  return [
    ...[...code.matchAll(/^\s*import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]!),
    // A bare side-effect import has no `from` and still loads the module.
    ...[...code.matchAll(/^\s*import\s+"([^"]+)"/gm)].map((m) => m[1]!),
    ...[...code.matchAll(/import\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1]!),
  ];
}

// ── 1. import edges ─────────────────────────────────────────────────────────
const entrySrc = readFileSync("src/build/run-local-agent.ts", "utf8");
const entryImports = importsOf(entrySrc);
ok("the import reader sees the entry's imports", entryImports.length >= 8, entryImports.join(", "));
ok("the entry uses the SAME dispatcher as the web build", entryImports.includes("../agents/dispatcher.js"));
for (const banned of [
  "./run-fast-build.js",
  "../agents/build-classifier.js",
  "../agents/prompt-intent.js",
  "../agents/build-planner.js",
  "../agents/framework-selection.js",
  "../verify/completion-audit.js",
  "../server/routes/build.js",
]) {
  ok(`the entry does not import ${banned}`, !entryImports.includes(banned));
}
ok("and names no template", !/selectTemplate|createPreviewSandbox|prewarmSandbox|template-nextjs|BAKED_FILES/.test(stripComments(entrySrc)));

// ── 2. tools: allow-list, offered and enforced ──────────────────────────────
const nativeNames = new Set([...TOOL_DEFINITIONS, ...AGENTIC_BUILD_TOOLS, ...LOCAL_ONLY_TOOLS, ...SELF_AUTHORED_TOOLS].map((d) => d.name));
ok("every allowed tool is a real native tool", [...LOCAL_AGENT_TOOLS].every((n) => nativeNames.has(n)),
  [...LOCAL_AGENT_TOOLS].filter((n) => !nativeNames.has(n)).join(", "));
for (const n of ["read_file", "edit_file", "write_files", "glob", "grep", "shell"]) {
  ok(`the agent can ${n}`, LOCAL_AGENT_TOOLS.has(n));
}
// load_skill left this list on 2026-12-24: it is offered here now, with terminal wording,
// reading the user's ~/.lampcode library and the repo's own skills (skill-library.test.ts).
for (const n of ["look_at_page", "browser_interact", "deploy_app", "check_api", "checkpoint", "revert"]) {
  ok(`the agent is not offered ${n}, which assumes the web sandbox`, !LOCAL_AGENT_TOOLS.has(n));
}
ok("a refusal names the offered tools", /read_file/.test(notOfferedLocally("look_at_page")) && /look_at_page/.test(notOfferedLocally("look_at_page")));

const dispatcherCode = stripComments(readFileSync("src/agents/dispatcher.ts", "utf8"));
// The dispatcher is half comments, so "whole" is a ratio, not a size (bite 27).
const dispatcherRaw = readFileSync("src/agents/dispatcher.ts", "utf8");
ok("the dispatcher's comment stripper left it whole",
  dispatcherCode.length > dispatcherRaw.length * 0.25 && dispatcherCode.includes("async dispatch(options: DispatchOptions)"),
  `${dispatcherRaw.length} → ${dispatcherCode.length}`);
// Since P3 (2026-12-22) the offer and the execution check are ONE function,
// locallyAllowed, which is the allow-list plus the self-tools off switch.
ok("the dispatcher filters the OFFER by the allow-list",
  /agentType === "local_agent"\s*\?\s*\[\.\.\.allNativeDefs, \.\.\.LOCAL_ONLY_TOOLS, [^\n]*\]\s*\.filter\(\(d\) => locallyAllowed\(d\.name\)\)/.test(dispatcherCode));
ok("and that test is the allow-list: a name not on it is never allowed",
  !locallyAllowed("look_at_page", {}) && !locallyAllowed("deploy_app", {}) && locallyAllowed("read_file", {}));
// Since P2 (2026-12-22) the one exception is a tool from the user's OWN MCP
// servers, and only when the classifier put it in a registry this dispatch
// built — the same read path or approval gate as on the web.
ok("and refuses EXECUTION of anything else",
  /agentType === "local_agent" && !locallyAllowed\(tc\.name\) && !offeredMcp\s*\?\s*notOfferedLocally\(tc\.name\)/.test(dispatcherCode));
ok("where the only exception is a name in a registry the classifier built",
  /const offeredMcp = readMcpRegistry\.has\(tc\.name\) \|\| writeProxyRegistry\.has\(tc\.name\);/.test(dispatcherCode));
ok("a surface with no preview starts the page gate as unavailable",
  /if \(options\.noPreview === true\) gateResults\.checkPage = "unavailable";/.test(dispatcherCode));
ok("the free in-loop checks do not run on the agent's partial slice of a repository",
  // The property, not the shape: the one condition that admits the free
  // checks excludes the local agent, and the objection (and the disk listing
  // it needs) is reached only through that condition.
  /const freeChecksApply = Object\.keys\(generatedFiles\)\.length > 0 && agentType !== "local_agent";/.test(dispatcherCode) &&
    /const freeFindings = freeChecksApply\s*\?\s*deterministicObjection\(/.test(dispatcherCode) &&
    /freeChecksApply && options\.presentPaths\s*\?/.test(dispatcherCode) &&
    (dispatcherCode.match(/deterministicObjection\(/g) ?? []).length === 1);

// ── 3. the prompt ───────────────────────────────────────────────────────────
ok("the agent type exists and stays on the configured model",
  "local_agent" in MODEL_TIERS && !isSmallAgentType("local_agent"));
// Worded to TRIGGER skill loading on a builder (database, RLS, auth, Stripe),
// so "no reference material" is a decision and not an absence of keywords.
const description =
  "REPOSITORY MAP — names only\nFolder: /x\n  src/a.ts\n\nUSER MESSAGE:\n" +
  "rename foo to bar, then add Supabase auth with row level security policies on the database tables and a Stripe checkout";
const built = await new PromptBuilder().build(
  "local_agent",
  { description, outputFormat: "markdown", toolsEnabled: true, agenticBuild: true },
  { projectId: "local-test", userId: "local-test", mode: "fast", prompt: description },
);
ok("the system prompt is the repository agent's",
  built.systemPrompt.includes("working directly in the user's own repository"));
ok("it is not the app builder's", !built.systemPrompt.includes("You build complete, production-ready web applications"));
ok("it carries no skills or reference material", !built.systemPrompt.includes("BEGIN REFERENCE MATERIAL"));
// The behavioural case above is held up by the skill INDEX skip; the skill
// BODIES skip cannot be observed with any prompt today (this agent infers no
// build type), so it is pinned at the source rather than left unguarded.
const builderCode = stripComments(readFileSync("src/agents/prompt-builder.ts", "utf8"));
ok("the builder skips skill bodies for this agent too",
  /agentType === "query" \|\| agentType === "local_agent"\s*\?\s*Promise\.resolve\(""\)\s*:\s*this\.loadRelevantSkills\(/.test(builderCode));
ok("the task reaches the model once, not twice",
  built.userMessage.split("rename foo to bar").length - 1 === 1, `${built.userMessage.split("rename foo to bar").length - 1}`);
ok("the system prompt stays small", built.systemPrompt.length < 12_000, `${built.systemPrompt.length} chars`);

// Prompt versus reality (bite 4): a tool the prompt names must be one it has.
const promptSrc = readFileSync("src/agents/prompt-builder.ts", "utf8");
const promptStart = promptSrc.indexOf("  local_agent: `");
const promptText = promptStart < 0 ? "" : promptSrc.slice(promptStart, promptSrc.indexOf("`,", promptStart));
ok("the agent's prompt was found in the source", promptText.length > 1_000, `${promptText.length}`);
const named = [...nativeNames].filter((n) => new RegExp(`\\b${n}\\b`).test(promptText));
ok("the prompt names tools at all, so the next case is not vacuous", named.length >= 5, named.join(", "));
ok("every tool the prompt names is one the agent is offered",
  named.every((n) => LOCAL_AGENT_TOOLS.has(n)), named.filter((n) => !LOCAL_AGENT_TOOLS.has(n)).join(", "));

// ── 4. the repository map ───────────────────────────────────────────────────
const walkDir = await mkdtemp(join(tmpdir(), "lampcode-map-"));
mkdirSync(join(walkDir, "src", "lib"), { recursive: true });
mkdirSync(join(walkDir, "node_modules", "dep"), { recursive: true });
mkdirSync(join(walkDir, ".lampcode", "sessions"), { recursive: true });
writeFileSync(join(walkDir, "src", "index.ts"), "x");
writeFileSync(join(walkDir, "src", "lib", "util.ts"), "x");
writeFileSync(join(walkDir, "node_modules", "dep", "index.js"), "x");
writeFileSync(join(walkDir, ".lampcode", "sessions", "s.json"), "{}");
writeFileSync(join(walkDir, "AGENTS.md"), "# rules");
writeFileSync(join(walkDir, "package-lock.json"), "{}");
writeFileSync(join(walkDir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "vitest run", typecheck: "tsc --noEmit" }, dependencies: { react: "1" } }));
const walked = await buildRepoMap(walkDir);
ok("outside git the map walks the folder", walked.source === "walk");
ok("it lists the project's files", walked.text.includes("src/index.ts") && walked.text.includes("src/lib/util.ts"));
ok("it skips node_modules", !walked.text.includes("node_modules/dep"));
ok("it never lists Lampcode's own records", !walked.text.includes(".lampcode/sessions"));
ok("it counts what it kept", walked.fileCount === 5, `${walked.fileCount}`);
ok("it names the project's scripts", walked.text.includes("test: vitest run") && walked.text.includes("typecheck: tsc --noEmit"));
ok("it names the package manager from the lockfile", /Package manager: npm/.test(walked.text));
ok("it points at the project's instruction file", /Project instructions: AGENTS\.md/.test(walked.text));
ok("an uncapped list says so", walked.text.includes("(every file is listed)"));

const capped = await buildRepoMap(walkDir, { maxPaths: 2 });
ok("a capped list names exactly how many it left out, and the tool that sees them",
  capped.listed === 2 && /…and 3 more file\(s\) not listed here\. Use glob or grep/.test(capped.text), capped.text.slice(-200));
const tight = await buildRepoMap(walkDir, { maxChars: 600 });
ok("the character budget holds whatever the file count", tight.text.length <= 600, `${tight.text.length}`);

const badPkgDir = await mkdtemp(join(tmpdir(), "lampcode-map-bad-"));
writeFileSync(join(badPkgDir, "package.json"), "{ not json");
const badPkg = await buildRepoMap(badPkgDir);
ok("an unparsable package.json is reported, not skipped", /not valid JSON/.test(badPkg.text));

const emptyDir = await mkdtemp(join(tmpdir(), "lampcode-map-empty-"));
const empty = await buildRepoMap(emptyDir);
ok("an empty folder is named as a new project", empty.fileCount === 0 && /EMPTY/.test(empty.text) && /new project/.test(empty.text));

let gitAvailable = true;
try {
  execFileSync("git", ["--version"], { stdio: "ignore" });
} catch {
  gitAvailable = false;
}
if (gitAvailable) {
  const gitDir = await mkdtemp(join(tmpdir(), "lampcode-map-git-"));
  execFileSync("git", ["init", "-q"], { cwd: gitDir });
  writeFileSync(join(gitDir, ".gitignore"), "secret-build/\n");
  mkdirSync(join(gitDir, "secret-build"));
  writeFileSync(join(gitDir, "secret-build", "out.js"), "x");
  writeFileSync(join(gitDir, "main.py"), "print(1)");
  mkdirSync(join(gitDir, ".lampcode"));
  writeFileSync(join(gitDir, ".lampcode", "x.json"), "{}");
  const viaGit = await buildRepoMap(gitDir);
  ok("in a git repository the map comes from git", viaGit.source === "git");
  ok("it honours .gitignore", !viaGit.text.includes("secret-build/out.js") && viaGit.text.includes("main.py"));
  ok("and still drops .lampcode, which nobody has gitignored yet", !viaGit.text.includes(".lampcode/x.json"));
  await rm(gitDir, { recursive: true, force: true });
} else {
  console.log("· git is not installed here — the git-mode cases are NOT CHECKED");
}

// ── 5. the turn's record ────────────────────────────────────────────────────
ok("a question answered with nothing changed is a success",
  local.localTurnStatus({ answered: true, changed: 0, cutShort: false }) === "success");
ok("a turn that changed files is completed, never success — Lampcode verified nothing",
  local.localTurnStatus({ answered: true, changed: 1, cutShort: false }) === "completed");
ok("an unanswered turn is completed", local.localTurnStatus({ answered: false, changed: 0, cutShort: false }) === "completed");
ok("a turn cut short is completed", local.localTurnStatus({ answered: true, changed: 0, cutShort: true }) === "completed");
ok("an empty answer says WHY when the budget ended it", /MAX_BUILD_COST_USD/.test(local.emptyAnswerText({ budgetExhausted: true, turnsExhausted: false })));
ok("…or the rounds did", /AGENTIC_MAX_TURNS/.test(local.emptyAnswerText({ budgetExhausted: false, turnsExhausted: true })));
ok("and is never a bare Done", !/^Done\.?$/.test(local.emptyAnswerText({ budgetExhausted: false, turnsExhausted: false })));
ok("anthropic only when configured outright",
  local.localProvider("anthropic") === "anthropic" && local.localProvider("openai") === "modal" && local.localProvider("auto") === "modal");
const task = local.localTaskDescription({
  history: [{ role: "user", content: "add a button" }, { role: "assistant", content: "Added it." }],
  repoMap: "REPOSITORY MAP",
  prompt: "now make it blue",
});
ok("the task carries the history, the map and the message, in that order",
  task.indexOf("add a button") >= 0 && task.indexOf("add a button") < task.indexOf("REPOSITORY MAP")
    && task.indexOf("REPOSITORY MAP") < task.indexOf("now make it blue"));
ok("and says the history may be stale", /read them again/.test(task));
ok("no history, no history block", !local.localTaskDescription({ history: [], repoMap: "M", prompt: "p" }).includes("CONVERSATION"));

// Behavioural: without a folder of the user's, a turn is refused out loud.
const storeDir = await mkdtemp(join(tmpdir(), "lampcode-local-agent-store-"));
const records = await openTempRecords(storeDir);
const calls: Array<{ name: string; args: unknown[] }> = [];
const recorder = new Proxy({}, {
  get: (_t, name) => (...args: unknown[]) => {
    calls.push({ name: String(name), args });
  },
});
const restoreReporter = setBuildReporter(recorder as never);
const restoreDriver = setSandboxDriver({
  name: "e2b-fake",
  requiresApiKey: true,
  usesTemplates: true,
  userOwnsDirectory: false,
  create: async () => {
    throw new Error("must not be called");
  },
  connect: async () => {
    throw new Error("must not be called");
  },
} as never);
try {
  const sessionId = "00000000-0000-4000-8000-000000000001";
  await startTurnRow(records.identity, sessionId, "do something");
  await local.runLocalAgent(sessionId, records.identity.projectId, "do something", records.identity.userId);
  const failed = calls.find((c) => c.name === "buildFailed");
  const reason = String((failed?.args[1] as { reason?: string } | undefined)?.reason ?? "");
  ok("without the user's folder the turn FAILS, it does not fall back", failed !== undefined, calls.map((c) => c.name).join(", "));
  ok("and says which driver to use", /--driver local/.test(reason), reason);
  ok("nothing claimed completion", !calls.some((c) => c.name === "buildComplete"));
  const { db } = await import("../src/db/client.js");
  const { buildSessions } = await import("../src/db/schema.js");
  const { eq } = await import("drizzle-orm");
  const [record = {}] = (await db.select({ status: buildSessions.status, error: buildSessions.error }).from(buildSessions).where(eq(buildSessions.id, sessionId))) as Array<{ status?: string; error?: string | null }>;
  ok("the record reads failed, with the reason", record.status === "failed" && /--driver local/.test(record.error ?? ""), JSON.stringify(record));
} finally {
  restoreDriver();
  restoreReporter();
  await records.close();
}

// ── 6. the terminal ─────────────────────────────────────────────────────────
ok("the terminal's default driver is local", CLI_DEFAULT_DRIVER === "local");
const mainCode = stripComments(readFileSync("src/cli/main.ts", "utf8"));
ok("only an ABSENT --driver defaults; a present one is still validated",
  /args\.driver\.trim\(\) === "" \? CLI_DEFAULT_DRIVER : parseDriverName\(args\.driver, "--driver"\)/.test(mainCode));
ok("the server's own default is unchanged",
  /export const DEFAULT_DRIVER: DriverName = "e2b";/.test(readFileSync("src/preview/driver-selection.ts", "utf8")));
ok("no CLI turn calls the build loop directly any more — it goes through turnRunner",
  // build and session; the window's turns arrive through `lampcode serve`'s
  // route, which takes its runner from the same turnRunner (serve.ts).
  (mainCode.match(/runFastBuild\(/g) ?? []).length === 1 && (mainCode.match(/await turnRunner\(/g) ?? []).length === 2,
  `${(mainCode.match(/runFastBuild\(/g) ?? []).length} direct, ${(mainCode.match(/await turnRunner\(/g) ?? []).length} via turnRunner`);
{
  // A terminal turn has no route in front of it, so the runner inserts the
  // session row the route inserts on the web — then runs the local agent.
  const runnerSrc = stripComments(readFileSync("src/cli/main.ts", "utf8"));
  const body = runnerSrc.slice(runnerSrc.indexOf("export async function turnRunner"), runnerSrc.indexOf("export async function hiddenFromCommands"));
  ok("turnRunner gives the local driver the local agent", /\(await import\("\.\.\/build\/run-local-agent\.js"\)\)\.runLocalAgent/.test(body));
  const insertAt = body.indexOf("await startTurnRow(");
  const runAt = body.indexOf("await run(sessionId");
  ok("and inserts the turn's session row first", insertAt >= 0 && runAt >= 0 && insertAt < runAt, `${insertAt} ${runAt}`);
}
ok("the help text says local is the default", /local \(work in this folder, the default\)/.test(readFileSync("src/cli/args.ts", "utf8")));

const printed: string[] = [];
const term = new TerminalReporter({ write: (l: string) => printed.push(l) });
term.emitToRoom("s", "build:message", { text: "I renamed foo to bar.\n", done: true });
term.buildComplete("s", { sessionId: "s", files: {}, backendFiles: {}, backendFileCount: 0, previewUrl: null, totalFiles: 1, summary: "I renamed foo to bar." });
ok("a summary that repeats the streamed answer is printed once",
  printed.filter((l) => l.includes("I renamed foo to bar.")).length === 1, printed.join(" | "));
ok("…even when the two wrap differently", summaryAlreadySaid("I renamed\nfoo   to bar.\n", "I renamed foo to bar."));
term.emitToRoom("s", "build:message", { text: "Working.\n", done: true });
term.buildComplete("s", { sessionId: "s", files: {}, backendFiles: {}, backendFileCount: 0, previewUrl: null, totalFiles: 0, summary: "I ran out of rounds." });
ok("a summary that says something new is printed", printed.some((l) => l.includes("I ran out of rounds.")));
ok("the memory of what was said resets per turn — the old answer is not 'already said' next turn",
  !summaryAlreadySaid("", "I renamed foo to bar."));

await rm(walkDir, { recursive: true, force: true });
await rm(badPkgDir, { recursive: true, force: true });
await rm(emptyDir, { recursive: true, force: true });
await rm(storeDir, { recursive: true, force: true });
console.log(failures === 0 ? "\nall local-agent cases passed" : `\n${failures} local-agent case(s) failed`);
process.exit(failures === 0 ? 0 : 1);
