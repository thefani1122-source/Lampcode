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
import {
  compareDeclaredObserved,
  findApiProblems,
  formatApiContract,
  formatApiProblems,
  formatClientMismatchWarning,
  formatContractMismatches,
} from "../src/verify/api-findings.js";
import { declaredApiShapes } from "../src/verify/declared-shape.js";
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
  // The PROPERTY: an empty answer has to say what would make it non-empty.
  // This matched `check_page` until 2026-12-09, when that tool was deleted (the
  // note in `tools.ts`) — and an empty result that tells the model to call a
  // tool it does not have is worse than one that says nothing, because the
  // model spends a round discovering that.
  ok("with no page check yet, it says what would produce one",
     /no pages have been opened/i.test(noRender) && /browser_interact|write/i.test(noRender),
     noRender);
  ok("and it does not name a tool that no longer exists",
     !/check_page|check_types|run_tests/.test(noRender), noRender);

  const noTraffic = await run({ lastRender: { report: { routes: [], unreachable: [] } } });
  ok("with no traffic, it does NOT read as a pass",
     noTraffic.includes("NO requests") && noTraffic.includes("not a pass"), noTraffic);
  ok("and it says what to do about it",
     /page sweep reached it/.test(noTraffic) && /browser_interact/.test(noTraffic), noTraffic);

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
  // Asserted as a PROPERTY, not as the exact call text. This is the third of
  // my own assertions in this work to pin source text and then break on a
  // harmless refactor, so: the sweep must reach the accumulator and must not
  // warn from one render's exchanges, whatever the intermediate variable is
  // called.
  ok("the sweep warns from the ACCUMULATOR, not from one report",
     shared.includes("ctx.apiTraffic?.value") &&
     /formatApiProblems\(/.test(shared) &&
     !/formatApiProblems\(report\.exchanges/.test(shared),
     "warning on the latest render alone would hide what the probe or a journey exposed");
  ok("and it compares the client's types against that same traffic",
     /compareDeclaredObserved\(/.test(shared) && /declaredApiShapes\(/.test(shared),
     "the render check is where a build cannot avoid seeing this");

  const journeyTool = read("agents/tools/browser-interact.ts");
  ok("the journey tool records too", journeyTool.includes("recordApiTraffic(ctx, report.exchanges"),
     "a journey is the only place a POST, PUT or DELETE contract is observed");

  const checkApi = read("agents/tools/check-api.ts");
  ok("check_api reads the accumulator", checkApi.includes("ctx.apiTraffic?.value"));
}

// ── WHAT THE CLIENT DECLARED IT EXPECTS ──────────────────────────────────
// Read from the client's own return types, which the prompt already insists on
// (API_BASE_CONTRACT), so the expectation is written down rather than inferred
// by chasing property accesses through components.
{
  const TYPES = `export interface Rider {
  id: number
  name: string
  email?: string
  bike: { make: string; year: number }
  tags: string[]
}
export type RiderList = Rider[]
export interface Node { id: number; child: Node }
`;
  const api = (body: string): Record<string, string> => ({
    "src/lib/types.ts": TYPES,
    "src/lib/api.ts": `import type { Rider, RiderList, Node } from "./types"\nconst API_BASE = ''\n${body}`,
  });
  const only = (body: string, key: string) => declaredApiShapes(api(body), key);
  const one = (body: string, key: string) => only(body, key)[0];

  {
    const d = one(`export async function getRiders(): Promise<Rider[]> {
  const r = await fetch(API_BASE + '/api/riders'); return r.json()
}`, "d1")!;
    ok("the prescribed pattern is read", d.fn === "getRiders" && d.method === "GET" && d.path === "/api/riders",
       JSON.stringify(d));
    ok("and the type is expanded in full, optionals and nesting included",
       formatShape(d.shape!) === "{ bike: { make: string, year: number }, email?: string, id: number, name: string, tags: string[] }[]",
       formatShape(d.shape!));
  }

  ok("a template path becomes the same thing an observed path does",
     one(`export async function g(id: number): Promise<Rider> {
  const r = await fetch(\`\${API_BASE}/api/riders/\${id}\`); return r.json()
}`, "d2")!.path === "/api/riders/:id");

  // A real bug, found by running this: `+ id` produced "/api/riders/" and so
  // matched no observed endpoint, which reported every by-id wrapper as
  // "never called" while its traffic sat right there.
  ok("a CONCATENATED id becomes :id too, not an empty segment",
     one(`export async function g(id: number): Promise<Rider> {
  const r = await fetch(API_BASE + '/api/riders/' + id); return r.json()
}`, "d3")!.path === "/api/riders/:id",
     one(`export async function g(id: number): Promise<Rider> {
  const r = await fetch(API_BASE + '/api/riders/' + id); return r.json()
}`, "d3b")!.path);

  ok("the method comes from the options object",
     one(`export async function c(): Promise<Rider> {
  const r = await fetch(API_BASE + '/api/riders', { method: 'post', body: '{}' }); return r.json()
}`, "d4")!.method === "POST");

  ok("a type alias resolves",
     formatShape(one(`export async function l(): Promise<RiderList> {
  const r = await fetch(API_BASE + '/api/l'); return r.json()
}`, "d5")!.shape!).endsWith("[]"));

  ok("no declared return type is reported as null, not guessed",
     one(`export async function u() {
  const r = await fetch(API_BASE + '/api/u'); return r.json()
}`, "d6")!.shape === null);

  ok("a call to another host is not an endpoint of this app",
     only(`export async function x(): Promise<string> {
  const r = await fetch('https://example.com/thing'); return r.text()
}`, "d7").length === 0);

  ok("Array<T> is a list",
     formatShape(one(`export async function a(): Promise<Array<Rider>> {
  const r = await fetch(API_BASE + '/api/a'); return r.json()
}`, "d8")!.shape!).endsWith("[]"));

  ok("Partial<T> makes every field optional",
     formatShape(one(`export async function p(): Promise<Partial<Rider>> {
  const r = await fetch(API_BASE + '/api/p'); return r.json()
}`, "d9")!.shape!).includes("id?: number"));

  // Record's KEYS are not knowable, so nothing can be compared field by field
  // and claiming otherwise would invent findings.
  ok("Record<K,V> is honestly unknown",
     formatShape(one(`export async function r2(): Promise<Record<string, number>> {
  const r = await fetch(API_BASE + '/api/r'); return r.json()
}`, "d10")!.shape!) === "unknown");

  ok("a recursive type terminates instead of hanging",
     formatShape(one(`export async function n(): Promise<Node> {
  const r = await fetch(API_BASE + '/api/n'); return r.json()
}`, "d11")!.shape!).includes("child"));

  ok("a union of literals is a scalar",
     formatShape(one(`export async function s(): Promise<'a' | 'b'> {
  const r = await fetch(API_BASE + '/api/s'); return r.json()
}`, "d12")!.shape!) === "string");

  // A helper's URL must not be attributed to its caller's return type.
  ok("a nested function's fetch is not credited to the outer one",
     only(`export async function outer(): Promise<Rider> {
  const inner = async () => { const q = await fetch(API_BASE + '/api/inner'); return q.json() }
  return (await inner()) as Rider
}`, "d13").every((d) => d.path !== "/api/inner" || d.fn !== "outer"));
}

// ── THE COMPARISON THAT CATCHES THE BUG ──────────────────────────────────
// Corrects the obvious pairing. Declared-vs-observed is nearly worthless:
// observed IS the result of running declared, so they cannot meaningfully
// disagree. Client-vs-observed is where apps break.
{
  const client = (ret: string, path = "/api/x"): Record<string, string> => ({
    "src/lib/api.ts":
      `const API_BASE = ''\nexport async function get(): Promise<${ret}> {\n` +
      `  const r = await fetch(API_BASE + '${path}'); return r.json()\n}\n`,
  });
  const compare = (ret: string, body: unknown, key: string, status = 200) =>
    compareDeclaredObserved(
      declaredApiShapes(client(ret), key),
      buildContract([{ method: "GET", path: "/api/x", status, responseBody: body }]),
    );
  const kinds = (ret: string, body: unknown, key: string) => compare(ret, body, key).map((m) => m.kind);

  // THE headline case.
  const wrapped = compare("{ id: number }[]", { results: [{ id: 1 }] }, "c1");
  ok("a client expecting a list from a server sending an object is caught",
     wrapped.some((m) => m.kind === "wrong-structure"), JSON.stringify(wrapped));
  ok("and it says what each side had",
     (wrapped.find((m) => m.kind === "wrong-structure")?.detail ?? "").includes("expects a list") &&
     (wrapped.find((m) => m.kind === "wrong-structure")?.detail ?? "").includes("results"),
     wrapped[0]?.detail);

  ok("a renamed field is caught",
     kinds("{ id: number; name: string }", { id: 1, fullName: "a" }, "c2").includes("missing-field"));
  ok("a wrong scalar type is caught",
     kinds("{ id: number }", { id: "one" }, "c3").includes("wrong-type"));
  ok("a null where the type does not allow one is caught",
     kinds("{ name: string }", { name: null }, "c4").includes("nullable-in-practice"));
  ok("and it is NOT also reported as a type mismatch, which would say it twice",
     !kinds("{ name: string }", { name: null }, "c5").includes("wrong-type"));

  // Silence where silence is right.
  ok("an OPTIONAL declared field absent from the response is not a finding",
     kinds("{ id: number; email?: string }", { id: 1 }, "c6").length === 0,
     JSON.stringify(kinds("{ id: number; email?: string }", { id: 1 }, "c6")));
  ok("an empty observed list says nothing about its rows",
     kinds("{ id: number }[]", [], "c7").length === 0);
  ok("an unknown declared type is not compared",
     kinds("Record<string, number>", { anything: 1 }, "c8").length === 0);
  ok("a matching contract produces nothing at all",
     kinds("{ id: number; name: string }", { id: 1, name: "a" }, "c9").length === 0);
  ok("extra fields the client does not read are not a complaint",
     kinds("{ id: number }", { id: 1, extra: "x", more: 2 }, "c10").length === 0);
  // The response never succeeded, which is reported by the traffic rules on
  // its own; comparing against an error body would produce nonsense.
  ok("a non-2xx response is not compared against the success type",
     compare("{ id: number }", { error: "nope" }, "c11", 500).length === 0);

  // Honest unverified, not a pass.
  const unexercised = compareDeclaredObserved(declaredApiShapes(client("{ id: number }", "/api/never"), "c12"), []);
  ok("a client call nothing exercised is reported as UNVERIFIED",
     unexercised.length === 1 && unexercised[0]!.kind === "never-exercised");
  ok("and the wording does not call it broken",
     (unexercised[0]!.detail ?? "").includes("UNVERIFIED"));

  // A field the client reads unconditionally that only some responses carry.
  const sometimes = compareDeclaredObserved(
    declaredApiShapes(client("{ id: number; name: string }"), "c13"),
    buildContract([
      { method: "GET", path: "/api/x", status: 200, responseBody: { id: 1, name: "a" } },
      { method: "GET", path: "/api/x", status: 200, responseBody: { id: 2 } },
    ]),
  );
  ok("a field present in only some responses is caught for an unconditional reader",
     sometimes.some((m) => m.kind === "missing-field" && m.detail.includes("absent from 1 of 2")),
     JSON.stringify(sometimes));
}

// ── the two reports ──────────────────────────────────────────────────────
{
  ok("nothing to say produces nothing", formatContractMismatches([]) === "");
  ok("and the inline warning too", formatClientMismatchWarning([]) === "");

  const mismatches = compareDeclaredObserved(
    declaredApiShapes({
      "src/lib/api.ts":
        "const API_BASE = ''\nexport async function get(): Promise<{ id: number }[]> {\n" +
        "  const r = await fetch(API_BASE + '/api/x'); return r.json()\n}\n" +
        "export async function unused(): Promise<{ id: number }> {\n" +
        "  const r = await fetch(API_BASE + '/api/unused'); return r.json()\n}\n",
    }, "f1"),
    buildContract([{ method: "GET", path: "/api/x", status: 200, responseBody: { results: [] } }]),
  );
  const report = formatContractMismatches(mismatches);
  ok("real mismatches come before the merely unexercised",
     report.indexOf("DID NOT SEND") < report.indexOf("NEVER CALLED"), report);
  ok("the unexercised section says it is not a failure", report.includes("not broken"));
  ok("the report explains why no other check sees this",
     report.includes("separate programs") && report.includes("rather than going over HTTP"));

  const inline = formatClientMismatchWarning(mismatches);
  ok("the inline warning is short enough to ride along", inline.length < 900, `${inline.length} chars`);
  ok("it excludes the unexercised, which are not warnings", !inline.includes("/api/unused"));
  ok("and it points at the tool with the rest", inline.includes("check_api"));
}

// ── An unannotated wrapper is not a contract-free one ────────────────────────
//
// The gate read the client's expectation only from a return type annotation,
// and nothing in this repo requires one — so a wrapper written without one
// gave the comparison nothing to do and the gate reported CLEAN on a real
// mismatch. Measured 2026-12-06 on the reported case: a client reading
// {movies, genres} against a server answering {trending, popular, topRated}
// produced two precise findings with an annotation and ZERO without.
//
// The fallback reads what the CALLERS read. These cases are mostly about it
// staying quiet when it should: a false finding here sends a repair loop after
// nothing, which is worse than the silence it replaces.

const HOME_TRAFFIC: Exchange[] = [{
  method: "GET", path: "/api/home", status: 200,
  responseBody: { trending: [], popular: [], topRated: [] },
}];

function usageMismatches(client: string, caller: string, key: string) {
  const files: Record<string, string> = {
    "src/lib/api.ts": `const API_BASE = "";\n${client}`,
    "src/pages/Home.tsx": caller,
  };
  const declared = declaredApiShapes(files, key);
  return {
    declared,
    mismatches: compareDeclaredObserved(declared, buildContract(HOME_TRAFFIC)),
  };
}

const UNANNOTATED = `export async function getHome() {
  const res = await fetch(\`\${API_BASE}/api/home\`);
  return res.json();
}`;

{
  // The reported case, exactly.
  const { declared, mismatches } = usageMismatches(
    UNANNOTATED,
    `import { getHome } from "../lib/api";
export default function Home() {
  const data = await getHome();
  return <div>{data.movies.length}{data.genres.length}</div>;
}`,
    "u-reported",
  );
  ok("an unannotated wrapper still yields a shape", declared[0]?.shape !== null);
  ok("and it is marked as coming from usage, not from a claim",
    declared[0]?.shapeSource === "usage");
  ok("the reported mismatch is now FOUND, not reported clean",
    mismatches.length === 2 &&
      mismatches.every((m) => m.kind === "missing-field") &&
      mismatches.map((m) => m.at).sort().join(",") === "genres,movies",
    JSON.stringify(mismatches));
  ok("the finding names what the response actually had",
    mismatches[0]?.detail.includes("popular, topRated, trending") === true);
}

{
  // Destructuring is the other common shape of the same read.
  const { mismatches } = usageMismatches(
    UNANNOTATED,
    `import { getHome } from "../lib/api";
export default function Home() {
  const { movies } = await getHome();
  return <div>{movies.length}</div>;
}`,
    "u-destructure",
  );
  ok("a destructured read is a read", mismatches.map((m) => m.at).join(",") === "movies",
    JSON.stringify(mismatches));
}

{
  const { mismatches } = usageMismatches(
    UNANNOTATED,
    `import { getHome } from "../lib/api";
export default async function Home() {
  return <div>{(await getHome()).movies.length}</div>;
}`,
    "u-direct",
  );
  ok("a direct read off the call is a read", mismatches.map((m) => m.at).join(",") === "movies",
    JSON.stringify(mismatches));
}

// ── Staying quiet ────────────────────────────────────────────────────────────

{
  // The client GUARDED the read. Absence is handled, so it is not a bug —
  // and a gate that complained here would be telling the author to fix
  // working defensive code.
  const { mismatches } = usageMismatches(
    UNANNOTATED,
    `import { getHome } from "../lib/api";
export default function Home() {
  const data = await getHome();
  return <div>{data.movies?.length ?? 0}</div>;
}`,
    "u-optional",
  );
  ok("an optional-chained read is not a missing field", mismatches.length === 0,
    JSON.stringify(mismatches));
}

{
  // The forms of "absence is handled" that are NOT an optional read of the
  // field itself. A first attempt checked `node.questionDotToken` and got
  // every one of these wrong: in `data.movies?.length` the optional token is
  // on `.length`, so the read of `movies` looks unguarded.
  for (const [label, expr] of [
    ["an optional consumption", "data.movies?.length ?? 0"],
    ["a nullish fallback", "(data.movies ?? []).length"],
    ["an or-fallback", "(data.movies || []).length"],
    ["an and-guard", "data.movies && data.movies.length"],
    ["a ternary guard", "data.movies ? data.movies.length : 0"],
    ["a negated test", "!data.movies ? 0 : data.movies.length"],
    ["an optional read of the field itself", "data?.movies"],
  ] as const) {
    const { mismatches } = usageMismatches(
      UNANNOTATED,
      `import { getHome } from "../lib/api";
export default function Home() {
  const data = await getHome();
  return <div>{${expr}}</div>;
}`,
      `u-handled-${expr}`,
    );
    ok(`${label} is not a missing field`, mismatches.length === 0, JSON.stringify(mismatches));
  }

  // And the unguarded forms must STILL be found, or the rule above has simply
  // turned the gate off.
  for (const [label, expr] of [
    ["a direct length read", "data.movies.length"],
    ["a map over it", "data.movies.map((m) => m)"],
  ] as const) {
    const { mismatches } = usageMismatches(
      UNANNOTATED,
      `import { getHome } from "../lib/api";
export default function Home() {
  const data = await getHome();
  return <div>{${expr}}</div>;
}`,
      `u-unguarded-${expr}`,
    );
    ok(`${label} is still a finding`, mismatches.map((m) => m.at).join(",") === "movies",
      JSON.stringify(mismatches));
  }
}

{
  const { mismatches } = usageMismatches(
    UNANNOTATED,
    `import { getHome } from "../lib/api";
export default function Home() {
  const { movies = [] } = await getHome();
  return <div>{movies.length}</div>;
}`,
    "u-default",
  );
  ok("a destructured default is not a missing field", mismatches.length === 0,
    JSON.stringify(mismatches));
}

{
  // The result is handed on whole. Nothing is known about any field of it, and
  // guessing would be inventing a contract.
  const { declared } = usageMismatches(
    UNANNOTATED,
    `import { getHome } from "../lib/api";
export default function Home() {
  const data = await getHome();
  return <Cards data={data} />;
}`,
    "u-whole",
  );
  ok("a result passed on whole says nothing about its fields",
    declared[0]?.shape === null && declared[0]?.shapeSource === null);
}

{
  // A same-named variable in a DIFFERENT function must not contribute: that
  // read is about something else entirely.
  const { mismatches } = usageMismatches(
    UNANNOTATED,
    `import { getHome } from "../lib/api";
export function Other({ data }: { data: { somethingElse: string } }) {
  return <div>{data.somethingElse}</div>;
}
export default function Home() {
  const data = await getHome();
  return <div>{data.movies.length}</div>;
}`,
    "u-scope",
  );
  ok("a same-named variable in another function is not this wrapper's result",
    mismatches.map((m) => m.at).join(",") === "movies", JSON.stringify(mismatches));
}

{
  // Usage knows NAMES, not types. A usage shape must never be able to produce
  // a wrong-type or nullable finding — those would be claims it cannot support.
  const traffic: Exchange[] = [{
    method: "GET", path: "/api/home", status: 200,
    responseBody: { movies: "not-a-list" },
  }];
  const files: Record<string, string> = {
    "src/lib/api.ts": `const API_BASE = "";\n${UNANNOTATED}`,
    "src/pages/Home.tsx": `import { getHome } from "../lib/api";
export default function Home() {
  const data = await getHome();
  return <div>{data.movies.length}</div>;
}`,
  };
  const m = compareDeclaredObserved(declaredApiShapes(files, "u-types"), buildContract(traffic));
  ok("a usage shape never claims a type", m.every((x) => x.kind !== "wrong-type"),
    JSON.stringify(m));
  ok("and a field that IS present produces nothing", m.length === 0, JSON.stringify(m));
}

{
  // An annotation is the stronger claim and still wins, so adding this
  // fallback cannot change an annotated wrapper's verdict.
  const files: Record<string, string> = {
    "src/lib/api.ts": `const API_BASE = "";
export interface Home { movies: string[] }
export async function getHome(): Promise<Home> {
  const res = await fetch(\`\${API_BASE}/api/home\`);
  return res.json();
}`,
    "src/pages/Home.tsx": `import { getHome } from "../lib/api";
export default function Home() {
  const data = await getHome();
  return <div>{data.genres.length}</div>;
}`,
  };
  const declared = declaredApiShapes(files, "u-annotation-wins");
  ok("an annotated wrapper is still read from its annotation",
    declared[0]?.shapeSource === "annotation");
  const m = compareDeclaredObserved(declared, buildContract(HOME_TRAFFIC));
  ok("so the annotation's field is what is checked, not the caller's",
    m.length === 1 && m[0]?.at === "movies", JSON.stringify(m));
}

console.log(failures === 0 ? "\nAll api-contract cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
