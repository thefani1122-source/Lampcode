import { readFileSync } from "node:fs";
/**
 * Cases for the Vercel deploy path. Run by `npm test`. Costs nothing — every
 * network call is injected.
 *
 * Two properties these protect.
 *
 * The first is that a deploy carries the WHOLE app. Deploying only the frontend
 * of a fullstack app ships a site where no data loads, which is the bug fixed on
 * 2026-10-11 arriving through a different door — so the cases assert the api
 * scaffold is actually among the uploaded files.
 *
 * The second is that `ok` is honest. Every other builder reports a deploy as
 * done the moment it has a URL. A URL only proves the API call was accepted, and
 * the one untested assumption in `vercel.ts` — whether api/[...route].ts catches
 * every /api/* path in a project that is also a Vite build — produces exactly
 * the failure where the URL is live and the app is broken. So `ok` requires
 * READY *and* a passing smoke check, and the cases pin that.
 */

import {
  detectDeployShape,
  deploySmokeTargets,
  vercelScaffold,
  projectSlug,
  toInlinedFiles,
  parseMcpJson,
  deployToVercel,
  parsePythonRequirements,
  formatDeployForUser,
} from "../src/deploy/vercel.js";
import { runSmokeTests } from "../src/deploy/smoke.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}
function ok(name: string, cond: boolean): void {
  check(name, cond, true);
}

// ── shape detection ──────────────────────────────────────────────────────────
// The same signals e2b-service.ts starts the backend with. If these ever
// disagree, an app boots in the preview and deploys as the wrong thing.

check("a frontend-only app is static", detectDeployShape({ "src/App.tsx": "x" }), "static");
check("an App Router app is detected as Next.js", detectDeployShape({ "app/page.tsx": "x", "app/layout.tsx": "y" }), "nextjs");
check("the src/App Router layout is also detected", detectDeployShape({ "src/app/page.tsx": "x" }), "nextjs");
check("Next.js takes precedence over stale Hono files after a framework switch", detectDeployShape({ "app/page.tsx": "x", "src/server/app.ts": "stale" }), "nextjs");
check(
  "the Hono app file means hono",
  detectDeployShape({ "src/server/app.ts": "x", "src/App.tsx": "y" }),
  "hono",
);
check(
  "so does the starter the sandbox detects",
  detectDeployShape({ "src/server/index.ts": "x" }),
  "hono",
);
check("a FastAPI entry means fastapi", detectDeployShape({ "src/server/main.py": "x" }), "fastapi");
check(
  "a Vite frontend and FastAPI backend are detected as one multi-service app",
  detectDeployShape({ "src/App.tsx": "x", "src/server/main.py": "x" }),
  "vite-fastapi",
);
check(
  "python wins over a leftover ts server, matching the sandbox's own order",
  detectDeployShape({ "src/server/main.py": "x", "src/server/index.ts": "y" }),
  "fastapi",
);

check(
  "static apps probe only the homepage, not assumed API endpoints",
  deploySmokeTargets("static", { "src/App.tsx": "export default function App() {}" }),
  { checkHealth: false, checkAuth: false },
);
check(
  "Hono health checks are enabled only for an explicit route",
  deploySmokeTargets("hono", { "src/server/app.ts": 'app.get("/api/health", (c) => c.json({ ok: true }))' }),
  { checkHealth: true, checkAuth: false },
);
check(
  "a POST-only health path is not probed with GET",
  deploySmokeTargets("hono", { "src/server/app.ts": 'app.post("/api/health", handler)' }),
  { checkHealth: false, checkAuth: false },
);
check(
  "JavaScript Next.js Route Handlers are recognised",
  deploySmokeTargets("nextjs", { "app/api/health/route.js": "export async function GET() {}" }),
  { checkHealth: true, checkAuth: false },
);
check(
  "FastAPI auth checks are enabled only for an explicit route",
  deploySmokeTargets("fastapi", { "src/server/main.py": '@app.post("/api/auth/login")\\nasync def login(): pass' }),
  { checkHealth: false, checkAuth: true },
);
check(
  "Vite + FastAPI smoke tests inspect the declared Python API routes",
  deploySmokeTargets("vite-fastapi", { "src/server/main.py": '@app.get("/api/health")\nasync def health(): return {"ok": True}' }),
  { checkHealth: true, checkAuth: false },
);
check(
  "backend apps without optional probe routes are not penalised",
  deploySmokeTargets("hono", { "src/server/app.ts": 'app.get("/api/projects", handler)' }),
  { checkHealth: false, checkAuth: false },
);

// ── the scaffold ─────────────────────────────────────────────────────────────

// These two cases used to assert that a static app needs nothing added and a
// hono app gets only its api entry. Both were WRONG, and they passed for five
// days because they encoded the same mistake the code made.
//
// The first real deployment, 2026-10-16, logged `files: 1`: Vercel was handed
// `src/App.tsx` and nothing to build it with. package.json, vite.config.ts,
// index.html and tsconfig.json are BAKED_FILES — owned by the E2B template,
// never present in projectFiles or generatedFiles. Inside the sandbox that is
// invisible because the template wrote them to disk; outside it there is no
// template. A case asserting "nothing added" was pinning the bug.
const staticScaffold = vercelScaffold("static");
for (const needed of ["package.json", "vite.config.ts", "index.html", "tsconfig.json"]) {
  ok(`a static app gets ${needed}, which the template owns and never ships`, needed in staticScaffold);
}
const honoScaffold = vercelScaffold("hono");
ok("a hono app gets its API entry", "api/[...route].ts" in honoScaffold);
for (const needed of ["package.json", "vite.config.ts", "index.html", "tsconfig.json", "src/components/ui/button.tsx", "src/lib/utils.ts", "src/lib/queryClient.ts", "src/styles.css"]) {
  ok(`a Hono/Vite deploy materializes ${needed}`, needed in honoScaffold);
}
const fastApiScaffold = vercelScaffold("fastapi", {
  "src/server/main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
});
const fastApiPyproject = fastApiScaffold["pyproject.toml"] ?? "";
ok("FastAPI deploy declares its nested Vercel entrypoint", fastApiPyproject.includes('entrypoint = "src.server.main:app"'));
ok("FastAPI scaffold declares the Vercel tool table", fastApiPyproject.includes("[tool.vercel]"));

const fastApiWithExistingMetadata = vercelScaffold("fastapi", {
  "src/server/main.py": "app = None",
  "pyproject.toml": '[project]\nname = "generated-app"\n\n[tool.pytest.ini_options]\nasyncio_mode = "auto"\n',
})["pyproject.toml"] ?? "";
ok("FastAPI scaffold preserves existing project metadata", fastApiWithExistingMetadata.includes('name = "generated-app"'));
ok("FastAPI scaffold preserves other pyproject tool tables", fastApiWithExistingMetadata.includes("[tool.pytest.ini_options]"));
ok("FastAPI scaffold adds the Vercel table to an existing pyproject", fastApiWithExistingMetadata.includes('entrypoint = "src.server.main:app"'));

const fastApiWithCustomEntrypoint = vercelScaffold("fastapi", {
  "src/server/main.py": "app = None",
  "pyproject.toml": '[tool.vercel]\nentrypoint = "backend.server:app"\n',
})["pyproject.toml"] ?? "";
check("an explicit app-owned Vercel entrypoint is not overwritten", fastApiWithCustomEntrypoint.match(/entrypoint =/g)?.length, 1);
ok("the custom Vercel entrypoint is preserved", fastApiWithCustomEntrypoint.includes('entrypoint = "backend.server:app"'));

const requirements = parsePythonRequirements({
  "requirements.txt": "# base dependencies\nfastapi==0.115.0\nhttpx>=0.27,<1.0\n",
  "src/server/requirements.txt": "supabase>=2.0; python_version >= \"3.10\"\n",
});
ok("Python requirements parser keeps the pinned FastAPI version", requirements.includes("fastapi==0.115.0"));
ok("Python requirements parser keeps compound version ranges", requirements.includes("httpx>=0.27,<1.0"));
ok("Python requirements parser keeps PEP 508 environment markers", requirements.includes('supabase>=2.0; python_version >= \"3.10\"'));
check(
  "Python requirements parser rejects recursive pip directives",
  (() => { try { parsePythonRequirements({ "requirements.txt": "-r base.txt\n" }); return "accepted"; } catch { return "rejected"; } })(),
  "rejected",
);

const VITE_FASTAPI_FILES = {
  "src/App.tsx": "export default function App() { return <main>UI</main> }",
  "src/main.tsx": "import App from \"./App\";",
  "src/server/main.py": "from fastapi import FastAPI\napp = FastAPI()",
  "src/server/requirements.txt": "uvicorn>=0.30\n",
  "requirements.txt": "fastapi==0.115.0\nhttpx>=0.27\n",
  "package.json": JSON.stringify({ dependencies: {
    three: "^0.180.0",
    "@react-three/fiber": "^9.0.0",
    "@react-three/drei": "^10.0.0",
  } }),
};
check("Vite + FastAPI is not misclassified as a Python-only app", detectDeployShape(VITE_FASTAPI_FILES), "vite-fastapi");
const viteFastApiScaffold = vercelScaffold("vite-fastapi", VITE_FASTAPI_FILES);
ok("Vite + FastAPI scaffold creates a complete frontend root", [
  "frontend/package.json", "frontend/vite.config.ts", "frontend/index.html", "frontend/src/App.tsx",
].every((path) => path in viteFastApiScaffold));
ok("Vite + FastAPI scaffold creates the Python backend root", "backend/src/server/main.py" in viteFastApiScaffold);
ok("Vite + FastAPI scaffold maps Python dependencies to backend pyproject", (viteFastApiScaffold["backend/pyproject.toml"] ?? "").includes('"fastapi==0.115.0"'));
ok("Nested requirements are not uploaded raw", !("backend/src/server/requirements.txt" in viteFastApiScaffold));
ok("Root requirements are not uploaded raw", !("frontend/requirements.txt" in viteFastApiScaffold));
const combinedPackage = JSON.parse(viteFastApiScaffold["frontend/package.json"] ?? "{}") as { dependencies: Record<string, string> };
check("Three.js dependency is preserved in Vite frontend", combinedPackage.dependencies.three, "^0.180.0");
check("React Three Fiber dependency is preserved in Vite frontend", combinedPackage.dependencies["@react-three/fiber"], "^9.0.0");
check("Drei dependency is preserved in Vite frontend", combinedPackage.dependencies["@react-three/drei"], "^10.0.0");
const combinedVercel = JSON.parse(viteFastApiScaffold["vercel.json"] ?? "{}") as {
  "$schema"?: string;
  services: Record<string, { root: string; framework?: string; entrypoint?: string }>;
  rewrites: Array<{ source: string; destination: { service: string } }>;
};
check("Services frontend points to its isolated Vite root", combinedVercel.services.lampcode_frontend?.root, "frontend/");
check("Services backend points to its isolated FastAPI root", combinedVercel.services.lampcode_backend?.root, "backend/");
check("Services backend keeps the Python entrypoint", combinedVercel.services.lampcode_backend?.entrypoint, "src.server.main:app");
check("Services config includes Vercel JSON schema", combinedVercel["$schema"], "https://openapi.vercel.sh/vercel.json");
check("per-service settings use documented root and entrypoint only", [
  Object.keys(combinedVercel.services.lampcode_frontend ?? {}).sort(),
  Object.keys(combinedVercel.services.lampcode_backend ?? {}).sort(),
], [["root"], ["entrypoint", "root"]]);
check("backend routing uses documented path wildcard", combinedVercel.rewrites[0]?.source, "/api/:path*");
check("frontend catch-all remains last", combinedVercel.rewrites[combinedVercel.rewrites.length - 1]?.source, "/(.*)");

check(
  "Vercel Services rejects unsupported global function configuration",
  (() => {
    try {
      vercelScaffold("vite-fastapi", { "src/App.tsx": "app", "src/server/main.py": "api", "vercel.json": JSON.stringify({ functions: { "api/*.py": { maxDuration: 30 } } }) });
      return "accepted";
    } catch { return "rejected"; }
  })(),
  "rejected",
);
check("API routing is declared before the frontend catch-all", combinedVercel.rewrites[0]?.destination.service, "lampcode_backend");
check("Frontend catch-all routes to the Vite service", combinedVercel.rewrites[combinedVercel.rewrites.length - 1]?.destination.service, "lampcode_frontend");


const NEXT_APP_FILES = {
  "app/page.tsx": "export default function Page() { return <main>hello</main> }",
  "app/layout.tsx": "export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html> }",
  "app/api/health/route.ts": "export async function GET() { return Response.json({ ok: true }) }",
  "package.json": JSON.stringify({ dependencies: { "my-private-lib": "^2.0.0" }, devDependencies: { "my-test-types": "^1.0.0" } }),
};
const nextScaffold = vercelScaffold("nextjs", NEXT_APP_FILES);
const nextPackage = JSON.parse(nextScaffold["package.json"] ?? "{}") as {
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
check("Next.js deploy uses next build, not Vite", nextPackage.scripts.build, "next build");
check("Next.js version is pinned to the sandbox template", nextPackage.dependencies.next, "16.4.6");
check("React version matches the Next.js template", nextPackage.dependencies.react, "19.2.0");
check("user runtime dependencies survive Next.js scaffolding", nextPackage.dependencies["my-private-lib"], "^2.0.0");
check("user dev dependencies survive Next.js scaffolding", nextPackage.devDependencies["my-test-types"], "^1.0.0");
ok("Tailwind PostCSS is included for Next.js", nextPackage.devDependencies["@tailwindcss/postcss"] !== undefined);
ok("Next.js app and PostCSS configs are reconstructed", "next.config.ts" in nextScaffold && "postcss.config.mjs" in nextScaffold);
ok("Next.js provider and SSR-safe query cache are reconstructed", "app/providers.tsx" in nextScaffold && "lib/queryClient.ts" in nextScaffold);
ok("Next.js deploy includes shared UI primitives", "components/ui/button.tsx" in nextScaffold);
ok("Next.js deploy does not add Vite config or index.html", !("vite.config.ts" in nextScaffold) && !("index.html" in nextScaffold));
check("Next.js app-owned page content is not overwritten", nextScaffold["app/page.tsx"], undefined);

// Trap 11: the template's vite.config bakes server.proxy['/api'] → localhost,
// a DEV-SERVER feature. Shipping it to Vercel would be dead config implying
// the API works. The generated app reaches its backend through VITE_API_URL.
ok(
  "the deployed vite config carries no dev proxy",
  !(staticScaffold["vite.config.ts"] ?? "").includes("proxy"),
);
ok(
  "the deployed index.html mounts the app's real entry point",
  (staticScaffold["index.html"] ?? "").includes("/src/index.tsx"),
);

// Trap 2: a generated package.json is ignored for everything EXCEPT its
// dependencies, which ARE installed. An app importing three or gsap declared
// it there, so dropping those on the way to Vercel breaks the richer apps.
const withDeps = vercelScaffold("static", {
  "package.json": JSON.stringify({ dependencies: { three: "^0.169.0", react: "18.0.0" } }),
});
const deps = JSON.parse(withDeps["package.json"] ?? "{}").dependencies as Record<string, string>;
check("a declared dependency survives to the deploy", deps["three"], "^0.169.0");
check("the app's own pin wins over the baseline", deps["react"], "18.0.0");
ok("the baseline is still there", deps["@tanstack/react-query"] !== undefined);
check(
  "a generated package.json that does not parse does not break the deploy",
  typeof vercelScaffold("static", { "package.json": "{not json" })["package.json"],
  "string",
);

// hono/vercel's own types say: "will be removed in v5. Install @hono/vercel".
// A Hono instance already exposes .fetch, which IS the shape Vercel's api/
// functions expect — so the adapter is unnecessary, and depending on it would
// also have meant a new package in the E2B template and a rebuild (trap 6).
ok(
  "the api entry does NOT use the deprecated hono/vercel adapter",
  !(vercelScaffold("hono")["api/[...route].ts"] ?? "").includes("hono/vercel"),
);
ok(
  "it default-exports the app the generator wrote",
  (vercelScaffold("hono")["api/[...route].ts"] ?? "").includes("export default app"),
);
ok(
  "and imports it from where the split put it",
  (vercelScaffold("hono")["api/[...route].ts"] ?? "").includes("src/server/app.js"),
);

// ── project slug ─────────────────────────────────────────────────────────────

check("a slug lowercases and dashes", projectSlug("My Shift Planner"), "my-shift-planner");
check("symbols collapse", projectSlug("Rota!! v2 (final)"), "rota-v2-final");
check("no leading or trailing dash", projectSlug("  --Rota--  "), "rota");
check("an unusable name still deploys", projectSlug("!!!"), "lampcode-app");
check("an empty name still deploys", projectSlug(""), "lampcode-app");
ok("a long name is capped", projectSlug("a".repeat(120)).length <= 52);
ok("and the cap cannot leave a trailing dash", !projectSlug(`${"a".repeat(51)} b`).endsWith("-"));

// ── file selection ───────────────────────────────────────────────────────────

const FILES = {
  "src/App.tsx": "app",
  "node_modules/react/index.js": "dep",
  "dist/index.html": "built",
  ".env": "SECRET=1",
  ".env.local": "SECRET=2",
  "package.json": "{}",
};

check(
  "dependencies, build output and env files are never uploaded",
  toInlinedFiles(FILES).inlined.map((f) => f.file),
  ["package.json", "src/App.tsx"],
);

// An .env in a deploy request would hand the user's secrets to a provider log.
ok(
  "no env file reaches the request",
  toInlinedFiles(FILES).inlined.every((f) => !f.file.includes(".env")),
);

check(
  "what was left out is reported, not silently dropped",
  toInlinedFiles(FILES).skipped.sort(),
  [".env", ".env.local", "dist/index.html", "node_modules/react/index.js"],
);

check(
  "files are inlined as utf-8 with their content",
  toInlinedFiles({ "a.ts": "hello" }).inlined,
  [{ file: "a.ts", data: "hello", encoding: "utf-8" }],
);

// ── MCP text results ─────────────────────────────────────────────────────────

check("plain json parses", parseMcpJson('{"id":"dpl_1"}')?.["id"], "dpl_1");
check(
  "json wrapped in prose parses",
  parseMcpJson('Created the deployment:\n{"id":"dpl_2","url":"x.vercel.app"}\nDone.')?.["id"],
  "dpl_2",
);
check("garbage yields null, not a throw", parseMcpJson("no json here"), null);
check("empty yields null", parseMcpJson(""), null);

// ── the deploy itself ────────────────────────────────────────────────────────

const AUTH = { accessToken: "tok" };
const APP = { "src/App.tsx": "x", "src/server/app.ts": "y", "src/server/index.ts": "z" };
const noSleep = async () => {};
const smokeOk = async (url: string) => ({
  url,
  ok: true,
  checks: [{ name: "Homepage", passed: true, latencyMs: 1 }],
  totalLatencyMs: 1,
});
const smokeBad = async (url: string) => ({
  url,
  ok: false,
  checks: [
    { name: "Homepage", passed: true, latencyMs: 1 },
    { name: "API", passed: false, latencyMs: 2 },
  ],
  totalLatencyMs: 3,
});

/**
 * Records what was sent, and answers the way the Vercel MCP ACTUALLY does.
 *
 * This fake used to return a bare `{ id, url }`, and that is why every case
 * below passed while production could not deploy at all. The real response,
 * captured from a live call on 2026-10-16, wraps the deployment two levels
 * deep:
 *
 *   { "result": { "deployment": { "id": "dpl_…", "url": "…", "state": "INITIALIZING" } } }
 *
 * Reading only the top level found no id, so a deployment that was already
 * INITIALIZING was reported as "Vercel accepted the request but returned no
 * deployment to follow". A fixture that invents a friendlier shape than the
 * server sends does not test the integration — it tests itself.
 */
function fakeCall(opts: { state?: string; url?: string; failCreate?: boolean; bare?: boolean } = {}) {
  const sent: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const wrap = (body: Record<string, unknown>) =>
    opts.bare ? JSON.stringify(body) : JSON.stringify({ result: { deployment: body } });
  const call = async (
    target: { mcpToolName: string },
    args: Record<string, unknown>,
  ): Promise<string> => {
    sent.push({ tool: target.mcpToolName, args });
    if (target.mcpToolName === "create_deployment") {
      if (opts.failCreate) throw new Error("403 forbidden");
      return wrap({ id: "dpl_1", url: opts.url ?? "rota.vercel.app", state: "INITIALIZING" });
    }
    return wrap({
      readyState: opts.state ?? "READY",
      url: opts.url ?? "rota.vercel.app",
    });
  };
  return { call, sent };
}

{
  const { call, sent } = fakeCall();
  const out = await deployToVercel({
    auth: AUTH, files: APP, projectName: "Rota",
    call: call as never, smoke: smokeOk as never, sleep: noSleep, maxWaitMs: 1000,
  });
  check("a healthy deploy is ok, with the url", [out.ok, out.url], [true, "https://rota.vercel.app"]);
  check("and reports the shape it deployed as", out.shape, "hono");

  const created = sent.find((s) => s.tool === "create_deployment");
  const body = created?.args["requestBody"] as Record<string, unknown>;
  const uploaded = (body["files"] as Array<{ file: string }>).map((f) => f.file);

  // The whole point: a fullstack deploy that omits the api entry is a site
  // where no data loads.
  ok("the api scaffold is uploaded with the app", uploaded.includes("api/[...route].ts"));
  ok("alongside the app's own server file", uploaded.includes("src/server/app.ts"));
  check("the project name is slugged", body["name"], "rota");
  check("it targets production, not a preview URL", body["target"], "production");
  check("a vite app uses the vite preset", (body["projectSettings"] as Record<string, unknown>)["framework"], "vite");

  // Without this Vercel returns 400 asking a human to confirm the framework,
  // which no automated deploy can answer.
  check(
    "framework-detection confirmation is skipped",
    created?.args["skipAutoDetectionConfirmation"],
    "1",
  );
}

{
  const { call, sent } = fakeCall();
  let capturedSmokeOptions: unknown;
  const smoke = async (url: string, _fetcher?: unknown, options?: unknown) => {
    capturedSmokeOptions = options;
    return smokeOk(url);
  };
  const out = await deployToVercel({
    auth: AUTH,
    files: {
      "src/App.tsx": "export default function App() { return <main>UI</main> }",
      "src/server/main.py": '@app.get("/api/health")\nasync def health(): return {"ok": True}',
      "requirements.txt": "fastapi==0.115.0\n",
      "package.json": JSON.stringify({ dependencies: { three: "^0.180.0" } }),
    },
    projectName: "Full Stack Python App",
    call: call as never, smoke: smoke as never, sleep: noSleep, maxWaitMs: 1000,
  });
  check("Vite + FastAPI deployment reports its combined shape", out.shape, "vite-fastapi");
  const created = sent.find((entry) => entry.tool === "create_deployment");
  const body = created?.args["requestBody"] as Record<string, unknown>;
  check("Vercel receives the Services framework preset", (body["projectSettings"] as Record<string, unknown>)["framework"], "services");
  const uploaded = body["files"] as Array<{ file: string; data: string }>;
  const names = uploaded.map((entry) => entry.file);
  ok("the generated frontend and FastAPI app are both uploaded", names.includes("frontend/src/App.tsx") && names.includes("backend/src/server/main.py"));
  ok("the Vite build files and shared routing config are uploaded", names.includes("frontend/package.json") && names.includes("vercel.json"));
  ok("Python dependencies are mapped and requirements files are not uploaded raw", names.includes("backend/pyproject.toml") && !names.includes("requirements.txt"));
  const frontendPackage = JSON.parse(uploaded.find((entry) => entry.file === "frontend/package.json")?.data ?? "{}") as { dependencies: Record<string, string> };
  check("the Vite deployment still includes Three.js", frontendPackage.dependencies.three, "^0.180.0");
  check("post-deploy smoke tests still inspect the FastAPI route", capturedSmokeOptions, { checkHealth: true, checkAuth: false });
}

{
  const { call, sent } = fakeCall();
  let capturedSmokeOptions: unknown;
  const smoke = async (url: string, _fetcher?: unknown, options?: unknown) => {
    capturedSmokeOptions = options;
    return smokeOk(url);
  };
  const out = await deployToVercel({
    auth: AUTH, files: NEXT_APP_FILES, projectName: "Next App",
    call: call as never, smoke: smoke as never, sleep: noSleep, maxWaitMs: 1000,
  });
  check("Next.js deploy reports the correct shape", out.shape, "nextjs");
  const created = sent.find((entry) => entry.tool === "create_deployment");
  const body = created?.args["requestBody"] as Record<string, unknown>;
  check("Vercel receives the native Next.js preset", (body["projectSettings"] as Record<string, unknown>)["framework"], "nextjs");
  const uploaded = (body["files"] as Array<{ file: string }>).map((entry) => entry.file);
  ok("Next.js deploy uploads the App Router page", uploaded.includes("app/page.tsx"));
  ok("Next.js deploy does not upload Vite config", !uploaded.includes("vite.config.ts"));
  check("Next.js smoke checks only configured API routes", capturedSmokeOptions, { checkHealth: true, checkAuth: false });
}


{
  const { call } = fakeCall({ failCreate: true });
  const out = await deployToVercel({
    auth: AUTH, files: APP, projectName: "Rota",
    call: call as never, smoke: smokeOk as never, sleep: noSleep, maxWaitMs: 1000,
  });
  check("a refused deploy is not ok and has no url", [out.ok, out.url], [false, undefined]);
  ok("and says what Vercel said", (out.error ?? "").includes("403"));
}

{
  const { call } = fakeCall({ state: "ERROR" });
  const out = await deployToVercel({
    auth: AUTH, files: APP, projectName: "Rota",
    call: call as never, smoke: smokeOk as never, sleep: noSleep, maxWaitMs: 1000,
  });
  check("a failed build is not ok", out.ok, false);
  check("and the state is reported", out.state, "ERROR");
}

// The case this whole file exists for: Vercel says READY, the URL is live, and
// the app does not work. Reporting that as success is what every other builder
// does.
{
  const { call } = fakeCall();
  const out = await deployToVercel({
    auth: AUTH, files: APP, projectName: "Rota",
    call: call as never, smoke: smokeBad as never, sleep: noSleep, maxWaitMs: 1000,
  });
  check("READY plus a failing smoke check is NOT ok", out.ok, false);
  ok("but the url is still reported, because it exists", out.url === "https://rota.vercel.app");
  ok("and the failure is named", (out.error ?? "").includes("did not answer"));
}

{
  const { call } = fakeCall();
  const out = await deployToVercel({
    auth: AUTH, files: APP, projectName: "Rota",
    call: call as never,
    smoke: (async () => { throw new Error("probe crashed"); }) as never,
    sleep: noSleep, maxWaitMs: 1000,
  });
  check("a thrown smoke verifier cannot turn a READY deploy green", out.ok, false);
  check("the deployed URL is retained when verification throws", out.url, "https://rota.vercel.app");
  ok("the verification failure is explicit", (out.error ?? "").includes("could not complete"));
  const message = formatDeployForUser(out);
  ok("the user is told the URL exists but is unverified", message.some(line => line.includes("could not verify")));
  ok("the user is not falsely told nothing changed", !message.some(line => line.includes("Nothing was changed")));
}

{
  const { call } = fakeCall({ state: "BUILDING" });
  const out = await deployToVercel({
    auth: AUTH, files: APP, projectName: "Rota",
    call: call as never, smoke: smokeOk as never, sleep: noSleep, maxWaitMs: 1,
  });
  check("a build still running when time runs out is not ok", out.ok, false);
  // Not "finished with state BUILDING", which is a contradiction and would tell
  // a user their slow build had broken. Only a terminal state is a verdict.
  ok("and says it may still be building", (out.error ?? "").includes("still be building"));
  ok("it does not claim the build finished", !(out.error ?? "").includes("finished"));
}

{
  const { call } = fakeCall();
  const out = await deployToVercel({
    auth: AUTH, files: {}, projectName: "Rota",
    call: call as never, smoke: smokeOk as never, sleep: noSleep,
  });
  check("an empty project is refused before any call", [out.ok, out.shape], [false, "static"]);
}

// A static app must not get the api scaffold — there is no server to serve.
{
  const { call, sent } = fakeCall();
  let capturedSmokeOptions: unknown;
  const smoke = async (url: string, _fetcher?: unknown, options?: unknown) => {
    capturedSmokeOptions = options;
    return smokeOk(url);
  };
  await deployToVercel({
    auth: AUTH, files: { "src/App.tsx": "x" }, projectName: "Rota",
    call: call as never, smoke: smoke as never, sleep: noSleep, maxWaitMs: 1000,
  });
  const body = sent[0]?.args["requestBody"] as Record<string, unknown>;
  const uploaded = (body["files"] as Array<{ file: string }>).map((f) => f.file);
  ok("a frontend-only app gets no api entry", !uploaded.some((f) => f.startsWith("api/")));
  check("static deploy passes homepage-only smoke options", capturedSmokeOptions, { checkHealth: false, checkAuth: false });
}

// ── what the user is told ────────────────────────────────────────────────────

check(
  "a live app is one line with the link",
  formatDeployForUser({ ok: true, url: "https://x.vercel.app", shape: "hono" }),
  ["It's live on your Vercel: https://x.vercel.app"],
);

check(
  "a half-working deploy says so, and names what didn't answer",
  formatDeployForUser({
    ok: false,
    url: "https://x.vercel.app",
    shape: "hono",
    smoke: {
      url: "https://x.vercel.app",
      ok: false,
      checks: [
        { name: "Homepage", passed: true, latencyMs: 1 },
        { name: "API", passed: false, latencyMs: 2 },
      ],
      totalLatencyMs: 3,
    },
  }),
  [
    "It deployed to https://x.vercel.app, but it isn't answering properly yet.",
    "What didn't respond: API.",
    "The build succeeded, so this is about how the deployed app is wired rather than the code itself. Tell me and I'll look.",
  ],
);

check(
  "a failed deploy reassures that nothing was changed",
  formatDeployForUser({ ok: false, shape: "hono", error: "Vercel refused it." }),
  ["Vercel refused it.", "Nothing was changed in your project. Tell me and I'll try again."],
);

ok(
  "no user-facing line leaks the token or a file path",
  [
    ...formatDeployForUser({ ok: true, url: "https://x.vercel.app", shape: "hono" }),
    ...formatDeployForUser({ ok: false, shape: "hono", error: "nope" }),
  ].every((l) => !l.includes("tok") && !l.includes("src/")),
);


// ── The deploy token is its own credential (2026-10-21) ─────────────────────
// Vercel's MCP auth became OAuth, so ActiveMcpServer.authToken is null on every
// path. build.ts had been building the deploy context from that field, which
// meant deploy_app could never receive a token again while still being offered
// to the model. The REST deploy needs an account token; the MCP server wants
// OAuth. Two endpoints, two credentials.
{
  const build = readFileSync(new URL("../src/build/run-fast-build.ts", import.meta.url), "utf8");
  const integrations = readFileSync(new URL("../src/server/routes/integrations.ts", import.meta.url), "utf8");

  ok("the deploy token is read as its own credential", build.includes("getUserVercelDeployToken(userId)"));
  ok("and not from the MCP server record's authToken", !build.includes("vercelToken: vercelMcp.authToken"));
  ok("the context is only built when a token was found", build.includes("if (vercelDeployToken) {"));
  ok("a failed read is not fatal", build.includes("getUserVercelDeployToken(userId).catch(() => null)"));
  ok("the reader exists and unwraps the stored envelope", integrations.includes("export async function getUserVercelDeployToken") && integrations.includes("unwrapCreds(creds)"));
  ok("it accepts the key a static connection stored", integrations.includes('"vercel_token"'));
  ok("and falls back to the legacy table", integrations.includes("eq(userIntegrations.provider, \"vercel\")"));
  ok("a credential that cannot be read is logged without its value", integrations.includes('stage: "vercel_token_decrypt"'));
}

console.log(failures === 0 ? "\nAll deploy cases passed." : `\n${failures} case(s) failed.`);
if (failures > 0) process.exit(1);

// ── the response shape itself ────────────────────────────────────────────────
// Both forms must work. The MCP server wraps; the REST API does not, and a
// future MCP version may stop wrapping. Reading a field present at either
// depth costs nothing — assuming one depth cost a working deploy for five days.
{
  const { call } = fakeCall({ bare: true });
  const out = await deployToVercel({
    auth: AUTH, files: APP, projectName: "Rota",
    call: call as never, smoke: smokeOk as never, sleep: noSleep, maxWaitMs: 1000,
  });
  check("an UNWRAPPED response still deploys", [out.ok, out.url], [true, "https://rota.vercel.app"]);
}

// The exact payload the live Vercel MCP returned on 2026-10-16, trimmed. If
// this ever stops parsing, the integration is broken and the cases above —
// which use a shortened form of the same shape — may not notice.
{
  const live = JSON.stringify({
    result: {
      deployment: {
        id: "dpl_8TnvVfuGu7jKqsgstcQSQX5EmhXA",
        name: "deploy-probe-mvafdglk",
        url: "deploy-probe-mvafdglk-d82mk8efw.vercel.app",
        type: "LAMBDAS",
        state: "INITIALIZING",
        createdAt: 1792122402408,
        creator: { uid: "fCJ", username: "someone" },
        project: { id: "prj_VE1", name: "deploy-probe-mvafdglk", framework: "vite" },
        meta: {},
        alias: ["deploy-probe-mvafdg"],
      },
    },
  });
  const call = async (target: { mcpToolName: string }): Promise<string> =>
    target.mcpToolName === "create_deployment"
      ? live
      : JSON.stringify({ result: { deployment: { readyState: "READY", url: "deploy-probe-mvafdglk-d82mk8efw.vercel.app" } } });
  const out = await deployToVercel({
    auth: AUTH, files: { "src/App.tsx": "x" }, projectName: "deploy probe",
    call: call as never, smoke: smokeOk as never, sleep: noSleep, maxWaitMs: 1000,
  });
  check(
    "the REAL recorded Vercel response deploys",
    [out.ok, out.url],
    [true, "https://deploy-probe-mvafdglk-d82mk8efw.vercel.app"],
  );
}

// Next.js apps without API routes should be judged by the actual homepage,
// not by missing Hono-era endpoints.
{
  const homepageOnly = await runSmokeTests(
    "https://next-app.example",
    async (url) => ({ status: url.endsWith("/") ? 200 : 404, ok: url.endsWith("/") }),
    { checkHealth: false, checkAuth: false },
  );
  check("Next.js homepage-only smoke test passes without API routes", homepageOnly.ok, true);
  check("missing legacy API endpoints are not probed", homepageOnly.checks.map((entry) => entry.name), ["Homepage"]);
}

// A health response cannot independently prove database connectivity. The
// old implementation called /api/health twice and labelled the second request
// "DB connectivity" without knowing what the generated handler actually did.
{
  const requested: string[] = [];
  const checked = await runSmokeTests(
    "https://api-app.example",
    async (url) => {
      requested.push(new URL(url).pathname);
      return { status: 200, ok: true };
    },
    { checkHealth: true, checkAuth: true },
  );
  check(
    "each declared smoke endpoint is requested only once",
    requested.sort(),
    ["/", "/api/auth/login", "/api/health"],
  );
  check(
    "smoke results report only checks actually performed",
    checked.checks.map((entry) => entry.name),
    ["Homepage", "Health endpoint", "Auth endpoint"],
  );
  ok("a health response is not mislabeled as database connectivity", !checked.checks.some(entry => entry.name === "DB connectivity"));
}

// ── THE GATE, at the END of the file ─────────────────────────────────────
// It used to sit mid-file (or be missing), with assertions appended after it,
// so the last 7 case(s) here were counted and never checked: they printed a
// failure mark and the process exited 0, which means CI was green on a real
// regression. Found 2026-12-02 when two of them genuinely broke and the suite
// still passed. A check that cannot fail is not a check — so this goes last,
// and the success line below is conditional on it.
if (failures > 0) {
  console.error(`\n${failures} deploy case(s) failed.`);
  process.exit(1);
}
console.log("\nAll deploy cases passed.");
