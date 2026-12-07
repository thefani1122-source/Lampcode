import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  pageFailureLine,
  routeFailureReasons,
  summarisePageFailure,
  type PageFailureSummary,
} from '../src/verify/page-failure.js'
import { allRoutesOk } from '../src/verify/render.js'
import { buildChecksCard } from '../src/verify/checks-card.js'
import type { RenderReport, RouteRender } from '../src/verify/render.js'

let failures = 0
const ok = (name: string, cond: boolean): void => {
  if (cond) { console.log(`✔ ${name}`) } else { failures++; console.log(`✘ ${name}`) }
}

const route = (over: Partial<RouteRender> = {}): RouteRender => ({
  route: '/', ok: true, blank: false, errors: [], failedRequests: [], text: 'Hello', ...over,
})
const report = (over: Partial<RenderReport> = {}): RenderReport => ({
  routes: [route()], unreachable: [], ...over,
})

// ── null means "nothing to explain", never "no information" ──────────────────
ok('a clean sweep produces no summary', summarisePageFailure(report()) === null)
ok(
  'a sweep that saw NO routes still produces a summary',
  summarisePageFailure(report({ routes: [] })) !== null,
)
ok(
  'and says the page was never observed rather than reporting it clean',
  (summarisePageFailure(report({ routes: [] }))?.routes[0]?.kinds ?? []).includes('no-reason-recorded'),
)

// ── the honest case: failed with nothing recorded ────────────────────────────
const silent = summarisePageFailure(report({ routes: [route({ ok: false })] }))
ok('a route failed with no reason fields is still reported', silent !== null)
ok(
  'and it is labelled as a missing reason, not as a healthy page',
  silent?.routes[0]?.kinds[0] === 'no-reason-recorded',
)
ok(
  'the wording says the sweep recorded no reason',
  (silent?.routes[0]?.reasons[0] ?? '').includes('recorded no reason'),
)

// ── each reason kind is picked up and named ──────────────────────────────────
ok('a blank page is reported', routeFailureReasons(route({ ok: false, blank: true })).kinds.includes('blank'))
ok(
  'console errors are reported with their text',
  routeFailureReasons(route({ ok: false, errors: ['TypeError: x is not a function'] }))
    .reasons.some((r) => r.includes('TypeError: x is not a function')),
)
ok(
  'the dev-server overlay is reported',
  routeFailureReasons(route({ ok: false, overlay: 'Failed to resolve import "@/components/ui/button"' }))
    .reasons.some((r) => r.includes('Failed to resolve import')),
)
ok(
  'a failed request names its url and status',
  routeFailureReasons(route({ ok: false, failedRequests: [{ url: '/api/weather', status: 500 }] }))
    .reasons.some((r) => r.includes('/api/weather') && r.includes('500')),
)
ok(
  'first-run empty-state copy is reported',
  routeFailureReasons(route({ ok: false, emptyState: 'No movies yet' }))
    .reasons.some((r) => r.includes('No movies yet')),
)
ok(
  'a content issue is reported',
  routeFailureReasons(route({ ok: false, contentIssue: 'only a shell rendered' }))
    .kinds.includes('content'),
)
ok(
  'layout issues are reported',
  routeFailureReasons(route({ ok: false, layoutIssues: ['horizontal overflow at 375px'] }))
    .kinds.includes('layout'),
)

// Empty strings are not reasons. A blank overlay or a whitespace error must not
// masquerade as a recorded cause — that would turn an unexplained failure into
// an explained one.
const blankish = routeFailureReasons(route({ ok: false, overlay: '   ', errors: [''], emptyState: '' }))
ok('whitespace-only fields do not count as reasons', blankish.kinds[0] === 'no-reason-recorded')

// ── unreachable routes are their own kind ───────────────────────────────────
const unreach = summarisePageFailure(report({ unreachable: ['/settings'] }))
ok('an unreachable route produces a summary even when visited routes are fine', unreach !== null)
ok('it is counted as unreachable', (unreach?.kindCounts.unreachable ?? 0) === 1)
ok('and names the route', unreach?.routes.some((r) => r.route === '/settings') === true)

// ── a cap can never hide a kind ─────────────────────────────────────────────
const many = summarisePageFailure(report({
  routes: Array.from({ length: 10 }, (_, i) => route({ route: `/p${i}`, ok: false, blank: true })),
}))
ok('the stored route list is capped', (many?.routes.length ?? 0) <= 6)
ok('the overflow is stated rather than silently dropped', (many?.routesOmitted ?? 0) === 4)
ok('the total still counts every failing route', many?.failingRoutes === 10)
ok('and the kind count covers the omitted ones too', (many?.kindCounts.blank ?? 0) === 10)

const longOverlay = summarisePageFailure(report({
  routes: [route({ ok: false, overlay: 'x'.repeat(5000) })],
}))
ok(
  'a long reason is clipped so the row stays storable',
  (longOverlay?.routes[0]?.reasons[0]?.length ?? 0) <= 240,
)

// ── the log line answers "why" without a database ───────────────────────────
ok('no failure reads as none', pageFailureLine(null) === 'pageFailure=none')
const line = pageFailureLine(summarisePageFailure(report({
  routes: [route({ route: '/movies', ok: false, blank: true })],
})))
ok('the line names the kind', line.includes('blank:1'))
ok('the line names the first route', line.includes('/movies'))
ok('the line carries the denominator', line.includes('failingRoutes=1/1'))

// ── allRoutesOk is fail-closed on an empty report ───────────────────────────
// [].every(...) is true, so an empty route list used to read as a clean PASS
// in all three callers. This is the case that would have caught it.
ok('an empty sweep is NOT a pass', allRoutesOk(report({ routes: [] })) === false)
ok('a clean sweep still passes', allRoutesOk(report()) === true)
ok('a broken route still fails', allRoutesOk(report({ routes: [route({ ok: false })] })) === false)
ok('an unreachable route still fails', allRoutesOk(report({ unreachable: ['/x'] })) === false)

// ── the checks card shows what happened, not three guesses ──────────────────
const summary: PageFailureSummary = summarisePageFailure(report({
  routes: [route({ route: '/movies', ok: false, blank: true })],
}))!
const card = buildChecksCard({
  checkPage: 'fail', checkTypes: 'pass', checkTests: 'none',
  turnsExhausted: false, budgetExhausted: false,
  wiring: { deadHandlers: 0, bareButtons: 0, formsNoSubmit: 0, deadLinks: 0, missingEndpoints: 0, orphanEndpoints: 0, placeholders: 0, hardcodedDevHosts: 0, total: 0 },
  pageFailure: summary,
})
const opensRow = card.rows.find((r) => r.id === 'opens')
ok('the opens row is still a fail', opensRow?.status === 'fail')
ok('and names the route', (opensRow?.detail ?? '').includes('/movies'))
ok('and says what went wrong there', (opensRow?.detail ?? '').includes('rendered nothing'))

const genericCard = buildChecksCard({
  checkPage: 'fail', checkTypes: 'pass', checkTests: 'none',
  turnsExhausted: false, budgetExhausted: false,
  wiring: { deadHandlers: 0, bareButtons: 0, formsNoSubmit: 0, deadLinks: 0, missingEndpoints: 0, orphanEndpoints: 0, placeholders: 0, hardcodedDevHosts: 0, total: 0 },
})
ok(
  'with no reason recorded the row keeps the generic wording rather than inventing one',
  (genericCard.rows.find((r) => r.id === 'opens')?.detail ?? '').includes('the page is blank, missing expected'),
)

// ── wiring: the verdict and the reason come from the same report ─────────────
const shared = readFileSync(new URL('../src/agents/tools/shared.ts', import.meta.url), 'utf8')
const verdict = shared.indexOf('ctx.gateResults.checkPage = passed ? "pass" : "fail"')
const reason = shared.indexOf('ctx.gateResults.pageFailure = passed')
ok('the sweep sets the verdict', verdict >= 0)
ok('the sweep sets the reason', reason >= 0)
ok('both are decided from the same `passed`, so they cannot disagree', verdict >= 0 && reason > verdict)
ok(
  'a pass CLEARS the reason, so a fixed failure cannot outlive it',
  /pageFailure = passed\s*\n?\s*\? undefined/.test(shared),
)

// ── wiring: it reaches the database and the log ─────────────────────────────
const buildSrc = readFileSync(new URL('../src/server/routes/build.ts', import.meta.url), 'utf8')
ok(
  'the reason is written into build_outcome',
  buildSrc.includes('{ pageFailure: result.gateResults.pageFailure }'),
)
ok(
  'absent stays absent rather than becoming an empty object',
  buildSrc.includes('result.gateResults.pageFailure === undefined'),
)
ok(
  'the honest-status log line carries the reason',
  buildSrc.includes('pageFailureLine(outcome.pageFailure ?? null)'),
)
ok(
  'the checks card is given the reason',
  buildSrc.includes('pageFailure: outcome.pageFailure ?? null'),
)

// The persisted row spreads `...outcomeDraft` (which carries the reason) and
// then `...projected` (which owns every gate verdict). Nothing made those two
// agree, so the row could have said "pass" beside a stale reason. The verdict
// wins; the reason follows it or is dropped.
ok(
  'the persisted reason follows the FOLD verdict, not the draft',
  /if \(outcome\.checkPage !== "fail" && outcome\.pageFailure !== undefined\) \{\s*\n\s*delete outcome\.pageFailure;/.test(buildSrc),
)
const draftIdx = buildSrc.indexOf('...outcomeDraft,')
const projIdx = buildSrc.indexOf('...projected,')
const reconcileIdx = buildSrc.indexOf('delete outcome.pageFailure;')
ok('the draft is spread first', draftIdx >= 0)
ok('the fold is spread over it', projIdx > draftIdx)
ok(
  'and the reconciliation happens after BOTH, or it would be undone by the spread',
  reconcileIdx > projIdx,
)

// ── the gate-results shape is declared three times; keep them in step ───────
// tools.ts carries the note promising this case exists. Without it, a fourth
// field added to one declaration and not the others compiles fine and silently
// loses data on the way out.
const toolsSrc = readFileSync(new URL('../src/agents/tools.ts', import.meta.url), 'utf8')
const dispatchSrc = readFileSync(new URL('../src/agents/dispatcher.ts', import.meta.url), 'utf8')
const declarations = [
  ...toolsSrc.matchAll(/writesAfterCheckTests\?: number;[\s\S]{0,900}?\n\s*\}/g),
  ...dispatchSrc.matchAll(/writesAfterCheckTests\?: number;[\s\S]{0,900}?\n\s*\}/g),
].map((m) => m[0])
ok('all three gate-result declarations were found', declarations.length === 3)
ok(
  'every one of them carries pageFailure',
  declarations.length === 3 && declarations.every((d) => d.includes('pageFailure')),
)

console.log(failures === 0 ? '\nAll page-failure cases passed.' : `\n${failures} case(s) failed.`)
if (failures > 0) process.exit(1)
