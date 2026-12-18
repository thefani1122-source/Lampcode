/**
 * The rules that only exist because of the framework. Run by `npm test`.
 *
 * Two things are asserted about every rule, not one. That it FIRES on the
 * broken shape is the easy half; that it stays SILENT on the correct shape is
 * the half that decides whether anyone keeps the check switched on. So each
 * rule below has a negative case written from the code a competent developer
 * would actually write, and several of those negatives exist because the first
 * draft of the rule failed them.
 */
import { readFileSync } from "node:fs";
import {
  findFrameworkGaps,
  formatFrameworkGaps,
  tallyFrameworkGaps,
  type FrameworkFinding,
  type FrameworkKind,
} from "../src/verify/framework-rules.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const kinds = (findings: readonly FrameworkFinding[]): FrameworkKind[] => findings.map((f) => f.kind);
const has = (findings: readonly FrameworkFinding[], kind: FrameworkKind): boolean =>
  findings.some((f) => f.kind === kind);
const only = (files: Record<string, string>, kind: FrameworkKind): FrameworkFinding[] =>
  findFrameworkGaps(files).filter((f) => f.kind === kind);

// ═══ Next.js: the server/client boundary ═══════════════════════════════════
{
  const broken = only({
    "app/checkout/CheckoutForm.tsx": [
      '"use client";',
      'import { useState } from "react";',
      "export function CheckoutForm() {",
      "  const [busy, setBusy] = useState(false);",
      "  const key = process.env.STRIPE_SECRET_KEY;",
      "  return <button onClick={() => setBusy(true)}>{key ? 'Pay' : 'Loading'}</button>;",
      "}",
    ].join("\n"),
  }, "secret-in-client");
  ok("a client component reading a server-only variable is reported", broken.length === 1,
     JSON.stringify(broken));
  ok("and the finding is exact, not a guess", broken[0]?.confidence === "exact");
  ok("the detail says it is UNDEFINED at runtime, not merely leaked",
     /undefined/.test(broken[0]?.detail ?? ""), broken[0]?.detail);
  ok("and names the public prefix that would make it legal",
     /NEXT_PUBLIC_STRIPE_SECRET_KEY/.test(broken[0]?.detail ?? ""));
  ok("it points at the right line", broken[0]?.line === 5, `line=${broken[0]?.line}`);
}
{
  // The same read, in a file that is NOT a client component. This is correct
  // code and the single most important negative case in the file.
  const findings = findFrameworkGaps({
    "app/api/pay/route.ts": [
      'import Stripe from "stripe";',
      "const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);",
      "export async function POST() { return Response.json({ ok: true }); }",
    ].join("\n"),
  });
  ok("the same variable read on the SERVER is not a finding", !has(findings, "secret-in-client"),
     JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({
    "app/page.tsx": [
      '"use client";',
      "export default function Page() {",
      "  const url = process.env.NEXT_PUBLIC_API_URL;",
      "  const mode = process.env.NODE_ENV;",
      "  return <div>{url}{mode}</div>;",
      "}",
    ].join("\n"),
  });
  ok("NEXT_PUBLIC_ and NODE_ENV in a client component are left alone",
     !has(findings, "secret-in-client"), JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({
    "src/components/Chart.tsx": [
      '"use client";',
      "export function Chart() {",
      "  const key = import.meta.env.VITE_PUBLIC_KEY;",
      "  const secret = import.meta.env.DATABASE_URL;",
      "  return <div>{key}{secret}</div>;",
      "}",
    ].join("\n"),
  });
  const found = findings.filter((f) => f.kind === "secret-in-client");
  ok("Vite's import.meta.env is read by the same rule, with the VITE_ prefix as the gate",
     found.length === 1 && found[0]!.line === 4, JSON.stringify(found));
  ok("and it suggests the VITE_ prefix, not the Next.js one",
     /VITE_DATABASE_URL/.test(found[0]?.detail ?? ""));
}
{
  // "use client" below an import is NOT a directive — it is a dead string
  // expression. The file is a Server Component and must be judged as one.
  const findings = findFrameworkGaps({
    "app/dash/page.tsx": [
      'import { useState } from "react";',
      '"use client";',
      "export default function Page() { const [n] = useState(0); return <div>{n}</div>; }",
    ].join("\n"),
  });
  ok('a "use client" placed after an import does not count as one',
     has(findings, "hook-in-server-component"), JSON.stringify(kinds(findings)));
}
{
  const findings = only({
    "app/profile/page.tsx": [
      '"use client";',
      'import fs from "node:fs";',
      "export default function Page() { return <div>{fs.readFileSync('/etc/passwd', 'utf8')}</div>; }",
    ].join("\n"),
  }, "server-only-in-client");
  ok("a node builtin imported by a client component is reported", findings.length === 1);
  ok("and the detail says the BUILD fails, which is what actually happens",
     /build fails/.test(findings[0]?.detail ?? ""));
}
{
  const findings = findFrameworkGaps({
    "src/lib/hash.ts": 'import crypto from "crypto";\nexport const id = () => crypto.randomUUID();',
    "src/components/Safe.tsx": '"use client";\nimport path from "path";\nexport const P = () => <i>{path.sep}</i>;',
  });
  ok("bare crypto and path are NOT treated as server-only — both are routinely polyfilled",
     !has(findings, "server-only-in-client"), JSON.stringify(kinds(findings)));
}
{
  const findings = only({
    "app/feed/page.tsx": [
      '"use client";',
      "export default async function Page() {",
      "  const data = await fetch('/api/feed').then((r) => r.json());",
      "  return <ul>{data.map((d: { id: string }) => <li key={d.id}>{d.id}</li>)}</ul>;",
      "}",
    ].join("\n"),
  }, "async-client-component");
  ok("an async default export in a client component is reported", findings.length === 1);
}
{
  const findings = findFrameworkGaps({
    "app/feed/page.tsx": [
      "export default async function Page() {",
      "  const rows = await db.query('select 1');",
      "  return <div>{rows.length}</div>;",
      "}",
    ].join("\n"),
  });
  ok("an async SERVER component is correct and not reported",
     !has(findings, "async-client-component"), JSON.stringify(kinds(findings)));
}
{
  const findings = only({
    "app/settings/page.tsx": [
      'import { useRouter } from "next/navigation";',
      "export default function Page() {",
      "  const router = useRouter();",
      "  return <button onClick={() => router.push('/')}>Home</button>;",
      "}",
    ].join("\n"),
  }, "hook-in-server-component");
  ok("a hook in an App Router entry file with no directive is reported", findings.length === 1);
  ok("and the fix names the better of the two options",
     /child component/.test(findings[0]?.detail ?? ""));
}
{
  // A shared component without "use client" that calls hooks is LEGAL when its
  // importers are client components. Deciding that needs the import graph, so
  // the rule deliberately stays inside app/ route files.
  const findings = findFrameworkGaps({
    "src/components/Counter.tsx": [
      'import { useState } from "react";',
      "export function Counter() { const [n, set] = useState(0); return <button onClick={() => set(n + 1)}>{n}</button>; }",
    ].join("\n"),
  });
  ok("a shared component using hooks outside app/ is not reported — it may be legal",
     !has(findings, "hook-in-server-component"), JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({
    "app/settings/page.tsx": [
      '"use client";',
      'import { useState } from "react";',
      "export default function Page() { const [n] = useState(0); return <div>{n}</div>; }",
    ].join("\n"),
  });
  ok("the same hooks WITH the directive are correct",
     !has(findings, "hook-in-server-component"), JSON.stringify(kinds(findings)));
}

// ═══ Express: registration order IS the semantics ══════════════════════════
{
  const findings = only({
    "server/index.ts": [
      'import express from "express";',
      'import { requireAuth } from "./auth.js";',
      "const app = express();",
      'app.get("/api/invoices", listInvoices);',
      'app.post("/api/invoices", createInvoice);',
      "app.use(requireAuth);",
      'app.get("/api/me", whoAmI);',
    ].join("\n"),
  }, "route-before-auth");
  ok("routes registered above an app-wide auth mount are reported", findings.length === 1,
     JSON.stringify(findings));
  ok("the two unprotected routes are NAMED, not counted",
     /GET \/api\/invoices \(line 4\)/.test(findings[0]?.detail ?? "") &&
     /POST \/api\/invoices \(line 5\)/.test(findings[0]?.detail ?? ""),
     findings[0]?.detail);
  ok("and the route registered AFTER the mount is not listed",
     !/\/api\/me/.test(findings[0]?.detail ?? ""));
  ok("confidence is 'likely' because the middleware NAME carries part of the evidence",
     findings[0]?.confidence === "likely");
}
{
  const findings = findFrameworkGaps({
    "server/index.ts": [
      'import express from "express";',
      "const app = express();",
      "app.use(requireAuth);",
      'app.get("/api/invoices", listInvoices);',
    ].join("\n"),
  });
  ok("auth mounted before the routes is correct", !has(findings, "route-before-auth"),
     JSON.stringify(kinds(findings)));
}
{
  // A guard mounted on a PREFIX protects that subtree wherever it sits, so
  // order does not decide it and the rule must not fire.
  const findings = findFrameworkGaps({
    "server/index.ts": [
      'import express from "express";',
      "const app = express();",
      'app.get("/health", () => {});',
      'app.use("/api/admin", requireAuth);',
      'app.get("/api/admin/users", listUsers);',
    ].join("\n"),
  });
  ok("a guard mounted on a path prefix is not an ordering finding",
     !has(findings, "route-before-auth"), JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({
    "server/index.ts": [
      'import express from "express";',
      "const app = express();",
      'app.get("/health", () => {});',
      "app.use(express.json());",
      "app.use(cors());",
      'app.get("/api/x", () => {});',
    ].join("\n"),
  });
  ok("ordinary middleware after a route is not an auth finding",
     !has(findings, "route-before-auth"), JSON.stringify(kinds(findings)));
}
{
  const findings = only({
    "server/app.js": [
      'const express = require("express");',
      "const app = express();",
      "app.use((err, req, res, next) => { res.status(500).json({ error: err.message }); });",
      'app.get("/api/x", handler);',
    ].join("\n"),
  }, "error-handler-first");
  ok("a 4-parameter error handler registered before the routes is reported",
     findings.length === 1, JSON.stringify(findings));
  ok("the detail names both lines so the move is obvious",
     /line 3/.test(findings[0]?.detail ?? "") && /line 4/.test(findings[0]?.detail ?? ""),
     findings[0]?.detail);
  ok("it is exact — four parameters is the DEFINITION of an error handler",
     findings[0]?.confidence === "exact");
}
{
  const findings = findFrameworkGaps({
    "server/app.js": [
      'const express = require("express");',
      "const app = express();",
      'app.get("/api/x", handler);',
      "app.use((err, req, res, next) => { res.status(500).end(); });",
    ].join("\n"),
  });
  ok("the same handler registered last is correct", !has(findings, "error-handler-first"),
     JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({
    "server/app.js": [
      'const express = require("express");',
      "const app = express();",
      "app.use((req, res, next) => { next(); });",
      'app.get("/api/x", handler);',
    ].join("\n"),
  });
  ok("a 3-parameter middleware before the routes is NORMAL, not an error handler",
     !has(findings, "error-handler-first"), JSON.stringify(kinds(findings)));
}
{
  // The app identifier is found from `express()`, not from being called "app".
  const findings = only({
    "server/api.ts": [
      'import express from "express";',
      "const api = express();",
      'api.get("/a", h);',
      "api.use(verifyJwt);",
    ].join("\n"),
  }, "route-before-auth");
  ok("an app named something other than 'app' is still recognized", findings.length === 1);
}
{
  const findings = findFrameworkGaps({
    "src/lib/store.ts": "const app = { get: (k: string) => k, use: (v: unknown) => v };\napp.get('x');\napp.use(authToken);",
  });
  ok("an unrelated object with get/use methods is not mistaken for Express",
     !has(findings, "route-before-auth"), JSON.stringify(kinds(findings)));
}

// ═══ One round trip per iteration ══════════════════════════════════════════
{
  const findings = only({
    "server/routes/orders.ts": [
      "export async function enrich(orders: Order[]) {",
      "  const out = [];",
      "  for (const order of orders) {",
      "    const customer = await db.query('select * from customers where id = $1', [order.customerId]);",
      "    out.push({ ...order, customer });",
      "  }",
      "  return out;",
      "}",
    ].join("\n"),
  }, "query-in-loop");
  ok("a query awaited inside a for-of loop is reported", findings.length === 1,
     JSON.stringify(findings));
  ok("the detail names the loop's line as well as the query's",
     /line 3/.test(findings[0]?.detail ?? ""), findings[0]?.detail);
  ok("and it is stated as a measurement with the fix, not as a verdict",
     /once per iteration/.test(findings[0]?.detail ?? "") &&
     /Promise\.all/.test(findings[0]?.detail ?? ""));
}
{
  const findings = only({
    "src/lib/sync.ts": [
      "export async function sync(ids: string[]) {",
      "  const rows = await Promise.all(ids.map(async (id) => prisma.user.findUnique({ where: { id } })));",
      "  return rows;",
      "}",
    ].join("\n"),
  }, "query-in-loop");
  ok("the same queries started together inside Promise.all are NOT reported",
     findings.length === 0, JSON.stringify(findings));
}
{
  const findings = only({
    "src/lib/sync.ts": [
      "export async function sync(ids: string[]) {",
      "  await Promise.all(ids.map(async (id) => {",
      "    const u = await prisma.user.findUnique({ where: { id } });",
      "    return u;",
      "  }));",
      "}",
    ].join("\n"),
  }, "query-in-loop");
  ok("an await INSIDE a Promise.all callback is concurrent and not reported",
     findings.length === 0, JSON.stringify(findings));
}
{
  const findings = only({
    "src/lib/load.ts": [
      "export async function load(ids: string[]) {",
      "  const users = await Promise.all(ids.map((id) => getUser(id)));",
      "  for (const p of users) { await p; }",
      "  return users;",
      "}",
    ].join("\n"),
  }, "query-in-loop");
  ok("awaiting an already-started promise in a loop is not a round trip",
     findings.length === 0, JSON.stringify(findings));
}
{
  const findings = only({
    "src/pages/Dashboard.tsx": [
      "async function loadAll(ids: string[]) {",
      "  const out = [];",
      "  for (const id of ids) {",
      "    const res = await fetch(`/api/items/${id}`);",
      "    out.push(await res.json());",
      "  }",
      "  return out;",
      "}",
    ].join("\n"),
  }, "query-in-loop");
  ok("a fetch awaited per iteration is the same bug over HTTP and is reported",
     findings.length === 1, JSON.stringify(findings));
  ok("and the detail says network request, not database query",
     /network request/.test(findings[0]?.detail ?? ""));
}
{
  const findings = only({
    "src/lib/each.ts": [
      "export async function run(ids: string[]) {",
      "  await Promise.all(ids.map(async (id) => { await supabase.from('t').delete().eq('id', id); }));",
      "  for (const id of ids) { await supabase.from('audit').insert({ id }); }",
      "}",
    ].join("\n"),
  }, "query-in-loop");
  ok("one file can hold both shapes and only the sequential one is reported",
     findings.length === 1 && findings[0]!.line === 3, JSON.stringify(findings));
}
{
  // The false positive that shaped the rule: `waitForServerReady` in
  // src/preview/e2b-service.ts polls one URL until the server answers. One
  // request per iteration is the POINT of that loop.
  const findings = findFrameworkGaps({
    "src/preview/ready.ts": [
      "export async function waitForServerReady(url: string) {",
      "  const deadline = Date.now() + 30_000;",
      "  while (Date.now() < deadline) {",
      "    try {",
      "      const res = await fetch(url, { method: 'GET' });",
      "      if (res.ok) return true;",
      "    } catch {}",
      "    await new Promise((r) => setTimeout(r, 500));",
      "  }",
      "  return false;",
      "}",
    ].join("\n"),
  });
  ok("a readiness poll in a while loop is not N+1 — it iterates over attempts, not rows",
     !has(findings, "query-in-loop"), JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({
    "src/lib/page.ts": [
      "export async function all() {",
      "  let cursor: string | null = 'start';",
      "  const rows = [];",
      "  while (cursor) {",
      "    const page = await db.query('select * from t where id > $1', [cursor]);",
      "    rows.push(...page.rows);",
      "    cursor = page.next;",
      "  }",
      "  return rows;",
      "}",
    ].join("\n"),
  });
  ok("cursor pagination is the CORRECT way to read a large table and is not reported",
     !has(findings, "query-in-loop"), JSON.stringify(kinds(findings)));
}
{
  const findings = only({
    "src/lib/index.ts": [
      "export async function index(rows: Row[]) {",
      "  for (let i = 0; i < rows.length; i += 1) {",
      "    await db.query('insert into idx values ($1)', [rows[i].id]);",
      "  }",
      "}",
    ].join("\n"),
  }, "query-in-loop");
  ok("a classic for loop bounded by .length IS walking a collection and is reported",
     findings.length === 1, JSON.stringify(findings));
}
{
  const findings = findFrameworkGaps({
    "src/lib/retry.ts": [
      "export async function retry(url: string) {",
      "  for (let attempt = 0; attempt < 3; attempt += 1) {",
      "    const res = await fetch(url);",
      "    if (res.ok) return res;",
      "  }",
      "  return null;",
      "}",
    ].join("\n"),
  });
  ok("a bounded retry loop is not reported — the bound is a count, not a collection",
     !has(findings, "query-in-loop"), JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({
    "src/lib/util.ts": [
      "export async function tick(n: number) {",
      "  for (let i = 0; i < n; i += 1) { await sleep(10); }",
      "}",
    ].join("\n"),
  });
  ok("an awaited call that is not a query or a request is not reported",
     !has(findings, "query-in-loop"), JSON.stringify(kinds(findings)));
}

// ═══ The CORS combination browsers refuse ══════════════════════════════════
{
  const findings = only({
    "server/index.ts": [
      'import cors from "cors";',
      'app.use(cors({ origin: "*", credentials: true }));',
    ].join("\n"),
  }, "credentialed-wildcard-cors");
  ok("wildcard origin together with credentials is reported", findings.length === 1);
  ok("and the detail explains why curl succeeds while the browser does not",
     /curl/.test(findings[0]?.detail ?? ""), findings[0]?.detail);
}
{
  const findings = findFrameworkGaps({
    "server/a.ts": 'app.use(cors({ origin: "*" }));',
    "server/b.ts": 'app.use(cors({ origin: ["https://app.example.com"], credentials: true }));',
  });
  ok("either half alone is a legitimate configuration",
     !has(findings, "credentialed-wildcard-cors"), JSON.stringify(kinds(findings)));
}
{
  const findings = only({
    "main.py": [
      "from fastapi.middleware.cors import CORSMiddleware",
      "app.add_middleware(",
      "    CORSMiddleware,",
      '    allow_origins=["*"],',
      "    allow_credentials=True,",
      '    allow_methods=["*"],',
      ")",
    ].join("\n"),
  }, "credentialed-wildcard-cors");
  ok("the Python form of the same mistake is reported", findings.length === 1);
  ok("as 'likely', because there is no Python parser here",
     findings[0]?.confidence === "likely");
}
{
  // Caught by this file's own first run: the fixture's explanatory comment
  // contained the pattern, and the rule read the comment as configuration.
  // That was the rule's bug, not the fixture's — a commented-out setting is
  // not a setting.
  const findings = findFrameworkGaps({
    "main.py": [
      "app.add_middleware(CORSMiddleware, allow_origins=['*'], allow_credentials=False)",
      "# allow_credentials=True   <- the old value, left as a note",
    ].join("\n"),
  });
  ok("a commented-out allow_credentials is not read as configuration",
     !has(findings, "credentialed-wildcard-cors"), JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({
    "main.py": [
      "app.add_middleware(CORSMiddleware, allow_origins=['*'], allow_credentials=False)",
      ...Array.from({ length: 12 }, () => "FILLER = 1"),
      "SOMETHING_ELSE = dict(allow_credentials=True)",
    ].join("\n"),
  });
  ok("two unrelated settings far apart are not read as one call",
     !has(findings, "credentialed-wildcard-cors"), JSON.stringify(kinds(findings)));
}

// ═══ FastAPI: blocking the event loop ══════════════════════════════════════
{
  const findings = only({
    "app/routes.py": [
      "@app.get('/weather/{city}')",
      "async def weather(city: str):",
      "    r = requests.get(f'https://api.example.com/{city}')",
      "    return r.json()",
    ].join("\n"),
  }, "blocking-call-in-async");
  ok("a blocking HTTP call inside an async FastAPI route is reported", findings.length === 1,
     JSON.stringify(findings));
  ok("the detail says the whole server stalls, not just this request",
     /not just this request/.test(findings[0]?.detail ?? ""), findings[0]?.detail);
  ok("and it offers BOTH fixes, including the plain `def` one",
     /httpx\.AsyncClient/.test(findings[0]?.detail ?? "") &&
     /plain `def`/.test(findings[0]?.detail ?? ""));
}
{
  const findings = findFrameworkGaps({
    "app/routes.py": [
      "@app.get('/weather/{city}')",
      "def weather(city: str):",
      "    r = requests.get(f'https://api.example.com/{city}')",
      "    return r.json()",
    ].join("\n"),
  });
  ok("the same call in a SYNC route is correct — FastAPI threadpools it",
     !has(findings, "blocking-call-in-async"), JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({
    "app/routes.py": [
      "@app.get('/weather/{city}')",
      "async def weather(city: str):",
      "    async with httpx.AsyncClient() as c:",
      "        r = await c.get(f'https://api.example.com/{city}')",
      "    return r.json()",
      "",
      "def helper():",
      "    return requests.get('https://example.com')",
    ].join("\n"),
  });
  ok("an async client in the route and a blocking call in a plain helper below it are both fine",
     !has(findings, "blocking-call-in-async"), JSON.stringify(kinds(findings)));
}
{
  // Dedent ends the function body. A blocking call in the NEXT function must
  // not be attributed to the async route above it.
  const findings = findFrameworkGaps({
    "app/routes.py": [
      "@app.get('/a')",
      "async def a():",
      "    return {'ok': True}",
      "",
      "def b():",
      "    time.sleep(5)",
      "    return 1",
    ].join("\n"),
  });
  ok("the body ends at the dedent, so the next function's call is not attributed to it",
     !has(findings, "blocking-call-in-async"), JSON.stringify(kinds(findings)));
}
{
  const findings = only({
    "app/routes.py": [
      "@router.post(",
      "    '/jobs',",
      "    status_code=201,",
      ")",
      "async def create_job(payload: JobIn):",
      "    time.sleep(2)",
      "    return payload",
    ].join("\n"),
  }, "blocking-call-in-async");
  ok("a decorator whose arguments wrap across lines still finds its def",
     findings.length === 1, JSON.stringify(findings));
}
{
  const findings = findFrameworkGaps({
    "tests/test_routes.py": [
      "@app.get('/x')",
      "async def x():",
      "    time.sleep(1)",
    ].join("\n"),
  });
  ok("Python test files are skipped", findings.length === 0, JSON.stringify(kinds(findings)));
}

// ═══ Reporting ═════════════════════════════════════════════════════════════
{
  const findings = findFrameworkGaps({
    "src/x.test.ts": "for (const id of ids) { await db.query('x'); }",
    "src/y.spec.tsx": "for (const id of ids) { await db.query('x'); }",
  });
  ok("TypeScript test files are skipped too", findings.length === 0, JSON.stringify(kinds(findings)));
}
{
  const findings = findFrameworkGaps({ "README.md": "use client\nprocess.env.SECRET" });
  ok("a non-code file is not parsed as one", findings.length === 0);
}
{
  const findings = findFrameworkGaps({
    "src/broken.tsx": '"use client";\nexport default function ( { { { ',
  });
  ok("a file that does not parse cleanly does not throw", Array.isArray(findings));
}
{
  // A secret must survive a file that is also full of loop queries: the cap is
  // per kind precisely so the loudest finding cannot bury the worst one.
  const files: Record<string, string> = {
    "app/pay/Form.tsx": '"use client";\nexport const F = () => <i>{process.env.STRIPE_SECRET_KEY}</i>;',
  };
  for (let i = 0; i < 20; i += 1) {
    files[`src/loop${i}.ts`] =
      `export async function f${i}(ids: string[]) {\n  for (const id of ids) { await db.query('x', [id]); }\n}`;
  }
  const findings = findFrameworkGaps(files);
  const loops = findings.filter((f) => f.kind === "query-in-loop");
  ok("the per-kind cap holds at 8", loops.length === 8, `loops=${loops.length}`);
  ok("and the single secret is still reported despite 20 noisier findings",
     has(findings, "secret-in-client"), JSON.stringify(kinds(findings)));
  ok("the severest kind is reported first", findings[0]?.kind === "secret-in-client");
}
{
  const tally = tallyFrameworkGaps([
    { kind: "query-in-loop", path: "a", line: 1, detail: "", confidence: "exact" },
    { kind: "query-in-loop", path: "b", line: 2, detail: "", confidence: "exact" },
    { kind: "secret-in-client", path: "c", line: 3, detail: "", confidence: "exact" },
  ]);
  ok("the tally counts per kind", tally["query-in-loop"] === 2 && tally["secret-in-client"] === 1,
     JSON.stringify(tally));
}
{
  const clean = formatFrameworkGaps([]);
  ok("a clean result LISTS what was checked, so it cannot be read as 'nothing to check'",
     /Next\.js server\/client boundary/.test(clean) && /Express middleware ordering/.test(clean),
     clean);
  const report = formatFrameworkGaps(findFrameworkGaps({
    "server/index.ts": 'import express from "express";\nconst app = express();\napp.get("/a", h);\napp.use(requireAuth);',
  }));
  ok("the report prints the confidence with every finding", /\[likely\] route-before-auth/.test(report),
     report);
  ok("and explains what the two confidence levels mean", /part of the evidence is a name/.test(report),
     report);
}

// ═══ Against this repository's own source ══════════════════════════════════
{
  // The rules must be quiet on real, working code. A pack that fires on the
  // codebase it ships in is a pack nobody will turn on.
  const files: Record<string, string> = {};
  const read = (relative: string): void => {
    files[relative] = readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
  };
  for (const relative of [
    "src/build/run-fast-build.ts",
    "src/agents/dispatcher.ts",
    "src/verify/wiring.ts",
    "src/verify/dead-code.ts",
    "src/preview/e2b-service.ts",
    "src/verify/framework-rules.ts",
  ]) read(relative);
  const findings = findFrameworkGaps(files);
  ok("the pack is quiet on six real files from this repo, framework-rules.ts included",
     findings.length === 0,
     findings.map((f) => `${f.kind} ${f.path}:${f.line}`).join("; "));
}

// ═══ The three surfaces it reaches ═════════════════════════════════════════
// A pack nothing calls is a pack that found nothing. Each of these asserts the
// call site exists, because the rules themselves passing proves only that they
// work when someone runs them.
{
  const read = (relative: string): string =>
    readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

  const reviewUnits = read("src/verify/review-units.ts");
  ok("prePass runs the framework pack, so a big review gets it per file",
     /for \(const f of findFrameworkGaps\(files\)\)/.test(reviewUnits));
  ok("and carries the line and the confidence into the finding",
     /line \$\{f\.line\} \[\$\{f\.confidence\}\]/.test(reviewUnits));

  const tool = read("src/agents/tools/find-wiring-gaps.ts");
  ok("the tool the model calls during a build returns the framework section",
     /findFrameworkGaps\(files\)/.test(tool) && /formatFrameworkGaps/.test(tool));
  ok("and only appends it when there is something to say",
     /framework\.length > 0/.test(tool));

  const build = read("src/build/run-fast-build.ts");
  ok("every build logs the pack, clean or not",
     /\[build\] framework-rules session=/.test(build));
  ok("and the counts reach the build record", /frameworkRules: frameworkTally/.test(build));
  ok("the record separates exact findings from likely ones",
     /exact: frameworkFindings\.filter/.test(build) && /likely: frameworkFindings\.filter/.test(build));

  const schema = read("src/db/schema.ts");
  ok("the outcome type has a field to hold them", /frameworkRules\?: \{/.test(schema));

  const tools = read("src/agents/tools.ts");
  ok("the tool's description tells the model what it now covers",
     /only bugs BECAUSE of the framework/.test(tools));
  ok("and what the two confidence levels mean",
     /`exact` means the code cannot do what it looks like it does/.test(tools));
}

console.log(failures === 0 ? "\nAll framework-rule cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
