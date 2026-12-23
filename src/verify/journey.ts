import { TRAFFIC_DECLARE_JS, TRAFFIC_DRAIN_JS, TRAFFIC_RECORDER_JS } from "./traffic-recorder.js";
import { parseExchangeList } from "./exchange-parse.js";
import type { Exchange } from "./http-shape.js";

/**
 * A scripted journey through the running app (B6+).
 *
 * The interaction probe already operates every control on every route, and
 * that is a different thing from this. It answers "does anything respond when
 * this is clicked" across the whole app, automatically, with no idea what the
 * app is FOR. It cannot answer "add an item called milk, then check it is still
 * there after a reload" — which is the only question that settles whether the
 * feature the person asked for actually works.
 *
 * So this is the model's own hands: a short list of steps, run in ONE browser
 * session so state carries from step to step, with every step reported
 * separately. A journey that fails at step 4 of 6 is far more useful than a
 * boolean, because step 4 is the bug.
 *
 * Deliberately small vocabulary. `goto`, `click`, `type`, `press`, `wait`,
 * `expect`. No arbitrary JavaScript: a step that can run anything is a `shell`
 * in a browser, with none of shell-policy's protection, and it would also be
 * able to read the page's own storage — where the app keeps its session token.
 */

export type JourneyStep =
  | { do: "goto"; route: string }
  | { do: "click"; text?: string; selector?: string }
  | { do: "type"; text: string; into: string }
  | { do: "press"; key: string }
  | { do: "wait"; ms?: number; forText?: string }
  | { do: "expect"; text?: string; missing?: string };

export type JourneyStepResult = {
  step: number;
  did: string;
  ok: boolean;
  /** What was seen. On a failure this is the whole point of the report. */
  detail: string;
};

export type JourneyReport = {
  ran: boolean;
  steps: JourneyStepResult[];
  consoleErrors: string[];
  finalUrl: string;
  /** Whether every requested step completed. False on timeout or a partial run. */
  completed?: boolean;
  /** Number of steps requested by the model, even when the driver stops early. */
  totalSteps?: number;
  /** Why the journey could not run at all, or why a started journey was incomplete. */
  reason?: string;
  /**
   * The app's own API traffic during the journey.
   *
   * The richest contract evidence in the harness: a journey is the only thing
   * that signs in, creates and deletes, so it is the only place a POST, PUT or
   * DELETE contract is ever observed. The render sweep sees page-load GETs and
   * nothing else.
   */
  exchanges?: Exchange[];
};

/** Enough for a real flow, few enough that one tool call cannot become a test suite. */
export const MAX_JOURNEY_STEPS = 20;

/**
 * A browser journey is evidence about one file revision. Re-running the same
 * journey against unchanged files repeats browser work without creating new
 * evidence. Allow another attempt only after code changes, or when the previous
 * attempt could not start at all (ran === false).
 */
export function hasJourneyForCurrentCode(
  previous: { report: JourneyReport; writeCountAtRun: number } | null | undefined,
  currentWriteCount: number,
): boolean {
  return previous?.report.ran === true && previous.writeCountAtRun === currentWriteCount;
}

/**
 * Validate what the model asked for, before a browser is started.
 *
 * Returns the steps it may run, or a sentence saying what is wrong with them.
 * Pure, so the cases cover every shape without a sandbox.
 */
export function parseJourney(raw: unknown): { steps: JourneyStep[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: "`steps` must be a list of steps." };
  if (raw.length === 0) return { error: "`steps` is empty — say what to do." };
  if (raw.length > MAX_JOURNEY_STEPS) {
    return { error: `That is ${raw.length} steps; at most ${MAX_JOURNEY_STEPS} run in one journey. Split it, or check the important part first.` };
  }

  const steps: JourneyStep[] = [];
  for (const [index, value] of raw.entries()) {
    const at = `step ${index + 1}`;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { error: `${at} is not an object.` };
    }
    const s = value as Record<string, unknown>;
    const action = typeof s["do"] === "string" ? s["do"] : "";
    const str = (key: string): string => (typeof s[key] === "string" ? (s[key] as string).trim() : "");

    switch (action) {
      case "goto": {
        const route = str("route");
        if (!route.startsWith("/")) return { error: `${at}: \`route\` must start with "/" — journeys stay inside the preview.` };
        if (route.startsWith("//")) return { error: `${at}: \`route\` must be a path in this app, not another site.` };
        steps.push({ do: "goto", route });
        break;
      }
      case "click": {
        const text = str("text");
        const selector = str("selector");
        if (!text && !selector) return { error: `${at}: a click needs \`text\` (what the user would see) or \`selector\`.` };
        steps.push({ do: "click", ...(text ? { text } : {}), ...(selector ? { selector } : {}) });
        break;
      }
      case "type": {
        const text = str("text");
        const into = str("into");
        if (!into) return { error: `${at}: \`into\` must say which field — its label, placeholder or a selector.` };
        steps.push({ do: "type", text, into });
        break;
      }
      case "press": {
        const key = str("key");
        if (!key) return { error: `${at}: \`key\` is required, for example "Enter".` };
        steps.push({ do: "press", key });
        break;
      }
      case "wait": {
        const forText = str("forText");
        const ms = typeof s["ms"] === "number" ? s["ms"] : undefined;
        if (!forText && ms === undefined) return { error: `${at}: wait for \`forText\` or give \`ms\`.` };
        if (ms !== undefined && (!Number.isFinite(ms) || ms < 0 || ms > 5000)) {
          return { error: `${at}: \`ms\` must be between 0 and 5000. A journey is not where you wait out a slow backend.` };
        }
        steps.push({ do: "wait", ...(ms === undefined ? {} : { ms }), ...(forText ? { forText } : {}) });
        break;
      }
      case "expect": {
        const text = str("text");
        const missing = str("missing");
        if (!text && !missing) return { error: `${at}: expect needs \`text\` (must be on the page) or \`missing\` (must not be).` };
        if (text && missing) return { error: `${at}: give \`text\` or \`missing\`, not both.` };
        steps.push({ do: "expect", ...(text ? { text } : {}), ...(missing ? { missing } : {}) });
        break;
      }
      default:
        return { error: `${at}: "${action || "(none)"}" is not a step. Use goto, click, type, press, wait or expect.` };
    }
  }
  return { steps };
}

/**
 * What the sandbox said when it ran the driver — for the cases where the driver
 * itself said nothing.
 *
 * The driver prints one JSON line and every failure path inside it carries a
 * reason, so a report with no reason means the driver never got that far: it
 * crashed before its first line, was killed, or printed something else. That
 * is exactly when `exitCode` and `stderr` hold the only description of what
 * happened, and until 2026-12-11 they were discarded — `runJourney` read
 * `r.stdout` and nothing else. The result reached the user as "the app was
 * never exercised: not one of the 11 journey step(s) executed, and the runner
 * gave no cause" (build fc514b16), which is a true statement about US, not
 * about the app. Bite 25: an absence has to say why it is there.
 *
 * `stderr` is passed ALREADY REDACTED. The preview sandbox is given a live
 * Supabase URL and key, and a node stack trace prints the command line it was
 * started with, so the caller runs it through `redactShellOutput` with that
 * sandbox's own secrets before it comes anywhere near a report the user reads.
 */
export type JourneyRunnerDiagnostics = {
  exitCode?: number | undefined;
  /** Redacted by the caller. */
  stderr?: string | undefined;
  /** Redacted by the caller. The tail is what matters on a crash. */
  stdout?: string | undefined;
};

/** How far a journey report's own line got, when it did not arrive. */
const NO_REPORT: Record<"no-output" | "empty-output" | "not-json" | "not-an-object", string> = {
  "no-output": "the journey driver returned nothing at all — not even an empty line",
  "empty-output": "the journey driver printed no output before it stopped",
  "not-json": "the journey driver's last line of output was not JSON",
  "not-an-object": "the journey driver printed JSON that was not a report",
};

const DIAG_CHARS = 300;

/** The tail of a stream, which is where a crash puts its message. */
function tail(value: string | undefined): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed === "") return "";
  return trimmed.length > DIAG_CHARS ? `…${trimmed.slice(-DIAG_CHARS)}` : trimmed;
}

/**
 * The sentence the user and the model get instead of "no cause".
 *
 * Deliberately says when there is nothing to report either: a driver that
 * exited 0, printed nothing and wrote nothing to stderr is a different and
 * much stranger failure than one that died with a stack trace, and the two
 * must not arrive looking the same.
 */
export function noReportReason(
  kind: keyof typeof NO_REPORT,
  diag?: JourneyRunnerDiagnostics,
): string {
  const head = NO_REPORT[kind];
  const parts: string[] = [];
  if (typeof diag?.exitCode === "number") parts.push(`it exited with code ${diag.exitCode}`);
  const err = tail(diag?.stderr);
  if (err !== "") parts.push(`its error output ended: ${err}`);
  else if (kind !== "no-output" && kind !== "empty-output") {
    const out = tail(diag?.stdout);
    if (out !== "") parts.push(`what it did print ended: ${out}`);
  }
  if (parts.length === 0) {
    return `${head}, and it reported no error output or exit code either, so there is nothing further to go on`;
  }
  return `${head} (${parts.join("; ")})`;
}

/**
 * Parse the driver's single JSON line. Never throws.
 *
 * `diag` is what the sandbox said about the process itself, and it is the only
 * evidence available on the four paths that return no report — see
 * `JourneyRunnerDiagnostics`. It is optional so the pure cases can drive this
 * function on a string alone.
 */
export function parseJourneyReport(stdout: string, diag?: JourneyRunnerDiagnostics): JourneyReport {
  const blank = (kind: keyof typeof NO_REPORT): JourneyReport => ({
    ran: false,
    steps: [],
    consoleErrors: [],
    finalUrl: "",
    completed: false,
    totalSteps: 0,
    reason: noReportReason(kind, diag),
  });
  if (typeof stdout !== "string") return blank("no-output");
  const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!line) return blank("empty-output");
  let value: Partial<JourneyReport>;
  try {
    value = JSON.parse(line) as Partial<JourneyReport>;
  } catch {
    return blank("not-json");
  }
  {
    if (typeof value !== "object" || value === null) return blank("not-an-object");
    const steps = Array.isArray(value.steps)
      ? value.steps.filter((s): s is JourneyStepResult =>
          !!s && typeof s === "object" && typeof (s as JourneyStepResult).did === "string")
      : [];
    const ran = value.ran === true;
    const reason = typeof value.reason === "string" && value.reason ? value.reason : undefined;
    const exchanges = parseExchangeList(value.exchanges);
    return {
      ran,
      steps,
      consoleErrors: Array.isArray(value.consoleErrors)
        ? value.consoleErrors.filter((e): e is string => typeof e === "string").slice(0, 10)
        : [],
      finalUrl: typeof value.finalUrl === "string" ? value.finalUrl : "",
      // Older drivers did not send `completed`; a no-reason successful report
      // remains complete, while a timeout reason must never be upgraded.
      completed: typeof value.completed === "boolean" ? value.completed : ran && !reason,
      totalSteps: typeof value.totalSteps === "number" && Number.isFinite(value.totalSteps) && value.totalSteps >= 0
        ? Math.floor(value.totalSteps)
        : steps.length,
      ...(reason ? { reason } : {}),
      // Omitted when none were recorded, so a report from an older driver is
      // distinguishable from a journey that made no requests.
      ...(exchanges.length > 0 ? { exchanges } : {}),
    };
  }
}

/**
 * The report, for the model that has to act on it.
 *
 * A failure names the step that failed and stops describing the rest, because
 * everything after a failed step ran against a state the journey did not
 * intend — reporting those as failures too would bury the one that matters.
 */
export function formatJourney(report: JourneyReport): string {
  if (!report.ran) {
    return `The journey could not run: ${report.reason || "the preview was not available"}.`;
  }
  const lines = report.steps.map((s) => `${s.ok ? "ok  " : "FAIL"} ${s.step}. ${s.did}${s.detail ? ` — ${s.detail}` : ""}`);
  const failedAt = report.steps.find((s) => !s.ok);
  const totalSteps = report.totalSteps ?? report.steps.length;
  const remaining = Math.max(0, totalSteps - report.steps.length);
  const head = failedAt
    ? `The journey failed at step ${failedAt.step}.`
    // Zero steps is not success. The old branch below rendered it as
    // "All 0 step(s) worked.", which is the most dangerous sentence this
    // function could produce: it tells an agent its app was exercised when
    // the browser never got as far as the first click. Seen for real on
    // 2026-11-29, alongside a build summary that read "0 of 10 journey
    // step(s) completed" with no cause attached.
    : report.steps.length === 0
      ? `NOTHING was verified: the journey ran but not one of its ${totalSteps} step(s) ` +
        `executed${report.reason ? ` (${report.reason})` : ""}. Do not treat this as a pass — ` +
        `the app was never exercised.`
    : report.completed === false
      ? `The journey did not complete${report.reason ? ` (${report.reason})` : ""}: ${report.steps.length} of ${totalSteps} step(s) ran${remaining > 0 ? `; ${remaining} remaining step(s) were not run` : ""}.`
      : `All ${report.steps.length} step(s) worked.`;
  const errors = report.consoleErrors.length > 0
    ? `\n\nConsole errors during the journey:\n${report.consoleErrors.map((e) => `- ${e}`).join("\n")}`
    : "";
  const where = report.finalUrl ? `\n\nEnded on: ${report.finalUrl}` : "";
  return `${head}\n\n${lines.join("\n")}${errors}${where}`;
}

/**
 * The sandbox-side driver.
 *
 * One browser, one context, one page, for the whole journey — that is what
 * makes it a journey rather than a series of unrelated clicks. A step that
 * throws is recorded and the run STOPS: continuing past a failed step tests a
 * state nobody asked for.
 */
export const JOURNEY_SCRIPT = String.raw`
let browser;
let printed = false;
let base = "http://localhost:5173";
let steps = [];
const results = [];
const consoleErrors = [];
let finalUrl = "";
let started = false;
${TRAFFIC_DECLARE_JS}

function print(ran, reason, completed = false) {
  if (printed) return;
  printed = true;
  process.stdout.write(JSON.stringify({
    ran,
    completed,
    totalSteps: steps.length,
    steps: results,
    consoleErrors: consoleErrors.slice(0, 10),
    finalUrl,
    reason: reason || "",
    // Whatever has resolved by now. The success path drains first; an error
    // path may carry less, which is honest rather than wrong.
    exchanges: __lcExchanges,
  // ONE escape, not two. This file is String.raw, so what is written here is
  // what node reads: "\n" is a newline, and the "\\n" that stood here until
  // 2026-12-23 reached the script as a backslash and an n. Every report then
  // ended in those two characters, JSON.parse refused the line, and every
  // journey on every build read "not JSON" — the real E2B build of that day
  // is where it showed. sandbox-scripts.test.ts now runs this script and reads
  // its report back with the real parser.
  }) + "\n");
}
// A hung browser must not hold the build. Whatever was completed is still
// reported — a killed command with no output proves nothing.
const watchdog = setTimeout(() => { print(started, "the journey timed out", false); process.exit(0); }, 75000);

function describe(step) {
  switch (step.do) {
    case "goto":   return "go to " + step.route;
    case "click":  return "click " + (step.text ? '"' + step.text + '"' : step.selector);
    case "type":   return 'type "' + step.text + '" into ' + step.into;
    case "press":  return "press " + step.key;
    case "wait":   return step.forText ? 'wait for "' + step.forText + '"' : "wait " + step.ms + "ms";
    case "expect": return step.missing ? 'expect "' + step.missing + '" to be gone' : 'expect "' + step.text + '"';
    default:       return step.do;
  }
}

// Find a control the way a person would: by what it says. A selector is
// accepted too, because sometimes there is no visible text.
function locate(page, step) {
  if (step.selector) return page.locator(step.selector).first();
  return page.getByText(step.text, { exact: false }).first();
}
function field(page, into) {
  if (/^[.#\[]/.test(into)) return page.locator(into).first();
  return page.getByLabel(into, { exact: false }).first()
    .or(page.getByPlaceholder(into, { exact: false }).first())
    .first();
}

try {
  const { readFile } = await import("node:fs/promises");
  const input = JSON.parse(await readFile(process.argv[2], "utf8"));
  if (typeof input.base === "string") base = input.base;
  if (Array.isArray(input.steps)) steps = input.steps;
  const { chromium } = await import("playwright");
  browser = await chromium.launch({ headless: true, timeout: 8000 });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(String(m.text()).slice(0, 200)); });
  page.on("pageerror", (e) => consoleErrors.push(String(e && e.message ? e.message : e).slice(0, 200)));
${TRAFFIC_RECORDER_JS}

  const first = await page.goto(base + "/", { waitUntil: "domcontentloaded", timeout: 15000 });
  if (!first || !first.ok()) { print(false, "the preview did not load"); process.exit(0); }
  await page.waitForTimeout(400);
  started = true;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const did = describe(step);
    try {
      if (step.do === "goto") {
        await page.goto(base + step.route, { waitUntil: "domcontentloaded", timeout: 10000 });
        await page.waitForTimeout(300);
      } else if (step.do === "click") {
        await locate(page, step).click({ timeout: 4000 });
        await page.waitForTimeout(250);
      } else if (step.do === "type") {
        const target = field(page, step.into);
        await target.fill(step.text, { timeout: 4000 });
      } else if (step.do === "press") {
        await page.keyboard.press(step.key);
        await page.waitForTimeout(250);
      } else if (step.do === "wait") {
        if (step.forText) await page.getByText(step.forText, { exact: false }).first().waitFor({ timeout: 5000 });
        else await page.waitForTimeout(step.ms);
      } else if (step.do === "expect") {
        const needle = step.missing || step.text;
        const count = await page.getByText(needle, { exact: false }).count();
        if (step.missing && count > 0) throw new Error('"' + needle + '" is still on the page');
        if (step.text && count === 0) throw new Error('"' + needle + '" is not on the page');
      }
      results.push({ step: i + 1, did, ok: true, detail: "" });
    } catch (err) {
      const message = String(err && err.message ? err.message : err).split("\n")[0].slice(0, 200);
      results.push({ step: i + 1, did, ok: false, detail: message });
      break; // everything after a failed step would run against a state nobody asked for
    }
  }

  finalUrl = page.url();
  // Drained before the report is written, and before the browser closes in the
  // finally below: res.text() on a closed page fails. This is the path that
  // matters, because a journey is the only thing here that makes the app POST,
  // PUT and DELETE.
${TRAFFIC_DRAIN_JS}
  print(true, "", results.length === steps.length);
} catch (err) {
  print(started || results.length > 0, String(err && err.message ? err.message : err).slice(0, 200), false);
} finally {
  if (browser) await browser.close().catch(() => {});
  clearTimeout(watchdog);
}
`;
