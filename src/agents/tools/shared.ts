import { declaredRoutes } from "../../verify/wiring.js";
import { currentProjectFiles } from "../file-deletion.js";
import { routesToVisit, formatRenderForAgent, allRoutesOk } from "../../verify/render.js";
import { formatApiProblems } from "../../verify/api-findings.js";
import { recordApiTraffic } from "../api-traffic.js";
import { formatInteractions } from "../../verify/interactions.js";
import { checkInteractions, checkRender } from "../../preview/e2b-service.js";
import type { ToolExecutionContext } from "../tools.js";

export const NOT_READY =
  "The sandbox is still starting, so there is nothing to read yet. This is normal at " +
  "the beginning of a new build — go ahead and write your files with write_files, " +
  "then read and check afterwards.";
export const isNoSandbox = (e: unknown): boolean =>
  e instanceof Error && e.message.includes("no live sandbox");

/**
 * The files a READ-ONLY analysis should look at.
 *
 * When a repository has been ingested the question is about the user's code, so
 * that is what every analyser reads. Otherwise it is the generated app, exactly
 * as before.
 *
 * Only ever called from read paths. A write must not be redirected: an
 * `edit_file` aimed at the preview would otherwise land on a clone of someone
 * else's repository, and `write_files` would record a generated file into an
 * ingested project's map. Those tools keep calling `currentProjectFiles`
 * directly, and `scripts/repo-mode.test.ts` asserts the split stays that way.
 */
export function analysisFiles(ctx: ToolExecutionContext): Record<string, string> {
  const repo = ctx.repoFiles;
  if (repo && Object.keys(repo).length > 0) return repo;
  return currentProjectFiles(ctx.projectFiles, ctx.generatedFiles, ctx.deletedFiles);
}

/** True when this turn is working on an ingested repository rather than a build. */
export function inRepoMode(ctx: ToolExecutionContext): boolean {
  return ctx.repoFiles !== undefined && Object.keys(ctx.repoFiles).length > 0;
}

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
    ctx.gateResults.checkPage = allRoutesOk(report) ? "pass" : "fail";
    ctx.gateResults.writesAfterCheckPage = 0;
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
  const apiProblems = formatApiProblems(ctx.apiTraffic?.value ?? []);
  if (apiProblems !== "") out += `\n\n${apiProblems}`;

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

