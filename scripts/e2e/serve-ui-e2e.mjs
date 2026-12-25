/**
 * The web product's own React UI, built for the desktop, against the built
 * engine (`lampcode serve --ui`) and the mock model, in real Chromium.
 * Free: no model money, no network beyond loopback. Opt-in, because it needs
 * the frontend repository's desktop build and Playwright, neither of which is
 * a dependency of this repository:
 *
 *   (in vibe-coder-suite)  VITE_LAMPCODE_SURFACE=desktop npx vite build --config vite.desktop.config.ts
 *   (here)                 npm run build && npm run e2e:serve-ui
 *
 * LAMPCODE_UI_DIR names the built UI; the default is the sibling checkout's
 * dist/client. What this proves is the one property the whole "one UI
 * everywhere" change exists for: the window shows the SAME app the website
 * shows, and every action in it reaches the engine and the folder.
 */
import { spawn } from "node:child_process";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ASK_PROMPT, ASK_QUESTION, BUILD_REPLY, startMockModel } from "./mock-model.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN = join(REPO, "dist", "bin.js");
const UI = resolve(process.env.LAMPCODE_UI_DIR ?? join(REPO, "..", "vibe-coder-suite", "dist", "client"));
if (!existsSync(BIN)) {
  console.error(`No ${BIN}. Run \`npm run build\` first — this drives the built engine.`);
  process.exit(2);
}
if (!existsSync(join(UI, "_shell.html")) && !existsSync(join(UI, "index.html"))) {
  console.error(
    `No built UI at ${UI}. In vibe-coder-suite run ` +
      "`VITE_LAMPCODE_SURFACE=desktop npx vite build --config vite.desktop.config.ts`, or set LAMPCODE_UI_DIR.",
  );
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
const project = mkdtempSync(join(tmpdir(), "lampcode-ui-project-"));
const home = mkdtempSync(join(tmpdir(), "lampcode-ui-home-"));
writeFileSync(join(project, "README.md"), "# my app\n");
writeFileSync(
  join(project, ".mcp.json"),
  JSON.stringify({
    mcpServers: { notes: { command: process.execPath, args: [join(REPO, "scripts", "fixtures", "mcp", "notes-server.mjs")] } },
  }),
);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  USERPROFILE: home,
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  LLM_PROVIDER_MODE: "openai",
  LLM_TRANSPORT: "chat",
  LLM_ENDPOINT_URL: mock.url,
  LLM_API_KEY: "mock-key-not-a-secret",
  LLM_MODEL_NAME: "gpt-6-sol",
  MODAL_REASONING_EFFORT: "off",
};

const engine = spawn(process.execPath, [BIN, "serve", "--dir", project, "--ui", UI], { env, stdio: ["pipe", "pipe", "pipe"] });
let engineErr = "";
engine.stderr.on("data", (d) => (engineErr += d));
const ready = await new Promise((res, rej) => {
  let buf = "";
  engine.stdout.on("data", (d) => {
    buf += d;
    const i = buf.indexOf("\n");
    if (i >= 0) res(JSON.parse(buf.slice(0, i)));
  });
  engine.once("exit", (code) => rej(new Error(`engine exited ${code} before ready: ${engineErr}`)));
  setTimeout(() => rej(new Error(`no ready line in 90 s: ${engineErr}`)), 90_000);
});

function rawGet(path, headers = {}) {
  return new Promise((res, rej) => {
    const u = new URL(path, ready.url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, headers }, (r) => {
      let body = "";
      r.on("data", (d) => (body += d));
      r.on("end", () => res({ status: r.statusCode, type: String(r.headers["content-type"] ?? ""), body }));
    });
    req.on("error", rej);
    req.end();
  });
}

const browser = await chromium.launch();
try {
  // ── The engine serves the page, and keeps the API out of the page fallback ──
  const shell = await rawGet("/workspace/anything");
  ok("a route the app owns is answered with the app's page", shell.status === 200 && shell.type.includes("text/html"));
  const unmounted = await rawGet("/api/users/me/billing", { authorization: `Bearer ${ready.token}` });
  ok(
    "an unmounted API route stays a 404, not the app's HTML",
    unmounted.status === 404 && !unmounted.type.includes("text/html"),
    `${unmounted.status} ${unmounted.type}`,
  );
  ok("/health is still the engine's own answer", (await rawGet("/health")).type.includes("application/json"));

  // ── A window opened without the token ──
  const bare = await browser.newPage();
  await bare.goto(`${ready.url}/`);
  await bare.getByTestId("desktop-no-token").waitFor({ timeout: 20_000 }).catch(() => {});
  ok("a window with no token says so instead of showing a sign-in page", await bare.getByTestId("desktop-no-token").isVisible());
  ok("…and is not sent to /login", !bare.url().includes("/login"), bare.url());
  await bare.close();

  // ── A window with a token the engine never issued ──
  const forged = await browser.newPage();
  await forged.goto(`${ready.url}/#lampcode-token=${"A".repeat(43)}`);
  await forged.getByText("did not accept this window").first().waitFor({ timeout: 20_000 }).catch(() => {});
  ok("a forged token is refused by the engine, and the window says why", await forged.getByText("did not accept this window").first().isVisible());
  await forged.close();

  // ── The real window ──
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const problems = [];
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 200)}`));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console.error: ${m.text().slice(0, 200)}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400) problems.push(`HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });

  await page.goto(`${ready.url}/#lampcode-token=${ready.token}`);
  await page.waitForURL(/\/workspace\//, { timeout: 30_000 });
  ok("the window opens straight onto the folder's project", page.url().includes(`/workspace/${ready.projectId}`), page.url());
  ok("the token is taken out of the address bar", !page.url().includes(ready.token), page.url());
  await page.getByText("Ask Lampcode anything").first().waitFor({ timeout: 20_000 }).catch(() => {});
  ok("a folder with no turn yet waits for a prompt instead of spinning", await page.getByText("Ask Lampcode anything").first().isVisible());
  ok("the sidebar offers the folder and nothing that needs an account", !(await page.getByText("Billing").count()) && (await page.getByText("This folder").count()) > 0);

  // A page that needs the website lands on the folder.
  await page.goto(`${ready.url}/billing`);
  await page.waitForURL(/\/workspace\//, { timeout: 20_000 }).catch(() => {});
  ok("a link to billing lands on the folder", page.url().includes("/workspace/"), page.url());

  // ── A turn, typed into the website's own composer ──
  await page.locator("textarea").first().fill("Make a counter page");
  await page.keyboard.press("Enter");
  await page.getByText(BUILD_REPLY).first().waitFor({ timeout: 60_000 }).catch(() => {});
  ok("the model's reply reaches the window", await page.getByText(BUILD_REPLY).first().isVisible());
  ok("the turn wrote into the folder itself", existsSync(join(project, "app", "page.tsx")));
  const asked = mock.requests.map((r) => JSON.stringify(r)).join("\n");
  ok(
    "the website's sandbox instructions are not sent from the desktop",
    asked.includes("Make a counter page") && !asked.includes("Sandbox preview compatibility"),
  );
  ok("the turn ran as the local agent, not the app generator (no template files)", !existsSync(join(project, "components", "ui")));

  // ── Undo, refused when a file changed after the turn, then forced ──
  writeFileSync(join(project, "app", "page.tsx"), "// edited by hand after the turn\n");
  await page.getByRole("button", { name: "Undo" }).first().click();
  await page.getByText("Restore anyway").waitFor({ timeout: 15_000 }).catch(() => {});
  ok("undo refuses to overwrite a file edited after the turn, and offers the choice", await page.getByText("Restore anyway").isVisible());
  ok("…without touching the edit", readFileSync(join(project, "app", "page.tsx"), "utf8").includes("edited by hand"));
  await page.getByText("Restore anyway").click();
  await page.waitForTimeout(1500);
  ok("Restore anyway reverses the turn on disk", !existsSync(join(project, "app", "page.tsx")));
  const undoLines = await page.getByTestId("local-folder-lines").innerText().catch(() => "");
  ok("the engine's own undo lines are shown", /Undid the turn/.test(undoLines), undoLines.slice(0, 200));
  await page.keyboard.press("Escape");

  // ── Memory, Forget ──
  await page.getByRole("button", { name: "Memory" }).first().click();
  await page.getByTestId("local-folder-lines").waitFor({ timeout: 15_000 });
  ok("Memory shows what each turn is handed here", /Instructions: none\. Put a LAMPCODE\.md/.test(await page.getByTestId("local-folder-lines").innerText()));
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Forget" }).first().click();
  ok("Forget asks before it forgets", await page.getByText("Forget this folder's memory?").isVisible());
  await page.getByRole("button", { name: "Forget", exact: true }).last().click();
  await page.getByTestId("local-folder-lines").waitFor({ timeout: 15_000 });
  ok("…and answers with the engine's lines", (await page.getByTestId("local-folder-lines").innerText()).length > 0);
  await page.keyboard.press("Escape");

  // ── MCP: list, then allow the folder's own server ──
  await page.getByRole("button", { name: "MCP servers" }).first().click();
  await page.getByText("Allow notes").waitFor({ timeout: 15_000 }).catch(() => {});
  ok("an unapproved project server is offered for approval", await page.getByText("Allow notes").isVisible());
  await page.getByText("Allow notes").click();
  await page.getByText("Allow notes").waitFor({ state: "detached", timeout: 15_000 }).catch(() => {});
  ok("allowing it records the approval", !(await page.getByText("Allow notes").count()) && existsSync(join(home, ".lampcode", "mcp-trust.json")));
  await page.keyboard.press("Escape");

  // ── A question, a reload while it waits, and the answer still arriving ──
  await page.locator("textarea").first().fill(ASK_PROMPT);
  await page.keyboard.press("Enter");
  await page.getByText(ASK_QUESTION).first().waitFor({ timeout: 60_000 }).catch(() => {});
  ok("the model's question appears as the website's question card", await page.getByText(ASK_QUESTION).first().isVisible());
  await page.reload();
  await page.getByText(ASK_QUESTION).first().waitFor({ timeout: 30_000 }).catch(() => {});
  ok("after a reload the waiting question is shown again", await page.getByText(ASK_QUESTION).first().isVisible(), page.url());
  await page.getByRole("button", { name: /^Blue/ }).first().click().catch(() => {});
  await page.getByText("Reject").first().waitFor({ timeout: 30_000 }).catch(() => {});
  ok("the install that follows asks for permission in the window", await page.getByText("Reject").first().isVisible());
  await page.getByText("Reject").first().click().catch(() => {});
  await page.getByText("Answer: Blue. Install: declined.").first().waitFor({ timeout: 60_000 }).catch(() => {});
  ok("the answer chosen after the reload and the refusal both reached the model", await page.getByText("Answer: Blue. Install: declined.").first().isVisible());

  ok("no page error, console error or failed request in the window", problems.length === 0, problems.join("\n    "));
} finally {
  await browser.close();
  engine.kill("SIGTERM");
  await new Promise((r) => engine.once("exit", r));
  await mock.close();
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
