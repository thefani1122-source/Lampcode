/**
 * The scripts this harness ships into the sandbox must be valid programs.
 * Run by `npm test`.
 *
 * WHY THIS EXISTS — 2026-12-03, while adding traffic recording to
 * RENDER_SCRIPT. These scripts live inside `String.raw` template literals, so a
 * single backtick anywhere in them — including in a COMMENT, which is where it
 * happened, around the word finally — closes the literal early. Everything
 * after it becomes TypeScript, the script silently loses its tail, and nothing
 * in the type system necessarily notices: that time it produced a syntax error
 * two lines later and was caught by luck, not by design.
 *
 * The failure mode without this is ugly and quiet. A truncated script still
 * runs; it just stops doing the part that was cut off. check_page would report
 * on pages while recording nothing, or print no marked line at all — which the
 * harness correctly reads as "could not check", so the build is unverified and
 * the cause is a backtick nobody is looking for.
 *
 * Parsed with node and python themselves rather than by inspection, because
 * "it looks like valid JavaScript" is exactly the judgement that failed.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RENDER_SCRIPT } from "../src/verify/render.js";
import { JOURNEY_SCRIPT } from "../src/verify/journey.js";
import { STORAGE_BROWSER_SNIPPET } from "../src/verify/storage-script.js";
import { INTERACTION_SCRIPT } from "../src/verify/interactions.js";
import { AUTHZ_PROBE_SCRIPT } from "../src/verify/authz-probe.js";
import { INPUT_FUZZ_SCRIPT } from "../src/verify/input-fuzz.js";
import { ARCHIVE_EXTRACT_SCRIPT } from "../src/ingest/clone.js";
import { parseJourneyReport } from "../src/verify/journey.js";
import { parseRenderReport } from "../src/verify/render.js";
import { STORAGE_SCRIPT } from "../src/verify/storage-script.js";
import { parseStorageSnapshot } from "../src/verify/storage.js";
import { mkdirSync } from "node:fs";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const dir = mkdtempSync(join(tmpdir(), "lampcode-scripts-"));
try {
  // ── the JavaScript the sandbox runs ─────────────────────────────────────
  // `sentinel` is a string the script must still contain. A truncation that
  // happens to leave valid JavaScript behind is caught by this and not by the
  // parse: the tail is exactly what gets lost.
  const jsScripts: Array<{ name: string; source: string; sentinel: string }> = [
    { name: "RENDER_SCRIPT", source: RENDER_SCRIPT, sentinel: 'console.log("LAMPCODE_RENDER:"' },
    // Read from the real tail of each script, not guessed. A first draft of
    // this line assumed JOURNEY_SCRIPT ended in a console.log; it has its own
    // `print` helper and ends by clearing its watchdog, so the sentinel was
    // wrong and the case failed for the wrong reason.
    { name: "JOURNEY_SCRIPT", source: JOURNEY_SCRIPT, sentinel: "clearTimeout(watchdog)" },
    // An IIFE evaluated in the browser rather than a module run by node, but
    // --check validates its syntax all the same, which is the point.
    { name: "STORAGE_BROWSER_SNIPPET", source: STORAGE_BROWSER_SNIPPET, sentinel: "indexedDb:" },
    // The probe, with its storage snippet already bound in — which is the form
    // that actually ships, so it is the form worth parsing.
    { name: "INTERACTION_SCRIPT", source: INTERACTION_SCRIPT, sentinel: "clearTimeout(watchdog)" },
    { name: "AUTHZ_PROBE_SCRIPT", source: AUTHZ_PROBE_SCRIPT, sentinel: 'console.log("LAMPCODE_AUTHZ:"' },
    { name: "INPUT_FUZZ_SCRIPT", source: INPUT_FUZZ_SCRIPT, sentinel: 'console.log("LAMPCODE_FUZZ:"' },
  ];

  for (const { name, source, sentinel } of jsScripts) {
    ok(`${name} is not empty`, source.trim().length > 100, `${source.length} chars`);
    ok(`${name} still reaches its end`, source.includes(sentinel),
       `"${sentinel}" is missing — the literal was probably closed early by a backtick`);
    // A backtick inside the body would have ENDED the literal, so by the time
    // the value reaches here it cannot contain one. Asserted anyway, because
    // it is the single thing that breaks these files and it is free to check.
    ok(`${name} carries no backtick`, !source.includes("`"),
       "a backtick in the source would have closed the String.raw literal early");

    const file = join(dir, `${name}.mjs`);
    writeFileSync(file, source);
    let parsed = true;
    let message = "";
    try {
      execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    } catch (err) {
      parsed = false;
      const e = err as { stderr?: Buffer };
      message = e.stderr?.toString().split("\n").slice(0, 3).join(" ") ?? String(err);
    }
    ok(`${name} parses as a JavaScript module`, parsed, message);
  }

  // RENDER_SCRIPT's own job: it must still contain the recorder, which is the
  // part a truncation would take first since it was appended last.
  // The recorder is interpolated from traffic-recorder.ts, so these markers
  // also prove the interpolation happened at all — an empty snippet would
  // leave the host script valid and silently recording nothing.
  for (const marker of ["resourceType()", "responseNotJson", "__lcExchanges", "__lcPending"]) {
    ok(`RENDER_SCRIPT still contains ${marker}`, RENDER_SCRIPT.includes(marker),
       "traffic recording is the newest part of this script and the first thing a truncation loses");
  }
  ok("RENDER_SCRIPT hands the recorded traffic out",
     RENDER_SCRIPT.includes("out.exchanges = __lcExchanges"));

  // All THREE browser scripts must record, not just the render sweep. The
  // render sweep only ever sees page-load GETs; the journey and the probe are
  // the only things that make the app POST, PUT and DELETE, which is where the
  // contract bugs worth finding live. One shared snippet, so a missing marker
  // here means an interpolation that silently did not happen.
  for (const [name, source] of [
    ["RENDER_SCRIPT", RENDER_SCRIPT],
    ["JOURNEY_SCRIPT", JOURNEY_SCRIPT],
    ["INTERACTION_SCRIPT", INTERACTION_SCRIPT],
  ] as const) {
    ok(`${name} attaches the recorder`, source.includes('res.request()') && source.includes("__lcPending.push"),
       "the shared snippet is interpolated; an empty interpolation leaves valid JS that records nothing");
    ok(`${name} declares the two arrays`, source.includes("let __lcExchanges = []"));
    ok(`${name} drains the bodies before closing`, source.includes("Promise.allSettled(__lcPending)"));
    ok(`${name} hands the traffic out somewhere`,
       /out\.exchanges = __lcExchanges|exchanges: __lcExchanges|"TRAFFIC:" \+ JSON\.stringify\(__lcExchanges\)/.test(source),
       "recorded and never reported is the same as not recorded");
  }

  // ── the reports READ BACK, by the parsers that read them in production ──
  // Parsing a script proves it is a program; it does not prove what it prints
  // can be read. JOURNEY_SCRIPT passed every case above for its whole life
  // while ending each report in a literal backslash-n — String.raw turned the
  // two-character escape into two characters — so parseJourneyReport refused
  // every report it was ever given and every journey on every build read "not
  // JSON". Found on the real E2B build of 2026-12-23.
  //
  // So each driver is RUN here, by node, against a stand-in `playwright`
  // module written into a temp folder (playwright is not a dependency of this
  // repo, and these must not need a browser). Two stand-ins: one whose launch
  // throws, for the error path, and one that serves a page of known text, for
  // the path that walks the steps. Both paths end in the same print.
  const PAGE_TEXT = "Expense tracker. Total 12.50";
  const FAKE_FAIL = `export const chromium = { launch: async () => { throw new Error("fake playwright: no browser here") } }\n`;
  const FAKE_OK = `
const TEXT = ${JSON.stringify(PAGE_TEXT)}
function loc(text) {
  const l = {
    first: () => l, or: () => l,
    count: async () => (text && TEXT.includes(text) ? 1 : 0),
    click: async () => {}, fill: async () => {},
    waitFor: async () => { if (text && !TEXT.includes(text)) throw new Error("not there: " + text) },
  }
  return l
}
function page() {
  let at = "about:blank"
  return {
    setDefaultTimeout() {}, on() {},
    goto: async (url) => { at = url; return { ok: () => true, status: () => 200 } },
    waitForTimeout: async () => {},
    url: () => at,
    getByText: (t) => loc(t), getByLabel: (t) => loc(t), getByPlaceholder: (t) => loc(t), locator: () => loc(""),
    keyboard: { press: async () => {} },
    evaluate: async () => ({ local: [], session: [], indexedDb: ["fake-db"], ran: true }),
  }
}
export const chromium = {
  launch: async () => ({
    newContext: async () => ({ newPage: async () => page() }),
    newPage: async () => page(),
    close: async () => {},
  }),
}
`;
  function stage(kind: "fail" | "ok"): string {
    const root = join(dir, `run-${kind}`);
    const pkg = join(root, "node_modules", "playwright");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "playwright", type: "module", exports: "./index.mjs" }));
    writeFileSync(join(pkg, "index.mjs"), kind === "fail" ? FAKE_FAIL : FAKE_OK);
    return root;
  }
  function runScript(root: string, name: string, source: string, input: unknown): string {
    const file = join(root, `${name}.mjs`);
    const inputFile = join(root, `${name}-input.json`);
    writeFileSync(file, source);
    writeFileSync(inputFile, JSON.stringify(input));
    try {
      return execFileSync(process.execPath, [file, inputFile], { stdio: "pipe", timeout: 30_000, cwd: root }).toString();
    } catch (err) {
      const e = err as { stdout?: Buffer; stderr?: Buffer };
      return `${e.stdout?.toString() ?? ""}\n[exited abnormally] ${e.stderr?.toString().slice(0, 300) ?? String(err)}`;
    }
  }
  const failRoot = stage("fail");
  const okRoot = stage("ok");
  // A port nothing listens on, so the render preflight fails fast and honestly.
  const deadBase = "http://127.0.0.1:9";

  {
    const out = runScript(okRoot, "journey", JOURNEY_SCRIPT, {
      base: "http://localhost:3000",
      steps: [
        { do: "goto", route: "/" },
        { do: "expect", text: "Expense tracker" },
        { do: "expect", text: "Not on this page" },
        { do: "expect", text: "Total" },
      ],
    });
    ok("JOURNEY_SCRIPT ends its report with a real newline, not a backslash and an n",
       out.endsWith("\n") && !out.trimEnd().endsWith("\\n"), JSON.stringify(out.slice(-40)));
    const report = parseJourneyReport(out);
    ok("a journey that walked its steps is READ as having run", report.ran === true,
       report.reason ?? JSON.stringify(out.slice(-200)));
    ok("…with the steps it walked, stopping at the first that failed",
       report.steps.length === 3 && report.steps[0]?.ok === true && report.steps[1]?.ok === true && report.steps[2]?.ok === false,
       JSON.stringify(report.steps));
    ok("…and says it did not complete, out of the four it was given",
       report.completed === false && report.totalSteps === 4, `completed=${report.completed} total=${report.totalSteps}`);
    ok("…and where it ended", report.finalUrl === "http://localhost:3000/", report.finalUrl);
  }
  {
    const out = runScript(failRoot, "journey", JOURNEY_SCRIPT, { base: deadBase, steps: [{ do: "goto", route: "/" }] });
    const report = parseJourneyReport(out);
    ok("a journey whose browser would not start reports THAT cause, not a parse failure",
       report.ran === false && (report.reason ?? "").includes("fake playwright: no browser here"),
       report.reason ?? "");
  }
  {
    const out = runScript(failRoot, "render", RENDER_SCRIPT, { base: deadBase, routes: ["/"] });
    const report = parseRenderReport(out);
    ok("RENDER_SCRIPT's report is read back on the error path, with its cause",
       report !== null && (report.fatal ?? "").includes("fake playwright: no browser here"),
       report ? String(report.fatal) : JSON.stringify(out.slice(-200)));
  }
  {
    const out = runScript(okRoot, "storage", STORAGE_SCRIPT, { base: "http://localhost:3000", route: "/" });
    const snap = parseStorageSnapshot(out.trim().split(/\r?\n/).at(-1) ?? "");
    ok("STORAGE_SCRIPT's snapshot is read back as one that ran",
       snap.ran === true && snap.indexedDb.includes("fake-db"), JSON.stringify(out.slice(-200)));
  }

  // ── the Python the sandbox runs ─────────────────────────────────────────
  // Skips LOUDLY: an unverified extractor is the one place a silent skip would
  // hide a zip-slip regression.
  let python: string | null = null;
  for (const candidate of ["python3", "python"]) {
    try { execFileSync(candidate, ["-c", "pass"], { stdio: "pipe" }); python = candidate; break; } catch { /* next */ }
  }
  ok("ARCHIVE_EXTRACT_SCRIPT carries no backtick", !ARCHIVE_EXTRACT_SCRIPT.includes("`"));
  ok("ARCHIVE_EXTRACT_SCRIPT still refuses unsafe members",
     ARCHIVE_EXTRACT_SCRIPT.includes("def safe(") && ARCHIVE_EXTRACT_SCRIPT.includes("issym()"));
  if (!python) {
    failures++;
    console.log("✘ SKIPPED: no python3, so ARCHIVE_EXTRACT_SCRIPT was NOT parsed");
  } else {
    const file = join(dir, "extract.py");
    writeFileSync(file, ARCHIVE_EXTRACT_SCRIPT);
    let parsed = true;
    let message = "";
    try {
      execFileSync(python, ["-I", "-m", "py_compile", file], { stdio: "pipe", cwd: dir });
    } catch (err) {
      parsed = false;
      const e = err as { stderr?: Buffer };
      message = e.stderr?.toString().split("\n").slice(0, 3).join(" ") ?? String(err);
    }
    ok("ARCHIVE_EXTRACT_SCRIPT parses as Python", parsed, message);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nAll sandbox-script cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
