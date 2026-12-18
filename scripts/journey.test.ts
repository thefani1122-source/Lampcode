/**
 * Cases for the scripted journey (B6+). Run by `npm test`.
 *
 * WHY THIS TOOL EXISTS, said precisely, because the product already has two
 * things that look like it:
 *
 *   check_page            did this page render, and was the console clean
 *   the interaction probe does ANY control respond, on every route, automatically
 *   browser_interact      does the FEATURE work — add an item, reload, is it there
 *
 * Only the third can answer the question the user actually asked, and it is the
 * only one that needs the model to say what it wants, which is why the steps
 * are validated before a browser is ever started.
 */

import { REGISTRY } from "../src/agents/tools/registry.js";
import { readFileSync } from "node:fs";
import {
  MAX_JOURNEY_STEPS,
  formatJourney,
  hasJourneyForCurrentCode,
  parseJourney,
  parseJourneyReport,
  type JourneyStep,
} from "../src/verify/journey.js";

let checks = 0;
let failures = 0;
function ok(name: string, condition: boolean): void {
  checks++;
  if (condition) console.log(`✔ ${name}`);
  else { failures++; console.error(`✘ ${name}`); }
}

const steps = (raw: unknown): JourneyStep[] | string => {
  const r = parseJourney(raw);
  return "error" in r ? r.error : r.steps;
};

// ── A real journey parses ───────────────────────────────────────────────────

console.log("\n— the shape of a journey —");
{
  const parsed = steps([
    { do: "goto", route: "/" },
    { do: "type", text: "milk", into: "New item" },
    { do: "click", text: "Add" },
    { do: "expect", text: "milk" },
    { do: "goto", route: "/" },
    { do: "expect", text: "milk" },
  ]);
  ok("a six-step add-and-reload journey parses", Array.isArray(parsed) && parsed.length === 6);
  ok("the order is kept", Array.isArray(parsed) && parsed[0]?.do === "goto" && parsed[3]?.do === "expect");
}
ok("a click by selector is allowed too", Array.isArray(steps([{ do: "click", selector: "button.add" }])));
ok("expect-missing is a step", Array.isArray(steps([{ do: "expect", missing: "Loading" }])));
ok("wait for text is a step", Array.isArray(steps([{ do: "wait", forText: "Saved" }])));
ok("wait for ms is a step", Array.isArray(steps([{ do: "wait", ms: 500 }])));

// ── Rejected before a browser starts ────────────────────────────────────────

console.log("\n— rejected, with a sentence that says what to fix —");
ok("not a list", typeof steps({ do: "goto" }) === "string");
ok("empty", typeof steps([]) === "string");
ok(`more than ${MAX_JOURNEY_STEPS} steps`, typeof steps(Array.from({ length: 21 }, () => ({ do: "press", key: "Enter" }))) === "string");
ok("an unknown action", typeof steps([{ do: "screenshot" }]) === "string");
ok("a click with nothing to click", typeof steps([{ do: "click" }]) === "string");
ok("a type with no field", typeof steps([{ do: "type", text: "x" }]) === "string");
ok("a press with no key", typeof steps([{ do: "press" }]) === "string");
ok("a wait with neither", typeof steps([{ do: "wait" }]) === "string");
ok("an expect with neither", typeof steps([{ do: "expect" }]) === "string");
ok("an expect with both", typeof steps([{ do: "expect", text: "a", missing: "b" }]) === "string");

// A journey stays inside the preview. A goto that leaves it would be driving a
// browser, with the user's session, at somewhere nobody asked for.
console.log("\n— a journey stays inside the preview —");
ok("an absolute URL is refused", typeof steps([{ do: "goto", route: "https://example.com" }]) === "string");
ok("a protocol-relative URL is refused", typeof steps([{ do: "goto", route: "//example.com" }]) === "string");
ok("a bare path is refused", typeof steps([{ do: "goto", route: "cart" }]) === "string");
ok("a rooted path is fine", Array.isArray(steps([{ do: "goto", route: "/cart" }])));

// A wait is not where you sit out a slow backend.
ok("a 60-second wait is refused", typeof steps([{ do: "wait", ms: 60_000 }]) === "string");
ok("a negative wait is refused", typeof steps([{ do: "wait", ms: -1 }]) === "string");

// The error messages are for a model that has to fix the call.
{
  const message = steps([{ do: "click" }]) as string;
  ok("the message names the step", message.includes("step 1"));
  ok("and says what is missing", message.includes("`text`") || message.includes("text"));
}

// ── Reading the driver's report ─────────────────────────────────────────────

console.log("\n— the report —");
{
  const report = parseJourneyReport(JSON.stringify({
    ran: true,
    steps: [
      { step: 1, did: "go to /", ok: true, detail: "" },
      { step: 2, did: 'type "milk" into New item', ok: true, detail: "" },
      { step: 3, did: 'click "Add"', ok: false, detail: "locator resolved to 0 elements" },
    ],
    consoleErrors: ["TypeError: x is not a function"],
    finalUrl: "http://localhost:5173/",
  }));
  ok("it parses", report.ran && report.steps.length === 3);
  const text = formatJourney(report);
  ok("the summary names the failing step", text.includes("failed at step 3"));
  ok("every step is listed", text.includes("1. go to /") && text.includes("3. click"));
  ok("the failure's detail survives", text.includes("resolved to 0 elements"));
  ok("console errors are shown", text.includes("TypeError: x is not a function"));
}
{
  const allGood = parseJourneyReport(JSON.stringify({
    ran: true, steps: [{ step: 1, did: "go to /", ok: true, detail: "" }], consoleErrors: [], finalUrl: "/",
  }));
  ok("a clean legacy report without completion metadata still says so", formatJourney(allGood).includes("All 1 step(s) worked"));
}
{
  const partial = parseJourneyReport(JSON.stringify({
    ran: true,
    completed: false,
    totalSteps: 5,
    steps: [
      { step: 1, did: "go to /", ok: true, detail: "" },
      { step: 2, did: "click Add", ok: true, detail: "" },
    ],
    consoleErrors: [],
    finalUrl: "http://localhost:5173/",
    reason: "the journey timed out",
  }));
  const text = formatJourney(partial);
  ok("a timeout preserves completed step observations", text.includes("1. go to /") && text.includes("2. click Add"));
  ok("a timeout is formatted as incomplete", text.includes("The journey did not complete"));
  ok("a timeout compares completed versus requested steps", text.includes("2 of 5 step(s) ran"));
  ok("a timeout identifies the remaining unrun steps", text.includes("3 remaining step(s) were not run"));
  ok("a partial timeout never claims all steps worked", !text.includes("All 2 step(s) worked"));
}
{
  // ran:false is a different fact from "a step failed", and the formatter must
  // keep them apart — the whole point of `ran` elsewhere in this codebase.
  const notRun = parseJourneyReport(JSON.stringify({ ran: false, steps: [], consoleErrors: [], finalUrl: "", reason: "there is no live preview" }));
  ok("a journey that never ran is not a failed journey", formatJourney(notRun).includes("could not run"));
  ok("and it says why", formatJourney(notRun).includes("no live preview"));
}
{
  // Zero steps is NOT success. Before 2026-11-29 this rendered as
  // "All 0 step(s) worked." — the most dangerous sentence the formatter could
  // produce, because it tells an agent its app was exercised when the browser
  // never reached the first click. Seen for real alongside a build summary
  // reading "0 of 10 journey step(s) completed" with no cause attached.
  const zero = parseJourneyReport(JSON.stringify({
    ran: true, steps: [], consoleErrors: [], finalUrl: "", totalSteps: 10,
  }));
  const text = formatJourney(zero);
  ok("zero steps is never reported as a pass", !text.includes("worked"));
  ok("it says plainly that nothing was verified", text.includes("NOTHING was verified"));
  ok("it names how many steps should have run", text.includes("10"));
  ok("and it warns against treating it as a pass", text.includes("Do not treat this as a pass"));

  // When the runner knows why, the formatter must carry that too — the whole
  // reason the reason field exists.
  const zeroWithCause = parseJourneyReport(JSON.stringify({
    ran: true, steps: [], consoleErrors: [], finalUrl: "", totalSteps: 10,
    reason: "the dev server exited before the first navigation",
  }));
  ok("a known cause is carried through", formatJourney(zeroWithCause).includes("dev server exited"));
}
{
  // The opposite direction must still hold: a real pass still reads as one.
  const onePass = parseJourneyReport(JSON.stringify({
    ran: true, steps: [{ step: 1, did: "opened the app", ok: true }],
    consoleErrors: [], finalUrl: "http://localhost:5173", totalSteps: 1,
  }));
  ok("one passing step still reports success", formatJourney(onePass).includes("worked"));
}
ok("garbage parses to not-run", !parseJourneyReport("not json").ran);
ok("empty parses to not-run", !parseJourneyReport("").ran);

// ── a report that never arrived must still say why ─────────────────────────
// Four paths returned a report with ran:false, zero steps and NO reason, and
// `runJourney` read only `r.stdout` — so the sandbox's exit code and stderr,
// the only description of a driver that died before its first line, were
// dropped. What reached the owner was "the app was never exercised: not one of
// the 11 journey step(s) executed, and the runner gave no cause" (build
// fc514b16, 2026-12-11). That sentence is true about US, not about the app.
// Bite 25: an absence has to say why it is there.
{
  const kinds: Array<[string, () => string]> = [
    ["no output at all", () => parseJourneyReport("", { exitCode: 1, stderr: "" }).reason ?? ""],
    ["output that is not JSON", () => parseJourneyReport("npm warn whatever", { exitCode: 0 }).reason ?? ""],
    ["JSON that is not a report", () => parseJourneyReport("42", { exitCode: 0 }).reason ?? ""],
  ];
  for (const [what, get] of kinds) {
    const reason = get();
    ok(`${what} produces a reason`, reason !== "");
    ok(`and ${what} never reads as "no cause"`, !reason.includes("no cause"));
  }

  const crashed = parseJourneyReport("", {
    exitCode: 1,
    stderr: "node:internal/modules/esm/resolve ERR_MODULE_NOT_FOUND Cannot find package 'playwright'",
  });
  ok("the driver's exit code reaches the reason", (crashed.reason ?? "").includes("code 1"));
  ok("and so does its error output", (crashed.reason ?? "").includes("ERR_MODULE_NOT_FOUND"));
  ok("a report that never arrived is not a run", crashed.ran === false);
  ok("and it is not complete", crashed.completed === false);
  ok(
    "zero steps expected, so nothing claims steps were planned and skipped",
    crashed.totalSteps === 0,
  );

  // The honest end of the scale: the driver said nothing AND the sandbox said
  // nothing. That is a different and stranger failure from a stack trace, and
  // the two must not arrive looking the same.
  const silent = parseJourneyReport("");
  ok("a silent runner says there is nothing further to go on", (silent.reason ?? "").includes("nothing further"));
  ok("and still gives a reason at all", (silent.reason ?? "") !== "");

  // stderr is bounded, because it is shown to a person and a node stack trace
  // is long. The tail is kept: that is where the message is.
  const long = parseJourneyReport("", { exitCode: 1, stderr: `${"x".repeat(5000)}THE REAL CAUSE` });
  ok("a long error output is clipped", (long.reason ?? "").length < 1000);
  ok("and the tail is what survives", (long.reason ?? "").includes("THE REAL CAUSE"));

  // The opposite direction: a real report must not be overwritten by any of
  // this. The driver's own reason always wins, because it knows more.
  const real = parseJourneyReport(
    JSON.stringify({ ran: true, steps: [], consoleErrors: [], finalUrl: "", totalSteps: 3, reason: "the journey timed out" }),
    { exitCode: 0, stderr: "some unrelated warning" },
  );
  ok("the driver's own reason is not replaced", real.reason === "the journey timed out");
  ok("and its own step count survives", real.totalSteps === 3);
}

// The runner must actually PASS those diagnostics. A reason-building function
// nothing feeds is the same bug one level up.
{
  const e2b = readFileSync(new URL("../src/preview/e2b-service.ts", import.meta.url), "utf8");
  ok(
    "runJourney hands the parser the process's exit code",
    /parseJourneyReport\(r\.stdout, \{[\s\S]{0,400}?exitCode/.test(e2b),
  );
  ok(
    "and its error output",
    /parseJourneyReport\(r\.stdout, \{[\s\S]{0,400}?stderr/.test(e2b),
  );
  ok(
    "redacted first, because this sandbox holds a live Supabase key",
    /parseJourneyReport\(r\.stdout, \{[\s\S]{0,400}?redactShellOutput/.test(e2b),
  );
}
ok("console errors are capped", parseJourneyReport(JSON.stringify({
  ran: true, steps: [], consoleErrors: Array.from({ length: 40 }, (_, i) => `e${i}`), finalUrl: "",
})).consoleErrors.length <= 10);

// ── Duplicate browser work is suppressed for unchanged code ────────────────
{
  const completed = parseJourneyReport(JSON.stringify({
    ran: true,
    steps: [{ step: 1, did: "click Add", ok: false, detail: "button did not respond" }],
    consoleErrors: [],
    finalUrl: "/",
  }));
  const previous = { report: completed, writeCountAtRun: 4 };

  ok(
    "a journey already run against the current file revision is not repeated",
    hasJourneyForCurrentCode(previous, 4),
  );
  ok(
    "a file write makes a new journey attempt eligible",
    !hasJourneyForCurrentCode(previous, 5),
  );

  const unavailable = parseJourneyReport(JSON.stringify({
    ran: false, steps: [], consoleErrors: [], finalUrl: "", reason: "preview not ready",
  }));
  ok(
    "a journey that never started may be retried without a code change",
    !hasJourneyForCurrentCode({ ...previous, report: unavailable }, 4),
  );
  ok(
    "no prior journey permits the first attempt",
    !hasJourneyForCurrentCode(null, 4),
  );
}

// ── The driver's own rules ──────────────────────────────────────────────────

console.log("\n— the driver —");
{
  const src = readFileSync(new URL("../src/verify/journey.ts", import.meta.url), "utf8");
  ok("one browser, one context, one page", src.includes("const context = await browser.newContext()") && (src.match(/newPage\(\)/g) ?? []).length === 1);
  ok("a failed step stops the journey", src.includes("break; // everything after a failed step"));
  ok("a hung browser cannot hold the build", src.includes("const watchdog = setTimeout"));
  ok("the watchdog reports started state and marks its report incomplete", src.includes('print(started, "the journey timed out", false)'));
  ok("the driver includes its requested step count", src.includes("totalSteps: steps.length"));
  ok("normal completion requires every requested step", src.includes("results.length === steps.length"));
  ok("the report exposes an explicit completion flag", src.includes("completed,"));
  ok("console errors are collected", src.includes('page.on("console"') && src.includes('page.on("pageerror"'));
  ok("controls are found by what a user sees", src.includes("page.getByText(step.text"));
  ok("fields by label or placeholder", src.includes("getByLabel") && src.includes("getByPlaceholder"));
  ok("there is no arbitrary-JavaScript step", !src.includes("page.evaluate("));

  ok("the driver reads steps from structured input", src.includes('readFile(process.argv[2], "utf8")'));
  const service = readFileSync(new URL("../src/preview/e2b-service.ts", import.meta.url), "utf8");
  ok("journey steps are written to per-run JSON input", service.includes("runSandboxScriptWithJsonInput(") && service.includes('"lampcode-journey.mjs"') && service.includes("JOURNEY_SCRIPT"));
  ok("journey command receives only a generated input path", service.includes('${TOOLS_ENV} node ${scriptPath} ${inputPath}') && !service.includes("JSON.stringify(JSON.stringify(steps))"));

  const handler = readFileSync(new URL("../src/agents/tools/browser-interact.ts", import.meta.url), "utf8");
  ok("steps are validated before a browser starts", handler.indexOf("parseJourney(") < handler.indexOf("runJourney("));

  const defs = readFileSync(new URL("../src/agents/tools.ts", import.meta.url), "utf8");
  ok("the tool is offered to agentic builds", defs.indexOf('name: "browser_interact"') > defs.indexOf("export const AGENTIC_BUILD_TOOLS"));
  ok("it requires a sandbox", defs.includes('"shell", "browser_interact"'));
  // The page SWEEP, not `check_page`: the tool was deleted on 2026-12-09, the
  // server-side sweep that produces the same verdict was not. The property is
  // that the description draws the line between "a page rendered" and "a
  // feature works", which is why this tool exists.
  ok("its description says what the page sweep cannot do", defs.includes("The page sweep asks whether a page"));
  ok("and that state carries between steps", defs.includes("still there in step 5"));

  // The map, not its text: see the note in build-notes.test.ts. `has` proves
  // registration without importing the handler.
  ok("the registry can execute it", REGISTRY.has("browser_interact"));
}

console.log(`\n${checks} journey checks, ${failures} failed`);
if (failures > 0) process.exit(1);
