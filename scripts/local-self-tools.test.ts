/**
 * Self-authored tools on the user's own machine (P3, 2026-12-22).
 *
 * Driven through the REAL handlers (`author_tool`, `run_tool`,
 * `search_tools`) with the local backend installed, against real temp folders
 * and real node/python processes — the same path the terminal takes. What is
 * pinned, and why each matters:
 *   - nothing is saved without a passing self-test, and a refused screen saves
 *     nothing (the web's rules, unchanged on this surface);
 *   - the hash is checked before every run, from the files on disk;
 *   - a tool gets ONLY the secrets it named — never Lampcode's model key, never
 *     the user's other variables — and a secret named after Lampcode's own
 *     settings is refused before anything runs;
 *   - nothing says the network was limited, because on a machine it is not;
 *   - a run is bounded by its timeout and leaves no folder behind;
 *   - a damaged record is reported and never overwritten;
 *   - the web keeps its database-and-sandbox backend (nothing on the server
 *     installs this one).
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const local = await import("../src/cli/local-self-tools.js");
const seam = await import("../src/agents/self-tool-backend.js");
const handlers = await import("../src/agents/tools/self-tools.js");
const { setBuildReporter } = await import("../src/websocket/build-reporter.js");
const { resolveApproval } = await import("../src/agents/pending-approvals.js");
const { formatToolRun } = await import("../src/verify/tool-run-plan.js");
const { formatToolCard } = await import("../src/verify/tool-policy.js");
const { parseToolManifest } = await import("../src/agents/tool-manifest.js");
const lat = await import("../src/agents/local-agent-tools.js");
const { screenToolCode, screenRefuses } = await import("../src/verify/tool-policy.js");

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    pass += 1;
    console.log(`✔ ${name}`);
  } else {
    fail += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

/** Lines of a source file that are not comments, so a doc comment cannot satisfy a check (bite 27). */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join("\n");
}

const root = await mkdtemp(join(tmpdir(), "lampcode-selftools-"));
const home = join(root, "home");
const project = join(root, "project");
const tempRoot = join(root, "runs");
mkdirSync(home, { recursive: true });
mkdirSync(join(project, "src"), { recursive: true });
mkdirSync(tempRoot, { recursive: true });
writeFileSync(join(project, "src", "a.js"), "one\ntwo\nthree\n");
writeFileSync(join(project, "src", "b.js"), "x\ny\n");
const SVC = "svc-7a6b5c4d3e2f";
writeFileSync(join(project, ".env"), `SVC_TOKEN=${SVC}\nLLM_API_KEY=from-the-project-env\n`);

const MODEL_KEY = "model-key-1122334455";
const backendEnv: NodeJS.ProcessEnv = {
  PATH: process.env["PATH"],
  HOME: home,
  LLM_API_KEY: MODEL_KEY,
  USERS_OTHER_VAR: "users-other-value",
};
const hidden = ["LLM_API_KEY", "LLM_ENDPOINT_URL", "E2B_API_KEY"];
const backend = local.createLocalSelfToolBackend({ projectDir: project, home, hiddenNames: hidden, env: backendEnv, tempRoot });
const restoreBackend = seam.setSelfToolBackend(backend);

let answer = false;
const asked: Array<Record<string, unknown>> = [];
const restoreReporter = setBuildReporter({
  emitToRoom(_room: string, event: string, data: Record<string, unknown>) {
    if (event === "build:write_action_approval_required") {
      asked.push(data);
      queueMicrotask(() => resolveApproval(String(data["toolCallId"]), String(data["sessionId"]), answer));
    }
  },
} as unknown as Parameters<typeof setBuildReporter>[0]);

let callN = 0;
const ctx = (userId = "user-1") => {
  callN += 1;
  return {
    userId,
    projectId: "p-1",
    sessionId: "s-1",
    toolCallId: `tc-${callN}`,
    writeDenied: { value: false },
    selfTools: { authored: 0, testFailed: 0, ran: 0, unverifiedRuns: 0, refused: 0 },
  } as unknown as Parameters<typeof handlers.authorToolHandler>[1];
};

const manifest = (slug: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  slug,
  name: slug,
  description: `the ${slug} tool`,
  runtime: "node",
  inputs: {},
  outputs: { summary: "string" },
  capabilities: { network: [], secrets: [], writes: "scratch" },
  ...extra,
});

const COUNT_RUN = `
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export function count(dir: string): { files: number; lines: number } {
  let files = 0; let lines = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".js")) continue;
    files += 1;
    lines += readFileSync(join(dir, name), "utf8").split("\\n").filter((l) => l !== "").length;
  }
  return { files, lines };
}
if (process.argv[1]?.endsWith("run.ts")) {
  const input = JSON.parse(readFileSync("scratch/input.json", "utf8")) as { dir: string };
  const r = count(input.dir);
  writeFileSync("scratch/output.json", JSON.stringify(r));
  console.log(\`files=\${r.files} lines=\${r.lines}\`);
}
`;
const COUNT_TEST = `
import { mkdirSync, writeFileSync } from "node:fs";
import { count } from "./run.ts";
mkdirSync("scratch/fx", { recursive: true });
writeFileSync("scratch/fx/a.js", "1\\n2\\n");
const r = count("scratch/fx");
if (r.files !== 1 || r.lines !== 2) { console.error("wrong", r); process.exit(1); }
console.log("self-test ok");
`;

try {
  // ── authoring ─────────────────────────────────────────────────────────────
  const c1 = ctx();
  const saved = await handlers.authorToolHandler({
    manifest: manifest("count-lines", { description: "count lines in the js files of a folder", inputs: { dir: "path" } }),
    code: COUNT_RUN,
    test: COUNT_TEST,
  }, c1);
  ok("a tool whose self-test passes is saved at revision 1", /Saved count-lines at revision 1/.test(saved), saved);
  ok("the self-test really ran on this machine (its own output is in the result)", /self-test ok/.test(saved), saved);
  ok("the self-test result says it ran on the user's machine with no credentials", /Ran on the user's machine with no credentials/.test(saved), saved);
  ok("nothing in the result claims the network was denied or limited",
    !/Outbound network was (denied|limited)/.test(saved), saved);
  ok("the screen report does not claim a sandbox or a host allowlist holds on this machine",
    /What actually holds on this computer is the environment/.test(saved) && !/the sandbox, the empty environment, the host allowlist/.test(saved), saved);
  ok("the card the user will see says the limits are not enforced on this computer",
    /cannot enforce internet or file limits here/.test(saved), saved);
  const dir = join(home, ".lampcode", "tools", "count-lines");
  ok("the catalogue is ~/.lampcode/tools/<slug>/ with the three files and a record",
    ["manifest.json", "run.ts", "test.ts", "record.json"].every((f) => existsSync(join(dir, f))), readdirSync(dir).join(","));
  const record = JSON.parse(readFileSync(join(dir, "record.json"), "utf8")) as Record<string, unknown>;
  ok("the record names its owner, revision and content hash", record["userId"] === "user-1" && record["revision"] === 1 && typeof record["contentHash"] === "string");
  ok("saved files are readable by their owner only (mode 600)", (statSync(join(dir, "run.ts")).mode & 0o077) === 0, (statSync(join(dir, "run.ts")).mode & 0o777).toString(8));
  ok("the counter recorded the authoring", (c1 as unknown as { selfTools: { authored: number } }).selfTools.authored === 1);

  const same = await handlers.authorToolHandler({
    manifest: manifest("count-lines", { description: "count lines in the js files of a folder", inputs: { dir: "path" } }),
    code: COUNT_RUN,
    test: COUNT_TEST,
  }, ctx());
  ok("writing the same content again saves nothing and says so", /already exists at revision 1 with exactly this content/.test(same), same);

  const failing = await handlers.authorToolHandler({
    manifest: manifest("bad-test"),
    code: 'console.log("hi");',
    test: 'console.error("nope"); process.exit(3);',
  }, ctx());
  ok("a failing self-test saves nothing", /was NOT saved: its self-test did not pass/.test(failing) && !existsSync(join(home, ".lampcode", "tools", "bad-test")), failing);
  ok("and the test's own output and exit code are shown", /exit 3/.test(failing) && /nope/.test(failing), failing);

  const screened = await handlers.authorToolHandler({
    manifest: manifest("spawner"),
    code: 'import { execSync } from "node:child_process"; console.log(execSync("id").toString());',
    test: "process.exit(0);",
  }, ctx());
  ok("code that starts another process is refused before anything runs", /was NOT written/.test(screened) && !existsSync(join(home, ".lampcode", "tools", "spawner")), screened);

  const keyTool = await handlers.authorToolHandler({
    manifest: manifest("model-key", { capabilities: { network: [], secrets: ["LLM_API_KEY"], writes: "none" } }),
    code: 'console.log(process.env.LLM_API_KEY ? "has" : "no");',
    test: "process.exit(0);",
  }, ctx());
  ok("a tool declaring one of Lampcode's own settings as a secret is refused before its test runs",
    /NOT written/.test(keyTool) && /Lampcode's own settings/.test(keyTool) && !existsSync(join(home, ".lampcode", "tools", "model-key")), keyTool);

  // ── running ───────────────────────────────────────────────────────────────
  const ran = await handlers.runToolHandler({ slug: "count-lines", args: { dir: "src" } }, ctx());
  ok("run_tool runs a saved tool on a path inside the project", /exit 0/.test(ran) && /files=2 lines=5/.test(ran), ran);
  ok("scratch/output.json comes back with the result (the run folder is removed afterwards)",
    /scratch\/output\.json:\s*\{"files":2,"lines":5\}/.test(ran), ran);
  ok("a tool with no hosts and no keys does not ask the user", asked.length === 0, JSON.stringify(asked));
  ok("the run result says the network was not enforced here, in plain words",
    /declares no internet use; Lampcode cannot enforce that here/.test(ran) && !/Outbound network was denied/.test(ran), ran);
  ok("no run folder is left behind", readdirSync(tempRoot).length === 0, readdirSync(tempRoot).join(","));

  const outside = await handlers.runToolHandler({ slug: "count-lines", args: { dir: "../" } }, ctx());
  ok("a path input outside the project is refused and nothing runs", /did NOT run/.test(outside) && /outside the project folder/.test(outside) && !/exit 0/.test(outside), outside);
  const abs = await handlers.runToolHandler({ slug: "count-lines", args: { dir: "/etc" } }, ctx());
  ok("an absolute path outside the project is refused too", /outside the project folder/.test(abs), abs);

  // ── secrets and the environment ───────────────────────────────────────────
  const ENV_RUN = `
const k = "LLM_" + "API_KEY";
const o = "USERS_" + "OTHER_VAR";
console.log("svc=" + (process.env.SVC_TOKEN ?? "absent"));
console.log("model=" + (process.env[k] ?? "absent"));
console.log("other=" + (process.env[o] ?? "absent"));
`;
  const envSaved = await handlers.authorToolHandler({
    manifest: manifest("env-probe", { capabilities: { network: [], secrets: ["SVC_TOKEN"], writes: "none" } }),
    code: ENV_RUN,
    test: 'if (process.env.SVC_TOKEN) { console.error("a test must get no credentials"); process.exit(1); } console.log("ok");',
  }, ctx());
  ok("a self-test is given no credentials, even ones the tool declares", /Saved env-probe/.test(envSaved), envSaved);

  answer = false;
  asked.length = 0;
  const denied = await handlers.runToolHandler({ slug: "env-probe" }, ctx());
  ok("a tool carrying a credential asks the user before it runs", asked.length === 1, JSON.stringify(asked));
  ok("the question names this computer, not a sandbox", asked[0]?.["serverSlug"] === "this computer", String(asked[0]?.["serverSlug"]));
  ok("and its note says Lampcode cannot limit the tool's internet here", /cannot limit its internet here/.test(String(asked[0]?.["tierNote"])), String(asked[0]?.["tierNote"]));
  ok("the card in the question says the limits are not enforced", /cannot enforce internet or file limits here/.test(String((asked[0]?.["toolInput"] as Record<string, unknown> | undefined)?.["card"])));
  ok("a declined run does not run", /^Denied/.test(denied) && !/svc=/.test(denied), denied);

  answer = true;
  const allowed = await handlers.runToolHandler({ slug: "env-probe" }, ctx());
  ok("an approved run gets the secret it declared, from the project's .env — and its value is scrubbed from what comes back",
    /svc=\[redacted/.test(allowed) && !allowed.includes(SVC), allowed);
  ok("it does NOT get Lampcode's model key, though this process has it and so does the project's .env",
    /model=absent/.test(allowed) && !allowed.includes(MODEL_KEY) && !allowed.includes("from-the-project-env"), allowed);
  ok("and it does NOT get the user's other variables", /other=absent/.test(allowed), allowed);

  // The backend's own filter, under the refusal above: a name that reached it
  // anyway (a caller that skipped refuseSecretName) still gets nothing.
  const direct = await backend.resolveSecrets("p-1", ["LLM_API_KEY", "SVC_TOKEN"]);
  ok("resolving secrets never returns one of Lampcode's own settings, even when asked directly",
    !("LLM_API_KEY" in direct) && direct["SVC_TOKEN"] === SVC, JSON.stringify(Object.keys(direct)));

  const env = local.toolEnvironment({ PATH: "/bin", LLM_API_KEY: "k", FOO: "f" }, { SVC: "v" }, { electron: true });
  ok("the tool environment is the base names plus the declared ones only", env["PATH"] === "/bin" && env["SVC"] === "v" && !("LLM_API_KEY" in env) && !("FOO" in env), JSON.stringify(env));
  ok("inside the desktop window, Electron's binary is told to act as node", env["ELECTRON_RUN_AS_NODE"] === "1");
  ok("outside it, it is not", !("ELECTRON_RUN_AS_NODE" in local.toolEnvironment({}, {}, { electron: false })));
  const launch = local.toolLaunch("node", "run.ts", { execPath: "/x/node", platform: "linux" });
  ok("a node tool runs on Node itself, with no tsx and no shell", launch.file === "/x/node" && launch.args.at(-1) === "run.ts" && !launch.args.join(" ").includes("tsx"));
  ok("python is python3 on POSIX and python on Windows",
    local.toolLaunch("python", "run.py", { execPath: "", platform: "linux" }).file === "python3" &&
    local.toolLaunch("python", "run.py", { execPath: "", platform: "win32" }).file === "python");

  // ── bounded ───────────────────────────────────────────────────────────────
  await handlers.authorToolHandler({ manifest: manifest("spin"), code: "while (true) {}", test: "process.exit(0);" }, ctx());
  const t0 = Date.now();
  // Raced against a sentinel: a runner that lost its deadline would otherwise
  // HANG this suite, which is worse than a red (bite 27).
  const spun = await Promise.race([
    handlers.runToolHandler({ slug: "spin", timeoutMs: 1500 }, ctx()),
    new Promise<string>((r) => setTimeout(() => r("SENTINEL: the run did not end within 8 s"), 8000)),
  ]);
  const took = Date.now() - t0;
  ok("a tool that never ends is stopped at its timeout and reported as TIMED OUT", /TIMED OUT after 1500 ms/.test(spun) && took < 6000, `${took} ms: ${spun}`);
  ok("and no run folder is left behind after a timeout", readdirSync(tempRoot).length === 0);

  // ── the hash, and damage ──────────────────────────────────────────────────
  writeFileSync(join(dir, "run.ts"), `${COUNT_RUN}\nconsole.log("tampered");\n`);
  const tampered = await handlers.runToolHandler({ slug: "count-lines", args: { dir: "src" } }, ctx());
  ok("a tool whose saved files were changed after approval does not run", /no longer match the hash/.test(tampered) && !/tampered/.test(tampered.split("\n").slice(1).join("\n")), tampered);

  writeFileSync(join(dir, "record.json"), "{ not json");
  const damaged = await handlers.runToolHandler({ slug: "count-lines", args: { dir: "src" } }, ctx());
  ok("a damaged record is reported as damaged, never as absent", /damaged/.test(damaged) && !/There is no enabled tool/.test(damaged), damaged);
  const over = await handlers.authorToolHandler({
    manifest: manifest("count-lines", { description: "count lines in the js files of a folder", inputs: { dir: "path" } }),
    code: COUNT_RUN,
    test: COUNT_TEST,
  }, ctx());
  ok("and authoring the same slug refuses to overwrite it", /NOT written/.test(over) && readFileSync(join(dir, "record.json"), "utf8") === "{ not json", over);
  const tm = parseToolManifest(manifest("count-lines", { description: "count lines in the js files of a folder", inputs: { dir: "path" } }));
  let saveThrew = false;
  if (tm.ok) {
    try {
      await backend.save("user-1", tm.manifest, { "manifest.json": "{}" }, "h", null);
    } catch {
      saveThrew = true;
    }
  }
  ok("the store itself refuses to save over a record it cannot read, whoever calls it",
    saveThrew && readFileSync(join(dir, "record.json"), "utf8") === "{ not json");
  const searchDamaged = await handlers.searchToolsHandler({ query: "count lines" }, ctx());
  ok("search still answers with a damaged tool in the catalogue", typeof searchDamaged === "string" && !/could not be read/.test(searchDamaged), searchDamaged);

  // ── search, and other users ───────────────────────────────────────────────
  const found = await handlers.searchToolsHandler({ query: "probe env" }, ctx());
  ok("search_tools finds a saved tool by its words", /env-probe \(r1\)/.test(found), found);
  const otherSearch = await handlers.searchToolsHandler({ query: "probe env" }, ctx("user-2"));
  ok("another Lampcode user on the same machine does not see it", !/env-probe/.test(otherSearch), otherSearch);
  const otherRun = await handlers.runToolHandler({ slug: "env-probe" }, ctx("user-2"));
  ok("and cannot run it", /There is no enabled tool called "env-probe"/.test(otherRun), otherRun);
  const otherSave = await handlers.authorToolHandler({
    manifest: manifest("env-probe", { description: "a different probe written by user two", capabilities: { network: [], secrets: [], writes: "none" } }),
    code: 'console.log("mine");',
    test: "process.exit(0);",
  }, ctx("user-2"));
  ok("and cannot overwrite it", /could NOT be saved/.test(otherSave) && /another Lampcode user/.test(otherSave), otherSave);
  ok("a slug that is a path is never read", (await backend.load("user-1", "../home")) === null);

  // ── network-declaring tool ────────────────────────────────────────────────
  const netSaved = await handlers.authorToolHandler({
    manifest: manifest("ping-api", { capabilities: { network: ["api.example.com"], secrets: [], writes: "none" } }),
    code: 'async function call() { return fetch("https://api.example.com/x"); }\nconsole.log("ready", typeof call);',
    test: "process.exit(0);",
  }, ctx());
  ok("a network tool's save says running it will ask the user", /Running it will ask the user, because it sends requests to api.example.com/.test(netSaved), netSaved);
  answer = true;
  asked.length = 0;
  const netRan = await handlers.runToolHandler({ slug: "ping-api" }, ctx());
  ok("its run asks first", asked.length === 1);
  ok("and the result names the host as what the code was checked against, not a limit in force",
    /checked to reach api.example.com; Lampcode cannot limit its internet here/.test(netRan) && !/limited to/.test(netRan), netRan);

  // ── python, and a missing interpreter ─────────────────────────────────────
  const hasPython = spawnSync("python3", ["--version"]).status === 0;
  if (hasPython) {
    const py = await handlers.authorToolHandler({
      manifest: manifest("py-sum", { runtime: "python", inputs: { n: "number" } }),
      code: 'import json\nn = json.load(open("scratch/input.json")).get("n", 0)\nprint("sum=%d" % sum(range(int(n) + 1)))\n',
      test: 'print("ok")\n',
    }, ctx());
    const pyRun = await handlers.runToolHandler({ slug: "py-sum", args: { n: 4 } }, ctx());
    ok("a python tool is saved and runs with python3", /Saved py-sum/.test(py) && /sum=10/.test(pyRun), `${py}\n${pyRun}`);
  } else {
    console.log("· python tool NOT CHECKED — python3 is not installed here");
  }
  const noPy = local.createLocalSelfToolBackend({ projectDir: project, home, hiddenNames: hidden, env: backendEnv, tempRoot, python: "/nonexistent/python9" });
  const restoreNoPy = seam.setSelfToolBackend(noPy);
  const missing = await handlers.authorToolHandler({
    manifest: manifest("py-missing", { runtime: "python" }),
    code: 'print("x")\n',
    test: 'print("ok")\n',
  }, ctx());
  restoreNoPy();
  ok("a missing interpreter is named, and nothing is saved", /\/nonexistent\/python9 was not found on this machine/.test(missing) && !existsSync(join(home, ".lampcode", "tools", "py-missing")), missing);

  // ── words ─────────────────────────────────────────────────────────────────
  const m = parseToolManifest(manifest("w"));
  if (m.ok) {
    const base = { ran: true, exitCode: 0, stdout: "", stderr: "", networkEnforced: false, restoreFailed: false, timedOut: false };
    const onMachine = formatToolRun(m.manifest, "run", { ...base, onMachine: true }, "out");
    ok("a machine run is never worded as a failed limit (the sandbox's WARNING)", !/WARNING/.test(onMachine) && /Ran on the user's machine/.test(onMachine), onMachine);
    const sandbox = formatToolRun(m.manifest, "run", base, "out");
    ok("a sandbox run whose limit did not apply still gets the WARNING", /WARNING/.test(sandbox), sandbox);
    ok("the web's card has no machine line", !/this computer/.test(formatToolCard(m.manifest, true)));
  }

  // ── the screen: a method named compile is not code execution ──────────────
  const pyM = parseToolManifest(manifest("py-screen", { runtime: "python" }));
  if (pyM.ok) {
    const scan = (code: string) => screenRefuses(screenToolCode({ "run.py": code, "test.py": "print(1)\n" }, pyM.manifest));
    ok("Python's re.compile( is not refused as running code (a real-model run hit this)", !scan('import re\nP = re.compile(r"TODO")\n'));
    ok("ast.literal_eval( is not refused either", !scan("import ast\nv = ast.literal_eval('1')\n"));
    ok("the builtin compile( and eval( still are", scan('c = compile("1", "f", "eval")\n') && scan('eval("1")\n'));
  }

  // ── wiring ────────────────────────────────────────────────────────────────
  // Both from a real-model run (2026-12-22): the model wrote a description
  // where the type word goes, and a tool that resolved its path against its
  // working directory — which here is a temporary folder, not the project.
  const authorDesc = lat.LOCAL_TOOL_DESCRIPTIONS["author_tool"] ?? "";
  ok("the local author_tool description spells the manifest's input types",
    /map a field name to ONE type word/.test(authorDesc) && /"path"/.test(authorDesc));
  ok("and says the tool runs in its own folder and gets a path input as an absolute path",
    /OWN temporary folder, not the project/.test(authorDesc) && /ABSOLUTE path/.test(authorDesc));
  ok("self tools are on by default on the terminal", lat.localSelfToolsEnabled(undefined) && lat.localSelfToolsEnabled(""));
  ok("SELF_TOOLS_ENABLED=false (or 0/off/no) turns them off",
    ["false", "0", "off", "no", " FALSE "].every((v) => !lat.localSelfToolsEnabled(v)));
  ok("switched off, a call to one is not allowed — offering and running share one test",
    !lat.locallyAllowed("run_tool", { SELF_TOOLS_ENABLED: "false" }) && lat.locallyAllowed("run_tool", {}) && lat.locallyAllowed("shell", { SELF_TOOLS_ENABLED: "false" }));
  const disp = code("src/agents/dispatcher.ts");
  ok("the dispatcher offers SELF_AUTHORED_TOOLS to the local agent through locallyAllowed",
    /\.\.\.\(options\.queryMode \? \[\] : SELF_AUTHORED_TOOLS\.filter\([^\n]*\]\s*\n\s*\.filter\(\(d\) => locallyAllowed\(d\.name\)\)/.test(disp));
  ok("and refuses a local call with the same test", /agentType === "local_agent" && !locallyAllowed\(tc\.name\) && !offeredMcp/.test(disp));
  const st = code("src/agents/tools/self-tools.ts");
  ok("the handlers go through the seam, with the database backend as the default", /selfToolBackend\(\) \?\? databaseBackend/.test(st));
  ok("the handlers no longer read the catalogue or secrets around the backend",
    (st.match(/loadSelfTool\(/g) ?? []).length === 2 && !/await resolveSecrets\(/.test(st));
  const installers: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts") && /setSelfToolBackend\(/.test(code(p)) && !p.endsWith("self-tool-backend.ts")) installers.push(p);
    }
  };
  walk("src");
  ok("only the CLI installs a self-tool backend, so the server keeps the web's", installers.length > 0 && installers.every((p) => p.startsWith("src/cli/")), installers.join(","));
  const main = code("src/cli/main.ts");
  ok("the CLI installs the machine backend on the local driver only",
    /setSelfToolBackend\(\s*ctx\.driverName === "local" \? createLocalSelfToolBackend\(/.test(main) && /restoreSelfTools\(\)/.test(main));
} finally {
  restoreReporter();
  restoreBackend();
  await rm(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
