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
