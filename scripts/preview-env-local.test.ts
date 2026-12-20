/**
 * A build in the user's own folder must never write over their `.env`.
 *
 * Measured 2026-12-20 with the CLI and a mock model: a nine-line `.env` holding
 * the CLI's own model credentials and the app's secrets became one `JWT_SECRET`
 * line after one `lampcode build --driver local`, and the next `lampcode doctor`
 * reported every credential missing. `writePreviewEnv` wrote the preview `.env`
 * with `files.write` on every substrate.
 *
 * Both directions: the local folder is not touched, AND an E2B sandbox still
 * gets its `.env` — the cheap way to pass the first half is to stop injecting
 * preview credentials anywhere, which would leave every generated app on E2B
 * unable to reach its database.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

delete process.env["E2B_API_KEY"];

const svc = await import("../src/preview/e2b-service.js");
const { createLocalDriver } = await import("../src/preview/local-driver.js");
const { setSandboxDriver } = await import("../src/preview/sandbox-driver.js");
import type { SandboxDriver, SandboxHandle } from "../src/preview/sandbox-driver.js";

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
const logs: string[] = [];
const log = (l: string): void => void logs.push(l);

// ── parseEnvLines / previewEnvForUserDirectory ───────────────────────────────
const parsed = svc.parseEnvLines("# c\nexport A=1\nB=x=y\n\nnot a line\n1BAD=2\nC=\n");
ok("export KEY=value is read", parsed["A"] === "1");
ok("a value keeps every = after the first", parsed["B"] === "x=y");
ok("an empty value is still a defined name", "C" in parsed && parsed["C"] === "");
ok("comments, blanks, prose and invalid names are not lines", Object.keys(parsed).sort().join(",") === "A,B,C");

const merged = svc.previewEnvForUserDirectory(
  { JWT_SECRET: "ours", SUPABASE_URL: "ours-url", NEW_ONE: "v" },
  ["JWT_SECRET=theirs\n", "export SUPABASE_URL=theirs-url\n"],
);
ok("a name the user's .env defines is NOT passed (their file wins)", !("JWT_SECRET" in merged.vars));
ok("a name only .env.local defines is not passed either", !("SUPABASE_URL" in merged.vars));
ok("a name the user does not define IS passed", merged.vars["NEW_ONE"] === "v");
ok("the kept names are reported", merged.keptUserNames.sort().join(",") === "JWT_SECRET,SUPABASE_URL");

// ── Local driver: the user's .env is byte-for-byte untouched ─────────────────
const dir = mkdtempSync(join(tmpdir(), "preview-env-local-"));
const userEnv = "LLM_API_KEY=keep-this-credential\nMY_SECRET=keep-me\nJWT_SECRET=user-own-secret\n";
writeFileSync(join(dir, ".env"), userEnv);
const local = createLocalDriver(dir);
const restoreLocal = setSandboxDriver(local);
try {
  const handle = await local.create("local:nextjs", { timeoutMs: 1000 });
  await svc.writePreviewEnv(handle, "proj-preview-env-test", log);
  ok("the user's .env is unchanged after writePreviewEnv", readFileSync(join(dir, ".env"), "utf8") === userEnv);
  ok("no .env.local was created in the user's folder", !existsSync(join(dir, ".env.local")));
  ok(
    "the log says the .env was not touched and names the kept value",
    logs.some((l) => l.includes("your .env was not touched") && l.includes("JWT_SECRET")),
    logs.join(" | "),
  );
} finally {
  restoreLocal();
}

// A folder with NO .env gets none created — and the dev server, started for
// either framework, is HANDED the variables instead. Behavioural, because a
// source match on the map's name was satisfied by a line that read the map and
// then dropped it (canary, 2026-12-20).
const bare = mkdtempSync(join(tmpdir(), "preview-env-bare-"));
const bareDriver = createLocalDriver(bare);
const restoreBare = setSandboxDriver(bareDriver);
try {
  const handle = await bareDriver.create("local:react", { timeoutMs: 1000 });
  await svc.writePreviewEnv(handle, "proj-preview-env-bare", log);
  ok("a folder with no .env does not get one", !existsSync(join(bare, ".env")));
  for (const framework of ["nextjs", "react"] as const) {
    const seen: Array<Record<string, string> | undefined> = [];
    const recorder: SandboxHandle = {
      ...handle,
      commands: {
        ...handle.commands,
        async run(_cmd, opts) { seen.push(opts?.envs); return { exitCode: 0, stdout: "", stderr: "" }; },
      },
    };
    await svc.startDevServer(recorder, log, framework);
    ok(
      `the ${framework} dev server is handed the preview variables`,
      seen.length === 1 && typeof seen[0]?.["JWT_SECRET"] === "string",
      JSON.stringify(seen),
    );
  }
} finally {
  restoreBare();
}

// ── E2B (a disposable copy): the .env is still written ───────────────────────
const written = new Map<string, string>();
const fakeHandle: SandboxHandle = {
  sandboxId: "fake-e2b",
  projectDir: "/home/user/app",
  previewScheme: "https",
  commands: {
    async run() { return { exitCode: 0, stdout: "", stderr: "" }; },
    async stop() { return undefined; },
    async running() { return false; },
  },
  files: {
    async write(p, c) { written.set(p, String(c)); return undefined; },
    async read(p) { return written.get(p) ?? ""; },
    async remove() { return undefined; },
    async exists(p) { return written.has(p); },
  },
  getHost: (port) => `fake:${port}`,
  async setTimeout() { return undefined; },
  async pause() { return undefined; },
  async kill() { return undefined; },
  async updateNetwork() { return undefined; },
};
const fakeE2b: SandboxDriver = {
  name: "fake-e2b",
  requiresApiKey: true,
  usesTemplates: true,
  userOwnsDirectory: false,
  async create() { return fakeHandle; },
  async connect() { return fakeHandle; },
};
const restoreE2b = setSandboxDriver(fakeE2b);
try {
  await svc.writePreviewEnv(fakeHandle, "proj-preview-env-e2b", log);
  const env = written.get("/home/user/app/.env") ?? "";
  ok("on a disposable sandbox the preview .env IS still written", env.includes("JWT_SECRET="), JSON.stringify(env));
} finally {
  restoreE2b();
}

// ── Both servers receive the process-only variables ──────────────────────────
function code(path: string): string {
  const src = readFileSync(path, "utf8");
  const kept = src.split("\n").filter((l) => {
    const t = l.trim();
    return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
  }).join("\n");
  if (kept.length < src.length * 0.5) throw new Error(`comment stripping ate ${path}`);
  return kept;
}
const src = code("src/preview/e2b-service.ts");
const slice = (sig: string): string => {
  const i = src.indexOf(sig);
  return i < 0 ? "" : src.slice(i, src.indexOf("\nfunction ", i + 10) > 0 ? Math.min(...[src.indexOf("\nfunction ", i + 10), src.indexOf("\nasync function ", i + 10), src.indexOf("\nexport ", i + 10)].filter((n) => n > 0)) : undefined);
};
const backend = slice("async function ensureBackendServer(");
ok("ensureBackendServer exists", backend.length > 0);
ok("the backend is handed the process-only variables", backend.includes("processOnlyPreviewEnv.get(sandbox.sandboxId)"));

rmSync(dir, { recursive: true, force: true });
rmSync(bare, { recursive: true, force: true });

if (failures > 0) {
  console.log(`\n${failures} preview-env case(s) failed`);
  process.exit(1);
}
console.log("\nPreview env tests passed.");
process.exit(0);
