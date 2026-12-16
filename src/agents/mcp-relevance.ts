import type { ActiveMcpServer } from "../server/routes/integrations.js";
import type { ToolDefinition } from "./model-gateway.js";

/**
 * Which connected MCP servers this build actually needs, and a ceiling on how
 * many of their tools ride along.
 *
 * MEASURED 2026-10-17, build cbd7099d. A plain "build me a full-stack app"
 * request was sent **283 tool definitions every round** — 21 GitHub writes, 95
 * Vercel writes, 28 GitHub reads, 130 Vercel reads — with the fourteen tools
 * that actually build an app (`write_files`, `edit_file`, `check_page` …) last
 * in the list. On round 5 the gateway returned nothing at all:
 *
 *     [stream] loop done: totalChunks=2 contentChunks=0 fullContentLen=0
 *
 * which CLAUDE.md names as ZERO events parsed. One second later the build died
 * with "The AI did not produce a valid src/App.tsx". The model never got to
 * write the one file the build required.
 *
 * This is new. Only GitHub was connected until 2026-10-16, when Vercel was
 * added — and Vercel alone brings ~225 tools. The cost shows up twice: in the
 * context that crowds out the work, and in the input tokens of every round.
 *
 * CLAUDE.md already held the principle, applied to the wrong half: Firecrawl
 * and Exa are deliberately kept off this gateway because "each costs a
 * discovery round trip plus its full tool list in every round's context". That
 * reasoning was never extended to the servers a user connects.
 *
 * WHAT THIS IS NOT. `build.ts` carries a comment saying the old upfront keyword
 * gate was removed so "the model decides that itself once these are attached".
 * That gate decided whether to FETCH, and fetching is a cheap local query. This
 * decides what to ATTACH to a dispatch, which is neither cheap nor local, and
 * it only ever removes servers that nothing in the request points at. A build
 * that mentions deploying, a repo, a push or a provider by name keeps
 * everything it mentioned.
 *
 * The safety net that makes this comfortable: `deploy_app` is a NATIVE tool
 * using the Vercel token directly, not MCP. Dropping the Vercel MCP server from
 * an unrelated build removes nothing the build could have used.
 */

/** Words that mean a category of server is genuinely in play. */
const CATEGORY_HINTS: Record<string, RegExp> = {
  deploy:
    /\b(deploy|deploys|deploying|deployment|redeploy|rollback|host|hosting|go\s*live|production|ship\s+it|publish)\b/i,
  repo: /\b(github|repo|repos|repository|git|push|commit|commits|branch|pull\s*request|prs?)\b/i,
  automation: /\b(n8n|zapier|make\.com|automation|automate|workflow|webhook|cron)\b/i,
  cms: /\b(wordpress|shopify|cms|storefront|store|shop|shopping|e-?comm(erce)?|dukaa?n)\b/i,
  design: /\b(stitch|stich|google\s*stitch|google\s*stich|framer|design|design\s*file|mockup|wireframe|ui\s*kit|prototype)\b/i,
  tracker: /\b(linear|jira|sentry|issue\s*tracker|bug\s*report)\b/i,
  payment: /\b(stripe|payment|payments|pay|checkout|billing|invoice|subscription|subscriptions|pricing|charge)\b/i,
  content: /\b(notion|wiki|doc|docs|documentation|note|notes|knowledge)\b/i,
  database: /\b(supabase|postgres|sql|db|database|databases|table|tables|schema|migration|migrations|mongo|mongodb|auth|login|signup|sign\s*up|account|accounts)\b/i,
};

/** Which category each known server belongs to. Unknown slugs match by name. */
const SERVER_CATEGORY: Record<string, keyof typeof CATEGORY_HINTS> = {
  vercel: "deploy",
  netlify: "deploy",
  railway: "deploy",
  cloudflare: "deploy",
  render: "deploy",
  github: "repo",
  gitlab: "repo",
  n8n: "automation",
  zapier: "automation",
  make: "automation",
  wordpress: "cms",
  shopify: "cms",
  stitch: "design",
  "google-stitch": "design",
  googlestitch: "design",
  stich: "design",
  "google-stich": "design",
  googlestich: "design",
  linear: "tracker",
  sentry: "tracker",
  jira: "tracker",
  stripe: "payment",
  notion: "content",
  supabase: "database",
  mongodb: "database",
};

/**
 * Ceiling on MCP tool definitions per dispatch, across every kept server.
 *
 * Even one relevant server can be enormous — Vercel's ~225 would re-create the
 * failure above on its own, on exactly the deploy build that asked for it. The
 * cap keeps the tools whose NAMES the request points at first, then fills, and
 * reports what it left out rather than silently shortening the list.
 */
export const MAX_MCP_TOOLS = 80;

function wordsOf(prompt: string): string[] {
  return (prompt.toLowerCase().match(/[a-z_]{3,}/g) ?? []).slice(0, 400);
}

/**
 * Keep a connected server only when the request points at it: by name, or by a
 * word that means its category is in play. Returns the dropped slugs so the
 * decision can be logged — a server that silently vanishes is the failure mode
 * this whole area keeps producing.
 */
/**
 * What the BUILD is, as opposed to what the prompt says it is.
 *
 * Every field is optional and absent means "do not keep anything on my
 * account" — a caller that cannot describe its shape must not accidentally
 * widen the set, and the query path (build.ts:1340) deliberately passes none.
 */
export interface BuildShape {
  /** This build writes a backend and a data layer, not just a page. */
  fullstack?: boolean;
  /**
   * The database gate's own reading (`PlanningBuildShape["databaseAccess"]`).
   * Anything but `"not-applicable"` means the app is meant to have tables.
   */
  databaseAccess?: string | undefined;
}

/**
 * Which categories the build's own shape puts in play, whatever the prompt says.
 *
 * WHY THIS EXISTS, measured 2026-12-15 on build 320fe9cc. The prompt was
 * "mujhe ik watches ka ecomm store bana k do" and the log read
 * `kept=[] dropped=[railway,sentry,linear,google-stitch,n8n,vercel,framer,
 * cloudflare,notion,github,supabase]` — all eleven connected servers dropped,
 * Supabase among them, on a fullstack e-commerce build that needs a database.
 *
 * The gate was working as written. The writing was wrong: it asks the PROMPT
 * whether a database is in play, and a prompt that says "store" never mentions
 * one — in English either. A user does not name the infrastructure; they name
 * the product. The build already knows the answer, so ask the build.
 *
 * Deliberately narrow. `deploy` is NOT kept on shape even on a build that will
 * deploy, because `deploy_app` is a native tool holding the Vercel token
 * directly (see the note at the top of this file) — dropping the Vercel MCP
 * server takes nothing away. Only `database` has the property that losing it
 * silently costs the model the ability to do what the build is for.
 */
function categoriesForShape(shape: BuildShape): Set<string> {
  const out = new Set<string>();
  if (shape.fullstack && shape.databaseAccess !== "not-applicable") out.add("database");
  return out;
}

/** Why a server survived, strongest first. Returned for the log, not for logic. */
export type KeepReason = "named" | "shape" | "keyword";

export function serversForPrompt(
  prompt: string,
  servers: ActiveMcpServer[],
  shape: BuildShape = {},
): { kept: ActiveMcpServer[]; dropped: string[]; reasons: Record<string, KeepReason> } {
  const kept: ActiveMcpServer[] = [];
  const dropped: string[] = [];
  const reasons: Record<string, KeepReason> = {};
  const shapeCategories = categoriesForShape(shape);

  for (const s of servers) {
    const slug = s.slug.toLowerCase();
    // Named outright — always keep, whatever the category rules say. Someone
    // who types "vercel" means Vercel even in a sentence about nothing else.
    const isStitch = slug === "google-stitch" || slug === "stitch" || slug === "googlestitch";
    const named = isStitch
      ? /\b(stitch|stich|google\s*stitch|google\s*stich)\b/i.test(prompt)
      : new RegExp(`\\b${slug.replace(/[^a-z0-9]/g, "\\$&")}\\b`, "i").test(prompt);
    const category = SERVER_CATEGORY[slug];
    // Shape is checked BEFORE the keyword hint, because it is the stronger
    // signal and the one that does not depend on the user's vocabulary.
    const byShape = category ? shapeCategories.has(category) : false;
    const byCategory = category ? CATEGORY_HINTS[category]!.test(prompt) : false;

    if (named || byShape || byCategory) {
      kept.push(s);
      reasons[s.slug] = named ? "named" : byShape ? "shape" : "keyword";
    } else {
      dropped.push(s.slug);
    }
  }

  return { kept, dropped, reasons };
}

/**
 * Trim MCP tool definitions to `MAX_MCP_TOOLS`, preferring the ones the request
 * actually gestures at.
 *
 * Native build tools are NOT passed through here — they are never the thing to
 * drop, and keeping them out of the ranking is what guarantees that.
 */
export function capMcpTools(
  prompt: string,
  defs: ToolDefinition[],
  max: number = MAX_MCP_TOOLS,
): { kept: ToolDefinition[]; omitted: number } {
  if (defs.length <= max) return { kept: defs, omitted: 0 };

  const words = new Set(wordsOf(prompt));
  const scored = defs.map((d, i) => {
    const parts = d.name.toLowerCase().split(/[^a-z]+/).filter((p) => p.length >= 3);
    const hits = parts.reduce((n, p) => n + (words.has(p) ? 1 : 0), 0);
    // `i` keeps the order stable among equal scores, so the same request
    // produces the same tool list twice — a list that reshuffles between
    // rounds would invalidate the model's own cache of what it can call.
    return { d, hits, i };
  });
  scored.sort((a, b) => b.hits - a.hits || a.i - b.i);

  return { kept: scored.slice(0, max).map((s) => s.d), omitted: defs.length - max };
}

/**
 * The provider's hard ceiling on how many tool definitions one request may
 * carry.
 *
 * MEASURED 2026-12-08, from the product, three rounds in a row:
 *
 *     HTTP 400: Invalid 'tools': array too long. Expected an array with
 *     maximum length 128, but got an array with length 159 instead.
 *     code: "array_above_max_length"
 *
 * `MAX_MCP_TOOLS` above is a ceiling PER CATEGORY and `capMcpTools` is called
 * twice — once for write proxies, once for reads — so MCP alone could send
 * 160, and more write definitions are appended AFTER that cap (`REST_WRITE_DEFS`,
 * `GITHUB_WRITE_DEFS`, `VERCEL_WRITE_DEFS`). Nothing anywhere added the native
 * tools to the total. The native floor is 51 (12 + 39) and 54 with
 * `SELF_TOOLS_ENABLED`, which is what production runs, so the budget left for
 * MCP is 74 — not the 160 the per-category caps allow.
 *
 * This is the same disease as bite #29: a budget that covers one step instead
 * of the whole operation. Two correct per-part limits still overflow the one
 * limit that is actually enforced, and the provider enforces it on the TOTAL.
 */
export const PROVIDER_MAX_TOOLS = 128;

/**
 * Fit the round's tool definitions into the provider's ceiling.
 *
 * NATIVE TOOLS ARE NEVER DROPPED. They are what the build is made of —
 * `write_files`, `check_page`, `edit_file` — and a build missing one of them
 * does not degrade, it fails while looking like a model problem. So the budget
 * is spent on natives first and MCP gets what is left, ranked by the same
 * relevance scoring `capMcpTools` already uses.
 *
 * If the natives ALONE exceed the ceiling, they are still returned whole and
 * `nativeOverflow` says by how much. Truncating them would turn a loud,
 * explainable 400 into a build that fails later for an invented reason; the
 * caller logs the overflow so the cause is named either way.
 *
 * Duplicate names are dropped, native first, because a repeated tool name is
 * itself invalid to the provider and would spend budget twice on one tool.
 */
export function fitToolBudget(
  prompt: string,
  native: readonly ToolDefinition[],
  mcp: readonly ToolDefinition[],
  max: number = PROVIDER_MAX_TOOLS,
): { tools: ToolDefinition[]; omitted: number; duplicates: number; nativeOverflow: number } {
  const seen = new Set<string>();
  const keptNative: ToolDefinition[] = [];
  for (const d of native) {
    if (seen.has(d.name)) continue;
    seen.add(d.name);
    keptNative.push(d);
  }
  const uniqueMcp: ToolDefinition[] = [];
  for (const d of mcp) {
    if (seen.has(d.name)) continue;
    seen.add(d.name);
    uniqueMcp.push(d);
  }
  const duplicates = native.length + mcp.length - keptNative.length - uniqueMcp.length;

  const budget = max - keptNative.length;
  if (budget <= 0) {
    return {
      tools: keptNative,
      omitted: uniqueMcp.length,
      duplicates,
      nativeOverflow: Math.max(0, keptNative.length - max),
    };
  }

  const { kept, omitted } = capMcpTools(prompt, uniqueMcp, budget);
  return { tools: [...keptNative, ...kept], omitted, duplicates, nativeOverflow: 0 };
}
