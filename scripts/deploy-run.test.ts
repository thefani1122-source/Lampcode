import { readFileSync } from "node:fs";
/**
 * Cases for the ONE deploy sequence — `src/deploy/run-deploy.ts` — and for the
 * two doors that use it. Run by `npm test`. Costs nothing: the security scan
 * and the Vercel upload are both injected, so nothing leaves this process.
 *
 * Three properties these protect.
 *
 * The first is that the gates FAIL CLOSED. `runSecurityChecks` can throw, and
 * a deploy that treated "the scan did not finish" as "the scan said yes" would
 * upload an app whose security status is unknown — to the user's own public
 * URL. So an unavailable scan is a refusal, and `deployToVercel` must not be
 * reached. This is the same doctrine as the checks card: a gate that did not
 * run is not a gate that passed.
 *
 * The second is that the two doors cannot DRIFT. Deploy used to be reachable
 * only by asking the model in chat; adding a button could easily have meant a
 * second copy of the security gate, and a copied gate is the kind where one
 * side gets the fix. So the source cases below assert that neither the tool
 * nor the route calls `deployToVercel` or the security scan itself.
 *
 * The third is that a refusal never looks like a success, and a deploy that
 * ran never looks like a refusal — including the case that makes every other
 * builder dishonest: Vercel returned a URL and the app does not answer.
 */
import {
  DEPLOY_REFUSED_STATUS,
  refusalCode,
  refusalSentences,
  runProjectDeploy,
  type DeployRefusal,
} from "../src/deploy/run-deploy.js";
import type { DeployInput, DeployOutcome } from "../src/deploy/vercel.js";
import type { SecurityCheck } from "../src/verify/security.js";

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

// ── Doubles ──────────────────────────────────────────────────────────────────

const APP = { "src/App.tsx": "export default function App() { return null; }" };

function cleanScan() {
  return async () => ({ ok: true as const, report: { checks: [] as SecurityCheck[] } as never });
}
function scanWithFinding(finding: Partial<SecurityCheck>) {
  return async () => ({
    ok: true as const,
    report: {
      checks: [
        { name: "x", status: "fail", severity: "critical", message: "secret in source", ...finding },
      ] as SecurityCheck[],
    } as never,
  });
}
function brokenScan() {
  return async () => ({ ok: false as const, error: new Error("workspace unreadable") });
}

function fakeDeploy(outcome: Partial<DeployOutcome> = {}) {
  const calls: DeployInput[] = [];
  const fn = async (input: DeployInput): Promise<DeployOutcome> => {
    calls.push(input);
    return { ok: true, url: "https://app.vercel.app", state: "READY", shape: "static", ...outcome };
  };
  return { fn, calls };
}

// ── Gate order ───────────────────────────────────────────────────────────────
// "Build the app first" beats "connect Vercel": telling someone to connect an
// account for an app that does not exist sends them to the wrong place.

{
  const deploy = fakeDeploy();
  const run = await runProjectDeploy({
    files: {}, projectId: "p", vercelToken: null, projectName: "n",
    deploy: deploy.fn, security: cleanScan() as never,
  });
  check("an empty project refuses on files, not on the missing token",
    run.ran === false ? run.refusal.kind : "ran", "no-files");
  check("and nothing was uploaded", deploy.calls.length, 0);
}

{
  let scanned = 0;
  const deploy = fakeDeploy();
  const run = await runProjectDeploy({
    files: APP, projectId: "p", vercelToken: null, projectName: "n",
    deploy: deploy.fn,
    security: (async () => { scanned++; return { ok: true, report: { checks: [] } } as never; }) as never,
  });
  check("no credential refuses before the scan runs",
    run.ran === false ? run.refusal.kind : "ran", "no-token");
  check("the security scan is not even started without a token", scanned, 0);
  check("and nothing was uploaded", deploy.calls.length, 0);
}

check(
  "a whitespace-only token is no token",
  (await runProjectDeploy({
    files: APP, projectId: "p", vercelToken: "   ", projectName: "n",
    deploy: fakeDeploy().fn, security: cleanScan() as never,
  })).ran === false ? "refused" : "ran",
  "refused",
);

// ── Fail closed ──────────────────────────────────────────────────────────────
// The property worth the whole module.

{
  const deploy = fakeDeploy();
  const run = await runProjectDeploy({
    files: APP, projectId: "p", vercelToken: "tok", projectName: "n",
    deploy: deploy.fn, security: brokenScan() as never,
  });
  check("a scan that could not complete is a REFUSAL, not a pass",
    run.ran === false ? run.refusal.kind : "ran", "security-unknown");
  check("nothing was sent to Vercel with an unknown security status", deploy.calls.length, 0);
  ok("and the user is told the status is unknown, not that it failed",
    refusalSentences({ kind: "security-unknown" }).join(" ").includes("unknown"));
}

{
  const deploy = fakeDeploy();
  const run = await runProjectDeploy({
    files: APP, projectId: "p", vercelToken: "tok", projectName: "n",
    deploy: deploy.fn, security: scanWithFinding({ message: "hardcoded API key" }) as never,
  });
  check("a critical finding blocks the deploy",
    run.ran === false ? run.refusal.kind : "ran", "security-blocked");
  check("nothing was uploaded", deploy.calls.length, 0);
  ok("the finding itself is named, so the user can fix it",
    run.ran === false &&
    refusalSentences(run.refusal).join("\n").includes("hardcoded API key"));
}

{
  // A low-severity note is not a blocker — only high and critical are, which is
  // `blockingSecurityFindings`' rule, asserted here so a stricter rule cannot
  // creep in and start blocking ordinary deploys.
  const deploy = fakeDeploy();
  const run = await runProjectDeploy({
    files: APP, projectId: "p", vercelToken: "tok", projectName: "n",
    deploy: deploy.fn,
    security: scanWithFinding({ severity: "low", status: "warn" }) as never,
  });
  check("a low-severity warning does not block a deploy", run.ran, true);
}

// ── What is actually scanned and uploaded ────────────────────────────────────

{
  let seen: string[] = [];
  const deploy = fakeDeploy();
  await runProjectDeploy({
    files: APP, projectId: "proj-1", vercelToken: "tok", projectName: "n",
    deploy: deploy.fn,
    security: (async (_id: string, reader: (id: string) => Promise<Map<string, string>>) => {
      seen = [...(await reader("proj-1")).keys()];
      return { ok: true, report: { checks: [] } } as never;
    }) as never,
  });
  // The build-time verdict describes the files as they were THEN. After a
  // follow-up edit those are not the files shipping, so the scan reads the
  // snapshot about to leave — not the workspace, not the old report.
  check("the scan reads the exact snapshot being deployed", seen, Object.keys(APP));
}

{
  const deploy = fakeDeploy();
  await runProjectDeploy({
    files: APP, projectId: "p", vercelToken: " tok ", projectName: "My App",
    deploy: deploy.fn, security: cleanScan() as never,
  });
  check("the token is trimmed before it is used", deploy.calls[0]?.auth.accessToken, "tok");
  check("the project name is passed through", deploy.calls[0]?.projectName, "My App");
  ok("teamId is absent, not undefined, when the user has no team",
    deploy.calls[0] !== undefined && !("teamId" in deploy.calls[0].auth));
}

{
  const deploy = fakeDeploy();
  await runProjectDeploy({
    files: APP, projectId: "p", vercelToken: "tok", teamId: "team_1", projectName: "n",
    deploy: deploy.fn, security: cleanScan() as never,
  });
  check("a team-scoped token carries its teamId", deploy.calls[0]?.auth.teamId, "team_1");
}

// ── A deploy that ran is reported as it is ───────────────────────────────────

{
  // The dishonest case every other builder ships: Vercel says READY, the URL
  // does not answer. `ran` is true because the upload happened; `ok` is false
  // because the app is not serving. Neither is allowed to hide the other.
  const deploy = fakeDeploy({ ok: false, url: "https://x.vercel.app", state: "READY" });
  const run = await runProjectDeploy({
    files: APP, projectId: "p", vercelToken: "tok", projectName: "n",
    deploy: deploy.fn, security: cleanScan() as never,
  });
  check("a failed-but-uploaded deploy still counts as having run", run.ran, true);
  check("and its ok stays false", run.ran === true ? run.outcome.ok : "n/a", false);
  check("while the URL is kept, so the user can look at it",
    run.ran === true ? run.outcome.url : null, "https://x.vercel.app");
}

// ── Refusal vocabulary ───────────────────────────────────────────────────────

{
  const kinds: DeployRefusal[] = [
    { kind: "no-files" },
    { kind: "no-token" },
    { kind: "security-unknown" },
    { kind: "security-blocked", blockers: [] },
  ];
  const codes = kinds.map(refusalCode);
  check("every refusal has its own code", new Set(codes).size, kinds.length);
  ok("no refusal is left without words",
    kinds.every((k) => refusalSentences(k).join("").trim().length > 0));
  ok("no refusal reads as a crash",
    kinds.every((k) => !/internal|unexpected|something went wrong/i.test(refusalSentences(k).join(" "))));
  check("a refusal is a 409 — the request was fine, the project is not deployable",
    DEPLOY_REFUSED_STATUS, 409);
}

// ── Anti-drift: both doors run the shared sequence ───────────────────────────
// These are source cases on purpose. The whole reason `run-deploy.ts` exists is
// that a second caller must not grow its own copy of the gate, and that is a
// fact about the FILES, not about any value a function returns.

const toolSrc = readFileSync("src/agents/tools/deploy-app.ts", "utf8");
const routeSrc = readFileSync("src/server/routes/deploy.ts", "utf8");

for (const [name, src] of [["the agent tool", toolSrc], ["the HTTP route", routeSrc]] as const) {
  ok(`${name} goes through runProjectDeploy`, src.includes("runProjectDeploy("));
  ok(`${name} does not call deployToVercel itself`, !src.includes("deployToVercel("));
  ok(`${name} does not run its own security scan`,
    !src.includes("runSecurityChecksSafely(") && !src.includes("blockingSecurityFindings("));
  ok(`${name} does not write its own refusal wording`,
    !/nothing to deploy yet|Deployment blocked/i.test(src));
}

// The model needs one fact the user does not: whether it may say "it's live".
ok("the tool tells the model when it may NOT claim success",
  toolSrc.includes("Do NOT describe this as deployed"));
ok("the tool tells the model when the deploy IS verified",
  toolSrc.includes("verified"));
ok("a refusal tells the model to stop rather than retry",
  toolSrc.includes("Do not try again"));

// The route must not record a deploy that never happened: overwriting
// `lastDeploy` with a refusal would erase a live URL from the user's UI.
const refusalThrow = routeSrc.indexOf("if (!run.ran)");
const firstUpdate = routeSrc.indexOf("db\n      .update(projects)");
ok("the route refuses before it records anything", refusalThrow > 0);
ok("the route records the deploy only after the refusal path has returned",
  firstUpdate > refusalThrow);
ok("the route merges settings instead of replacing them",
  routeSrc.includes("...((project.settings ?? {}) as ProjectSettings)"));
ok("the route answers 200 for a deploy that ran, whatever its outcome",
  /return c\.json\(\{[\s\S]*?\bok: outcome\.ok/.test(routeSrc));
ok("readiness reports an unreadable bucket as null, not as an empty project",
  routeSrc.includes("files === null ? null : Object.keys(files).length"));
// The credential must never reach the client. Checked on the response bodies
// themselves: `Boolean(token)` is a yes/no and is allowed, the token is not.
function jsonBodies(src: string): string[] {
  const out: string[] = [];
  const marker = "c.json({";
  for (let i = src.indexOf(marker); i !== -1; i = src.indexOf(marker, i + 1)) {
    let depth = 0;
    let end = i + marker.length - 1;
    for (; end < src.length; end++) {
      if (src[end] === "{") depth++;
      else if (src[end] === "}" && --depth === 0) break;
    }
    out.push(src.slice(i, end + 1));
  }
  return out;
}
{
  const bodies = jsonBodies(routeSrc);
  ok("both responses were found, so this case can actually fail", bodies.length === 2);
  ok("no response body carries the user's Vercel token",
    bodies.every((b) => !b.replace(/Boolean\(token\)/g, "").includes("token")));
}
ok("one deploy per project at a time", routeSrc.includes("DEPLOY_IN_PROGRESS"));

if (failures > 0) {
  console.error(`\n${failures} deploy-run case(s) failed.`);
  process.exit(1);
}
console.log("\nAll deploy-run cases passed.");
