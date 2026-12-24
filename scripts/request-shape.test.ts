/**
 * What a build request carries, pinned (2026-12-24). Run by `npm test`.
 *
 * A captured request for the default build (Next.js, frontend only, nothing
 * connected) was 110,650 chars before the first round, and three things in it
 * were waste or wrong: six lookups for services that were not connected, the
 * whole prompt sent twice in the task, and a requirement telling a Next.js
 * build to write src/App.tsx and package.json. The e2e (`npm run e2e:web`,
 * scenario test-pass) checks the assembled request; these cases pin each
 * piece without a sandbox.
 */

import { readFileSync } from "node:fs";

const svc = await import("../src/agents/service-tools.js");
const { PromptBuilder } = await import("../src/agents/prompt-builder.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures++;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}
const strip = (src: string) => src.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");

// ── A. Lookups for services that are not connected ──────────────────────────
{
  const defs = ["write_files", "shopify_query", "wordpress_query", "twilio_query", "sendgrid_query", "mailchimp_query",
    "netlify_query", "github_query", "vercel_query", "supabase_query", "integrations_status"].map((name) => ({ name }));
  const none = svc.dropUnconnectedServiceTools(defs, undefined).map((d) => d.name);
  ok("with nothing connected, the six credential-only lookups are not offered",
    !none.some((n) => Object.keys(svc.CREDENTIAL_ONLY_SERVICE_TOOLS).includes(n)), none.join());
  ok("…and everything else is", ["write_files", "github_query", "vercel_query", "supabase_query", "integrations_status"].every((n) => none.includes(n)));
  const shop = svc.dropUnconnectedServiceTools(defs, { shopify: { adminApiAccessToken: "x", shopDomain: "a.myshopify.com" } }).map((d) => d.name);
  ok("a connected service's lookup IS offered", shop.includes("shopify_query") && !shop.includes("twilio_query"));
  ok("an empty credential record counts as not connected", !svc.dropUnconnectedServiceTools(defs, { netlify: {} }).some((d) => d.name === "netlify_query"));
  ok("the six are exactly the tools whose handler answers only from stored credentials",
    Object.values(svc.CREDENTIAL_ONLY_SERVICE_TOOLS).sort().join() === "mailchimp,netlify,sendgrid,shopify,twilio,wordpress");

  const rest = strip(readFileSync(new URL("../src/agents/tools/rest-queries.ts", import.meta.url), "utf8"));
  for (const [tool, slug] of Object.entries(svc.CREDENTIAL_ONLY_SERVICE_TOOLS)) {
    const handler = tool.replace(/_query$/, "") + "QueryHandler";
    const at = rest.indexOf(`export const ${handler}`);
    const body = at >= 0 ? rest.slice(at, at + 400) : "";
    ok(`${tool}'s handler really answers "not connected" without ${slug} credentials`,
      body.includes(`credsFor(ctx, "${slug}")`) && /if \(!creds\) return notConnected\(/.test(body));
  }

  const disp = strip(readFileSync(new URL("../src/agents/dispatcher.ts", import.meta.url), "utf8"));
  ok("the dispatcher filters every round's native tools with the dispatch's credentials",
    /const nativeDefs = dropUnconnectedServiceTools\(/.test(disp) &&
      /: allNativeDefs,\s*options\.serviceCredentials,\s*\)[;.]/.test(disp));  // `).filter(` — the sandbox-only drop chains after it
}

// ── B. The prompt goes once ─────────────────────────────────────────────────
{
  const builder = new PromptBuilder();
  const description = "FRONTEND BUILD:\nBuild a counter.\nUSER ACCEPTANCE CRITERIA — IMPLEMENT EVERY ITEM\n- a plus button";
  const ctx = { projectId: "p", userId: "u", mode: "fast" as const, prompt: description };
  const block = (builder as unknown as { buildTaskBlock(t: unknown, c: unknown): string }).buildTaskBlock({ description }, ctx);
  ok("when the prompt is the task's own text it is sent once", block.split("Build a counter.").length - 1 === 1, block);
  ok("…and the context line says where it is", /User prompt: as in ## Task above\./.test(block));
  const other = (builder as unknown as { buildTaskBlock(t: unknown, c: unknown): string }).buildTaskBlock(
    { description: "Fix the header." }, { ...ctx, prompt: "make the header blue" });
  ok("a prompt the task does not contain is still sent", other.includes("User prompt: make the header blue"));
  const empty = (builder as unknown as { buildTaskBlock(t: unknown, c: unknown): string }).buildTaskBlock(
    { description: "Fix the header." }, { ...ctx, prompt: "" });
  ok("an empty prompt is not read as 'already in the task'", !/as in ## Task above/.test(empty));
}

// ── C. A Next.js frontend build is told about Next.js files ─────────────────
{
  const build = strip(readFileSync(new URL("../src/build/run-fast-build.ts", import.meta.url), "utf8"));
  const at = build.indexOf("const requirements = isTokenOnlyEdit");
  const end = build.indexOf("recordUserPrompt(sessionId, prompt);", at);
  const chain = at >= 0 && end > at ? build.slice(at, end) : "";
  ok("the requirements chain is where it was", chain.length > 1000);
  const tail = chain.slice(chain.lastIndexOf(': fullstackFramework === "nextjs"'));
  ok("the new frontend-only branch asks which framework it is",
    chain.lastIndexOf(': fullstackFramework === "nextjs"') > chain.lastIndexOf("isFullstackBuild"));
  const nextLines = tail.slice(0, tail.indexOf("]"));
  ok("…and for Next.js names app/page.tsx and refuses the Vite files",
    nextLines.includes("app/page.tsx") && nextLines.includes("Do NOT generate src/App.tsx, src/index.tsx") && !nextLines.includes("Always include"));
  ok("…while React/Vite keeps its own lines", tail.includes("Always include src/App.tsx, src/index.tsx, and package.json."));
}

if (failures > 0) {
  console.error(`\n${failures} request-shape case(s) failed.`);
  process.exit(1);
}
console.log("\nAll request-shape cases passed.");
process.exit(0);
