import type { RenderReport, RouteRender } from "./render.js";

/**
 * WHY the page gate failed, in a form that survives the build.
 *
 * `checkPage` reaching the database as the bare word "fail" was measured as a
 * real gap on 2026-12-06: production showed five consecutive app builds with
 * `page=fail, compiles=pass` across completely unrelated prompts (a weather
 * app, a movie app, a dead-code analysis, a 3D site) and NOTHING anywhere
 * could say why. `verify_report` was null, `build_outcome` kept only the
 * verdict, and the `build_messages` tool rows cap at 28 characters, so the
 * sweep's own account of the failure existed only inside one model's
 * conversation and was gone. The product could not explain its most important
 * gate.
 *
 * The sweep already knows: `RouteRender` carries `blank`, `errors`,
 * `overlay`, `failedRequests`, `emptyState`, `contentIssue` and
 * `layoutIssues`. This module turns that into a bounded summary that can be
 * written to jsonb and read back months later.
 */

/** One route's reasons, already trimmed to a storable size. */
export interface PageRouteFailure {
  route: string;
  /** Short machine-readable kinds, for counting across builds. */
  kinds: PageFailureKind[];
  /** Human-readable detail, one line per reason, each capped. */
  reasons: string[];
}

export type PageFailureKind =
  | "blank"
  | "console-error"
  | "overlay"
  | "failed-request"
  /** No longer PRODUCED, as of 2026-12-11: a first-run empty state stopped
   *  being able to fail a route, so naming it as a reason the gate failed
   *  would be false — exactly the reason layout findings were never listed
   *  here. The member stays because stored rows written before that date
   *  carry it in `kinds` and `kindCounts`, and a row that cannot be read back
   *  is a row that has been deleted. It travels on its own now, through
   *  `summariseEmptyStateFindings`. */
  | "empty-state"
  | "content"
  | "unreachable"
  /** The sweep said this route failed and recorded nothing to explain it.
   *  Kept as its own kind rather than dropped: a reason that was never
   *  recorded is not the same as a route with no problem, and silently
   *  omitting it would make the summary agree with a clean page. */
  | "no-reason-recorded";

export interface PageFailureSummary {
  /** Failing routes, newest-sweep order, capped by MAX_ROUTES. */
  routes: PageRouteFailure[];
  /** How many failing routes did not fit in `routes`. 0 means all of them did. */
  routesOmitted: number;
  /** Every kind seen across ALL failing routes, including omitted ones, with
   *  counts — so a cap can never hide a kind entirely. */
  kindCounts: Partial<Record<PageFailureKind, number>>;
  /** Total failing or unreachable routes, whatever fitted above. */
  failingRoutes: number;
  /** Routes the sweep did look at, for the denominator. */
  routesChecked: number;
}

/** Enough to diagnose, small enough to carry in a build row forever. */
const MAX_ROUTES = 6;
const MAX_REASONS_PER_ROUTE = 4;
const MAX_REASON_CHARS = 200;

function clip(s: string): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_REASON_CHARS ? flat : `${flat.slice(0, MAX_REASON_CHARS - 1)}…`;
}

/** Reasons for one route, in the order a person would want to read them:
 *  the page being absent first, then what the browser said, then content. */
export function routeFailureReasons(r: RouteRender): { kinds: PageFailureKind[]; reasons: string[] } {
  const kinds: PageFailureKind[] = [];
  const reasons: string[] = [];
  const add = (kind: PageFailureKind, reason: string): void => {
    if (!kinds.includes(kind)) kinds.push(kind);
    reasons.push(clip(reason));
  };

  if (r.blank) add("blank", "the page rendered nothing: #root exists but has no children");
  if (r.overlay !== undefined && r.overlay.trim() !== "") {
    add("overlay", `the dev server showed an error overlay: ${r.overlay}`);
  }
  for (const e of r.errors ?? []) {
    if (e.trim() !== "") add("console-error", `the browser reported: ${e}`);
  }
  for (const f of r.failedRequests ?? []) {
    add("failed-request", `the page requested ${f.url} and got HTTP ${f.status}`);
  }
  if (r.contentIssue !== undefined && r.contentIssue.trim() !== "") {
    add("content", r.contentIssue);
  }
  // Layout findings and the first-run empty state are deliberately NOT listed
  // here. Neither makes a route fail (see the comment on `ok` in render.ts), so
  // naming one as a reason the gate failed would be false — and worse, the
  // empty state would appear FIRST on a route that actually broke on a
  // TypeError, which is how it read until 2026-12-11. They travel on their own,
  // through `summariseLayoutFindings` and `summariseEmptyStateFindings`.

  // The honest case. A route marked failed with every reason field empty is
  // a gap in the sweep, not a healthy page, and it must read that way.
  if (reasons.length === 0) {
    add("no-reason-recorded", "the sweep marked this route failed but recorded no reason");
  }
  return { kinds, reasons: reasons.slice(0, MAX_REASONS_PER_ROUTE) };
}

/**
 * Summarise a sweep, or `null` when there is genuinely nothing to explain —
 * every route it saw was fine and none was unreachable.
 *
 * `null` means "no failure", NOT "no information": a report with no routes at
 * all still produces a summary, because a sweep that looked at nothing has not
 * shown that anything renders.
 */
export function summarisePageFailure(report: RenderReport): PageFailureSummary | null {
  const routes = report.routes ?? [];
  const unreachable = report.unreachable ?? [];
  const broken = routes.filter((r) => !r.ok);

  if (broken.length === 0 && unreachable.length === 0 && routes.length > 0) return null;

  const entries: PageRouteFailure[] = [];
  const kindCounts: Partial<Record<PageFailureKind, number>> = {};
  const count = (kind: PageFailureKind): void => {
    kindCounts[kind] = (kindCounts[kind] ?? 0) + 1;
  };

  for (const r of broken) {
    const { kinds, reasons } = routeFailureReasons(r);
    for (const k of kinds) count(k);
    entries.push({ route: r.route, kinds, reasons });
  }
  // The preflight is a plain HTTP GET of the base URL made before Chromium
  // launched, so it says whether ANYTHING was serving on that port. When it
  // failed, every unreachable route has one cause and it is not the app's
  // code — saying so once, on each route, stops a model rewriting working
  // files to chase a dead port.
  const preflight = report.preflight;
  const serverDown = preflight && preflight.ok === false ? preflight.error : null;

  for (const route of unreachable) {
    count("unreachable");
    const detail = report.unreachableReasons?.[route];
    const reasons: string[] = [];
    if (detail?.navigated) {
      // It opened. Calling this "unreachable" was the old lie.
      reasons.push(
        `the page opened but inspecting it failed, so nothing about it was verified: ${detail.message}`,
      );
    } else if (detail) {
      reasons.push(`the browser could not open the route: ${detail.message}`);
    } else {
      reasons.push("the route was declared but the browser could not be driven to it");
    }
    if (serverDown) {
      reasons.push(
        `nothing answered a plain HTTP request on the preview server before the browser even started (${serverDown}) — ` +
          `this is the preview environment, not your code, so do not rewrite working files to chase it`,
      );
    } else if (preflight && preflight.ok === true) {
      reasons.push(
        `the preview server itself answered HTTP ${preflight.status} in ${preflight.ms}ms, so the server is up and the failure is in the page or the browser`,
      );
    }
    entries.push({ route, kinds: ["unreachable"], reasons });
  }

  // A sweep that saw no routes at all has proven nothing. Say so instead of
  // returning an empty summary that reads like a clean result.
  //
  // `fatal` is the script's own top-level throw — Chromium failing to launch,
  // the input file being unreadable. It was written by the script and parsed
  // by nobody, so this exact case produced the sentence below with no cause
  // attached. If one was recorded, it IS the answer.
  if (entries.length === 0) {
    count("no-reason-recorded");
    const why = report.fatal
      ? `the page sweep itself failed before it could look at any route: ${report.fatal}`
      : report.preflight && report.preflight.ok === false
        ? `the sweep observed no route, and nothing answered a plain HTTP request on the preview server (${report.preflight.error})`
        : "the sweep returned no routes, so no page was observed";
    entries.push({
      route: "(none)",
      kinds: ["no-reason-recorded"],
      reasons: [why],
    });
  }

  return {
    routes: entries.slice(0, MAX_ROUTES),
    routesOmitted: Math.max(0, entries.length - MAX_ROUTES),
    kindCounts,
    failingRoutes: entries.length,
    routesChecked: routes.length,
  };
}

/** One line for a log or a status card — the kinds and the first route, so a
 *  grep over logs answers "why did the page gate fail" without a database. */
export function pageFailureLine(summary: PageFailureSummary | null): string {
  if (summary === null) return "pageFailure=none";
  const kinds = Object.entries(summary.kindCounts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${k}:${n}`)
    .join(",");
  const first = summary.routes[0];
  return (
    `pageFailure=${kinds || "none"} ` +
    `failingRoutes=${summary.failingRoutes}/${summary.routesChecked} ` +
    `first=${first ? `${first.route} ${first.reasons[0] ?? ""}` : "(none)"}`
  );
}


/** One route's first-run empty state — advisory, never a gate failure. */
export interface EmptyStateFinding {
  route: string;
  copy: string;
}

/**
 * The first-run empty-state copy across a sweep, or `null` when there is none.
 *
 * Separate from `PageFailureSummary` for the reason layout notes are: whether
 * an app should open with seeded sample rows is a PRODUCT decision, not a
 * correctness one. A habit tracker whose first screen says "Add your first
 * habit" is behaving correctly; one that seeds three fake habits has made a
 * different, equally defensible choice. Bite 22: a check whose fix is a
 * judgement call gets a warn row, never a term in a gate's boolean.
 *
 * Measured on build fc514b16 (2026-12-11): the delivered habit tracker
 * rendered a complete, styled dashboard, passed the type check, wired every
 * control, and persisted to localStorage — and the page gate failed it on this
 * one string, which was the correct first-run view of an app with no data yet.
 *
 * Note what is deliberately NOT relaxed with it: `contentIssue`, the
 * collection-surface rule, stays in the verdict. That one fires when an app
 * promising a workspace ships a heading and a button — a hollow app, which is
 * a defect whoever is asked. The two were failing together and only one of
 * them is a matter of taste.
 */
export function summariseEmptyStateFindings(report: RenderReport): EmptyStateFinding[] | null {
  const out: EmptyStateFinding[] = [];
  for (const r of report.routes ?? []) {
    const copy = clip(r.emptyState ?? "");
    if (copy !== "") out.push({ route: r.route, copy });
  }
  return out.length === 0 ? null : out.slice(0, MAX_ROUTES);
}

/** One route's layout notes — advisory, never a gate failure. */
export interface LayoutFinding {
  route: string;
  issues: string[];
}

/**
 * The layout notes across a sweep, or `null` when there are none.
 *
 * Separate from `PageFailureSummary` on purpose. These used to be ANDed into
 * the page verdict, which made a 73px mobile overflow indistinguishable from a
 * page that rendered nothing. They are worth showing and worth fixing; they
 * are not evidence that the app does not work.
 */
export function summariseLayoutFindings(report: RenderReport): LayoutFinding[] | null {
  const out: LayoutFinding[] = [];
  for (const r of report.routes ?? []) {
    const issues = (r.layoutIssues ?? []).map(clip).filter((x) => x !== "");
    if (issues.length > 0) out.push({ route: r.route, issues: issues.slice(0, MAX_REASONS_PER_ROUTE) });
  }
  return out.length === 0 ? null : out.slice(0, MAX_ROUTES);
}
