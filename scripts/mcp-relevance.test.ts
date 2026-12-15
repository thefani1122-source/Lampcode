/**
 * Cases for MCP relevance and the per-dispatch tool ceiling. Run by `npm test`.
 *
 * The failure these exist for is build cbd7099d, 2026-10-17: a plain app build
 * was sent 283 tool definitions every round, the gateway returned zero events
 * on round 5, and the build died without ever writing src/App.tsx.
 *
 * The danger in fixing it is the opposite mistake — a filter so eager that
 * someone who says "push this to GitHub and deploy it" finds the tools missing.
 * So the keep cases are weighted at least as heavily as the drop cases, and the
 * decisive one is the regression itself: the exact 283-tool shape must come
 * back under the ceiling, and a build that asks for deploys must keep Vercel.
 */

import { readFileSync } from "node:fs";
import {
  MAX_MCP_TOOLS,
  PROVIDER_MAX_TOOLS,
  capMcpTools,
  fitToolBudget,
  serversForPrompt,
} from "../src/agents/mcp-relevance.js";
import type { ToolDefinition } from "../src/agents/model-gateway.js";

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

const srv = (slug: string) =>
  ({ slug, name: slug, url: `https://mcp.${slug}.com`, authToken: "t" }) as never;
const ALL = [srv("github"), srv("vercel"), srv("n8n"), srv("wordpress")];
const keptSlugs = (p: string) => serversForPrompt(p, ALL).kept.map((s) => (s as { slug: string }).slug);

// ── the failure, pinned ──────────────────────────────────────────────────────

// The exact request shape that produced the 283-tool round. Nothing in it
// points at a connected service, so nothing should ride along.
check(
  "a plain app build attaches no MCP server at all",
  keptSlugs("Build a complete, working issue tracker with login and a dashboard"),
  [],
);

check(
  "and the dropped list says which ones, for the log",
  serversForPrompt("Build a todo app", ALL).dropped,
  ["github", "vercel", "n8n", "wordpress"],
);

// ── the opposite mistake, pinned harder ──────────────────────────────────────

ok("naming a server keeps it", keptSlugs("deploy this to vercel").includes("vercel"));
ok("'push to github' keeps github", keptSlugs("push this to github").includes("github"));
ok("'create a repo' keeps github", keptSlugs("create a repo for this project").includes("github"));
ok("'commit' keeps github", keptSlugs("commit the changes").includes("github"));
ok("'deploy it' keeps every deploy server", keptSlugs("deploy it").includes("vercel"));
ok("'go live' counts as deploying", keptSlugs("make it go live").includes("vercel"));
ok("an automation request keeps n8n", keptSlugs("add an automation workflow").includes("n8n"));
ok("a wordpress request keeps wordpress", keptSlugs("sync posts to wordpress").includes("wordpress"));
ok("a stitch request keeps google-stitch", serversForPrompt("make a design with google stitch", [srv("google-stitch")]).kept.length === 1);
ok("a stitch typo request keeps google-stitch", serversForPrompt("mujhe google stich ka use kr k shoe site banao", [srv("google-stitch")]).kept.length === 1);

// The whole point: a request that wants both gets both, and still drops what
// it never mentioned.
check(
  "a repo + deploy request keeps exactly those two",
  keptSlugs("create a github repo, push the code, and deploy to vercel").sort(),
  ["github", "vercel"],
);

// A word that merely CONTAINS a hint must not trigger it. "prepublish" is a
// real word in a package.json conversation and means nothing about deploying.
ok("'prepublished' does not count as publish", !keptSlugs("the prepublished draft").includes("vercel"));

// ── the build's SHAPE, which does not read the prompt at all ─────────────────
//
// Build 320fe9cc, 2026-12-15. Prompt: "mujhe ik watches ka ecomm store bana k
// do". Log: `kept=[] dropped=[railway,sentry,linear,google-stitch,n8n,vercel,
// framer,cloudflare,notion,github,supabase]`. Eleven connected servers dropped
// on a fullstack e-commerce build, Supabase among them, and the model then had
// no database tools for the thing it was building.
//
// Note what this is NOT. It is not a Hinglish-vocabulary bug: an English prompt
// saying "build me a watch store" mentions a database exactly as little. A user
// names the product; the build knows the infrastructure. So the keep must come
// from the build, and these cases are written against prompts in BOTH forms so
// neither can be fixed by widening a word list.

const SUPA = [srv("supabase"), srv("vercel"), srv("github")];
const FULLSTACK = { fullstack: true, databaseAccess: "user-connected" };
const shapeKept = (p: string, shape = FULLSTACK) =>
  serversForPrompt(p, SUPA, shape).kept.map((s) => (s as { slug: string }).slug).sort();

check(
  "the exact regression: a Hinglish ecomm build keeps supabase",
  shapeKept("mujhe ik watches ka ecomm store bana k do"),
  ["supabase"],
);
check(
  "and the English form of the same prompt keeps it too",
  shapeKept("build me a watches ecommerce store"),
  ["supabase"],
);
check(
  "a prompt that mentions no infrastructure at all still keeps it",
  shapeKept("make a nice landing page with three sections"),
  ["supabase"],
);

// Narrowness, in both directions. Shape keeps the database category and
// NOTHING else — deploy_app is a native tool holding the Vercel token, so
// dropping the Vercel MCP server costs the build nothing.
ok(
  "shape does not keep deploy servers",
  !shapeKept("mujhe ik watches ka ecomm store bana k do").includes("vercel"),
);
ok(
  "shape does not keep repo servers",
  !shapeKept("mujhe ik watches ka ecomm store bana k do").includes("github"),
);

// A build with no data layer must not drag a database server along.
check(
  "a fullstack build with no database keeps nothing on shape's account",
  shapeKept("make a watches ecomm store", { fullstack: true, databaseAccess: "not-applicable" }),
  [],
);
check(
  "and a frontend-only build keeps nothing either",
  shapeKept("make a watches ecomm store", { fullstack: false, databaseAccess: "user-connected" }),
  [],
);

// The query path (build.ts:1340) passes no shape. Absent must mean "keep
// nothing on my account", never "keep everything" — a caller that cannot
// describe itself must not be able to widen the set.
check(
  "an absent shape keeps nothing it would not already have kept",
  serversForPrompt("mujhe ik watches ka ecomm store bana k do", SUPA).kept.length,
  0,
);
check(
  "an unconfirmed database still counts as a data layer",
  shapeKept("make a store", { fullstack: true, databaseAccess: "not-confirmed" }),
  ["supabase"],
);

// The reason is reported, so a log can say WHY a server rode along rather than
// leaving the next person to re-derive it (bite 25).
{
  const r = serversForPrompt("deploy this to vercel", SUPA, FULLSTACK);
  check("a named server reports 'named'", r.reasons["vercel"], "named");
  check("a shape-kept server reports 'shape'", r.reasons["supabase"], "shape");
  const k = serversForPrompt("commit the changes", SUPA, {});
  check("a keyword-kept server reports 'keyword'", k.reasons["github"], "keyword");
  ok("and it really was the hint, not the name", !/github/i.test("commit the changes"));
  check("and a dropped server has no reason", r.reasons["github"], undefined);
}

// ── the word-list gaps that were real in English too ────────────────────────
//
// `cms` carried "storefront" but not "store", "shop" or "ecomm" — so the
// commonest way anyone describes a shop matched nothing.
const CMS = [srv("shopify"), srv("wordpress")];
const cmsKept = (p: string) =>
  serversForPrompt(p, CMS).kept.map((s) => (s as { slug: string }).slug).length;
ok("'store' keeps the commerce servers", cmsKept("build an online store") > 0);
ok("'shop' keeps them", cmsKept("build a shop page") > 0);
ok("'ecomm' keeps them", cmsKept("ik ecomm site banao") > 0);
ok("'ecommerce' keeps them", cmsKept("an ecommerce site") > 0);
ok("'dukan' keeps them", cmsKept("mujhe ik dukan ki website chahiye") > 0);

// And the auth nouns are database signals, because auth needs tables.
ok("'login' is a database signal", serversForPrompt("add login", [srv("supabase")]).kept.length === 1);
ok("'signup' is a database signal", serversForPrompt("add a signup flow", [srv("supabase")]).kept.length === 1);

// But a hint must stay specific. Bare "user" appears in prompts that have
// nothing to do with a data layer, and keeping a server costs an MCP handshake
// on every dispatch — there is no cache (mcp-tool-classifier.ts).
ok(
  "bare 'users' is not a database signal",
  serversForPrompt("show users a friendly empty state", [srv("supabase")]).kept.length === 0,
);

// ── the ceiling ──────────────────────────────────────────────────────────────

const defs = (n: number, prefix: string): ToolDefinition[] =>
  Array.from({ length: n }, (_, i) => ({
    name: `${prefix}__tool_${i}`,
    description: "x",
    input_schema: { type: "object" as const },
  }));

check("a small list is untouched", capMcpTools("anything", defs(10, "github")).omitted, 0);
check("the same list keeps its order", capMcpTools("anything", defs(10, "github")).kept.length, 10);

{
  // Vercel alone is ~225 tools, which would re-create the original failure on
  // exactly the deploy build that asked for it.
  const r = capMcpTools("deploy to vercel", defs(225, "vercel"));
  check("225 tools are capped", r.kept.length, MAX_MCP_TOOLS);
  check("and the omitted count is honest", r.omitted, 225 - MAX_MCP_TOOLS);
}

{
  // Ranking: a tool whose name the request gestures at survives the cut even
  // when it would otherwise be far down the list.
  const list: ToolDefinition[] = [
    ...defs(MAX_MCP_TOOLS, "vercel"),
    { name: "vercel__create_deployment", description: "x", input_schema: { type: "object" } },
  ];
  const r = capMcpTools("create a deployment for this project", list);
  ok(
    "a tool the request names survives the cut",
    r.kept.some((d) => d.name === "vercel__create_deployment"),
  );
}

{
  // Stability matters: a list that reshuffles between rounds invalidates the
  // model's own sense of what it can call.
  const list = defs(200, "vercel");
  const a = capMcpTools("deploy", list).kept.map((d) => d.name);
  const b = capMcpTools("deploy", list).kept.map((d) => d.name);
  check("the same request produces the same list twice", a, b);
}

// No ranking signal must degrade to "keep the first N", never to "send all" —
// the whole failure was sending all.
{
  const r = capMcpTools("", defs(300, "vercel"));
  check("an empty prompt still caps", r.kept.length, MAX_MCP_TOOLS);
}

// ── The provider's TOTAL ceiling ────────────────────────────────────────────
// Measured 2026-12-08 from the product, three rounds in a row:
//   HTTP 400 Invalid 'tools': array too long. Expected an array with maximum
//   length 128, but got an array with length 159 instead.
// MAX_MCP_TOOLS is per category and capMcpTools is called twice, so MCP alone
// could send 160, and nothing counted the native tools at all.

check("the provider ceiling is the measured Azure limit", PROVIDER_MAX_TOOLS, 128);
check(
  "the per-category MCP cap alone cannot satisfy it",
  MAX_MCP_TOOLS * 2 > PROVIDER_MAX_TOOLS,
  true,
);

{
  // Production's shape on the day it broke: 54 native (12 + 39 + 3 self) and
  // enough MCP to reach 159.
  const native = defs(54, "native");
  const mcp = defs(105, "vercel");
  const r = fitToolBudget("build an invoicing app", native, mcp);
  check("the 159-tool request comes back inside the ceiling", r.tools.length <= PROVIDER_MAX_TOOLS, true);
  check("and it uses the whole ceiling rather than under-filling", r.tools.length, PROVIDER_MAX_TOOLS);
  check("every native tool survived", native.every((d) => r.tools.some((t) => t.name === d.name)), true);
  check("the omitted count is reported, not silent", r.omitted, 105 - (PROVIDER_MAX_TOOLS - 54));
}

{
  // The property that matters most. A build missing write_files does not
  // degrade — it fails while looking like a model problem.
  const native = defs(120, "native");
  const mcp = defs(400, "vercel");
  const r = fitToolBudget("deploy to vercel", native, mcp);
  check("natives are never traded away for MCP tools", r.tools.slice(0, 120).map((t) => t.name), native.map((t) => t.name));
  check("MCP gets exactly the remainder", r.tools.length - 120, PROVIDER_MAX_TOOLS - 120);
}

{
  // Natives alone over the ceiling is a different fault, and truncating them
  // would hide it behind an invented failure later in the build.
  const native = defs(200, "native");
  const r = fitToolBudget("anything", native, defs(10, "vercel"));
  check("natives over the ceiling are still returned whole", r.tools.length, 200);
  check("the overflow is reported so the cause can be named", r.nativeOverflow, 200 - PROVIDER_MAX_TOOLS);
  check("and no MCP tool is added on top of an already-full request", r.omitted, 10);
}

{
  const r = fitToolBudget("anything", defs(5, "native"), defs(5, "github"));
  check("a small request is untouched", r.tools.length, 10);
  check("nothing is reported omitted", r.omitted, 0);
  check("natives still come first", r.tools[0]?.name, "native__tool_0");
}

{
  // Budget spent on what the request actually gestures at, same ranking
  // capMcpTools already uses.
  // 127 natives leaves exactly ONE slot, so the case is about which tool wins
  // the ranking rather than about how many came back.
  const native = defs(127, "native");
  const mcp: ToolDefinition[] = [
    ...defs(40, "unrelated"),
    { name: "vercel__deploy_project", description: "x", input_schema: { type: "object" as const } },
    { name: "vercel__list_logs", description: "x", input_schema: { type: "object" as const } },
  ];
  const r = fitToolBudget("deploy the project", native, mcp);
  check("the one MCP slot goes to the tool the request names", r.tools.slice(127).map((t) => t.name), [
    "vercel__deploy_project",
  ]);
}

{
  // A repeated name is invalid to the provider and would spend the budget
  // twice on one tool.
  const dup = { name: "check_page", description: "x", input_schema: { type: "object" as const } };
  const r = fitToolBudget("anything", [dup, ...defs(3, "native")], [dup, ...defs(3, "github")]);
  check("a duplicated name is sent once", r.tools.filter((t) => t.name === "check_page").length, 1);
  check("the duplicate is counted", r.duplicates, 1);
  check("the native copy is the one kept", r.tools[0]?.name, "check_page");
}

{
  const r = fitToolBudget("anything", defs(10, "native"), defs(10, "github"), 10);
  check("an explicit max is honoured", r.tools.length, 10);
  check("with the max exactly filled by natives, every MCP tool is omitted", r.omitted, 10);
  check("and that is not reported as a native overflow", r.nativeOverflow, 0);
}

// ── The dispatcher actually applies it ──────────────────────────────────────
// Line-based stripping: the usual block-comment regex pairs a `/*` inside a
// string literal with a far-away `*/` and eats the file (bite 27).
{
  const raw = readFileSync(new URL("../src/agents/dispatcher.ts", import.meta.url), "utf8");
  const src = raw
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  check(
    "the stripper left dispatcher.ts roughly whole",
    src.length > raw.length * 0.4 && src.includes("fitToolBudget"),
    true,
  );
  check(
    "the round's tools come from the budget, not from a raw spread",
    /tools:\s*roundTools/.test(src),
    true,
  );
  check(
    // The ceiling must be the call's LAST ARGUMENT, not merely a string that
    // appears somewhere nearby. The first version of this case matched
    // `config.LLM_MAX_TOOLS` within 400 chars of `fitToolBudget(` and stayed
    // GREEN under a canary that deleted the argument, because the two logger
    // lines just below the call also name it (bite 27: when a source assertion
    // will not go red, suspect the assertion).
    "the budget is given the configured ceiling as its last argument",
    /fitToolBudget\([\s\S]{0,400}?config\.LLM_MAX_TOOLS,\s*\);/.test(src),
    true,
  );
  check(
    "no round builds its tool array by spreading TOOL_DEFINITIONS straight into the request",
    /tools:\s*enableTools[\s\S]{0,200}?\.\.\.TOOL_DEFINITIONS/.test(src),
    false,
  );
}

console.log(
  failures === 0 ? "\nAll MCP relevance cases passed." : `\n${failures} MCP relevance case(s) FAILED`,
);
process.exit(failures === 0 ? 0 : 1);
