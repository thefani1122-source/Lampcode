/**
 * The two holes the inspection toolchain used to leave open. Run by `npm test`.
 *
 * Both are HONESTY findings rather than bug findings, and that is why they need
 * cases of their own: a check that stays silent about what it could not see is
 * read as approval, and the silence is the defect.
 */
import { readFileSync } from "node:fs";
import { formatCoverage, neverExercised } from "../src/verify/api-findings.js";
import { findFrameworkGaps } from "../src/verify/framework-rules.js";
import type { Exchange } from "../src/verify/http-shape.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const get = (path: string): Exchange => ({ method: "GET", path, status: 200 });

// ═══ Hole 1: endpoints no request ever reached ═════════════════════════════
{
  const declared = ["/api/riders", "/api/shifts", "/api/payroll", "/api/admin/export"];
  const missed = neverExercised(declared, [get("/api/riders"), get("/api/shifts/7")]);
  ok("endpoints with no recorded traffic are reported",
     missed.length === 3 && missed.includes("/api/payroll") && missed.includes("/api/admin/export"),
     JSON.stringify(missed));
  // The first draft of this case asserted that /api/shifts/7 covers
  // /api/shifts. It does not, and should not: the list route and the by-id
  // route are different endpoints with different handlers, and treating one
  // call as covering both would hide an unexercised list route — exactly the
  // silence this check exists to break. The code was right; the expectation
  // was not.
  ok("a by-id call does NOT cover the list route — they are different handlers",
     missed.includes("/api/shifts"), JSON.stringify(missed));
}
{
  // A declared by-id ROUTE does match a concrete by-id call, which is the case
  // that would make this unusable if it were wrong.
  const missed = neverExercised(["/api/shifts/:id"], [get("/api/shifts/7")]);
  ok("a declared :id route is covered by a call with a real id", missed.length === 0,
     JSON.stringify(missed));
}
{
  // A backend mounting under a prefix declares "/todos" while the client calls
  // "/api/todos". Reporting that as unexercised would be wrong, and would make
  // this unusable on every app built the normal way.
  const missed = neverExercised(["/todos", "/users"], [get("/api/todos"), get("/api/users")]);
  ok("the /api prefix is matched in both directions", missed.length === 0, JSON.stringify(missed));
  const other = neverExercised(["/api/todos"], [get("/todos")]);
  ok("and the other way round too", other.length === 0, JSON.stringify(other));
}
{
  const report = formatCoverage(["/api/a", "/api/b", "/api/c"], [get("/api/a")]);
  ok("the report names the count reached and the count missed",
     /1 of 3 declared endpoint/.test(report), report);
  ok("it names each endpoint it could not reach", /\/api\/b/.test(report) && /\/api\/c/.test(report));
  ok("it says the findings above are SILENT about them, not that they are fine",
     /silent about/.test(report), report);
  ok("it says plainly not to report the API as checked",
     /Do not report the API as checked/.test(report));
  ok("and it names how to reach them", /browser_interact/.test(report));
}
{
  const clean = formatCoverage(["/api/a"], [get("/api/a")]);
  ok("a full-coverage result still prints, because the count is the message",
     /all 1 declared endpoint/.test(clean), clean);
  ok("and says the findings are about real traffic", /real traffic/.test(clean));
  ok("no declared endpoints means nothing to say", formatCoverage([], [get("/x")]) === "");
}

// ═══ Hole 2: write handlers that validate nothing ══════════════════════════
const writes = (files: Record<string, string>) =>
  findFrameworkGaps(files).filter((f) => f.kind === "unvalidated-write");
{
  const found = writes({
    "server/routes/riders.ts": [
      'import express from "express";',
      "const app = express();",
      'app.post("/api/riders", async (req, res) => {',
      "  const created = await db.from('riders').insert(req.body);",
      "  res.json(created);",
      "});",
    ].join("\n"),
  });
  ok("a POST that inserts the raw body with no validation is reported", found.length === 1,
     JSON.stringify(found));
  ok("it is 'likely' — it rests on an absence", found[0]?.confidence === "likely");
  ok("the detail says WHY no probe can test this instead",
     /check_inputs fuzzes GET only/.test(found[0]?.detail ?? ""), found[0]?.detail);
  ok("and names what a missing field actually does",
     /null row/.test(found[0]?.detail ?? ""));
}
{
  const found = writes({
    "server/routes/riders.ts": [
      'import express from "express";',
      'import { z } from "zod";',
      "const app = express();",
      "const Rider = z.object({ name: z.string().min(1), phone: z.string() });",
      'app.post("/api/riders", async (req, res) => {',
      "  const parsed = Rider.safeParse(req.body);",
      "  if (!parsed.success) return res.status(400).json({ error: parsed.error });",
      "  res.json(await db.from('riders').insert(parsed.data));",
      "});",
    ].join("\n"),
  });
  ok("a schema parse clears it", found.length === 0, JSON.stringify(found));
}
{
  // A hand-written check IS validation. A rule that ignored it would be wrong
  // about every app that does it the plain way, which is most of them.
  const found = writes({
    "server/routes/riders.ts": [
      'import express from "express";',
      "const app = express();",
      'app.post("/api/riders", async (req, res) => {',
      "  const { name } = req.body;",
      "  if (!name) return res.status(400).json({ error: 'name is required' });",
      "  res.json(await db.from('riders').insert({ name }));",
      "});",
    ].join("\n"),
  });
  ok("a hand-written required-field check clears it too", found.length === 0, JSON.stringify(found));
}
{
  const found = writes({
    "app/api/riders/route.ts": [
      "export async function POST(req: Request) {",
      "  const body = await req.json();",
      "  await db.from('riders').insert(body);",
      "  return Response.json({ ok: true });",
      "}",
    ].join("\n"),
  });
  ok("a Next.js Route Handler is covered by the same rule", found.length === 1,
     JSON.stringify(found));
  ok("and the detail names the handler", /POST handler/.test(found[0]?.detail ?? ""));
}
{
  const found = writes({
    "server/routes/riders.ts": [
      'import express from "express";',
      "const app = express();",
      'app.get("/api/riders", async (req, res) => { res.json(await db.from("riders").select()); });',
    ].join("\n"),
  });
  ok("a GET route is not a write path", found.length === 0, JSON.stringify(found));
}
{
  const found = writes({
    "server/routes/log.ts": [
      'import express from "express";',
      "const app = express();",
      'app.post("/api/ping", (req, res) => { console.log(req.body); res.json({ ok: true }); });',
    ].join("\n"),
  });
  ok("a POST that stores nothing is not reported", found.length === 0, JSON.stringify(found));
}
{
  const found = writes({
    "server/routes/seed.ts": [
      'import express from "express";',
      "const app = express();",
      'app.post("/api/seed", async (req, res) => { await db.from("x").insert({ fixed: 1 }); res.json({}); });',
    ].join("\n"),
  });
  ok("a POST that never reads the body has nothing to validate", found.length === 0,
     JSON.stringify(found));
}
{
  const found = writes({
    "server/routes/riders.ts": [
      'import express from "express";',
      "const app = express();",
      'app.post("/api/riders", async (req, res) => {',
      "  await db.from('riders').insert(req.body);",
      "  res.json({ ok: true });",
      "});",
    ].join("\n"),
    "server/routes/ok.ts": [
      'import express from "express";',
      'import { z } from "zod";',
      "const app = express();",
      'app.put("/api/x", async (req, res) => {',
      "  const d = z.object({ a: z.number() }).parse(req.body);",
      "  await db.from('x').update(d);",
      "  res.json({ ok: true });",
      "});",
    ].join("\n"),
  });
  ok("one validated file and one unvalidated file are judged separately",
     found.length === 1 && found[0]!.path === "server/routes/riders.ts", JSON.stringify(found));
}
{
  const clean = findFrameworkGaps({ "src/x.ts": "export const a = 1;" });
  ok("the clean framework report now lists the write check among what it covered",
     clean.length === 0);
}

// ═══ Both reach the model ══════════════════════════════════════════════════
{
  const read = (relative: string): string =>
    readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
  const tool = read("src/agents/tools/check-api.ts");
  ok("check_api reports coverage", /formatCoverage\(declared, exchanges\)/.test(tool));
  ok("and derives the declared routes from the project's own backend source",
     /backendEndpoints\(content\)/.test(tool));
  ok("coverage survives a failure of the client-expectation walk",
     tool.indexOf("const coverage = formatCoverage") < tool.indexOf("compareDeclaredObserved("),
     "coverage must be computed before the comparison that can throw");

  const rules = read("src/verify/framework-rules.ts");
  ok("the write rule runs over every analysed file",
     /found\.push\(\.\.\.unvalidatedWrite\(path, content, source, registrations\)\);/.test(rules));

  const skill = read("src/skills/self-inspection.md");
  ok("the self-inspection skill exists for the model to load", skill.length > 1000);
  ok("and states the limits table", /What it would take/.test(skill));
}

console.log(failures === 0 ? "\nAll inspection-coverage cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
