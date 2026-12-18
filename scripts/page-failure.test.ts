import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  pageFailureLine,
  routeFailureReasons,
  summariseEmptyStateFindings,
  summariseLayoutFindings,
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
// Was: 'first-run empty-state copy is reported'. Since 2026-12-11 an empty
// first run cannot fail the gate, so listing it among the gate's reasons would
// be a false statement — and it used to come FIRST, ahead of the real cause.
ok(
  'first-run empty-state copy is NOT reported as a reason the gate failed',
  !routeFailureReasons(route({ ok: false, emptyState: 'No movies yet' }))
    .reasons.some((r) => r.includes('No movies yet')),
)
ok(
  'and a route that broke on an error beside one is still explained by the error',
  routeFailureReasons(route({
    ok: false,
    emptyState: 'No movies yet',
    errors: ['TypeError: movies.map is not a function'],
  })).reasons[0]?.includes('movies.map is not a function') === true,
)
ok(
  'a content issue is reported',
  routeFailureReasons(route({ ok: false, contentIssue: 'only a shell rendered' }))
    .kinds.includes('content'),
)
ok(
  'a layout issue is NOT named as a reason the page gate failed',
  // Widened to `readonly string[]` on purpose: 'layout' is not a
  // `PageFailureKind`, so the typed `.includes` is a compile error rather than
  // a check. The assertion has to survive someone ADDING the kind, which is
  // the exact regression it guards, so it compares strings.
  !(routeFailureReasons(route({ ok: false, layoutIssues: ['horizontal overflow at 375px'] }))
    .kinds as readonly string[]).includes('layout'),
)
// Advisory since 2026-12-07, so naming one here would be a false explanation:
// layout no longer decides `ok`, and a row reading "the app does not open —
// horizontal overflow at 375px" would send the owner after the wrong thing.
// The finding itself must survive, through `summariseLayoutFindings` below.
ok(
  'a route failing ONLY on layout therefore has no reason left to give',
  routeFailureReasons(route({ ok: false, layoutIssues: ['horizontal overflow at 375px'] }))
    .kinds.includes('no-reason-recorded'),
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
  // Only the five ENFORCED kinds belong here; `orphanEndpoints` and
  // `placeholders` are advisory (bite 22) and are not part of ChecksInput.
  wiring: { deadHandlers: 0, bareButtons: 0, formsNoSubmit: 0, deadLinks: 0, missingEndpoints: 0 },
  pageFailure: summary,
})
const opensRow = card.rows.find((r) => r.id === 'opens')
ok('the opens row is still a fail', opensRow?.status === 'fail')
ok('and names the route', (opensRow?.detail ?? '').includes('/movies'))
ok('and says what went wrong there', (opensRow?.detail ?? '').includes('rendered nothing'))

const genericCard = buildChecksCard({
  checkPage: 'fail', checkTypes: 'pass', checkTests: 'none',
  turnsExhausted: false, budgetExhausted: false,
  // Only the five ENFORCED kinds belong here; `orphanEndpoints` and
  // `placeholders` are advisory (bite 22) and are not part of ChecksInput.
  wiring: { deadHandlers: 0, bareButtons: 0, formsNoSubmit: 0, deadLinks: 0, missingEndpoints: 0 },
})
ok(
  'with no reason recorded the row keeps the generic wording rather than inventing one',
  // Reworded 2026-12-11: the old sentence guessed between three causes, one of
  // which ("missing expected first-run content") this gate no longer fails on.
  (genericCard.rows.find((r) => r.id === 'opens')?.detail ?? '')
    .includes('recorded no reason for it'),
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
const buildSrc = readFileSync(new URL('../src/build/run-fast-build.ts', import.meta.url), 'utf8')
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

// ── layout findings: reported, not enforced ─────────────────────────────────
// The pair that proves "advisory" did not become "deleted". Removing
// `layoutIssues` from `ok` is only correct if the finding still reaches the
// owner by another route; otherwise it is just a check quietly switched off.
const layoutReport = report({
  routes: [
    route({ route: '/users', layoutIssues: ['the table overflows horizontally by 73px at 390px'] }),
    route({ route: '/settings' }),
  ],
})
const findings = summariseLayoutFindings(layoutReport)
ok('a layout finding on a PASSING route is still reported', findings !== null)
ok('only the route that has one is listed', findings?.length === 1)
ok('and it is the right route', findings?.[0]?.route === '/users')
ok('with the measurement kept', findings?.[0]?.issues[0]?.includes('73px') === true)
ok('a sweep with no layout findings reports none', summariseLayoutFindings(report()) === null)
ok(
  'an empty issue list is not a finding',
  summariseLayoutFindings(report({ routes: [route({ layoutIssues: [] })] })) === null,
)
ok(
  'a sweep that saw no routes has no findings to report either',
  summariseLayoutFindings(report({ routes: [] })) === null,
)
// Capped like the failure summary, for the same reason: this goes in a DB row
// and a UI card, and an app with 40 routes must not write 40 entries.
const manyRoutes = report({
  routes: Array.from({ length: 12 }, (_, i) =>
    route({ route: `/r${i}`, layoutIssues: [`overflow at ${i}px`] })),
})
ok('the finding list is capped', (summariseLayoutFindings(manyRoutes)?.length ?? 99) <= 6)
const longIssue = summariseLayoutFindings(
  report({ routes: [route({ layoutIssues: ['x'.repeat(5000)] })] }),
)
ok('and each issue is clipped', (longIssue?.[0]?.issues[0]?.length ?? 0) <= 220)

// ── the card shows them as a warn, never as a failure ───────────────────────
const layoutCard = buildChecksCard({
  checkPage: 'pass', checkTypes: 'pass', checkTests: 'none',
  turnsExhausted: false, budgetExhausted: false,
  layoutFindings: findings,
})
const layoutRow = layoutCard.rows.find((r) => r.id === 'layout')
ok('a layout row appears on the card', layoutRow !== undefined)
ok('it is a warn, not a fail', layoutRow?.status === 'warn')
ok('the page gate is untouched by it', layoutCard.rows.find((r) => r.id === 'opens')?.status === 'pass')
ok('the row names the route', layoutRow?.detail?.includes('/users') === true)
ok(
  'no findings means no row — not a clean bill of health for a sweep that may not have run',
  buildChecksCard({
    checkPage: 'pass', checkTypes: 'pass', checkTests: 'none',
    turnsExhausted: false, budgetExhausted: false,
  }).rows.find((r) => r.id === 'layout') === undefined,
)
const twoFindings = buildChecksCard({
  checkPage: 'pass', checkTypes: 'pass', checkTests: 'none',
  turnsExhausted: false, budgetExhausted: false,
  layoutFindings: [
    { route: '/users', issues: ['overflow by 73px'] },
    { route: '/login', issues: ['the form fills the viewport width'] },
  ],
}).rows.find((r) => r.id === 'layout')
ok('a second route is counted rather than dropped', twoFindings?.detail?.includes('1 more') === true)

// ── findings must survive a PASSING build's persistence ─────────────────────
// `pageFailure` is deleted when the verdict is not "fail". Layout findings must
// NOT be, or every finding worth reading would be thrown away: they live on the
// builds that pass. This is the case that catches someone "tidying" the two
// into one condition.
ok(
  'layoutFindings is not reconciled away alongside pageFailure',
  !/checkPage !== "fail"[\s\S]{0,200}?delete outcome\.layoutFindings/.test(buildSrc),
)
ok(
  'and it is persisted into the outcome draft at all',
  /layoutFindings: result\.gateResults\.layoutFindings/.test(buildSrc),
)
ok(
  'and handed to the card',
  /layoutFindings: outcome\.layoutFindings \?\? null/.test(buildSrc),
)

// ── the first-run empty state, the SECOND advisory signal ───────────────────
// Moved out of the page gate on 2026-12-11 (bite 22, render.ts). Every property
// the layout findings above are held to applies to it, for the same reason, and
// more strongly: it can no longer cause a failure at all, so if it is not
// recorded on a PASSING build it is not recorded anywhere.
const emptyReport = report({
  routes: [
    route({ route: '/', emptyState: 'Add your first habit' }),
    route({ route: '/stats' }),
  ],
})
const emptyFindings = summariseEmptyStateFindings(emptyReport)
ok('an empty first run produces a finding', emptyFindings?.length === 1)
ok('which names the route', emptyFindings?.[0]?.route === '/')
ok('and quotes the copy the user saw', emptyFindings?.[0]?.copy === 'Add your first habit')
ok('a sweep with no empty state reports null, not an empty list', summariseEmptyStateFindings(report()) === null)
ok(
  'the empty state is NOT named as a reason the page gate failed',
  !routeFailureReasons(route({ ok: false, emptyState: 'Add your first habit', blank: true }))
    .kinds.includes('empty-state'),
)
const manyEmpty = report({
  routes: Array.from({ length: 12 }, (_, i) =>
    route({ route: `/r${i}`, emptyState: `nothing in list ${i}` })),
})
ok('the list is capped like every other summary', (summariseEmptyStateFindings(manyEmpty)?.length ?? 99) <= 6)

const emptyCard = buildChecksCard({
  checkPage: 'pass', checkTypes: 'pass', checkTests: 'none',
  turnsExhausted: false, budgetExhausted: false,
  emptyStateFindings: [{ route: '/', copy: 'Add your first habit' }],
})
const emptyRow = emptyCard.rows.find((r) => r.id === 'empty-state')
ok('an empty-state row appears on the card', emptyRow !== undefined)
ok('it is a warn, not a fail', emptyRow?.status === 'warn')
ok('the page gate is untouched by it', emptyCard.rows.find((r) => r.id === 'opens')?.status === 'pass')
ok('the row quotes what the user would have read', emptyRow?.detail?.includes('Add your first habit') === true)
ok(
  'no finding means no row, rather than a clean bill of health',
  buildChecksCard({
    checkPage: 'pass', checkTypes: 'pass', checkTests: 'none',
    turnsExhausted: false, budgetExhausted: false,
  }).rows.find((r) => r.id === 'empty-state') === undefined,
)
ok(
  'a second route is counted rather than dropped',
  buildChecksCard({
    checkPage: 'pass', checkTypes: 'pass', checkTests: 'none',
    turnsExhausted: false, budgetExhausted: false,
    emptyStateFindings: [
      { route: '/', copy: 'Add your first habit' },
      { route: '/tags', copy: 'No tags yet' },
    ],
  }).rows.find((r) => r.id === 'empty-state')?.detail?.includes('1 more') === true,
)
ok(
  'emptyStateFindings is not reconciled away alongside pageFailure either',
  !/checkPage !== "fail"[\s\S]{0,200}?delete outcome\.emptyStateFindings/.test(buildSrc),
)
ok(
  'and it is persisted into the outcome draft',
  /emptyStateFindings: result\.gateResults\.emptyStateFindings/.test(buildSrc),
)
ok(
  'and handed to the card',
  /emptyStateFindings: outcome\.emptyStateFindings \?\? null/.test(buildSrc),
)

// ── a repaired page re-records its reason AND its advisory findings ─────────
// `revalidateStaleGates` re-ran the sweep, recorded the verdict and threw the
// report away, so a build whose page passed during the loop (which clears the
// reason by design) and failed the re-run ended with `checkPage: "fail"` beside
// `pageFailure: null` — and the receipt printed a generic three-way guess.
// Measured on build fc514b16, 2026-12-11.
ok(
  'the revalidation records the failure reason from the report it just read',
  /outcomeDraft\.pageFailure = summarisePageFailure\(page\.report\)/.test(buildSrc),
)
ok(
  'and clears it when the re-run passes',
  /if \(pagePassed\) \{\s*delete outcomeDraft\.pageFailure;/.test(buildSrc),
)
ok(
  'and refreshes the advisory findings from the same fresh report',
  /summariseEmptyStateFindings\(page\.report\)/.test(buildSrc) &&
    /summariseLayoutFindings\(page\.report\)/.test(buildSrc),
)

// ── the gate-results shape is declared three times; keep them in step ───────
// tools.ts carries the note promising this case exists. Without it, a fourth
// field added to one declaration and not the others compiles fine and silently
// loses data on the way out.
const toolsSrc = readFileSync(new URL('../src/agents/tools.ts', import.meta.url), 'utf8')
const dispatchSrc = readFileSync(new URL('../src/agents/dispatcher.ts', import.meta.url), 'utf8')
// The window is a budget, not a guess: the match is lazy, so it stops at the
// declaration's own closing brace and the cap only has to EXCEED the real
// length (947 / 286 / 141 chars as of 2026-12-07). If a comment inside one of
// them grows past this, the three cases below go red rather than silently
// matching nothing — which is how this cap earned its number.
// Wide enough for the longest of the three blocks — tools.ts carries the full
// doc comments and measured 1,762 chars once `testFailure` joined it on
// 2026-12-14. A window that is too SHORT does not fail loudly: the regex simply
// matches nothing and the count case below goes red, which is how this was
// caught. Keep it comfortably above the real length.
const DECL_WINDOW = 2600
const DECL_RE = (): RegExp =>
  new RegExp(`writesAfterCheckTests\\?: number;[\\s\\S]{0,${DECL_WINDOW}}?\\n\\s*\\}`, 'g')
const declarationsFound = [
  ...toolsSrc.matchAll(DECL_RE()),
  ...dispatchSrc.matchAll(DECL_RE()),
].map((m) => m[0])
const declarations = declarationsFound
ok('all three gate-result declarations were found', declarations.length === 3)
ok(
  'every one of them carries pageFailure',
  declarations.length === 3 && declarations.every((d) => d.includes('pageFailure')),
)
ok(
  'and every one of them carries layoutFindings',
  declarations.length === 3 && declarations.every((d) => d.includes('layoutFindings')),
)
ok(
  'and every one of them carries emptyStateFindings',
  declarations.length === 3 && declarations.every((d) => d.includes('emptyStateFindings')),
)
ok(
  'and every one of them carries testFailure',
  declarations.length === 3 && declarations.every((d) => d.includes('testFailure')),
)

console.log(failures === 0 ? '\nAll page-failure cases passed.' : `\n${failures} case(s) failed.`)
if (failures > 0) process.exit(1)
