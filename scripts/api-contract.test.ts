/**
 * The contract a running app actually has. Run by `npm test`.
 *
 * The bug being protected against is the one all three existing gates are
 * blind to: the frontend reads `res.data.items`, the backend answers
 * `{ results: [...] }`. The page renders, check_types passes because the
 * backend's type never crosses into the frontend, and the tests pass because a
 * test imports its module directly and never goes over HTTP. Three gates
 * green, app broken.
 *
 * So these cases are about what can be concluded from traffic ALONE, with no
 * OpenAPI document — because a model-written spec is one more thing that can be
 * wrong, and a spec disagreeing with the code says nothing about which is at
 * fault.
 */
import {
  buildContract,
  formatShape,
  mergeShapes,
  shapeOf,
  templatePath,
  type Exchange,
} from "../src/verify/http-shape.js";
import { findApiProblems, formatApiContract, formatApiProblems } from "../src/verify/api-findings.js";
import { parseRenderReport } from "../src/verify/render.js";
import { checkApiHandler } from "../src/agents/tools/check-api.js";
import type { ToolExecutionContext } from "../src/agents/tools.js";
import { recordApiTraffic } from "../src/agents/api-traffic.js";
import { readFileSync } from "node:fs";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}
const fmt = (value: unknown): string => formatShape(shapeOf(value));

// ── one value's shape ─────────────────────────────────────────────────────
ok("a string", fmt("x") === "string");
ok("a number", fmt(1) === "number");
ok("a boolean", fmt(true) === "boolean");
ok("null is a type, not an absence", fmt(null) === "null");
ok("an object", fmt({ id: 1, name: "a" }) === "{ id: number, name: string }");
ok("keys are sorted, so the same shape reads the same every time",
   fmt({ name: "a", id: 1 }) === "{ id: number, name: string }");
ok("a list of objects", fmt([{ id: 1 }, { id: 2 }]) === "{ id: number }[]");
ok("an empty list says so rather than guessing", fmt([]) === "[]");
ok("an empty object too", fmt({}) === "{}");
ok("nesting", fmt({ user: { id: 1 }, tags: ["a"] }) === "{ tags: string[], user: { id: number } }");

// Every element merged, not just the first: a second row with a null where the
// first had a string is the contract fact worth having.
// Exact expectations, not alternatives: a first draft of these two offered a
// choice of answers and so could not have caught a wrong one. The `[]` is part
// of the shape and was missing from both options it allowed.
ok("a list merges EVERY element, not only the first",
   fmt([{ id: 1, note: "a" }, { id: 2, note: null }]) === "{ id: number, note: null|string }[]",
   fmt([{ id: 1, note: "a" }, { id: 2, note: null }]));
ok("and a key missing from one element is marked optional",
   fmt([{ id: 1, note: "a" }, { id: 2 }]) === "{ id: number, note?: string }[]",
   fmt([{ id: 1, note: "a" }, { id: 2 }]));

// ── merging two observations ──────────────────────────────────────────────
ok("scalars union and sort",
   formatShape(mergeShapes(shapeOf("a"), shapeOf(null))) === "null|string");
ok("an object seen twice with the same keys has no optionals",
   formatShape(mergeShapes(shapeOf({ id: 1 }), shapeOf({ id: 2 }))) === "{ id: number }");
ok("a key present in one of two samples is optional",
   formatShape(mergeShapes(shapeOf({ id: 1, x: "a" }), shapeOf({ id: 2 }))) === "{ id: number, x?: string }");
ok("an object and an array become a union, not nonsense",
   formatShape(mergeShapes(shapeOf({ id: 1 }), shapeOf([1]))).includes("|"),
   formatShape(mergeShapes(shapeOf({ id: 1 }), shapeOf([1]))));
ok("merging is associative enough to be stable",
   formatShape(mergeShapes(mergeShapes(shapeOf({ a: 1 }), shapeOf({ a: 2 })), shapeOf({ a: 3 })))
     === "{ a: number }");
ok("deep nesting stops rather than recursing forever", (() => {
  let deep: unknown = 1;
  for (let i = 0; i < 40; i++) deep = { next: deep };
  const text = formatShape(shapeOf(deep));
  return text.length < 400 && text.includes("unknown");
})());

// ── one endpoint, not one per row ─────────────────────────────────────────
ok("a numeric id is templated", templatePath("/api/shifts/42") === "/api/shifts/:id");
ok("a uuid is templated",
   templatePath("/api/x/3f2504e0-4f89-11d3-9a0c-0305e82c3301") === "/api/x/:uuid");
ok("a long hex is templated", templatePath("/api/x/deadbeefdeadbeef12") === "/api/x/:token");
// The one that matters: a route NAME must survive, or /api/users/me and
// /api/users/42 collapse into one endpoint with two unrelated contracts.
ok("a route name is NOT templated", templatePath("/api/users/me") === "/api/users/me");
ok("nor a short word", templatePath("/api/orders/recent") === "/api/orders/recent");
ok("the root survives", templatePath("/") === "/");
ok("a trailing slash survives", templatePath("/api/x/42/") === "/api/x/:id/");

// ── folding traffic into a contract ───────────────────────────────────────
{
  const exchanges: Exchange[] = [
    { method: "get", path: "/api/shifts", status: 200, responseBody: [{ id: 1, name: "a" }] },
    { method: "GET", path: "/api/shifts", status: 200, responseBody: [{ id: 2, name: "b" }] },
    { method: "GET", path: "/api/shifts/7", status: 200, responseBody: { id: 7, name: "c" } },
    { method: "GET", path: "/api/shifts/8", status: 404, responseBody: { error: "gone" } },
    { method: "POST", path: "/api/shifts", status: 201, requestBody: { name: "d" }, responseBody: { id: 9 } },
  ];
  const contract = buildContract(exchanges);
  ok("the method is normalised, so get and GET are one endpoint",
     contract.filter((e) => e.path === "/api/shifts" && e.method === "GET").length === 1);
  ok("row ids fold into one endpoint",
     contract.some((e) => e.path === "/api/shifts/:id"), JSON.stringify(contract.map((e) => e.path)));
  ok("calls are counted",
     contract.find((e) => e.path === "/api/shifts" && e.method === "GET")?.calls === 2);
  ok("a request body is recorded",
     formatShape(contract.find((e) => e.method === "POST")!.request!) === "{ name: string }");
  // A 200 and a 404 are DIFFERENT contracts and must not be merged into one
  // shape, or every success looks like it might carry an `error` key.
  const byId = contract.find((e) => e.path === "/api/shifts/:id")!;
  ok("response shapes are kept PER STATUS",
     formatShape(byId.responses["200"]!) === "{ id: number, name: string }" &&
     formatShape(byId.responses["404"]!) === "{ error: string }",
     JSON.stringify(byId.responses));
}

// ── what the traffic says is wrong ────────────────────────────────────────
const problems = (exchanges: Exchange[]) => findApiProblems(buildContract(exchanges)).map((f) => f.kind);

ok("a 5xx is always a finding",
   problems([{ method: "GET", path: "/api/x", status: 500, responseBody: {} }]).includes("server-error"));

// The deceptive one: the dev server's SPA fallback answers 200 with index.html
// for a path the backend never defined. Status checks pass, the network tab
// looks clean, and the frontend's response.json() throws.
ok("a 2xx that is not JSON on an /api path is reported",
   problems([{ method: "GET", path: "/api/shifts", status: 200, responseNotJson: true }])
     .includes("html-for-json"));
ok("but the same thing on a PAGE path is not — that is just a page",
   !problems([{ method: "GET", path: "/dashboard", status: 200, responseNotJson: true }])
     .includes("html-for-json"));
ok("a 422 to a request the app made itself is reported",
   problems([{ method: "POST", path: "/api/x", status: 422, requestBody: { a: 1 }, responseBody: {} }])
     .includes("rejected-request"));
ok("an endpoint that never once returned 2xx is reported",
   problems([{ method: "GET", path: "/api/x", status: 404, responseBody: {} }])
     .includes("never-succeeded"));
ok("two different structures from one endpoint and status is reported",
   problems([
     { method: "GET", path: "/api/x", status: 200, responseBody: { a: 1 } },
     { method: "GET", path: "/api/x", status: 200, responseBody: [1, 2] },
   ]).includes("unstable-shape"));
ok("a field present in some responses and not others is reported",
   problems([
     { method: "GET", path: "/api/x", status: 200, responseBody: { id: 1, name: "a" } },
     { method: "GET", path: "/api/x", status: 200, responseBody: { id: 2 } },
   ]).includes("sometimes-missing-field"));
// Honesty, not a pass: an endpoint only ever seen returning [] has told us
// nothing about the shape of a row.
ok("an endpoint only ever seen returning [] is reported as unconfirmed",
   problems([{ method: "GET", path: "/api/x", status: 200, responseBody: [] }]).includes("empty-only"));
ok("ordinary healthy traffic produces nothing",
   problems([
     { method: "GET", path: "/api/x", status: 200, responseBody: [{ id: 1 }] },
     { method: "GET", path: "/api/x", status: 200, responseBody: [{ id: 2 }] },
   ]).length === 0,
   JSON.stringify(problems([
     { method: "GET", path: "/api/x", status: 200, responseBody: [{ id: 1 }] },
     { method: "GET", path: "/api/x", status: 200, responseBody: [{ id: 2 }] },
   ])));
ok("a 401 is not treated as a body disagreement",
   !problems([{ method: "GET", path: "/api/x", status: 401, responseBody: {} }]).includes("rejected-request"));

// ── the report ────────────────────────────────────────────────────────────
{
  // NO traffic must not read as a pass. It is the same distinction the gates
  // were taught: "could not run" is not "nothing to repair".
  const none = formatApiContract([]);
  ok("no traffic says so, and says it is not evidence",
     none.includes("No API traffic") && none.includes("NOT evidence"), none);

  const report = formatApiContract([
    { method: "GET", path: "/api/shifts", status: 200, responseNotJson: true },
    { method: "GET", path: "/api/ok", status: 200, responseBody: [{ id: 1 }] },
  ]);
  ok("problems come before the contract, because the end is not always read",
     report.indexOf("PROBLEMS") < report.indexOf("THE CONTRACT"), report);
  ok("the contract lists what was actually seen", report.includes("GET /api/ok"));
  ok("and a shape is shown", report.includes("{ id: number }[]"));
  ok("it says an absent endpoint proves nothing",
     report.includes("never called"), report);

  // The result passes through a 20,000 character cap, so a big app must not
  // fill it with correct schema and push the findings out.
  const many: Exchange[] = Array.from({ length: 200 }, (_, i) => ({
    method: "GET", path: `/api/thing${i}`, status: 200,
    responseBody: [{ id: 1, name: "x", createdAt: "t", nested: { a: 1, b: 2 } }],
  }));
  const big = formatApiContract(many);
  ok("a large app's report stays within the tool-result budget",
     big.length < 20_000, `${big.length} chars`);
  ok("and says how many endpoints it left out", big.includes("more endpoint(s) not shown"));
}

// ── crossing the sandbox boundary ────────────────────────────────────────
// `exchanges` is the one field carrying arbitrary nested JSON out of a sandbox
// whose contents a MODEL wrote, so a malformed record is dropped rather than
// trusted.
{
  const line = (payload: unknown): string =>
    `noise before\nLAMPCODE_RENDER:${JSON.stringify(payload)}\nnoise after`;

  const good = parseRenderReport(line({
    routes: [], unreachable: [],
    exchanges: [{ method: "GET", path: "/api/x", status: 200, responseBody: { id: 1 } }],
  }));
  ok("a well-formed exchange survives the parse", good?.exchanges?.length === 1,
     JSON.stringify(good?.exchanges));
  ok("and its body comes through", formatShape(shapeOf(good!.exchanges![0]!.responseBody)) === "{ id: number }");

  const messy = parseRenderReport(line({
    routes: [], unreachable: [],
    exchanges: [
      null,
      "a string",
      { path: "/api/x", status: 200 },                      // no method
      { method: "GET", status: 200 },                       // no path
      { method: "GET", path: "/api/x" },                    // no status
      { method: "GET", path: "/api/x", status: "200" },     // status not a number
      { method: "GET", path: "/api/ok", status: 204 },       // valid, no body
    ],
  }));
  ok("every malformed record is dropped, not guessed at",
     messy?.exchanges?.length === 1 && messy.exchanges[0]!.path === "/api/ok",
     JSON.stringify(messy?.exchanges));
  ok("a valid record with no body carries no body",
     messy!.exchanges![0]!.responseBody === undefined &&
     messy!.exchanges![0]!.responseNotJson === undefined,
     "a 204 observed nothing about shape, and claiming 'not JSON' would invent a finding");

  ok("exchanges not in the payload at all read as absent, not as empty",
     parseRenderReport(line({ routes: [], unreachable: [] }))?.exchanges === undefined,
     "an older script's report must be distinguishable from a run that made no requests");
  ok("a non-array exchanges field is ignored",
     parseRenderReport(line({ routes: [], unreachable: [], exchanges: "nope" }))?.exchanges === undefined);
}

// ── the warning that rides along with check_page ─────────────────────────
{
  ok("healthy traffic adds nothing to the render output",
     formatApiProblems([{ method: "GET", path: "/api/x", status: 200, responseBody: [{ id: 1 }] }]) === "");
  ok("no traffic adds nothing either", formatApiProblems([]) === "");
  const warned = formatApiProblems([{ method: "GET", path: "/api/x", status: 500, responseBody: {} }]);
  ok("a server error does get appended", warned.includes("500"), warned);
  ok("and it points at the tool that has the rest", warned.includes("check_api"), warned);
  // It rides along with a size-sensitive report, so it must stay small even
  // when everything is broken.
  const many = Array.from({ length: 80 }, (_, i) => ({
    method: "GET", path: `/api/x${i}`, status: 500, responseBody: {},
  }));
  const big = formatApiProblems(many);
  ok("a wholly broken app's warning stays short", big.length < 2_500, `${big.length} chars`);
  ok("and says how many it left out", big.includes("more; call check_api"));
}

// ── the tool's answers when it has nothing ───────────────────────────────
{
  const run = async (ctx: ToolExecutionContext): Promise<string> =>
    String(await checkApiHandler({}, ctx));

  const noRender = await run({});
  ok("with no page check yet, it says to run one", noRender.includes("check_page"), noRender);

  const noTraffic = await run({ lastRender: { report: { routes: [], unreachable: [] } } });
  ok("with no traffic, it does NOT read as a pass",
     noTraffic.includes("NO requests") && noTraffic.includes("not a pass"), noTraffic);
  ok("and it says what to do about it", noTraffic.includes("check_page visited"), noTraffic);

  // From the ACCUMULATOR, which is where check_api reads: a first version of
  // this case handed the traffic in on lastRender and went stale the moment
  // the three browser runs started pooling into one store.
  const withTraffic = await run({
    lastRender: { report: { routes: [], unreachable: [] } },
    apiTraffic: { value: [{ method: "GET", path: "/api/x", status: 200, responseNotJson: true }] },
  });
  ok("with traffic, it reports the contract and the problem",
     withTraffic.includes("PROBLEMS") && withTraffic.includes("not JSON"), withTraffic);
}

// ── the accumulator ──────────────────────────────────────────────────────
// Three browser runs see three different kinds of traffic, and a contract
// needs all of it: page loads give GETs, the journey and the interaction probe
// are the only things that ever make the app POST, PUT or DELETE. Reading only
// the latest run would make a contract forget every mutation the moment a page
// is checked again.
{
  const ex = (n: number): Exchange => ({ method: "GET", path: `/api/${n}`, status: 200 });

  const ctx: ToolExecutionContext = { apiTraffic: { value: [] } };
  recordApiTraffic(ctx, [ex(1), ex(2)]);
  recordApiTraffic(ctx, [ex(3)]);
  ok("traffic from separate runs accumulates", ctx.apiTraffic!.value.length === 3);
  recordApiTraffic(ctx, []);
  ok("an empty run changes nothing", ctx.apiTraffic!.value.length === 3);

  // A build that checks its pages ten times must not grow this ten times over.
  const many: ToolExecutionContext = { apiTraffic: { value: [] } };
  for (let i = 0; i < 20; i++) {
    recordApiTraffic(many, Array.from({ length: 60 }, (_, k) => ex(i * 60 + k)));
  }
  ok("it is bounded however many runs happen", many.apiTraffic!.value.length === 400,
     `${many.apiTraffic!.value.length} kept`);
  // The OLDEST go, not the newest: later runs carry the mutations, and a
  // page-load GET seen fifty times is the least useful record in the set.
  ok("and the OLDEST are the ones dropped",
     many.apiTraffic!.value[many.apiTraffic!.value.length - 1]!.path === "/api/1199",
     many.apiTraffic!.value[many.apiTraffic!.value.length - 1]!.path);

  // Must not throw on a path that never set one up.
  let threw = false;
  try { recordApiTraffic({}, [ex(1)]); } catch { threw = true; }
  ok("no store is a no-op, not a crash", !threw);
}

// ── the chain, end to end ────────────────────────────────────────────────
// Every link here is load-bearing and silent when broken: no store means
// recordApiTraffic does nothing, no recorder call means nothing is stored, and
// no reader means nothing is reported. Read as text because the dispatcher
// cannot be imported outside the server process (CLAUDE.md #9).
{
  const read = (path: string): string =>
    readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

  const dispatcher = read("agents/dispatcher.ts");
  ok("the dispatcher CREATES the store", /const apiTraffic: \{ value: Exchange\[\] \} = \{ value: \[\] \}/.test(dispatcher),
     "without it every recorder call silently does nothing");
  ok("and passes it into the tool context", /\n\s*apiTraffic,/.test(dispatcher));

  const shared = read("agents/tools/shared.ts");
  ok("the render sweep records its own traffic", shared.includes("recordApiTraffic(ctx, report.exchanges"));
  ok("and the interaction probe's", shared.includes("recordApiTraffic(ctx, probeTraffic)"));
  ok("the sweep warns from the ACCUMULATOR, not from one report",
     shared.includes("formatApiProblems(ctx.apiTraffic?.value"),
     "warning on the latest render alone would hide what the probe or a journey exposed");

  const journeyTool = read("agents/tools/browser-interact.ts");
  ok("the journey tool records too", journeyTool.includes("recordApiTraffic(ctx, report.exchanges"),
     "a journey is the only place a POST, PUT or DELETE contract is observed");

  const checkApi = read("agents/tools/check-api.ts");
  ok("check_api reads the accumulator", checkApi.includes("ctx.apiTraffic?.value"));
}

console.log(failures === 0 ? "\nAll api-contract cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
