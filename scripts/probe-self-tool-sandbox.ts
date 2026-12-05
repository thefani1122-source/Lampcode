/**
 * The three things a fake sandbox cannot prove — probed against a real one.
 *
 * `scripts/self-tools.test.ts` §19 covers the ORDER of a tool run against a
 * fake sandbox: limit before the command, restore in a `finally`, a refused
 * path, a non-zero exit read as a result, a timeout told apart from a crash.
 * What a fake cannot prove is that the real client behaves as its types say.
 * Three claims are still only typed, and the approval card leans on the first:
 *
 *   1. `updateNetwork` works on a sandbox that is ALREADY RUNNING, and the
 *      limit actually bites — "Internet: no" on the card means nothing unless
 *      a request from inside the sandbox fails.
 *   2. `allowOut` accepts a DOMAIN, not only a CIDR, so a manifest's named
 *      hosts can be enforced as written (the installed types say it does), AND
 *      that it is refused without `denyOut: ["ALL_TRAFFIC"]` — a requirement
 *      the types do not mention at all, which a live build found the hard way.
 *   3. An absolute-path `files.write` lands where asked, and the entry runs
 *      under `npx --no-install tsx` inside the tools root.
 *
 * WHAT THIS COSTS. No LLM is called, no build runs, nothing is written to the
 * database: this is one short-lived sandbox and a handful of commands — about a
 * minute of sandbox time. It needs `E2B_API_KEY` in the environment (and
 * `E2B_TEMPLATE_ID` if the default template is not the one to probe). It never
 * prints a credential, and the sandbox is killed in a `finally` so a crash
 * cannot leave one running.
 *
 *   E2B_API_KEY=... npx tsx scripts/probe-self-tool-sandbox.ts
 *
 * It deliberately does NOT import `e2b-service.ts` (CLAUDE.md bite #9 — that
 * module hangs outside the server process). It drives the SAME code a build
 * drives: `parseToolManifest` → `planToolRun` → `executeToolRun`, with the real
 * sandbox passed in where the test passes a fake. That is the whole point of
 * the seam: this file is short because the logic is already elsewhere.
 */

import { Sandbox } from "e2b";
import { parseToolManifest, SELF_TOOL_ROOT } from "../src/agents/tool-manifest.js";
import { planToolRun, materialisePaths, DENY_ALL_TRAFFIC } from "../src/verify/tool-run-plan.js";
import { executeToolRun, type ToolSandbox } from "../src/verify/tool-run-exec.js";

const TEMPLATE = process.env["E2B_TEMPLATE_ID"] ?? "lampcode-vite";
/** Short on purpose: even an uncaught throw reaps the sandbox within this. */
const SANDBOX_TIMEOUT_MS = 180_000;

/** The host the probe allows, and the one it must still be unable to reach. */
const ALLOWED_HOST = "example.com";
const DENIED_HOST = "api.github.com";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`✔ ${name}`);
    return;
  }
  failures += 1;
  console.log(`✘ ${name}`);
  if (detail) console.log(`    ${detail}`);
}

/** A reachability check from INSIDE the sandbox. Never throws; reports a word. */
const reachProbe = (host: string) =>
  `node -e "fetch('https://${host}',{signal:AbortSignal.timeout(8000)})` +
  `.then(r=>console.log('REACHED',r.status)).catch(()=>console.log('BLOCKED'))"`;

async function reaches(sandbox: Sandbox, host: string): Promise<boolean> {
  try {
    const r = await sandbox.commands.run(reachProbe(host), { timeoutMs: 25_000 });
    return (r.stdout ?? "").includes("REACHED");
  } catch (err) {
    // A thrown command here is not a reachability answer, so say so rather
    // than scoring it as "blocked" and calling the limit proven.
    console.log(`    (probe for ${host} could not run: ${String((err as Error)?.message ?? err)})`);
    return false;
  }
}

const MANIFEST = JSON.stringify({
  slug: "probe-echo",
  name: "Probe echo",
  description: "Reads its input file and writes a row count out. Used only by the sandbox probe.",
  runtime: "node",
  inputs: { rows: "number" },
  outputs: { rowCount: "number" },
  capabilities: { network: [ALLOWED_HOST], secrets: [], writes: "scratch" },
});

const ENTRY = `
import { readFileSync, writeFileSync } from "node:fs";
const args = JSON.parse(readFileSync("scratch/input.json", "utf-8"));
writeFileSync("scratch/output.json", JSON.stringify({ rowCount: Number(args.rows) * 2 }));
console.log("entry ran, rowCount=" + Number(args.rows) * 2);
`;
const SELF_TEST = `console.log("self-test ran");\n`;

async function main(): Promise<void> {
  if (!process.env["E2B_API_KEY"]) {
    console.log(
      "E2B_API_KEY is not set, so nothing was probed and nothing was spent.\n" +
      "Set it in the environment (never pasted into a chat) and run this again.",
    );
    process.exit(2);
  }

  const parsedManifest = parseToolManifest(MANIFEST);
  if (!parsedManifest.ok) throw new Error(`the probe's own manifest does not parse: ${parsedManifest.error}`);
  const manifest = parsedManifest.manifest;
  const paths = materialisePaths(manifest);
  const materialise = {
    [paths.manifest]: MANIFEST,
    [paths.entry]: ENTRY,
    [paths.test]: SELF_TEST,
  };

  console.log(`Creating a sandbox from template "${TEMPLATE}" …`);
  const sandbox = await Sandbox.create(TEMPLATE, { timeoutMs: SANDBOX_TIMEOUT_MS });
  console.log(`  sandbox ${sandbox.sandboxId}\n`);

  try {
    // Baseline. If the template has no egress to begin with, every "blocked"
    // below proves nothing, so this is checked FIRST and not assumed.
    const baseline = await reaches(sandbox, ALLOWED_HOST);
    ok("the sandbox can reach the internet before any limit is applied", baseline,
       "without this baseline a blocked request later is not evidence of anything");

    // Claim 1 and 3, through the real planner and the real run sequence.
    const testPlan = planToolRun(manifest, "test", {}, {});
    if (!testPlan.ok) throw new Error(`plan failed: ${testPlan.error}`);
    const testOut = await executeToolRun(sandbox as unknown as ToolSandbox, materialise, testPlan.plan, console);

    ok("an absolute-path files.write lands in the tools root and the entry runs under tsx",
       testOut.ran && testOut.exitCode === 0,
       `exitCode=${String(testOut.exitCode)} stderr=${testOut.stderr.slice(0, 400)}`);
    ok("the self-test ran with no internet, and updateNetwork reported success",
       testOut.networkEnforced,
       "if this is false the run was REFUSED rather than reported — see notRunReason");
    ok("the network was put back afterwards", testOut.restoreFailed === false);

    // Claim 1, the part that the approval card actually rests on: does a
    // limit applied to a RUNNING sandbox bite?
    await sandbox.updateNetwork({ allowInternetAccess: false });
    const blockedWhenOff = !(await reaches(sandbox, ALLOWED_HOST));
    ok('"Internet: no" is enforced, not just claimed',
       blockedWhenOff,
       "a request from inside the sandbox still succeeded after allowInternetAccess:false");

    // Claim 2, part one: the platform REFUSES an allowlist that denies nothing.
    // This is the 400 a live build paid to discover, and it is checked here so
    // that a future SDK which stops requiring the sentinel is noticed rather
    // than guessed at. The planner sends the sentinel either way, so a change
    // in this answer is information, not a break.
    let bareAllowlistRefused = false;
    try {
      await sandbox.updateNetwork({ allowInternetAccess: true, allowOut: [ALLOWED_HOST] } as never);
    } catch (err) {
      bareAllowlistRefused = /ALL_TRAFFIC/.test(String((err as Error)?.message ?? err));
    }
    ok("an allowOut with no denyOut is refused, naming ALL_TRAFFIC",
       bareAllowlistRefused,
       "if this now SUCCEEDS the platform changed: the sentinel is no longer required, and the planner could drop it");

    // Claim 2, part two: a DOMAIN in allowOut, which is what a manifest
    // declares, in the shape the planner actually sends.
    await sandbox.updateNetwork({
      allowInternetAccess: true,
      allowOut: [ALLOWED_HOST],
      denyOut: [DENY_ALL_TRAFFIC],
    } as never);
    const allowedReached = await reaches(sandbox, ALLOWED_HOST);
    const deniedBlocked = !(await reaches(sandbox, DENIED_HOST));
    ok("a named host in allowOut is reachable", allowedReached,
       `allowOut:["${ALLOWED_HOST}"] did not permit it — if this fails, the manifest's hosts need resolving to IPs first`);
    ok("and a host that was NOT named is still blocked", deniedBlocked,
       `${DENIED_HOST} was reachable under an allowlist that did not include it — the allowlist is not an allowlist`);

    // And the run path with a host declared, end to end.
    const runPlan = planToolRun(manifest, "run", { rows: 3 }, {});
    if (!runPlan.ok) throw new Error(`plan failed: ${runPlan.error}`);
    const runOut = await executeToolRun(sandbox as unknown as ToolSandbox, materialise, runPlan.plan, console);
    ok("an approved run passes its arguments through a file and comes back with output",
       runOut.ran && runOut.exitCode === 0 && /rowCount=6/.test(runOut.stdout),
       `stdout=${runOut.stdout.slice(0, 200)} stderr=${runOut.stderr.slice(0, 200)}`);

    const restored = await reaches(sandbox, DENIED_HOST);
    ok("the sandbox is left with its egress restored, not with the tool's limit",
       restored,
       "this is the one that silently affects every later step of the same build");

    // Housekeeping that a build also does.
    const listing = await sandbox.commands.run(`ls '${SELF_TOOL_ROOT}/probe-echo'`, { timeoutMs: 15_000 });
    console.log(`\n  tools root listing: ${(listing.stdout ?? "").trim().split("\n").join(" ")}`);
  } finally {
    await sandbox.kill().catch(() => {});
    console.log("  sandbox killed");
  }

  console.log(
    failures === 0
      ? "\nAll sandbox probes passed. The three typed-only claims are now measured."
      : `\n${failures} probe(s) failed — see above. Nothing in the product changes until these pass.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\nThe probe itself failed to run:", err);
  process.exit(1);
});
