/** Most cases defend against inventing failures from incomplete observations.
 * No sandbox service import: that starts config, Redis and the E2B SDK. */
import { readFileSync } from "node:fs";
import { INTERACTION_SCRIPT, parseInteractionReport, readProbeFailure, tallyInteractions, formatInteractions, formatInteractionsForUser } from "../src/verify/interactions.js";
import type { InteractionFinding, InteractionKind } from "../src/verify/interactions.js";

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

const entry = { kind: "button", label: "Save", changed: false, consoleErrors: [] };
const parse = (v: unknown) => parseInteractionReport(JSON.stringify(v));
const kinds = (v: unknown) => parse(v).map((f) => f.kind);
check("clean JSON line", kinds([entry]), ["button-no-change"]);
check("prose around JSON", parseInteractionReport('starting\n' + JSON.stringify([entry]) + '\ndone').map((f) => f.kind), ["button-no-change"]);
check("same-line prose", parseInteractionReport('result: ' + JSON.stringify([entry]) + ' done').length, 1);
check("bracketed log prefix on another line", parseInteractionReport('[debug] starting\n' + JSON.stringify([entry])).length, 1);
check("truncated JSON", parseInteractionReport(JSON.stringify([entry]).slice(0, -1)), []);
check("empty stdout", parseInteractionReport(""), []);
check("garbage", parseInteractionReport("no result"), []);
for (const value of [null, 1, true, "text", {}, { entries: [entry] }, [null], ["x"], [[]]]) {
  check(`wrong shape: ${JSON.stringify(value)}`, parse(value), []);
}
check("successful control is not a finding", parse([{ ...entry, changed: true }]), []);
check("skipped false result is never a failure", parse([{ ...entry, skipped: true }]), []);
check("skipped errors are never failures", parse([{ ...entry, skipped: true, consoleErrors: ["error"] }]), []);
check("uncertain skipped marker is not coerced", parse([{ ...entry, skipped: "false" }]), []);
check("null result is not false", parse([{ ...entry, changed: null }]), []);
check("string false is not false", parse([{ ...entry, changed: "false" }]), []);
check("missing changed is uncertain", parse([{ kind: "button", label: "Save", consoleErrors: [] }]), []);
check("unknown kind is ignored", parse([{ ...entry, kind: "probe" }]), []);
check("prototype names are not kinds", parse([{ ...entry, kind: "constructor" }]), []);
check("empty label is ignored", parse([{ ...entry, label: " " }]), []);
check("wrong label is ignored", parse([{ ...entry, label: 4 }]), []);
check("wrong errors are ignored", parse([{ ...entry, consoleErrors: "error" }]), []);
check("nonstring errors are ignored", parse([{ ...entry, consoleErrors: [null] }]), []);
check("empty report", parse([]), []);
check("label brackets and escaped quotes stay inside strings", parse([{ ...entry, label: 'Save [draft] "now"' }])[0]?.symbol, 'Save [draft] "now"');
check("runtime path is retained for model", parse([{ ...entry, path: "/settings" }])[0]?.path, "/settings");
check("missing path does not invent a file", parse([entry])[0]?.path, "");
check("errors surface even when the page changes", kinds([{ ...entry, changed: true, consoleErrors: ["boom"] }]), ["console-error"]);
check("unchanged and error are separate observations", kinds([{ ...entry, consoleErrors: ["boom"] }]), ["button-no-change", "console-error"]);
ok("error detail is useful to the model", parse([{ ...entry, changed: true, consoleErrors: ["boom"] }])[0]?.detail.includes("boom") === true);
check("link kind", kinds([{ ...entry, kind: "link" }]), ["link-no-change"]);
check("form kind", kinds([{ ...entry, kind: "form" }]), ["form-no-change"]);

const allKinds: InteractionKind[] = ["button-no-change", "link-no-change", "form-no-change", "console-error"];
const findings: InteractionFinding[] = allKinds.flatMap((kind, i) => Array.from({ length: i + 1 }, () => ({ kind, path: "src/Secret.tsx", symbol: "handleSecret", detail: "secretIdentifier" })));
check("tally separates kinds", tallyInteractions(findings), { buttonsNoChange: 1, linksNoChange: 2, formsNoChange: 3, consoleErrors: 4, total: 10 });
check("empty tally", tallyInteractions([]), { buttonsNoChange: 0, linksNoChange: 0, formsNoChange: 0, consoleErrors: 0, total: 0 });
check("user report silent without findings", formatInteractionsForUser([]), []);
ok("user lines contain no paths or identifiers", formatInteractionsForUser(findings).every((line) => !["src/", ".tsx", "handleSecret", "secretIdentifier", ...allKinds].some((text) => line.includes(text))));
ok("model report names target", formatInteractions(findings).includes("src/Secret.tsx — handleSecret"));
ok("model must confirm before repairing", formatInteractions(findings).includes("not proof of a dead handler"));
ok("model cannot game the fingerprint", formatInteractions(findings).includes("Do not delete controls or add cosmetic changes"));
ok("empty report does not promise coverage", formatInteractions([]).includes("does not prove"));
const many = Array.from({ length: 40 }, () => findings[0]!);
ok("only printing is capped", formatInteractions(many).includes("10 more") && tallyInteractions(many).total === 40);
check("parsing is not capped", parse(Array.from({ length: 40 }, () => entry)).length, 40);

// These are source guards, not a claim that a browser ran. The separate local
// browser probe exercises the exported string itself, without translating it.
const imports = [...INTERACTION_SCRIPT.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
check("script imports only the file reader and playwright", imports, ["node:fs/promises", "playwright"]);
ok("no static imports or require escape hatch", !/\bimport\s+|\brequire\s*\(/.test(INTERACTION_SCRIPT.replace(/\/\/[^\n]*/g, "")));
ok("script never references baked renderer", !INTERACTION_SCRIPT.includes("check-render.mjs"));
ok("script opens the preview port", INTERACTION_SCRIPT.includes('http://localhost:5173'));
const service = readFileSync(new URL("../src/preview/e2b-service.ts", import.meta.url), "utf8");
ok("runtime passes the probe through JSON input", service.includes("runSandboxScriptWithJsonInput(") && service.includes('"lampcode-interact.mjs"') && service.includes("INTERACTION_SCRIPT"));
// Asserts the INTENT — the baked Playwright is on the path and the runtime
// script is what runs — rather than one exact command string. The previous
// version matched the string verbatim and broke the moment routes were passed
// as arguments, which is a case failing for a change that was correct.
ok(
  "runtime supplies browser environment",
  service.includes('${TOOLS_ENV} node ${scriptPath} ${inputPath}'),
);
// Asserts the PROPERTY, not the spelling. This used to pin the literal
// `sandboxFrameworks.get(projectId) ?? "react"`, so it went red on
// 2026-12-08 for a fix that was strictly correct: that fallback resolves to
// port 5173, and a Next.js app — the default framework — listens on 3000, so
// after a server restart emptied the in-memory map every browser check was
// knocking on a dead port. A test that describes where code sits fails when
// correct code moves; describe what it does.
ok(
  "runtime passes routes as JSON file data",
  /\{ base: `http:\/\/localhost:\$\{devPort\(.{1,60}?\)\}`, routes \}/.test(service) &&
    service.includes("sandbox.files.write(inputPath, JSON.stringify(input))"),
);
ok(
  "and the port comes from a resolved framework, never a bare react default",
  !/devPort\(sandboxFrameworks\.get\(projectId\) \?\? "react"\)\}`, routes/.test(service),
);

// The probe used to open "/" and nothing else, so a multi-page app's own
// buttons were never touched — the owner's standing complaint, literally true
// of this script.
ok("script reads routes from structured input", INTERACTION_SCRIPT.includes('readFile(process.argv[2], "utf8")'));
ok("script loops over them", /for \(const route of routes\)/.test(INTERACTION_SCRIPT));
ok("each entry records which route it came from", INTERACTION_SCRIPT.includes("route,"));
// Without a per-page cap the home page eats the shared budget and every later
// route reports "not attempted" — the same blindness, moved one step along.
ok("the budget is spread across pages", INTERACTION_SCRIPT.includes("PER_ROUTE"));

const shared = readFileSync(new URL("../src/agents/tools/shared.ts", import.meta.url), "utf8");
// Matched on the CALL, not on the destructuring: a first version pinned
// `const { findings, ran } = ...` and broke the moment the probe started
// returning its recorded traffic as well. The property being protected is the
// ORDER — mark attempted only once the result is known — and the names of the
// things destructured are no part of it.
const probeCall = shared.indexOf("await checkInteractions(projectId, routes)");
const markAttempted = shared.indexOf("ctx.interactionsProbed.value = true");
ok("the probe is only marked attempted after its result is known", probeCall >= 0 && markAttempted > probeCall);
ok("only a real run consumes the once-per-build attempt", shared.includes("if (ran) {") && shared.includes("ctx.interactionsProbed.value = true;"));
ok("an unavailable probe is explicitly left pending for retry", shared.includes("it remains pending and can be retried on the next page check"));

// ── A probe that never ran is not a probe that found nothing ─────────────────
//
// The script CATCHES its own failure, prints a report and exits 0. So the host
// saw a successful command and recorded `ran: true, total: 0` — which reads as
// "the controls were checked and they were fine" when the browser had never
// started. The marker below is what tells the two apart.

const failedReport = JSON.stringify([{
  kind: "probe", label: "preview", changed: null, skipped: true, consoleErrors: [],
  probeFailed: true, reason: "the browser could not start: ERR_MODULE_NOT_FOUND playwright",
}]);

check(
  "a failed probe reports why, not four fixed words",
  readProbeFailure(failedReport),
  "the browser could not start: ERR_MODULE_NOT_FOUND playwright",
);
ok(
  "a failed probe still yields no findings",
  parseInteractionReport(failedReport).length === 0,
);
check(
  "a probe that ran and found nothing is NOT reported as failed",
  readProbeFailure(JSON.stringify([])),
  null,
);
check(
  "an app with no controls is not mistaken for a broken probe",
  readProbeFailure(JSON.stringify([
    { kind: "button", label: "Save", changed: true, skipped: false, consoleErrors: [] },
  ])),
  null,
);
check(
  "a skipped control without the marker is not a probe failure",
  readProbeFailure(JSON.stringify([
    { kind: "button", label: "Save", changed: null, skipped: true, consoleErrors: [],
      reason: "hidden, disabled or missing" },
  ])),
  null,
);
check(
  "a marked failure with no reason still says something",
  readProbeFailure(JSON.stringify([{ kind: "probe", label: "preview", probeFailed: true }])),
  "the interaction probe could not run and gave no reason",
);
check("junk stdout is not a probe failure", readProbeFailure("not json at all"), null);
check(
  "the marker is found behind a log prefix on its own line",
  readProbeFailure("[vite] something\n" + failedReport),
  "the browser could not start: ERR_MODULE_NOT_FOUND playwright",
);

{
  const script = readFileSync(new URL("../src/verify/interactions.ts", import.meta.url), "utf8");
  ok("the sandbox script keeps the thrown error", script.includes("} catch (err) {"));
  // The string still appears in a comment recording why it went; what must
  // not come back is its USE as the reason.
  ok("and no longer reports the four fixed words as the reason",
    !script.includes('reason: "browser or preview unavailable"'));
  ok("it names which half failed",
    script.includes("the browser could not start") &&
      script.includes("the preview could not be probed"));
  // A backtick or a dollar-brace inside this block ends the host template
  // literal or interpolates on the wrong side. Three typecheck failures were
  // written exactly that way before this case existed.
  const body = script.slice(script.indexOf("export const INTERACTION_BODY"),
    script.indexOf("export const INTERACTION_SCRIPT"));
  ok("the sandbox body carries no host interpolation",
    !body.includes("${detail}") && !body.includes("${err}"));

  const svc = readFileSync(new URL("../src/preview/e2b-service.ts", import.meta.url), "utf8");
  ok("the host checks for a failed probe", svc.includes("readProbeFailure(report)"));
  ok("and reports it as not having run",
    svc.includes("return { findings: [], ran: false, storage, traffic: parseInteractionTraffic(r.stdout) };"));
  ok("a successful command alone no longer proves the probe ran",
    svc.indexOf("readProbeFailure(report)") < svc.indexOf("      ran: true,"));
}

console.log(failures === 0 ? "\nAll interaction cases passed." : `\n${failures} case(s) failed.`);
if (failures > 0) process.exit(1);
