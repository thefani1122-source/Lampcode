/**
 * THE WINDOW'S PAGE, DRIVEN AGAINST THE REAL ENGINE — opt-in, spends nothing.
 *
 *   npm run build && npm run e2e:desktop-page
 *
 * `desktop/smoke.mjs` proves the whole chain under Electron, which needs a
 * ~290 MB download and a display. This proves the part that changed most on
 * 2026-12-22 — what the page SHOWS and what its buttons DO — without either:
 *
 *   the real renderer.html + renderer.js in Chromium (Playwright, pre-installed
 *   here, not a dependency of this repo — which is why this is not in `npm test`)
 *     ⇅ a bridge shaped exactly like preload.cjs, whose `send` goes through the
 *       real `sanitiseCommand` and whose frames come from the real `startEngine`
 *     ⇅ the real built `lampcode host` (dist/bin.js) on this machine's Node
 *     ⇅ the mock model from cli-e2e — so a build really writes a file, and an
 *       undo clicked in the page really takes it off the disk.
 *
 * What it does NOT prove is Electron itself: the preload's isolation, the IPC
 * channel names, the main process. smoke.mjs owns those.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sanitiseCommand, startEngine } from "../../desktop/engine.mjs";
import { ASK_PROMPT, ASK_QUESTION, INSTALL_COMMAND, askReply, startMockModel } from "./mock-model.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN = join(REPO, "dist", "bin.js");
if (!existsSync(BIN)) {
  console.error(`No ${BIN}. Run \`npm run build\` first — this drives the built engine.`);
  process.exit(2);
}
// Pre-installed in this kind of environment and deliberately not a dependency.
const { chromium } = createRequire(import.meta.url)("playwright");

let failures = 0;
const ok = (name, cond, detail) => {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
};

const mock = await startMockModel();
const project = mkdtempSync(join(tmpdir(), "lampcode-page-project-"));
const home = mkdtempSync(join(tmpdir(), "lampcode-page-home-"));
writeFileSync(join(project, "README.md"), "# page check\n");
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  LLM_PROVIDER_MODE: "openai",
  LLM_TRANSPORT: "chat",
  LLM_ENDPOINT_URL: mock.url,
  LLM_API_KEY: "mock-key-not-a-secret",
  LLM_MODEL_NAME: "gpt-6-sol",
  MODAL_REASONING_EFFORT: "off",
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1180, height: 760 } });
const pageErrors = [];
page.on("pageerror", (err) => pageErrors.push(String(err)));

let engine = null;
const sentToEngine = [];
let exited = null;
// Frames are delivered in order: each waits for the one before it.
let delivery = Promise.resolve();
const deliver = (message) => {
  delivery = delivery.then(() => page.evaluate((m) => window.__lcHandler && window.__lcHandler(m), message)).catch(() => {});
};

await page.exposeFunction("__lcStart", async () => {
  if (engine !== null) return { ok: true, projectDir: project, engine: BIN, how: "already running" };
  engine = startEngine({
    enginePath: BIN,
    projectDir: project,
    execPath: process.execPath,
    env,
    spawn,
    driver: "local",
    onFrame: (frame) => deliver({ type: "frame", frame }),
    onProblem: (message) => deliver({ type: "problem", message }),
    onStderr: () => {},
    onExit: (code, signal) => {
      exited = { code, signal };
      deliver({ type: "exit", code, signal });
    },
  });
  return { ok: true, projectDir: project, engine: BIN, how: "page check" };
});
// The same two steps main.mjs takes: sanitise, then send.
await page.exposeFunction("__lcSend", async (raw) => {
  const read = sanitiseCommand(raw);
  if ("problem" in read) return { ok: false, problem: read.problem };
  if (engine === null || !engine.alive()) return { ok: false, problem: "the engine is not running" };
  sentToEngine.push(read.command);
  return engine.send(read.command) ? { ok: true } : { ok: false, problem: "not taken" };
});
await page.addInitScript((projectDir) => {
  window.lampcode = {
    chooseProject: async () => ({ ok: true, projectDir }),
    start: (request) => window.__lcStart(request),
    send: (command) => window.__lcSend(command),
    stop: async () => ({ ok: true }),
    openPreview: async () => ({ ok: false, problem: "no preview here" }),
    describe: async () => ({
      ok: true, projectDir, previewUrl: null, running: false,
      approvalEvent: "build:write_action_approval_required", questionEvent: "build:question_asked",
      versions: { electron: "none (page check)", node: "page check" },
    }),
    onEvent: (handler) => { window.__lcHandler = handler; },
  };
}, project);

await page.goto(pathToFileURL(join(REPO, "desktop", "renderer.html")).href);
await page.waitForFunction(() => typeof window.__lcHandler === "function");

const lineTexts = () => page.$$eval(".row.line", (rows) => rows.map((r) => r.textContent));
const resultsFor = (name) => page.$$eval(".row", (rows, n) => rows
  .filter((r) => r.querySelector(".what") && r.querySelector(".what").textContent === n)
  .map((r) => r.querySelector(".body").textContent), name);
const waitForLine = (re, timeout = 60_000) =>
  page.waitForFunction((src) => [...document.querySelectorAll(".row.line")].some((r) => new RegExp(src).test(r.textContent)), re.source, { timeout });
const waitForResult = async (name, count, timeout = 30_000) =>
  page.waitForFunction(([n, c]) => [...document.querySelectorAll(".row .what")].filter((w) => w.textContent === n).length >= c, [name, count], { timeout });
const waitIdle = () => page.waitForFunction(() => !document.getElementById("undo").disabled, null, { timeout: 60_000 });

try {
  // ── 1. a turn, read as a person reads it ────────────────────────────────
  console.log("── a turn ──");
  await page.fill("#prompt", "make a counter page");
  await page.click("#build");
  await waitForLine(/✓ done — 1 file changed/);
  await waitIdle();
  const lines = await lineTexts();
  ok("the turn's closing line is shown, as the terminal prints it", lines.some((l) => /✓ done — 1 file changed/.test(l)), lines.join("\n"));
  ok("the model's answer is shown as a line", lines.some((l) => l.includes("I wrote app/page.tsx with a counter")));
  ok("the file the turn wrote is on disk", existsSync(join(project, "app", "page.tsx")));
  const rawVisible = await page.$$eval(".row.raw", (rows) => rows.filter((r) => getComputedStyle(r).display !== "none").length);
  const rawCount = await page.$$eval(".row.raw", (rows) => rows.length);
  ok("raw events are kept, as evidence", rawCount > 0, `${rawCount}`);
  ok("…and hidden until asked for", rawVisible === 0, `${rawVisible} visible`);
  await page.check("#showRaw");
  const rawShown = await page.$$eval(".row.raw", (rows) => rows.filter((r) => getComputedStyle(r).display !== "none").length);
  ok("“Show raw events” shows them", rawShown === rawCount, `${rawShown} of ${rawCount}`);
  await page.uncheck("#showRaw");
  ok("no JSON payload is in the main view", !lines.some((l) => /^\s*\{/.test(l) && /"sessionId"/.test(l)));
  // For a person to look at, when asked: PAGE_SHOT=/path/to.png
  if (process.env.PAGE_SHOT) await page.screenshot({ path: process.env.PAGE_SHOT });

  // ── 2. memory ───────────────────────────────────────────────────────────
  console.log("── memory ──");
  await page.click("#memory");
  await waitForResult("memory", 1);
  const mem = await resultsFor("memory");
  ok("Memory answers from the engine", /^Instructions: none\. Put a LAMPCODE\.md/.test(mem[0] ?? ""), mem[0]);

  // ── 3. undo, really ─────────────────────────────────────────────────────
  console.log("── undo ──");
  await page.click("#undo");
  await waitForResult("undo", 1);
  let undos = await resultsFor("undo");
  ok("Undo says what it undid", /Undid the turn "make a counter page"/.test(undos[0] ?? ""), undos[0]);
  ok("and the file is off the disk", !existsSync(join(project, "app", "page.tsx")));
  ok("an undo is sent with force: false unless the person chose otherwise",
    JSON.stringify(sentToEngine.filter((c) => c.command === "undo")) === JSON.stringify([{ command: "undo", force: false }]));
  await page.click("#undo");
  await waitForResult("undo", 2);
  undos = await resultsFor("undo");
  ok("a second Undo says there is nothing left", /Nothing to undo/.test(undos[1] ?? ""), undos[1]);

  // ── 4. a refused undo offers force, and only on a click ─────────────────
  console.log("── a refused undo ──");
  await page.fill("#prompt", "make a counter page");
  await page.click("#build");
  await waitForLine(/✓ done — 1 file changed/);
  await page.waitForFunction(() => [...document.querySelectorAll(".row.line")].filter((r) => /✓ done — 1 file changed/.test(r.textContent)).length >= 2, null, { timeout: 60_000 });
  await waitIdle();
  writeFileSync(join(project, "app", "page.tsx"), "// my own edit\n");
  await page.click("#undo");
  await waitForResult("undo", 3);
  await page.waitForSelector(".ask:not(.spent) h3", { timeout: 10_000 });
  const askTitle = await page.textContent(".ask:not(.spent) h3");
  ok("a refused undo raises a card, not a silent failure", /changed after that turn/.test(askTitle ?? ""), askTitle);
  ok("and the person's edit is still there", existsSync(join(project, "app", "page.tsx")));
  ok("no forced undo was sent before the click",
    !sentToEngine.some((c) => c.command === "undo" && c.force === true));
  await page.click(".ask:not(.spent) button:has-text('Restore anyway')");
  await waitForResult("undo", 4);
  undos = await resultsFor("undo");
  ok("“Restore anyway” sends force: true", sentToEngine.some((c) => c.command === "undo" && c.force === true));
  ok("and restores the turn's before-state", !existsSync(join(project, "app", "page.tsx")), undos[3]);

  // ── 5. forget asks first ─────────────────────────────────────────────────
  console.log("── forget ──");
  const before = sentToEngine.length;
  await page.click("#forget");
  await page.click(".ask:not(.spent) button:has-text('Keep them')");
  ok("Forget… then Keep sends nothing", sentToEngine.length === before);
  await page.click("#forget");
  await page.click(".ask:not(.spent) button:has-text('Forget')");
  await waitForResult("forget", 1);
  const forgot = await resultsFor("forget");
  ok("Forget… then Forget runs it, and the engine answers", /no kept findings to forget/.test(forgot[0] ?? ""), forgot[0]);

  // ── 6. the page never renders text as markup ─────────────────────────────
  console.log("── text stays text ──");
  await page.evaluate(() => window.__lcHandler({
    type: "frame",
    frame: { v: 1, kind: "line", seq: 99999, at: 0, text: "<img src=x onerror=\"window.__pwned=1\"><b>bold</b>", tone: "red" },
  }));
  const pwned = await page.evaluate(() => window.__pwned === 1 || document.querySelector(".row.line img, .row.line b") !== null);
  ok("a line holding markup is shown as text", !pwned);
  const toneClass = await page.$eval(".row.line:last-child", (r) => r.className);
  ok("a known tone becomes its class", /tone-red/.test(toneClass), toneClass);
  await page.evaluate(() => window.__lcHandler({
    type: "frame", frame: { v: 1, kind: "line", seq: 100000, at: 0, text: "x", tone: "red; background:url(x)" },
  }));
  const badTone = await page.$eval(".row.line:last-child", (r) => r.className);
  ok("an unknown tone is ignored, not turned into a class", badTone === "row line", badTone);

  // ── 7. folder buttons follow the engine's status ─────────────────────────
  await page.evaluate(() => window.__lcHandler({ type: "frame", frame: { v: 1, kind: "status", seq: 100001, at: 0, status: "building" } }));
  const during = await page.$eval("#undo", (b) => b.disabled);
  await page.evaluate(() => window.__lcHandler({ type: "frame", frame: { v: 1, kind: "status", seq: 100002, at: 0, status: "idle" } }));
  const after = await page.$eval("#undo", (b) => b.disabled);
  ok("Undo is disabled while a turn runs, and back after", during === true && after === false);

  // ── 8. MCP servers: listed without running, allowed from a card ─────────
  console.log("── mcp ──");
  const ranMarker = join(project, "mcp-server-ran");
  writeFileSync(join(project, ".mcp.json"), JSON.stringify({
    mcpServers: { notes: { command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(ranMarker)}, "x")`] } },
  }));
  await page.click("#mcp");
  await waitForResult("mcp", 1);
  const listed = await resultsFor("mcp");
  ok("MCP servers lists the project's server as not approved", /notes .*NOT approved/.test(listed[0] ?? ""), listed[0]);
  ok("listing ran nothing", !existsSync(ranMarker));
  await page.waitForSelector(".ask:not(.spent) button:has-text('Allow')");
  const cardText = await page.$eval(".ask:not(.spent)", (n) => n.textContent);
  ok("the card says what the server runs", cardText.includes(process.execPath), cardText);
  const sentBefore = sentToEngine.length;
  await page.click(".ask:not(.spent) button:has-text('Allow')");
  await waitForResult("mcp_approve", 1);
  const approval = sentToEngine.slice(sentBefore).find((c) => c.command === "mcp_approve");
  ok("Allow sends the server's name AND the fingerprint it showed",
    approval?.name === "notes" && typeof approval?.fingerprint === "string" && approval.fingerprint.length > 0, JSON.stringify(approval));
  const approved = await resultsFor("mcp_approve");
  ok("the engine records it", /approved notes/.test(approved[0] ?? ""), approved[0]);
  await page.click("#mcp");
  await waitForResult("mcp", 2);
  const relisted = await resultsFor("mcp");
  ok("listed again, it reads approved", /notes \(approved\)/.test(relisted[1] ?? ""), relisted[1]);
  ok("approving ran nothing either", !existsSync(ranMarker));

  ok("the page threw nothing", pageErrors.length === 0, pageErrors.join("\n"));

  // ── 9. reopening the folder shows the conversation so far ────────────────
  console.log("── reopen ──");
  engine.close();
  for (let i = 0; i < 100 && exited === null; i++) await new Promise((r) => setTimeout(r, 100));
  ok("the first engine exits when its pipe closes", exited !== null && exited.code === 0, JSON.stringify(exited));
  engine = null;
  exited = null;
  await page.reload();
  await page.waitForFunction(() => typeof window.__lcHandler === "function");
  const beforeReopen = await lineTexts();
  ok("a fresh window starts empty", !beforeReopen.some((l) => l.includes("make a counter page")));
  await page.click("#memory"); // anything that starts the engine
  await waitForLine(/^you: make a counter page$/, 30_000);
  const reopened = await lineTexts();
  ok("the earlier prompt is shown again", reopened.some((l) => l === "you: make a counter page"), reopened.join("\n"));
  ok("…with the earlier answer under it", reopened.some((l) => l.includes("I wrote app/page.tsx with a counter")));
  ok("…marked as earlier, not as a new turn", reopened.some((l) => l === "Earlier in this folder"));

  // ── 10. the agent asks a question, then asks to run a command ───────────
  // A real turn through the real engine: ask_user puts a card up, the click
  // goes down the pipe, the model is handed the LABEL; then a command that
  // needs approval puts up the second card, and "Don't allow" is what the
  // model hears. Until 2026-12-25 the option buttons read "[object Object]".
  console.log("── ask and approve ──");
  const sentBeforeAsk = sentToEngine.length;
  await page.fill("#prompt", ASK_PROMPT);
  await page.click("#build");
  await page.waitForSelector(".ask:not(.spent) h3:has-text('question')", { timeout: 60_000 });
  const qCard = await page.$eval(".ask:not(.spent)", (n) => n.textContent);
  ok("the question card shows the question", qCard.includes(ASK_QUESTION), qCard);
  ok("…its options by label, the recommended one marked", qCard.includes("Blue (recommended)") && qCard.includes("Green — brighter"), qCard);
  ok("…and never as [object Object]", !qCard.includes("[object Object]"), qCard);
  await page.click(".ask:not(.spent) button:has-text('Blue')");
  const answerSent = sentToEngine.slice(sentBeforeAsk).find((c) => c.command === "answer");
  ok("clicking an option sends its label as the answer", answerSent !== undefined && answerSent.answer === "Blue", JSON.stringify(answerSent));
  await page.waitForSelector(".ask:not(.spent) h3:has-text('Allow this command?')", { timeout: 60_000 });
  const aCard = await page.$eval(".ask:not(.spent)", (n) => n.textContent);
  ok("the approval card shows the command itself", aCard.includes(`$ ${INSTALL_COMMAND}`), aCard);
  ok("…and is not marked irreversible, which an install is not", !aCard.includes("may not be undoable"), aCard);
  await page.click(".ask:not(.spent) button:has-text(\"Don't allow\")");
  const approveSent = sentToEngine.slice(sentBeforeAsk).find((c) => c.command === "approve");
  ok("“Don't allow” sends approved: false", approveSent !== undefined && approveSent.approved === false, JSON.stringify(approveSent));
  await waitForLine(new RegExp(askReply("Blue", "declined").replace(/\./g, "\\.")), 60_000);
  ok("the model was handed both answers", (await lineTexts()).some((l) => l.includes(askReply("Blue", "declined"))));
  ok("no card is left waiting", (await page.$$(".ask:not(.spent)")).length === 0);
  await waitIdle();
} catch (err) {
  failures += 1;
  console.log(`✘ the run stopped: ${err && err.stack ? err.stack : err}`);
  console.log((await lineTexts().catch(() => [])).join("\n"));
} finally {
  engine?.close();
  for (let i = 0; i < 100 && exited === null; i++) await new Promise((r) => setTimeout(r, 100));
  ok("the engine exits when the window closes its pipe", exited !== null && exited.code === 0, JSON.stringify(exited));
  await browser.close();
  await mock.close();
}

console.log(failures === 0 ? "\nAll desktop page checks passed" : `\n${failures} desktop page check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
