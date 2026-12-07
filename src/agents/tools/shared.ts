import { declaredRoutes } from "../../verify/wiring.js";
import { currentProjectFiles } from "../file-deletion.js";
import { routesToVisit, formatRenderForAgent, allRoutesOk } from "../../verify/render.js";
import { summariseLayoutFindings, summarisePageFailure } from "../../verify/page-failure.js";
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
import { checkInteractions, checkRender, fuzzInputs, probeAuthorization } from "../../preview/e2b-service.js";
import { formatAuthzReport, planAuthzProbe } from "../../verify/authz-probe.js";
import { formatFuzzReport, planInputFuzz } from "../../verify/input-fuzz.js";
import type { ToolExecutionContext } from "../tools.js";

export const NOT_READY =
  "The sandbox is still starting, so there is nothing to read yet. This is normal at " +
  "the beginning of a new build — go ahead and write your files with write_files, " +
  "then read and check afterwards.";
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
  if (g.checkPage) g.writesAfterCheckPage = (g.writesAfterCheckPage ?? 0) + 1;
  if (g.checkTypes) g.writesAfterCheckTypes = (g.writesAfterCheckTypes ?? 0) + 1;
  if (g.checkTests) g.writesAfterCheckTests = (g.writesAfterCheckTests ?? 0) + 1;
}

export async function runPageSweep(
  ctx: ToolExecutionContext,
  projectId: string,
  trigger: "asked" | "never" | "stale",
): Promise<string | null> {
  const files = currentProjectFiles(ctx.projectFiles, ctx.generatedFiles, ctx.deletedFiles);
  const declared = new Set<string>();
  for (const code of Object.values(files)) {
    for (const r of declaredRoutes(code)) declared.add(r);
  }
  const routes = routesToVisit([...declared]);

  const { report, ran } = await checkRender(
    projectId,
    routes,
    ctx.requireInitialContent ?? true,
    ctx.requireCollectionSurface ?? false,
  );
  if (!ran || !report) return null;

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
  }

  // Only what moved since last time. The sweep costs the same either way; what
  // this saves is the tokens every later round pays to carry a repeat of the
  // same working pages.
  const previous = ctx.lastRender?.report ?? null;
  if (ctx.lastRender) ctx.lastRender.report = report;
  let out = formatRenderForAgent(report, previous);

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
  return out;
}

