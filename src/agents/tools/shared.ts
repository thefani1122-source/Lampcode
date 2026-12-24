import { declaredRoutes } from "../../verify/wiring.js";
import { currentProjectFiles } from "../file-deletion.js";
import { routesToVisit, formatRenderForAgent, allRoutesOk } from "../../verify/render.js";
import {
  summariseEmptyStateFindings,
  summariseLayoutFindings,
  summarisePageFailure,
} from "../../verify/page-failure.js";
import {
  compareDeclaredObserved,
  formatApiProblems,
  formatClientMismatchWarning,
} from "../../verify/api-findings.js";
import { buildContract } from "../../verify/http-shape.js";
import { declaredApiShapes } from "../../verify/declared-shape.js";
import { recordApiTraffic } from "../api-traffic.js";
import { analysisFiles } from "../analysis-files.js";
import { formatInteractions } from "../../verify/interactions.js";
import { checkInteractions, checkRender, fuzzInputs, probeAuthorization, readSandboxLogs } from "../../preview/e2b-service.js";
import { formatAuthzReport, planAuthzProbe } from "../../verify/authz-probe.js";
import { formatFuzzReport, planInputFuzz } from "../../verify/input-fuzz.js";
import type { ToolExecutionContext } from "../tools.js";

export const NOT_READY =
  "The sandbox is still starting, so there is nothing to read yet. This is normal at " +
  "the beginning of a new build — go ahead and write your files with write_files, " +
  "then read and check afterwards.";
/**
 * What a tool says when it needs a running sandbox and there is none.
 *
 * NOT_READY above is written for the START of a build, where it is true and
 * useful: the sandbox really is coming, and writing first is the right move.
 * It was also the answer on the query path — a question or a code review —
 * which never starts a sandbox, so a model asked to review a project was told
 * "the sandbox is still starting… go ahead and write your files with
 * write_files", in a turn that offers no write tool. It concluded, reasonably,
 * that it could not read files (reported from the product, 2026-12-24). On
 * that path the answer says what is true, starts with `Error:` so the call is
 * recorded as the failure it is, and names the reads that DO work.
 */
export function noSandboxAnswer(ctx: { queryMode?: boolean | undefined }, what: string): string {
  if (!ctx.queryMode) return NOT_READY;
  return (
    `Error: no sandbox is running for this project while answering a question, so ${what} could not be done here. ` +
    "read_file, glob and grep still work: they read the project's saved files. Answer from those, " +
    "and say plainly in the answer what you could not check."
  );
}

export const isNoSandbox = (e: unknown): boolean =>
  e instanceof Error && e.message.includes("no live sandbox");

export function lineCount(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length;
}

export function noteChurn(
  ctx: ToolExecutionContext,
  before: string,
  after: string,
  kind: "created" | "replaced" | "edited" | "deleted",
): void {
  const c = ctx.churn;
  if (!c) return;
  c.removed += lineCount(before);
  c.added += lineCount(after);
  c[kind] += 1;
}

export function noteWrite(ctx: ToolExecutionContext): void {
  if (ctx.writeCounter) ctx.writeCounter.value += 1;
  const g = ctx.gateResults;
  if (!g) return;
  // `"not-applicable"` is truthy, so this would have counted writes against a
  // gate that does not apply. Non-zero staleness then sends build.ts's
  // freshness pass into `checkRender`, which records a real pass/fail and
  // overwrites the not-applicable verdict — the gate would come back through
  // the back door. A gate that does not apply cannot go stale.
  if (g.checkPage && g.checkPage !== "not-applicable") {
    g.writesAfterCheckPage = (g.writesAfterCheckPage ?? 0) + 1;
  }
  if (g.checkTypes) g.writesAfterCheckTypes = (g.writesAfterCheckTypes ?? 0) + 1;
  if (g.checkTests) g.writesAfterCheckTests = (g.writesAfterCheckTests ?? 0) + 1;
}

/**
 * Did THIS build write anything a browser could render?
 *
 * This is the loophole closer for `producesApp: false`. A label alone must
 * never be able to switch the page gate off, or "is app mein dead code
 * dhoondo" and "build me a dashboard but call it an analysis" would be worth
 * the same to the record. So the label is necessary and NOT sufficient: the
 * build must also have written no renderable surface, which is read from the
 * files this build actually produced rather than from anyone's say-so.
 *
 * Deliberately broad on what counts as a surface, because the cost of the two
 * mistakes is not symmetric. A false positive here means an analysis task
 * keeps being gated — annoying, honest. A false negative means a real app
 * build reports success with its page never opened. So anything that smells
 * like an entry point, page, route or component counts.
 */
const RENDERABLE_SURFACE_RE =
  /(^|\/)(App|Main|Root|Index|index|main|page|layout|template|error|loading|not-found)\.(tsx|jsx|ts|js|vue|svelte)$|(^|\/)(pages|routes|app|screens|views|components)\//i;

/**
 * Does the page gate apply to this build at all?
 *
 * Re-evaluated on every call rather than decided once, and that is the point:
 * a task may declare it produces no app and then write `src/App.tsx` anyway,
 * at which point the gate comes back on by itself. There is no moment after
 * which the gate is switched off for the rest of the build.
 *
 * Narrowed to the two fields the rule actually reads, so the tool loop can ask
 * the SAME function at the point the model claims to be finished — without a
 * cast and, more importantly, without a second copy of the rule. A duplicated
 * gate is the kind where one copy gets the fix; `ToolExecutionContext` still
 * satisfies this shape, so every existing caller is unchanged.
 */
export interface PageGateInputs {
  taskProducesApp?: boolean | undefined;
  generatedFiles?: Record<string, string> | undefined;
}

export function pageGateApplies(ctx: PageGateInputs): boolean {
  if (ctx.taskProducesApp !== false) return true;
  return wroteRenderableSurface(ctx);
}

export function wroteRenderableSurface(ctx: PageGateInputs): boolean {
  const written = ctx.generatedFiles;
  if (!written) return false;
  for (const path of Object.keys(written)) {
    if (RENDERABLE_SURFACE_RE.test(path)) return true;
  }
  return false;
}

/** How much of the servers' own output travels with a page failure. */
const FAILURE_LOG_CHARS = 3_000;

/**
 * The servers' own account of the moment the page failed, handed over with the
 * failure instead of left for a second call.
 *
 * Why this is not "the model can just call read_logs". It can, and on the
 * build that produced CLAUDE.md bite 32 it did — it ran a production build, a
 * type check, the suite and a direct browser journey, and then wrote: "No
 * source change would honestly clear that verdict based on the evidence
 * available." A gate that reports a verdict and makes the model go and find
 * the evidence is a gate that gets guessed at, because the model has to decide
 * what to look at before it knows what went wrong. Claude Code does not work
 * this way: when a command fails, its stderr is already in front of me.
 *
 * Only on a FAILURE, and bounded to the tail — the end is where a crash is, as
 * with any log — so a passing sweep costs nothing and a failing one costs a few
 * hundred tokens against a round the model was otherwise going to spend
 * fetching the same thing.
 */
async function serverAccountOfFailure(projectId: string): Promise<string> {
  try {
    const logs = await readSandboxLogs(projectId);
    if (!logs) return "";
    const tail = (lines: string[]): string => {
      const joined = lines.join("\n");
      return joined.length <= FAILURE_LOG_CHARS
        ? joined
        : `[…earlier output omitted]\n${joined.slice(-FAILURE_LOG_CHARS)}`;
    };
    const parts: string[] = [];
    if (logs.dev.length > 0) parts.push(`Dev server, most recent output:\n${tail(logs.dev)}`);
    if (logs.backend.length > 0) parts.push(`Backend, most recent output:\n${tail(logs.backend)}`);
    if (parts.length === 0) {
      // Said out loud rather than omitted. Silence from a server that should be
      // logging requests is itself a finding — it is what "nothing is
      // listening on this port" looks like from here.
      return (
        "The servers have logged NOTHING. For a dev server that logs each request, that is " +
        "itself evidence: it suggests nothing reached it, rather than that it answered badly."
      );
    }
    return parts.join("\n\n");
  } catch {
    // A failure to read logs must never replace the page failure being
    // reported. The verdict above is the answer; this was only corroboration.
    return "";
  }
}

/**
 * What a page sweep came back with.
 *
 * Two members, never a bare null, because "every page rendered" and "I could
 * not look at any page" are opposite findings and the caller has to say which
 * to the model. This used to be `string | null`, and the null was the whole
 * problem: `write-files.ts` answered it with a fixed sentence that named no
 * cause, which is the shape of failure bite 32 was about.
 */
export type PageSweepResult =
  /** The sweep ran. `text` is what the model should be shown about the pages. */
  | { text: string }
  /** It did not run, and this is why — in words a model can act on, or at
   *  least report honestly instead of guessing at. */
  | { unavailable: string };

export async function runPageSweep(
  ctx: ToolExecutionContext,
  projectId: string,
  trigger: "asked" | "never" | "stale",
): Promise<PageSweepResult> {
  const files = currentProjectFiles(ctx.projectFiles, ctx.generatedFiles, ctx.deletedFiles);
  const declared = new Set<string>();
  for (const code of Object.values(files)) {
    for (const r of declaredRoutes(code)) declared.add(r);
  }
  const routes = routesToVisit([...declared]);

  const { report, ran, reason } = await checkRender(
    projectId,
    routes,
    ctx.requireInitialContent ?? true,
    ctx.requireCollectionSurface ?? false,
  );
  // Could not look. Returning the REASON rather than a bare null, because the
  // caller has to tell the model why — see the long note on `checkRender`.
  // `gateResults` is deliberately left alone here: "the sweep could not run" is
  // not a verdict, and writing one would be the unknown-vs-none mistake this
  // codebase is built around. build.ts records it as unverified from the
  // absence.
  if (!ran || !report) return { unavailable: reason ?? "no reason was reported" };

  if (ctx.gateResults) {
    const passed = allRoutesOk(report);
    ctx.gateResults.checkPage = passed ? "pass" : "fail";
    ctx.gateResults.writesAfterCheckPage = 0;
    // Set from the SAME report that decided the verdict, so the two can never
    // disagree, and cleared on a pass so a failure the model has since fixed
    // cannot outlive it — last call wins, exactly as the verdict does.
    // `summarisePageFailure` returns null only when there is nothing to
    // explain, which cannot be true once the verdict is "fail" — but if the
    // two ever diverge, record that rather than leaving the reason blank.
    ctx.gateResults.pageFailure = passed
      ? undefined
      : summarisePageFailure(report) ?? {
          routes: [{
            route: "(unknown)",
            kinds: ["no-reason-recorded"],
            reasons: ["the page gate failed but the sweep summary found nothing to report"],
          }],
          routesOmitted: 0,
          kindCounts: { "no-reason-recorded": 1 },
          failingRoutes: 1,
          routesChecked: report.routes.length,
        };
    // Set on a PASS too, unlike the failure reason: a layout note is not a
    // failure, so a page that renders correctly can still carry one.
    ctx.gateResults.layoutFindings = summariseLayoutFindings(report) ?? undefined;
    // Same treatment, same reason: an app that renders correctly and opens
    // empty is the NORMAL case this describes, so it is recorded on a pass
    // too. If it were only recorded on a failure it would be recorded never,
    // since it no longer causes one (render.ts, 2026-12-11).
    ctx.gateResults.emptyStateFindings = summariseEmptyStateFindings(report) ?? undefined;
  }

  // Only what moved since last time. The sweep costs the same either way; what
  // this saves is the tokens every later round pays to carry a repeat of the
  // same working pages.
  const previous = ctx.lastRender?.report ?? null;
  if (ctx.lastRender) ctx.lastRender.report = report;
  let out = formatRenderForAgent(report, previous);

  // The evidence, with the verdict, in the same turn. See
  // serverAccountOfFailure for why the model is not left to go and get it.
  if (!allRoutesOk(report)) {
    const account = await serverAccountOfFailure(projectId);
    if (account) {
      out +=
        "\n\n── What the servers themselves logged ──\n" +
        "This is their own output, not a summary of it. Read it before changing any file: it " +
        "separates a page that loaded and misbehaved from a port with nothing behind it, and " +
        "those have opposite remedies.\n" +
        account;
    }
  }

  // ── what the app ASKED ITS BACKEND, and whether it got it ──────────────
  // The render sweep answers "did a page appear". It cannot answer "did the
  // two halves of this app agree", and that is the failure all three gates
  // miss: a frontend reading res.data.items from a backend answering
  // { results: [...] } renders, type-checks and passes its tests. The traffic
  // is now recorded while those pages load, so the answer is free.
  //
  // Problems only here. The full contract is check_api's job: this is a
  // warning a build must not finish without seeing, not a question.
  recordApiTraffic(ctx, report.exchanges ?? []);

  // Pages render — so now ask whether anything on them WORKS.
  //
  // This is the question the render sweep cannot answer and the one the owner
  // keeps asking: buttons that are there and do nothing. The probe already
  // existed, but it ran at the end of finishPreview, after the build was
  // delivered, so the model never saw a word of it. A finding the builder
  // cannot act on is a report, not a check.
  //
  // Gated twice on purpose. Only when every route renders — a dead button and
  // a page that never loaded are indistinguishable otherwise — and only ONCE
  // per build, because driving a real browser over several pages costs seconds
  // and the answer rarely changes twice.
  if (allRoutesOk(report) && ctx.interactionsProbed && !ctx.interactionsProbed.value) {
    const routes = report.routes.map((r) => r.route);
    const { findings, ran, traffic: probeTraffic } = await checkInteractions(projectId, routes);
    console.log(
      `[tools] interactions in-build trigger=${trigger} routes=${routes.length} ` +
      `ran=${ran} findings=${findings.length}`,
    );
    if (ran) {
      // Only consume the once-per-build attempt after the probe actually ran.
      // An unavailable sandbox must remain retryable on the next page sweep.
      ctx.interactionsProbed.value = true;
      // The probe CLICKS, so this is the only traffic in a build that is not a
      // page-load GET unless the model writes a journey.
      recordApiTraffic(ctx, probeTraffic);
      if (findings.length > 0) {
        out += `\n\n${formatInteractions(findings)}`;
      } else {
        out += `\n\nI also operated the controls on those pages: every button, link and form I ` +
          `could try produced a visible response.`;
      }
    } else {
      out += `\n\nThe interaction probe could not run; it remains pending and can be retried on the next page check.`;
    }
  }

  // ── what the app ASKED ITS BACKEND, and whether it got it ──────────────
  // The render sweep answers "did a page appear". It cannot answer "did the
  // two halves of this app agree", and that is the failure all three gates
  // miss: a frontend reading res.data.items from a backend answering
  // { results: [...] } renders, type-checks and passes its tests.
  //
  // Read from the accumulator, not from this render alone, so a problem the
  // interaction probe or an earlier journey exposed is still reported here.
  // Problems only: the full contract is check_api's job, and this is a warning
  // a build must not be able to finish without having seen.
  const recorded = ctx.apiTraffic?.value ?? [];
  const apiProblems = formatApiProblems(recorded);
  if (apiProblems !== "") out += `\n\n${apiProblems}`;

  // And whether the frontend's own types agree with what came back. This is
  // the comparison that catches `res.data.items` against `{ results: [...] }`
  // — green on all three gates and broken for the user. Wrapped because it
  // walks a TypeScript program and a page check must not fail on that.
  if (recorded.length > 0) {
    try {
      const files = analysisFiles(ctx);
      if (Object.keys(files).length > 0) {
        const warning = formatClientMismatchWarning(
          compareDeclaredObserved(declaredApiShapes(files, projectId), buildContract(recorded)),
        );
        if (warning !== "") out += `\n\n${warning}`;
      }
    } catch {
      // The traffic report above stands on its own; a failed source walk is
      // not a reason to lose it.
    }
  }

  // ── and whether this app checks WHO is asking ──────────────────────────
  // Run here rather than waiting to be asked, because a hole the model never
  // thinks about is a hole that ships, and this one has been OWASP's number
  // one API risk since 2019. ONCE per build: it drives dozens of real
  // requests and the answer rarely changes twice.
  //
  // Gated on there being an authenticated GET to replay, which defers it
  // naturally until after a login has happened — before that there is nothing
  // whose authorization could be tested.
  if (ctx.authzProbed && !ctx.authzProbed.value && planAuthzProbe(recorded).length > 0) {
    const report = await probeAuthorization(projectId, recorded);
    if (report !== null && report.reason === undefined) {
      // Only consume the single attempt once it actually ran.
      ctx.authzProbed.value = true;
      if (report.findings.length > 0) {
        out += `\n\n${formatAuthzReport(report)}`;
      } else if (report.probed > 0) {
        out += `\n\nAll ${report.probed} authenticated endpoint(s) refused an unauthenticated ` +
          `request. Whether one signed-in user can read another's rows is still UNVERIFIED — ` +
          `that needs two accounts.`;
      }
    }
  }

  // ── and what it does when the input is wrong ───────────────────────────
  // Also once per build, also unasked, and for the same reason: a 500 on a
  // malformed id is not something a build should be able to ship in silence.
  // Read-only — nothing here replays a write.
  if (ctx.inputsProbed && !ctx.inputsProbed.value && planInputFuzz(recorded).length > 0) {
    const report = await fuzzInputs(projectId, recorded);
    if (report !== null && report.reason === undefined) {
      ctx.inputsProbed.value = true;
      if (report.findings.length > 0) out += `\n\n${formatFuzzReport(report)}`;
    }
  }

  // This tool's result goes to the MODEL and nowhere else, so without this
  // line there is no way to tell from outside whether the sweep ran, how many
  // pages it saw, or whether the diff is doing its job. `chars` is the figure
  // the cost argument rests on.
  console.log(
    `[tools] page sweep trigger=${trigger} routes=${report.routes.length} ` +
    `broken=${report.routes.filter((r) => !r.ok).length} ` +
    `unreachable=${report.unreachable.length} ` +
    `repeat=${previous !== null} chars=${out.length}`,
  );
  return { text: out };
}


/**
 * What a write in the user's own folder reports instead of a preview URL.
 * There is no preview on this machine yet (phase 2, M1), and the honest answer
 * names how to check the work instead of implying it was checked.
 */
export const USER_FOLDER_NO_PREVIEW =
  "Written to the user's project folder. Nothing has opened or run it: there is no preview " +
  "on this machine yet. Check the work with the project's own commands through `shell` — its " +
  "tests, type check or build, whichever package.json or the project's tooling defines.";

/** The model-facing refusal for changes the user's folder turned down. Nothing was written. */
export function workspaceRefusalText(refused: ReadonlyArray<{ path: string; reason: string }>): string {
  return (
    "Nothing was written — the user's folder refused this change:\n" +
    refused.map((r) => `- ${r.path}: ${r.reason}`).join("\n")
  );
}
