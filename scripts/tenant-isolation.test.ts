/**
 * Cross-tenant reads, from traffic the app already made. Run by `npm test`.
 *
 * The case these exist for: a generated app forgets `.eq("user_id", user.id)`,
 * and nothing else in this harness notices. Types compile, the page renders
 * the first ten rows, tests pass against a one-user fixture, and every
 * customer sees every other customer's orders.
 *
 * The negative cases matter as much as the positive ones here. A shared
 * collection legitimately carries many owners — a public feed, posts by many
 * authors — so a rule that shouts at every multi-owner response would be
 * noise, and noise is how a real finding gets scrolled past.
 */
import { readFileSync } from "node:fs";
import {
  findTenantLeaks,
  formatTenantLeaks,
  handlerScopesByOwner,
  ownerSpread,
} from "../src/verify/tenant-isolation.js";
import type { Exchange } from "../src/verify/http-shape.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const authed = (path: string, responseBody: unknown): Exchange =>
  ({ method: "GET", path, status: 200, hadAuth: true, responseBody });

const mixed = [{ id: 1, user_id: "u-a" }, { id: 2, user_id: "u-b" }, { id: 3, user_id: "u-a" }];
const mine = [{ id: 1, user_id: "u-a" }, { id: 2, user_id: "u-a" }];

// ═══ 1. Reading the rows ═══════════════════════════════════════════════════
{
  ok("two owners in one response are counted as two",
     ownerSpread(mixed)?.distinct === 2 && ownerSpread(mixed)?.field === "user_id",
     JSON.stringify(ownerSpread(mixed)));
  ok("one owner is counted as one", ownerSpread(mine)?.distinct === 1);
  ok("a field missing on SOME rows is not compared — that is a mixed response, not a leak",
     ownerSpread([{ id: 1, user_id: "a" }, { id: 2 }]) === null);
  ok("rows with no owner field at all yield nothing",
     ownerSpread([{ id: 1, title: "x" }, { id: 2, title: "y" }]) === null);
  ok("the more specific owner field wins over a denormalised one",
     ownerSpread([{ user_id: "a", org_id: "o" }, { user_id: "b", org_id: "o" }])?.field === "user_id");
}

// ═══ 2. Finding the collection wherever the framework put it ═══════════════
{
  const wrapped = findTenantLeaks([authed("/api/orders", { data: mixed })]);
  ok("a collection wrapped in `data` is read", wrapped.length === 1, JSON.stringify(wrapped));
  const results = findTenantLeaks([authed("/api/orders", { results: mixed, total: 3 })]);
  ok("a collection wrapped in `results` is read", results.length === 1);
  const bare = findTenantLeaks([authed("/api/orders", mixed)]);
  ok("a bare array is read", bare.length === 1);
  const strings = findTenantLeaks([authed("/api/tags", ["a", "b", "c"])]);
  ok("an array of strings is not treated as rows", strings.length === 0, JSON.stringify(strings));
  const single = findTenantLeaks([authed("/api/orders/1", { id: 1, user_id: "u-a" })]);
  ok("a single object is not a collection — one row cannot spread", single.length === 0);
}

// ═══ 3. What is NOT reported ═══════════════════════════════════════════════
{
  ok("an anonymous call is left to authz-probe — public data is not a tenancy bug",
     findTenantLeaks([{ method: "GET", path: "/api/posts", status: 200, hadAuth: false, responseBody: mixed }]).length === 0);
  ok("a non-2xx is not read",
     findTenantLeaks([{ method: "GET", path: "/api/orders", status: 403, hadAuth: true, responseBody: mixed }]).length === 0);
  ok("a POST is never read — this only looks at reads",
     findTenantLeaks([{ method: "POST", path: "/api/orders", status: 200, hadAuth: true, responseBody: mixed }]).length === 0);
  ok("one owner and no source to check produces no finding at all",
     findTenantLeaks([authed("/api/orders", mine)]).length === 0);
  const twice = findTenantLeaks([authed("/api/orders", mixed), authed("/api/orders", mixed)]);
  ok("the same endpoint is reported once", twice.length === 1, String(twice.length));
}

// ═══ 4. The static half, and what it changes ═══════════════════════════════
{
  const scoped = {
    "src/routes/orders.ts":
      `app.get("/orders", async (c) => {\n` +
      `  const { data } = await supabase.from("orders").select("*").eq("user_id", user.id);\n` +
      `  return c.json(data);\n});`,
  };
  const unscoped = {
    "src/routes/orders.ts":
      `app.get("/orders", async (c) => {\n` +
      `  const { data } = await supabase.from("orders").select("*");\n` +
      `  return c.json(data);\n});`,
  };

  ok("an owner filter in the handler is seen", handlerScopesByOwner("/api/orders", scoped) === true);
  ok("its absence is seen", handlerScopesByOwner("/api/orders", unscoped) === false);
  ok("a path no file serves is UNKNOWN, not unscoped — the difference is the whole point",
     handlerScopesByOwner("/api/invoices", scoped) === null,
     String(handlerScopesByOwner("/api/invoices", scoped)));

  const corroborated = findTenantLeaks([authed("/api/orders", mixed)], unscoped);
  ok("two owners AND no filter is exact — both halves agree",
     corroborated[0]?.confidence === "exact", JSON.stringify(corroborated[0]));
  ok("and it says the user is being shown other accounts' rows",
     /other accounts' rows/.test(corroborated[0]?.detail ?? ""));

  const contradicted = findTenantLeaks([authed("/api/orders", mixed)], scoped);
  ok("two owners WITH a filter present is only likely, and says to check the query",
     contradicted[0]?.confidence === "likely" && /check whether it applies/.test(contradicted[0]?.detail ?? ""),
     JSON.stringify(contradicted[0]));

  const unknown = findTenantLeaks([authed("/api/orders", mixed)], { "README.md": "hello" });
  ok("two owners with no handler found is likely, never exact",
     unknown[0]?.confidence === "likely", JSON.stringify(unknown[0]));

  const quiet = findTenantLeaks([authed("/api/orders", mine)], unscoped);
  ok("ONE owner but no filter is still reported — with one account it looks identical to correct",
     quiet.length === 1 && quiet[0]?.kind === "unscoped-collection-query" && quiet[0]?.confidence === "likely",
     JSON.stringify(quiet));
  ok("and it explains why one account cannot tell the difference",
     /second user's rows would have come back/.test(quiet[0]?.detail ?? ""));

  // REGRESSION. The first draft searched a 2,500-character window from the
  // first match. This repo's own src/server/routes/projects.ts contains no
  // "projects" string literal — its router is mounted elsewhere, so its routes
  // are declared as "/" and "/:id" — which made the match the FILENAME, anchored
  // the window at the top of the file, and missed the eq(projects.userId, ...)
  // that sits 3,260 characters in. It called correctly scoped code unscoped.
  {
    const far =
      `import { Hono } from "hono";\n` +
      `const app = new Hono();\n` +
      `// ${"filler. ".repeat(420)}\n` +
      `app.get("/", (c) => db.select().from(orders).where(eq(orders.userId, authUser.id)));\n`;
    ok("a scoping expression far down a file with no path literal is still found",
       handlerScopesByOwner("/api/orders", { "src/routes/orders.ts": far }) === true,
       `file is ${far.length} chars; scope is at ${far.indexOf("eq(orders.userId")}`);
    ok("and a correctly scoped handler therefore produces no finding",
       findTenantLeaks([authed("/api/orders", mine)], { "src/routes/orders.ts": far }).length === 0);
  }

  ok("client components are not searched for a server-side filter",
     handlerScopesByOwner("/api/orders", {
       "src/components/OrderList.tsx": `const mine = orders.filter(o => o.user_id === me.id)`,
     }) === null);
}

// ═══ 5. Python, which has no parser here ═══════════════════════════════════
{
  const py = {
    "main.py":
      `@app.get("/orders")\n` +
      `async def list_orders(user = Depends(current_user)):\n` +
      `    return db.query(Order).filter(Order.user_id == user.id).all()\n`,
  };
  ok("a Python owner filter is seen", handlerScopesByOwner("/api/orders", py) === true);
  ok("and its absence is seen",
     handlerScopesByOwner("/api/orders", { "main.py": `@app.get("/orders")\nasync def f():\n    return db.query(Order).all()\n` }) === false);
}

// ═══ 6. The report, including when it found nothing ════════════════════════
{
  const clean = formatTenantLeaks([]);
  ok("a clean result still prints the limit — silence here is not a pass",
     /LIMIT/.test(clean) && /CANNOT prove the opposite/.test(clean), clean);
  ok("and it says outright not to call isolation verified",
     /Do not report cross-user isolation as verified/.test(clean));
  ok("and it names what would be needed",
     /second real account/.test(clean));

  const report = formatTenantLeaks(findTenantLeaks([authed("/api/orders", mixed)]));
  ok("a finding names the endpoint and the count, never the owner values",
     /\/api\/orders/.test(report) && /2 DIFFERENT/.test(report) && !/u-a/.test(report) && !/u-b/.test(report),
     report);
  ok("the fix says where it belongs — not in the component",
     /filtering in the browser still sends every row/.test(report));
}

// ═══ 7. Wiring ═════════════════════════════════════════════════════════════
{
  const tool = readFileSync("src/agents/tools/check-authz.ts", "utf8");
  ok("check_authz runs the tenancy half", /findTenantLeaks\(exchanges, analysisFiles\(ctx\)\)/.test(tool));
  ok("and a failure there cannot lose the replay report",
     /try \{[\s\S]*formatTenantLeaks[\s\S]*\} catch/.test(tool));
  ok("and the fallback admits nothing was checked",
     /NOTHING here says whether one user can/.test(tool));
}

console.log(failures === 0 ? "\nAll tenant-isolation cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
