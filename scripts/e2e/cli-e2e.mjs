#!/usr/bin/env node
/**
 * The terminal, end to end, for free — `npm run e2e:cli`.
 *
 * OPT-IN, and deliberately not part of `npm test`: it runs the BUILT CLI
 * (`dist/bin.js`, so `npm run build` first) and starts real processes on this
 * machine. Nothing here spends money: the model is `mock-model.mjs`, on
 * loopback.
 *
 * Two turns against a fresh temp project, with a fresh temp HOME so no
 * `~/.lampcode/config.json` of yours is read, and an environment holding
 * nothing but PATH and the mock's settings:
 *
 *   1. `lampcode build "make a counter page"` — no `--driver`, because since
 *      phase 2 (M2) the terminal's default is the local agent in this folder;
 *   2. `lampcode build "QUESTION: …"`, which the mock answers without a write —
 *      the turn that reads the conversation back.
 *
 * The project starts with a README.md and the user's .env, so the run can see
 * that the model was handed a map of what was already there.
 *
 * What is ASSERTED is what phase 1 and phase 2 fixed. What phase 1 did NOT fix is printed
 * under KNOWN GAPS rather than asserted, so this run goes red when a fix
 * regresses and stays honest about what is still wrong. A gap fixed later
 * should move from the second list to the first.
 *
 * Full output of both turns is written beside the temp project and its path
 * printed, because a summary line is not evidence.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILD_REPLY, CHECK_FAILURE_TEXT, FINDING_TEXT, INSTALL_COMMAND, INSTALL_REPLY, MCP_ABSENT_REPLY, MCP_PROMPT, MCP_REPLY, NOTE_PROMPT, TOOL_ABSENT_REPLY, TOOL_AGAIN_PROMPT, TOOL_PROMPT, TOOL_REPLY,
  QUERY_REPLY, RECALL_PROMPT, startMockModel, BIG_PROMPT, BIG_DONE_REPLY, BIG_NOT_RESUMED_REPLY,
  SKILL_PROMPT, SKILL_REPLY, ASK_PROMPT, ASK_QUESTION, askReply,
} from "./mock-model.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
// The engine under test. By default the checkout's `dist/bin.js` on this node;
// with LAMPCODE_E2E_EXEC and LAMPCODE_E2E_BIN, a PACKAGED app's own Electron
// (acting as node) and the engine inside its resources — so the installer
// workflow can run every check below against what it is about to ship.
const BIN = process.env.LAMPCODE_E2E_BIN || join(REPO, "dist", "bin.js");
const EXEC = process.env.LAMPCODE_E2E_EXEC || process.execPath;
const WINDOWS = process.platform === "win32";
const TURN_TIMEOUT_MS = 10 * 60_000;
const FIRST_PROMPT = "make a counter page";
const SECOND_PROMPT = "QUESTION: what did you build last time?";
const THIRD_PROMPT = "INSTALL left-pad and use it";
const USER_ENV = "LLM_PROVIDER_MODE=openai\nMY_OWN_SECRET=keep-me # with a hash\n\nexport OTHER='quoted'\n";

if (!existsSync(BIN)) {
  console.error(`No ${BIN}. Run \`npm run build\` first — this run drives the built CLI, as a user would.`);
  process.exit(2);
}

let failures = 0;
const ok = (name, cond, detail) => {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
};

// Lampcode's records for a folder live OUTSIDE it, in
// <home>/.lampcode/projects/<folder>-<hash>/ (src/preview/project-state.ts).
// Mirrored here because this script runs the BUILT engine and cannot import
// TypeScript; a drift shows as a directory that does not exist — a red.
function stateDirOf(homeDir, projectDir) {
  const full = resolve(projectDir);
  const hash = createHash("sha256").update(WINDOWS ? full.toLowerCase() : full).digest("hex").slice(0, 12);
  const name = basename(full).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 40) || "folder";
  return join(homeDir, ".lampcode", "projects", `${name}-${hash}`);
}
/** Rows from the folder's database — the one the terminal and the window share. */
async function queryRecords(homeDir, projectDir, sql) {
  const dataDir = join(stateDirOf(homeDir, projectDir), "db");
  if (!existsSync(dataDir)) return null;
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite(dataDir);
  try {
    return (await pg.query(sql)).rows;
  } finally {
    await pg.close();
  }
}

const mock = await startMockModel();
const project = mkdtempSync(join(tmpdir(), "lampcode-e2e-project-"));
const home = mkdtempSync(join(tmpdir(), "lampcode-e2e-home-"));
writeFileSync(join(project, ".env"), USER_ENV);
writeFileSync(join(project, "README.md"), "# my app\n");

// Windows cannot start much with PATH alone: SystemRoot, TEMP and COMSPEC are
// what its own programs read, and Node takes the home folder from USERPROFILE,
// not HOME — so a HOME-only environment would point `~/.lampcode` at the
// runner's real profile.
const windowsBase = WINDOWS
  ? Object.fromEntries(
      ["SystemRoot", "windir", "COMSPEC", "PATHEXT", "TEMP", "TMP", "SystemDrive", "ProgramFiles", "ProgramData", "APPDATA", "LOCALAPPDATA"]
        .filter((k) => process.env[k] !== undefined)
        .map((k) => [k, process.env[k]]),
    )
  : {};
const homeVars = (dir) => (WINDOWS ? { HOME: dir, USERPROFILE: dir } : { HOME: dir });
const env = {
  ...windowsBase,
  PATH: process.env.PATH ?? "",
  ...homeVars(home),
  ...(process.env.LAMPCODE_E2E_EXEC ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  LLM_PROVIDER_MODE: "openai",
  LLM_TRANSPORT: "chat",
  LLM_ENDPOINT_URL: mock.url,
  LLM_API_KEY: "mock-key-not-a-secret",
  LLM_MODEL_NAME: "gpt-6-sol",
  MODAL_REASONING_EFFORT: "off",
};

function turn(prompt, { yes = true } = {}) {
  return run(["build", prompt, "--dir", project, ...(yes ? ["--yes"] : [])]);
}

function run(argv, runEnv = env) {
  const started = Date.now();
  const before = mock.requests.length;
  return new Promise((resolveTurn) => {
    const child = spawn(EXEC, [BIN, ...argv], {
      env: runEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill("SIGINT"), TURN_TIMEOUT_MS);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolveTurn({
        code: code ?? (signal ? 128 : 1),
        out,
        seconds: Math.round((Date.now() - started) / 1000),
        requests: mock.requests.slice(before),
      });
    });
  });
}

console.log(`engine ${EXEC === process.execPath ? "node" : EXEC} ${BIN}\nproject ${project}\n`);
const t1 = await turn(FIRST_PROMPT);
writeFileSync(join(home, "turn-1.log"), t1.out);
const t2 = await turn(SECOND_PROMPT);
writeFileSync(join(home, "turn-2.log"), t2.out);
// Phase 2, M3. No --yes and stdin is not a terminal, so an install the model
// asks for must be refused AT ONCE — not after the two-minute approval timeout.
const t3 = await turn(THIRD_PROMPT, { yes: false });
writeFileSync(join(home, "turn-3.log"), t3.out);
const pageBeforeUndo = existsSync(join(project, "app", "page.tsx"));
const u1 = await run(["undo", "--dir", project]);
const u2 = await run(["undo", "--dir", project]);

// Phase 2, M4: a project that declares its own check. Its own folder, so the
// turns above keep a project with no package.json (which M4 must report as
// unverified rather than skip silently).
// A SPACE in the folder name, on purpose: commands are run as `cd <folder> &&
// …`, and an unquoted folder broke every one of them (found on Windows, where
// the backslashes did the same thing).
const checkedProject = mkdtempSync(join(tmpdir(), "lampcode e2e checked-"));
writeFileSync(join(checkedProject, "package.json"), JSON.stringify({ name: "checked", private: true, scripts: { test: "node check.js" } }, null, 2));
writeFileSync(
  join(checkedProject, "check.js"),
  `const fs = require("fs");\nif (!fs.existsSync("fixed.txt")) { console.error(${JSON.stringify(CHECK_FAILURE_TEXT)}); process.exit(1); }\nconsole.log("all good");\n`,
);
const t4 = await run(["build", "CHECKED: add the feature", "--dir", checkedProject, "--yes"]);
writeFileSync(join(home, "turn-4.log"), t4.out);
// Phase 2, M6: the project's own instruction file, and a finding that
// outlives the turn that wrote it.
const INSTRUCTION_MARKER = "INSTRUCTION-MARKER: indent with tabs in this repository.";
writeFileSync(join(checkedProject, "LAMPCODE.md"), `# How to work here\n${INSTRUCTION_MARKER}\n`);
const t5 = await run(["build", NOTE_PROMPT, "--dir", checkedProject, "--yes"]);
writeFileSync(join(home, "turn-5.log"), t5.out);
const findingsPath = join(stateDirOf(home, checkedProject), "memory", "findings.json");
const findingsAfterT5 = existsSync(findingsPath) ? readFileSync(findingsPath, "utf8") : null;
const t6 = await run(["build", RECALL_PROMPT, "--dir", checkedProject, "--yes"]);
writeFileSync(join(home, "turn-6.log"), t6.out);
// P2: an MCP server from the project's own .mcp.json — the real stdio fixture.
// Its own HOME, so the log-file counts above stay about the first six turns.
const mcpHome = mkdtempSync(join(tmpdir(), "lampcode-e2e-mcphome-"));
const mcpProject = mkdtempSync(join(tmpdir(), "lampcode-e2e-mcp-"));
const notesLog = join(mcpHome, "notes.log");
writeFileSync(join(mcpProject, ".mcp.json"), JSON.stringify({ mcpServers: { notes: {
  command: process.execPath,
  args: [join(REPO, "scripts", "fixtures", "mcp", "notes-server.mjs")],
  env: { NOTES_LOG: notesLog },
} } }, null, 2));
const mcpEnv = { ...env, ...homeVars(mcpHome) };
const m1 = await run(["build", MCP_PROMPT, "--dir", mcpProject, "--yes"], mcpEnv);
const mList1 = await run(["mcp", "--dir", mcpProject], mcpEnv);
const mApprove = await run(["mcp", "approve", "notes", "--dir", mcpProject], mcpEnv);
const mList2 = await run(["mcp", "--dir", mcpProject], mcpEnv);
const m2 = await run(["build", MCP_PROMPT, "--dir", mcpProject, "--yes"], mcpEnv);
const notesCalls = existsSync(notesLog) ? readFileSync(notesLog, "utf8") : "";
// P3: a tool written and kept in one turn, found and run again in the next —
// two separate processes, so the second can only know it from the disk.
const toolHome = mkdtempSync(join(tmpdir(), "lampcode-e2e-toolhome-"));
const toolProject = mkdtempSync(join(tmpdir(), "lampcode-e2e-tool-"));
mkdirSync(join(toolProject, "src"), { recursive: true });
writeFileSync(join(toolProject, "src", "a.js"), "a\nb\n");
writeFileSync(join(toolProject, "src", "b.js"), "c\nd\ne\n");
const toolEnv = { ...env, ...homeVars(toolHome) };
const st1 = await run(["build", TOOL_PROMPT, "--dir", toolProject], toolEnv);
const st2 = await run(["build", TOOL_AGAIN_PROMPT, "--dir", toolProject], toolEnv);
const stOff = await run(["build", TOOL_PROMPT, "--dir", toolProject], { ...toolEnv, SELF_TOOLS_ENABLED: "false" });
const toolRecord = join(toolHome, ".lampcode", "tools", "count-lines", "record.json");
// A request bigger than one turn (asserted below).
const bigProject = mkdtempSync(join(tmpdir(), "lampcode-e2e-big-"));
// Its own HOME, so the log-file counts above stay about the first six turns.
const bigEnv = { ...env, ...homeVars(mkdtempSync(join(tmpdir(), "lampcode-e2e-bighome-"))) };
const big1 = await run(["build", BIG_PROMPT, "--dir", bigProject, "--yes"], { ...bigEnv, AGENTIC_MAX_TURNS: "3" });
writeFileSync(join(home, "turn-big-1.log"), big1.out);
const unfinishedPath = join(stateDirOf(bigEnv.HOME, bigProject), "memory", "unfinished.json");
const kept = existsSync(unfinishedPath) ? JSON.parse(readFileSync(unfinishedPath, "utf8")) : null;
const big2 = await run(["build", "continue", "--dir", bigProject, "--yes"], bigEnv);
writeFileSync(join(home, "turn-big-2.log"), big2.out);
const big2First = big2.requests.find((r) => r.tools > 0);
const recordLeftAfterBig2 = existsSync(unfinishedPath);
const big3 = await run(["build", "continue", "--dir", bigProject, "--yes"], bigEnv);

// Skills (2026-12-24): the repository's own .lampcode/skills, indexed in the task
// and loaded on demand through load_skill.
const skillProject = mkdtempSync(join(tmpdir(), "lampcode-e2e-skill-"));
mkdirSync(join(skillProject, ".lampcode", "skills", "house-style"), { recursive: true });
const SKILL_BODY_MARKER = "SKILL-BODY-MARKER: modules are kebab-case here.";
writeFileSync(join(skillProject, ".lampcode", "skills", "house-style", "SKILL.md"),
  `---\nname: house-style\ndescription: How this repository names its modules\n---\n${SKILL_BODY_MARKER}\n`);
const skillEnv = { ...env, ...homeVars(mkdtempSync(join(tmpdir(), "lampcode-e2e-skillhome-"))) };
const sk1 = await run(["build", SKILL_PROMPT, "--dir", skillProject, "--yes"], skillEnv);
const sk1First = sk1.requests.find((r) => r.tools > 0);
// The agent asks (checked below, after the other turns' checks).
const askProject = mkdtempSync(join(tmpdir(), "lampcode-e2e-ask-"));
writeFileSync(join(askProject, ".env"), USER_ENV);
// Its own HOME, so these two runs' log files do not change the count below.
const askEnv = { ...env, ...homeVars(mkdtempSync(join(tmpdir(), "lampcode-e2e-askhome-"))) };
const ask1 = await run(["build", ASK_PROMPT, "--dir", askProject], askEnv);
const askPty = !WINDOWS && (existsSync("/usr/bin/script") || process.platform === "darwin") ? await new Promise((resolveRun) => {
    const started = Date.now();
    const cmd = [EXEC, BIN, "build", ASK_PROMPT, "--dir", askProject].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
    // util-linux `script` makes the terminal on Linux. macOS's BSD `script`
    // cannot be used from here — measured on GitHub's runners 2026-12-26 it
    // has no -c, and given the command another way it fails on
    // "tcgetattr/ioctl: Operation not supported on socket", because it wants
    // its OWN stdin to be a terminal and ours is a pipe. Python's pty.spawn
    // tolerates a pipe, so macOS (and LAMPCODE_E2E_PTY=python, which is how
    // this branch is exercised on Linux) uses that instead.
    const viaPython = process.platform === "darwin" || process.env["LAMPCODE_E2E_PTY"] === "python";
    const child = viaPython
      ? spawn("python3", ["-c", "import os,pty,sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(['/bin/sh','-c',sys.argv[1]])))", cmd],
        { env: askEnv, stdio: ["pipe", "pipe", "pipe"] })
      : spawn("/usr/bin/script", ["-qec", cmd, "/dev/null"], { env: askEnv, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let answered = false;
    let declined = false;
    const onData = (d) => {
      out += d;
      if (!answered && out.includes("Your answer (a number")) { answered = true; child.stdin.write("2\r"); }
      if (answered && !declined && /\[y\/N\]/.test(out)) { declined = true; child.stdin.write("n\r"); }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      child.stdin.destroy();
      resolveRun({ code, out: out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""), seconds: Math.round((Date.now() - started) / 1000) });
    });
  }) : null;
await mock.close();

// ── asserted: what phase 1 fixed ──────────────────────────────────────────
console.log("── turn 1: a build ──");
ok("the build finishes and exits 0", t1.code === 0, `exit ${t1.code}`);
ok("the model reached the mock (so nothing below is vacuous)", t1.requests.length > 0);
ok("the model's answer is printed as text", t1.out.includes(BUILD_REPLY));
ok("its tool call is printed as one line", /^\s*→ Wrote 1 file$/m.test(t1.out));
ok("no streamed JSON fragment is printed", !/^\s*\{"(type|choices|delta)"/m.test(t1.out));
ok("no credits are shown — there is no billing here", !/\(\d+ credits?\)/.test(t1.out));
ok("no MISSING-variables server banner", !/MISSING|REQUIRED_VARS/.test(t1.out + t2.out));
ok("no attempt to reach Redis on localhost", !/6379|ECONNREFUSED/.test(t1.out + t2.out));
ok("the user's .env is byte-identical", readFileSync(join(project, ".env"), "utf8") === USER_ENV);
ok("no .env.local was written into the user's folder", !existsSync(join(project, ".env.local")));
ok("no workspace/ folder at the top of the user's folder", !existsSync(join(project, "workspace")));
ok("the records live OUTSIDE the folder, in ~/.lampcode/projects — the folder gets no .lampcode/",
  existsSync(join(stateDirOf(home, project), "db")) && !existsSync(join(project, ".lampcode")));
// Phase 2, M1: the user's folder is the workspace.
// Read before `lampcode undo` below removes it again.
ok("the built file app/page.tsx is in the user's folder", pageBeforeUndo);
ok("no template shims (components/) were written into it", !existsSync(join(project, "components")));
ok("no template preview was started or waited for", !/starting preview/.test(t1.out));
ok("the user's README.md is untouched", readFileSync(join(project, "README.md"), "utf8") === "# my app\n");
// Phase 2, M2: the local agent, by default.
const isClassifier = (r) => r.body.includes("intent classifier") || r.body.includes("LAMPCode_BUILD_INTENT_DECISION_V1");
ok("with no --driver flag, the turn ran the local agent — no classifier was asked",
  t1.requests.length > 0 && !t1.requests.some(isClassifier),
  `${t1.requests.filter(isClassifier).length} classifier request(s)`);
const firstToolRound = t1.requests.find((r) => r.tools > 0);
ok("the model was handed a map of the repository that names what was already there",
  firstToolRound !== undefined && firstToolRound.body.includes("REPOSITORY MAP") && firstToolRound.body.includes("README.md"));
ok("it was offered ask_user, which the terminal can answer since 2026-12-25",
  firstToolRound !== undefined && firstToolRound.toolNames.includes("ask_user"), firstToolRound?.toolNames.join(", "));
ok("it was offered the folder tools",
  firstToolRound !== undefined && ["read_file", "edit_file", "write_files", "shell", "grep"].every((n) => firstToolRound.toolNames.includes(n)),
  firstToolRound?.toolNames.join(", "));
ok("and not the web sandbox's preview or deploy tools",
  firstToolRound !== undefined && !["look_at_page", "browser_interact", "deploy_app"].some((n) => firstToolRound.toolNames.includes(n)),
  firstToolRound?.toolNames.join(", "));
// P1 (2026-12-22): a server, a checklist and a page reader on this machine.
ok("it was offered background processes, a plan and web_fetch",
  firstToolRound !== undefined && ["start_process", "process_output", "stop_process", "update_plan", "web_fetch"].every((n) => firstToolRound.toolNames.includes(n)),
  firstToolRound?.toolNames.join(", "));
ok("and the shell it was offered is described for this machine, not the web preview",
  firstToolRound !== undefined && /shell: Run a command in the user's own project folder/.test(firstToolRound.toolText) && firstToolRound.toolText.includes("timeout_seconds"),
  (firstToolRound?.toolText ?? "").split("\n").find((l) => l.startsWith("shell:"))?.slice(0, 160));
// Lines that ARE the answer — not a debug log line quoting it (M5's noise).
const answerLines = t1.out.split("\n").filter((l) => l.trim() === BUILD_REPLY || l.trim() === `  ${BUILD_REPLY}`.trim()).length;
ok("the answer is printed once, not again as the closing summary", answerLines === 1, `${answerLines} lines`);
ok("the system prompt is the repository agent's, not the app builder's",
  firstToolRound !== undefined && firstToolRound.body.includes("working directly in the user's own repository")
    && !firstToolRound.body.includes("You build complete, production-ready web applications"));

console.log("── turn 2: a question about turn 1 ──");
ok("the question is answered and exits 0", t2.code === 0, `exit ${t2.code}`);
ok("the answer is printed", t2.out.includes(QUERY_REPLY));
const answering = t2.requests.filter((r) => r.tools > 0);
ok("the turn that answered was sent turn 1's QUESTION",
  answering.some((r) => r.body.includes(FIRST_PROMPT)),
  `${answering.length} tool-carrying request(s)`);
ok("and turn 1's ANSWER", answering.some((r) => r.body.includes(BUILD_REPLY)));
const messageSessions = (await queryRecords(home, project, "SELECT DISTINCT session_id FROM build_messages")) ?? [];
ok("both turns left a conversation record in the folder's database", messageSessions.length >= 2, JSON.stringify(messageSessions));

console.log("── turn 3: an install, with no terminal to ask ──");
ok("the turn finishes and exits 0", t3.code === 0, `exit ${t3.code}`);
ok("the install was asked for (so nothing below is vacuous)", t3.out.includes(`approval needed: $ ${INSTALL_COMMAND}`), t3.out.slice(-2000));
ok("and refused at once, naming --yes", /no terminal to ask/.test(t3.out) && /--yes/.test(t3.out));
ok("in well under the two-minute approval timeout", t3.seconds < 60, `${t3.seconds}s`);
const afterDenial = t3.requests.find((r) => r.toolResults > 0);
ok("the model was told it was denied", afterDenial !== undefined && /Denied/.test(afterDenial.body));
ok("its answer is printed", t3.out.includes(INSTALL_REPLY));
ok("nothing was installed", !existsSync(join(project, "node_modules")));

console.log("── turn 4: the project's own check, run by Lampcode (M4) ──");
ok("the turn finishes and exits 0", t4.code === 0, `exit ${t4.code}\n${t4.out.slice(-2000)}`);
ok("Lampcode ran the project's declared check", t4.out.includes("Checking your project with its own checks: npm test"), t4.out.slice(-3000));
ok("it failed first, and the terminal says so", /✗ npm test failed \(exit 1/.test(t4.out));
const nudged = t4.requests.find((r) => r.body.includes("do not agree"));
// What the check said, for the failure detail: a red here on another OS is
// otherwise one sentence with nothing to act on (bite 32).
const records = (await queryRecords(home, checkedProject, "SELECT status, build_outcome AS \"buildOutcome\" FROM build_sessions")) ?? [];
const t4Checks = records.length === 0 ? "no records" : records.map((r) => JSON.stringify(r.buildOutcome?.projectChecks ?? null)).join("\n");
ok("the model was handed the failure with the check's own output",
  nudged !== undefined && nudged.body.includes(CHECK_FAILURE_TEXT) && nudged.body.includes("npm test"),
  `checks: ${t4Checks.slice(0, 1500)}\nterminal: ${t4.out.slice(-1500)}`);
ok("after the model's fix it passed", /✓ npm test passed/.test(t4.out));
ok("and the closing line says the change is verified", t4.out.includes("Verified: the project's own checks pass."));
ok("the check's fix is on disk", existsSync(join(checkedProject, "fixed.txt")));
ok("the model was asked a bounded number of times", t4.requests.length <= 6, `${t4.requests.length} requests`);
const rec = records.find((r) => JSON.stringify(r).includes("projectChecks"));
const recText = JSON.stringify(rec ?? {});
ok("the record holds the check's verdict, and the turn is a SUCCESS because it was measured",
  rec !== undefined && /"checkTests":"pass"/.test(recText) && /"status":"success"/.test(recText), recText.slice(0, 600));
ok("turn 1, in a folder with no package.json, says it is NOT verified rather than passing quietly",
  t1.out.includes("NOT verified: this project declares no check"), t1.out.slice(-1500));

console.log("── memory: instruction files and findings (M6) ──");
ok("the noting turn finishes and exits 0", t5.code === 0, `exit ${t5.code}\n${t5.out.slice(-1500)}`);
const t5First = t5.requests.find((r) => r.tools > 0);
ok("the project's LAMPCODE.md was in front of the model, without a read_file",
  t5First !== undefined && t5First.body.includes("INSTRUCTIONS — from LAMPCODE.md files") && t5First.body.includes(INSTRUCTION_MARKER));
ok("the finding was kept on disk, in the folder's state directory — not in the folder",
  findingsAfterT5 !== null && findingsAfterT5.includes(FINDING_TEXT), String(findingsAfterT5).slice(0, 400));
ok("the terminal said it was kept", /Kept 1 finding\(s\) for later turns/.test(t5.out), t5.out.slice(-1200));
ok("the next turn exits 0", t6.code === 0, `exit ${t6.code}`);
const t6First = t6.requests.find((r) => r.tools > 0);
ok("the NEXT turn's model request carried the finding, marked as an earlier turn's",
  t6First !== undefined && t6First.body.includes("WHAT YOU FOUND IN EARLIER TURNS") && t6First.body.includes(FINDING_TEXT));
ok("and the instruction file again — it is read on every turn", t6First !== undefined && t6First.body.includes(INSTRUCTION_MARKER));
ok("instructions come before the findings, which come before the message",
  t6First !== undefined &&
    t6First.body.indexOf(INSTRUCTION_MARKER) < t6First.body.indexOf(FINDING_TEXT) &&
    t6First.body.indexOf(FINDING_TEXT) < t6First.body.lastIndexOf(RECALL_PROMPT));

console.log("── undo ──");
ok("turn 1 said how to undo it", /\/undo/.test(t1.out));
ok("`lampcode undo` exits 0", u1.code === 0, u1.out);
ok("and says it undid turn 1, not the question or the refused install",
  u1.out.includes("Undid") && u1.out.includes(FIRST_PROMPT), u1.out);
ok("the file turn 1 wrote is gone", !existsSync(join(project, "app", "page.tsx")));
ok("and the app/ directory it created for it", !existsSync(join(project, "app")));
ok("the user's README.md and .env are untouched by undo",
  readFileSync(join(project, "README.md"), "utf8") === "# my app\n" && readFileSync(join(project, ".env"), "utf8") === USER_ENV);
ok("a second undo says there is nothing left", u2.code === 0 && /Nothing to undo/.test(u2.out), u2.out);
ok("undo asked the model nothing", u1.requests.length === 0 && u2.requests.length === 0);
ok("nothing of Lampcode's is left in the folder — no .lampcode/ to keep out of git", !existsSync(join(project, ".lampcode")));

console.log("── a quiet terminal, and a log file (M5) ──");
const allTurns = [t1, t2, t3, t4, t5, t6];
const termText = allTurns.map((t) => t.out).join("\n");
const debris = ["DATABASE_URL is not set", "[stream]", "[parser]", '"level":', "pino"]
  .filter((needle) => termText.includes(needle));
ok("no server log line reaches the terminal on any turn", debris.length === 0, `found: ${debris.join(", ")}`);
const t1Lines = t1.out.split("\n").length;
ok("a one-file turn prints a screenful, not hundreds of lines", t1Lines <= 40, `${t1Lines} lines`);
ok("the turn closes in a repository's words, not an app builder's",
  /✓ done — 1 file changed/.test(t1.out) && !/backend|preview: none/.test(t1.out), t1.out.slice(-800));
const logs = existsSync(join(home, ".lampcode", "logs")) ? readdirSync(join(home, ".lampcode", "logs")) : [];
const logBodies = logs.map((n) => readFileSync(join(home, ".lampcode", "logs", n), "utf8")).join("\n");
ok("each invocation that logged anything has its own log file", logs.length >= 6, logs.join(", "));
ok("the lines that left the terminal are in the log file, not lost",
  logBodies.includes("[stream]") && logBodies.includes('"level":'), logBodies.slice(0, 400));
// Windows has no permission bits for Node to read back: mode is 0o666 there
// whatever was asked. Said, not skipped quietly.
if (WINDOWS) console.log("· log-file permissions NOT CHECKED: Windows reports no owner-only mode");
else ok("the log files are readable by their owner only",
  logs.every((n) => (statSync(join(home, ".lampcode", "logs", n)).mode & 0o777) === 0o600));
ok("`lampcode undo`, which logs nothing, left no empty log file", logs.length === 6, `${logs.length} files`);

const ledgerAttempts = logBodies.match(/Failed to record (usage deduction|agent task (start|completion))/g) ?? [];
ok("no dispatch tried to write usage into a database the terminal does not have", ledgerAttempts.length === 0,
  `${ledgerAttempts.length} attempt(s)`);

const memoryAttempts = logBodies.match(/DB insert skipped or unavailable|Engineering memory capture failed/g) ?? [];
ok("no turn tried to write an engineering record into a database the terminal does not have (M6)",
  memoryAttempts.length === 0, `${memoryAttempts.length} attempt(s)`);

console.log("── MCP servers on this machine (P2) ──");
ok("an unapproved project server is not started, and the turn says how to approve it",
  m1.code === 0 && m1.out.includes(MCP_ABSENT_REPLY) && /lampcode mcp approve notes/.test(m1.out),
  m1.out.slice(-600));
// Started exactly twice: by `lampcode mcp` after approval and by the second
// turn. Neither the first turn nor the first listing may have started it.
ok("before approval nothing started the server", (notesCalls.match(/^start /gm) ?? []).length === 2, notesCalls);
ok("`lampcode mcp` lists it as waiting for approval", /\? notes \(project\) — unapproved/.test(mList1.out), mList1.out);
ok("`lampcode mcp approve notes` records it", mApprove.code === 0 && /approved notes/.test(mApprove.out), mApprove.out);
ok("after approval `lampcode mcp` connects it and counts its tools", mList2.code === 0 && /✓ notes \(project\) — 3 tools/.test(mList2.out), mList2.out);
ok("the model is offered the server's tool and its answer reaches the reply",
  m2.code === 0 && m2.out.includes(MCP_REPLY) && /note 5: buy milk/.test(m2.out), m2.out.slice(-600));
ok("the server really received the call", /get_note 5/.test(notesCalls), notesCalls);
ok("the server process was stopped when the turn ended", (() => {
  const pids = [...notesCalls.matchAll(/start pid=(\d+)/g)].map((m) => Number(m[1]));
  return pids.length > 0 && pids.every((p) => { try { process.kill(p, 0); return false; } catch { return true; } });
})(), notesCalls);

console.log("── self-authored tools on this machine (P3) ──");
ok("a tool the model wrote is tested, saved and run in one turn",
  st1.code === 0 && st1.out.includes(TOOL_REPLY) && /self-test ok/.test(st1.out) && /Saved count-lines at revision 1/.test(st1.out) && /lines=5/.test(st1.out),
  st1.out.slice(-900));
ok("it is kept in ~/.lampcode/tools, outside the project", existsSync(toolRecord) && !existsSync(join(toolProject, "count-lines")));
ok("the next turn — a new process — finds it with search_tools and runs it",
  st2.code === 0 && /count-lines \(r1\)/.test(st2.out) && /lines=5/.test(st2.out), st2.out.slice(-900));
ok("the run says the network was not limited here, never that it was denied",
  /Lampcode cannot enforce that here/.test(st2.out) && !/Outbound network was denied/.test(st1.out + st2.out), st2.out.slice(-900));
ok("SELF_TOOLS_ENABLED=false takes the tools away", stOff.code === 0 && stOff.out.includes(TOOL_ABSENT_REPLY), stOff.out.slice(-400));

// ── a request bigger than one turn ─────────────────────────────────────────
// The first turn is capped at 3 rounds and never finishes; "continue" is a new
// process, and must be handed the request and the checklist it left.
console.log("── work bigger than one turn ──");
ok("a turn stopped by its round limit says how to resume, and why it stopped",
  /round limit \(3/.test(big1.out) && /Say "continue"/.test(big1.out), big1.out.slice(-700));
ok("the request and the checklist are kept on disk for the next turn",
  kept?.work?.request === BIG_PROMPT && kept?.work?.reason === "rounds" && kept?.work?.plan?.length === 3 &&
    kept.work.changed.some((f) => f.startsWith("editor/")), JSON.stringify(kept));
ok("\"continue\" — a new process — is handed the original request and the plan, marks and all",
  !!big2First && big2First.body.includes("UNFINISHED WORK") && big2First.body.includes(BIG_PROMPT) && big2First.body.includes("[>] grid model"),
  big2First?.body.slice(0, 600));
ok("and finishes from there", big2.code === 0 && big2.out.includes(BIG_DONE_REPLY) && !big2.out.includes(BIG_NOT_RESUMED_REPLY), big2.out.slice(-600));
ok("a plan finished in full clears the record", !recordLeftAfterBig2);
ok("so a later \"continue\" is not handed finished work again", big3.out.includes(BIG_NOT_RESUMED_REPLY), big3.out.slice(-400));

console.log("── skills: the repository's own .lampcode/skills ──");
ok("the task lists the repo's skill by name and description, not its body",
  !!sk1First && /## Skills you can load[\s\S]*- project:house-style — "How this repository names its modules"/.test(sk1First.body) &&
  !sk1First.body.slice(0, sk1First.body.indexOf("USER MESSAGE")).includes(SKILL_BODY_MARKER),
  sk1First?.body.slice(0, 800));
ok("load_skill is offered to the local agent", !!sk1First && sk1First.toolNames.includes("load_skill"));
ok("the model loaded the skill on demand and got its body", sk1.code === 0 && sk1.out.includes(SKILL_REPLY) && sk1.out.includes(SKILL_BODY_MARKER), sk1.out.slice(-600));
ok("the body arrived framed as untrusted project content", sk1.out.includes("UNTRUSTED PROJECT CONTENT"));

// ── the agent asks: with no terminal, and in a real one ───────────────────
// ask_user was offered to the local agent on 2026-12-25, when the terminal
// learned to answer it. With no terminal the answer must be "nothing" AT ONCE
// (ask_user waits ten minutes otherwise), and the agent must decide for
// itself; on a real terminal the typed number is handed over as the option's
// LABEL, in the same queue as the command approval that follows it.
console.log("── the agent asks a question (no terminal, then a real one) ──");
ok("with no terminal the turn finishes and exits 0", ask1.code === 0, `exit ${ask1.code}\n${ask1.out.slice(-1500)}`);
ok("the question is printed", ask1.out.includes(`? ${ASK_QUESTION}`), ask1.out.slice(-1500));
ok("…and answered with nothing at once, saying the agent will decide", /no terminal to ask, so the agent will decide/.test(ask1.out));
ok("the command after it is refused at once too", /no terminal to ask, so the agent did not run/.test(ask1.out));
ok("the model heard no answer and a refusal", ask1.out.includes(askReply("none", "declined")), ask1.out.slice(-800));
ok("in seconds, not the ten-minute question timeout", ask1.seconds < 60, `${ask1.seconds}s`);

if (askPty !== null) {
  ok("in a terminal the options are listed, recommended marked", /1\. Blue \(recommended\) — calm/.test(askPty.out) && /2\. Green — brighter/.test(askPty.out), askPty.out.slice(-1500));
  ok("typing 2 answers with the option's label", askPty.out.includes("✓ answered: Green"));
  ok("the command approval was asked AFTER the answer, not over it",
    askPty.out.indexOf("✓ answered: Green") > -1 && askPty.out.indexOf("[y/N]") > askPty.out.indexOf("✓ answered: Green"));
  ok("the model was handed Green and the refusal", askPty.out.includes(askReply("Green", "declined")), askPty.out.slice(-800));
  ok("and the turn exits 0", askPty.code === 0, `exit ${askPty.code}`);
} else {
  console.log("· the real-terminal answer is NOT CHECKED here (no `script` on this machine)");
}

// ── reported, not asserted: what phase 2 has not fixed yet ────────────────
const dbAttempts = logBodies.match(/DATABASE_URL is not set/g)?.length ?? 0;
const userFiles = readdirSync(project).filter((n) => n !== ".lampcode" && n !== ".env");
console.log("\n── KNOWN GAPS (phase 2, after M6) — reported, not asserted ──");
console.log(`· turn 1 took ${t1.seconds}s; turn 2 took ${t2.seconds}s; turn 3 took ${t3.seconds}s`);
console.log(`· ${dbAttempts} "DATABASE_URL is not set" record(s) in the log files`);
console.log(`· turn 1 printed ${t1Lines} lines`);
console.log(`· things in the user's folder after the turns and the undo: ${userFiles.length ? userFiles.join(", ") : "none"}`);
console.log(`\nfull output: ${join(home, "turn-1.log")} and ${join(home, "turn-2.log")}`);

console.log(failures === 0 ? "\nAll terminal end-to-end checks passed" : `\n${failures} terminal end-to-end check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
