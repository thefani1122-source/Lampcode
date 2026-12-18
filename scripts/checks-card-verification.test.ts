/**
 * The verification layer, on the card the USER reads. Run by `npm test`.
 *
 * CLAUDE.md has recorded the gap this closes for weeks — "None of this is
 * visible to a user today" — and a CTO reviewing the product independently
 * asked for the same thing: evidence-based completion reports. What was on the
 * card was page, types, tests, wiring, journey, schema and the audit. The
 * checks built from real traffic — the API contract, the authorization replay,
 * the input probe, tenancy — were not on it at all. The product's strongest
 * claims were the ones its user could not see.
 *
 * The rule these cases exist to defend is the card's founding one: a gate that
 * did not run is `skip`, never `pass`. These four are tools the MODEL chooses
 * to call, so "nobody checked" is the common outcome, and rounding it up to a
 * tick would be exactly the lie the whole audit was built to catch.
 */
import { readFileSync } from "node:fs";
import { buildChecksCard, type ChecksInput } from "../src/verify/checks-card.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const base: ChecksInput = { checkPage: "pass", checkTypes: "pass", checkTests: "none" };
const card = (over: Partial<ChecksInput> = {}) => buildChecksCard({ ...base, ...over });
const row = (over: Partial<ChecksInput>, id: string) => card(over).rows.find((r) => r.id === id);

const ran = {
  api: { called: true, mismatches: 0, endpointsMissed: 0 },
  authz: { called: true, openEndpoints: 0, probed: 5 },
  inputs: { called: true, findings: 0, probed: 4 },
  tenancy: { called: true, findings: 0 },
};
const none = {
  api: { called: false, mismatches: 0, endpointsMissed: 0 },
  authz: { called: false, openEndpoints: 0, probed: 0 },
  inputs: { called: false, findings: 0, probed: 0 },
  tenancy: { called: false, findings: 0 },
};

// ═══ 1. A check nobody ran is never a pass ═════════════════════════════════
{
  const rows = card({ verification: none }).rows;
  for (const id of ["api", "authz", "inputs"]) {
    const r = rows.find((x) => x.id === id);
    ok(`${id}: not run reads as "not checked", never as a tick`,
       r?.status === "skip" && r?.detail === "not checked", JSON.stringify(r));
  }
  ok("no row claims to have passed when nothing ran",
     !rows.some((r) => ["api", "authz", "inputs", "tenancy"].includes(r.id) && r.status === "pass"),
     JSON.stringify(rows.map((r) => `${r.id}:${r.status}`)));
}

// ═══ 2. Ran and clean ══════════════════════════════════════════════════════
{
  ok("api: clean is a pass", row({ verification: ran }, "api")?.status === "pass");
  ok("authz: a pass says how many calls were replayed and refused",
     /5 calls replayed without credentials and refused/.test(row({ verification: ran }, "authz")?.detail ?? ""),
     row({ verification: ran }, "authz")?.detail);
  ok("inputs: a pass says how many endpoints refused every bad value",
     /4 endpoints refused/.test(row({ verification: ran }, "inputs")?.detail ?? ""));
  ok("tenancy: a clean result does NOT claim isolation is verified",
     !/verified|isolated/i.test(row({ verification: ran }, "tenancy")?.detail ?? ""),
     row({ verification: ran }, "tenancy")?.detail);
  ok("tenancy says only what it can — no listing came back with another account's rows",
     /no list of records came back/.test(row({ verification: ran }, "tenancy")?.detail ?? ""));
}

// ═══ 3. Findings, and the difference between broken and unchecked ══════════
{
  const mismatch = row({ verification: { ...ran, api: { called: true, mismatches: 2, endpointsMissed: 0 } } }, "api");
  ok("a response that does not match what the code reads is a FAIL — the app is broken for its user",
     mismatch?.status === "fail", JSON.stringify(mismatch));

  const unreached = row({ verification: { ...ran, api: { called: true, mismatches: 0, endpointsMissed: 3 } } }, "api");
  ok("an endpoint nothing called is a WARN, not a fail — that is a gap in the checking, not a defect",
     unreached?.status === "warn", JSON.stringify(unreached));
  ok("and it says plainly that nothing was checked about them",
     /nothing was checked about them/.test(unreached?.detail ?? ""), unreached?.detail);

  const open = row({ verification: { ...ran, authz: { called: true, openEndpoints: 1, probed: 5 } } }, "authz");
  ok("an endpoint that answers anyone is a fail",
     open?.status === "fail" && /with no login at all/.test(open.detail ?? ""), JSON.stringify(open));

  const leak = row({ verification: { ...ran, tenancy: { called: true, findings: 2 } } }, "tenancy");
  ok("a tenancy leak is a fail and says what was seen",
     leak?.status === "fail" && /more than one account/.test(leak.detail ?? ""), JSON.stringify(leak));

  const fuzz = row({ verification: { ...ran, inputs: { called: true, findings: 1, probed: 4 } } }, "inputs");
  ok("a crash on bad input is a warn, and names the three shapes it covers",
     fuzz?.status === "warn" && /crashed/.test(fuzz.detail ?? "") && /leaked an internal error/.test(fuzz.detail ?? ""),
     JSON.stringify(fuzz));
}

// ═══ 4. No backend, no rows ════════════════════════════════════════════════
{
  const rows = card({}).rows;
  ok("a build with no verification data shows none of these rows — a frontend-only app has no API",
     !rows.some((r) => ["api", "authz", "inputs", "tenancy"].includes(r.id)),
     JSON.stringify(rows.map((r) => r.id)));
  ok("and the rows that always apply are still there",
     rows.some((r) => r.id === "opens") && rows.some((r) => r.id === "compiles"));

  // tenancy is skipped entirely rather than shown as unchecked: the question
  // only arises once something authenticated was recorded, and an unexplained
  // greyed-out row invites the user to think something broke.
  ok("tenancy gets no row at all when it did not run",
     !card({ verification: none }).rows.some((r) => r.id === "tenancy"),
     JSON.stringify(card({ verification: none }).rows.map((r) => r.id)));
}

// ═══ 5. The static rules, and the exact/likely split ═══════════════════════
{
  ok("no row when the rules found nothing",
     row({ frameworkRules: { exact: 0, likely: 0, total: 0 } }, "known-mistakes") === undefined);

  const definite = row({ frameworkRules: { exact: 1, likely: 2, total: 3 } }, "known-mistakes");
  ok("an exact finding is a fail", definite?.status === "fail", JSON.stringify(definite));
  ok("and the likely ones are mentioned without being counted as definite",
     /1 definite problem/.test(definite?.detail ?? "") && /2 more worth a look/.test(definite?.detail ?? ""),
     definite?.detail);

  const maybe = row({ frameworkRules: { exact: 0, likely: 3, total: 3 } }, "known-mistakes");
  ok("likely findings ALONE are a warn, never a fail — the evidence is an absence",
     maybe?.status === "warn", JSON.stringify(maybe));
  ok("and the card says each one may be fine, so a maybe does not teach the user to ignore it",
     /each one may be fine/.test(maybe?.detail ?? ""), maybe?.detail);
}

// ═══ 6. Labels are the user's words, not tool names ════════════════════════
{
  const rows = card({ verification: ran, frameworkRules: { exact: 0, likely: 1, total: 1 } }).rows;
  const toolish = rows.filter((r) => /check_|_gaps|authz|probe|fuzz|endpoint\b.*:/i.test(r.label));
  ok("no row label names a gate or a tool", toolish.length === 0,
     JSON.stringify(toolish.map((r) => r.label)));
  ok("every row has a label and a status",
     rows.every((r) => r.label.trim().length > 0 && r.status.length > 0));
}

// ═══ 7. Wiring, end to end ═════════════════════════════════════════════════
{
  const api = readFileSync("src/agents/tools/check-api.ts", "utf8");
  ok("check_api records that it ran, even if the comparison throws",
     /const parts = \[formatApiContract\(exchanges\)\];\n[\s\S]{0,400}?ctx\.verification\) ctx\.verification\.api\.called = true/.test(api));
  const authz = readFileSync("src/agents/tools/check-authz.ts", "utf8");
  ok("check_authz records the replay and the tenancy half separately",
     /verification\.authz\.called = true/.test(authz) && /verification\.tenancy\.called = true/.test(authz));
  const inputs = readFileSync("src/agents/tools/check-inputs.ts", "utf8");
  ok("check_inputs records what it probed", /verification\.inputs\.called = true/.test(inputs));

  const dispatcher = readFileSync("src/agents/dispatcher.ts", "utf8");
  ok("the tracker is created once and both given to the tools and returned",
     /const verification = \{/.test(dispatcher) &&
     /\n                verification,/.test(dispatcher) &&
     /\n      verification,/.test(dispatcher));

  const build = readFileSync("src/build/run-fast-build.ts", "utf8");
  ok("the build records it in its own outcome", /verification: result\.verification,/.test(build));
  ok("and sends it to the card ONLY when there is a backend to verify",
     /backendFileCount > 0 && outcome\.verification/.test(build));
  // Was written as an adjacency check — `frameworkRules` immediately followed
  // by `audit` — which broke the first time a field was added between them.
  // Adjacency was never the point: being inside the buildChecksCard call is.
  const cardCall = build.slice(build.indexOf("buildChecksCard({"));
  const cardArgs = cardCall.slice(0, cardCall.indexOf("\n    });"));
  ok("the framework and payment tally reaches the card too",
     cardArgs.includes("frameworkRules: frameworkTally,") && cardArgs.includes("audit: completionAudit"),
     "both have to be arguments to the card, wherever they sit in the literal");
}

console.log(failures === 0 ? "\nAll checks-card verification cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
