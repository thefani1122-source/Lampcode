/**
 * The tests gate must say WHICH tests failed.
 *
 * Build 9275a67b finished `tests=fail` and the whole receipt was the words
 * "The tests pass — some tests fail". `runTests` had the failing test names and
 * their assertion messages; `build.ts` recorded the status and dropped the list.
 * These cases hold the pieces that close it, in both directions — the summary
 * must exist on a failing run AND must not exist beside a verdict it does not
 * explain, which is the reconciliation bug `pageFailure` had to grow a guard
 * for.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  hasTestFiles,
  summariseTestFailures,
  testFailureDetail,
  testFailureLine,
  type TestRunShape,
} from '../src/verify/test-failure.js'
import { buildChecksCard } from '../src/verify/checks-card.js'
import { gateNudgeMessage, unfinishedGates } from '../src/agents/unfinished-gates.js'

let failures = 0
const ok = (name: string, cond: boolean): void => {
  if (cond) { console.log(`✔ ${name}`) } else { failures++; console.log(`✘ ${name}`) }
}

const run = (over: Partial<TestRunShape> = {}): TestRunShape => ({
  outcome: 'failed', total: 4, failed: 1,
  failures: [{ test: 'lib/cart.test.ts > removes the last unit', message: 'expected 0 to be 1' }],
  ...over,
})

// ── null means "nothing to explain", never "no information" ──────────────────
ok('a passing run produces no summary', summariseTestFailures(run({ outcome: 'passed', failed: 0, failures: [] })) === null)
ok('an empty suite produces no summary', summariseTestFailures(run({ outcome: 'none', total: 0, failed: 0, failures: [] })) === null)
ok(
  'a runner that could not start produces no summary',
  summariseTestFailures(run({ outcome: 'unavailable', total: 0, failed: 0, failures: [] })) === null,
)

// ── the real case ────────────────────────────────────────────────────────────
const real = summariseTestFailures(run())
ok('a failing run produces a summary', real !== null)
ok('which names the failing test', real?.failures[0]?.test === 'lib/cart.test.ts > removes the last unit')
ok('and carries its assertion message', real?.failures[0]?.message === 'expected 0 to be 1')
ok('and the scale of the failure', real?.failedTests === 1 && real?.totalTests === 4)

// ── the honest case: failed with no per-test detail ──────────────────────────
const silent = summariseTestFailures(run({ failed: 3, failures: [] }))
ok('a failing run with an EMPTY failure list still produces a summary', silent !== null)
ok(
  'and says the detail was not recorded rather than reporting it clean',
  silent?.failures[0]?.test === '(not recorded)',
)
ok(
  'and the counter still carries the real number of failing tests',
  silent?.failedTests === 3,
)
ok(
  'so the synthetic entry can never be mistaken for the whole story',
  silent?.failedTests !== silent?.failures.length,
)

// ── caps bound storage without hiding scale ──────────────────────────────────
const many = summariseTestFailures(run({
  total: 60, failed: 25,
  failures: Array.from({ length: 25 }, (_, i) => ({ test: `t${i}`, message: 'boom' })),
}))
ok('at most ten failing tests are stored', (many?.failures.length ?? 0) === 10)
ok('the rest are counted, not dropped silently', many?.failuresOmitted === 15)
ok('and failedTests still reports all of them', many?.failedTests === 25)

const long = summariseTestFailures(run({
  failures: [{ test: 'a', message: 'x'.repeat(900) }],
}))
ok('an oversized message is clipped', (long?.failures[0]?.message.length ?? 0) < 900)
ok(
  'and the clip names what it dropped',
  (long?.failures[0]?.message ?? '').includes('more chars'),
)

// ── hasTestFiles: the one guard on paying for a suite run ────────────────────
ok('a .test.ts file counts', hasTestFiles(['lib/cart.test.ts']))
ok('a .spec.tsx file counts', hasTestFiles(['src/App.spec.tsx']))
ok('an ordinary component does not', !hasTestFiles(['components/Shoe.tsx', 'app/page.tsx']))
ok('a directory named tests with no test file in it does not', !hasTestFiles(['tests/README.md']))
ok('an empty project does not', !hasTestFiles([]))

// ── the two renderings ───────────────────────────────────────────────────────
ok('the log line says none when there is nothing to explain', testFailureLine(null) === 'testFailure=none')
ok('the log line carries the counts', testFailureLine(real).includes('testFailure=1/4'))
ok('and the first failing test', testFailureLine(real).includes('removes the last unit'))
ok(
  'the detail names the test and its message',
  testFailureDetail(real).includes('removes the last unit') && testFailureDetail(real).includes('expected 0 to be 1'),
)
ok(
  'the detail says how many of how many failed',
  testFailureDetail(real).includes('1 of 4'),
)
ok(
  'and falls back to a sentence that does not claim the tests are fine',
  testFailureDetail(null).includes('recorded no detail'),
)

// ── the card row: the thing the user actually reads ──────────────────────────
// `real` is `TestFailureSummary | null` by construction — `summariseTestFailures`
// may return null and these cases exercise exactly that. `assert.ok` narrows it
// once, here, so every later use is the non-null shape the callers take.
assert.ok(real)
const card = buildChecksCard({
  checkPage: 'pass', checkTypes: 'pass', checkTests: 'fail', testFailure: real,
})
const testsRow = card.rows.find((r) => r.id === 'tests')
ok('the card still has a tests row', testsRow !== undefined)
ok('which is a failure', testsRow?.status === 'fail')
ok(
  'and its detail names the failing test instead of saying "some tests fail"',
  (testsRow?.detail ?? '').includes('removes the last unit'),
)
const cardNoDetail = buildChecksCard({ checkPage: 'pass', checkTypes: 'pass', checkTests: 'fail' })
ok(
  'a row with no recorded summary says so rather than claiming the tests pass',
  (cardNoDetail.rows.find((r) => r.id === 'tests')?.detail ?? '').includes('recorded no detail'),
)
const cardPass = buildChecksCard({ checkPage: 'pass', checkTypes: 'pass', checkTests: 'pass' })
ok(
  'and a passing suite is unchanged',
  cardPass.rows.find((r) => r.id === 'tests')?.detail === 'all green',
)

// ── the nudge: what the model is handed back at the break ────────────────────
const objections = unfinishedGates(
  { checkPage: 'pass', checkTypes: 'pass', checkTests: 'fail', testFailure: real },
  { wrote: true, pageApplies: true },
)
ok('a failing tests gate is still an objection', objections.some((g) => g.gate === 'tests'))
const nudge = gateNudgeMessage(objections, undefined, 1, null, real) ?? ''
ok('the nudge quotes the failing test verbatim', nudge.includes('removes the last unit'))
ok('and its assertion message', nudge.includes('expected 0 to be 1'))
ok(
  'and tells the model to re-run the suite the same way the server did',
  nudge.includes('npx vitest run') && nudge.includes('no file argument'),
)
ok(
  'a passing tests gate gets no test detail in the nudge',
  !(gateNudgeMessage(
    unfinishedGates(
      { checkPage: 'fail', checkTypes: 'pass', checkTests: 'pass' },
      { wrote: true, pageApplies: true },
    ),
    undefined, 1, null, real,
  ) ?? '').includes('removes the last unit'),
)

// ── the wiring, asserted against source ──────────────────────────────────────
// Comments are stripped LINE BY LINE (bite 27): the usual block-comment regex
// eats most of run-fast-build.ts, because prompt text in string literals carries `/*`
// inside glob patterns and pairs with a `*/` thousands of lines later.
const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
    })
    .join('\n')

const buildRaw = readFileSync('src/build/run-fast-build.ts', 'utf8')
const buildSrc = stripComments(buildRaw)
const dispatchRaw = readFileSync('src/agents/dispatcher.ts', 'utf8')
const dispatchSrc = stripComments(dispatchRaw)

// The stripper must not have eaten the file (bite 27, second half). A size
// ratio alone is a weak guard here — dispatcher.ts is 47% comments by volume,
// so any threshold tight enough to catch a block-comment runaway would fail on
// an honest strip. So the real check is that code from the very END of each
// file survives: the runaway failure eats everything between a `/*` inside a
// string literal and the next `*/`, which is exactly what this would lose.
ok(
  'stripping run-fast-build.ts removed comments and kept the code at the end of it',
  buildSrc.length < buildRaw.length
  && buildSrc.includes('runningSessions.delete(sessionId)')
  && buildSrc.length > buildRaw.length * 0.4,
)
ok(
  'stripping dispatcher.ts removed comments and kept the code at the end of it',
  dispatchSrc.length < dispatchRaw.length
  && dispatchSrc.includes('function sleep(ms: number): Promise<void>')
  && dispatchSrc.length > dispatchRaw.length * 0.4,
)

ok(
  'both post-loop runTests sites record the failing tests, not only the status',
  (buildSrc.match(/summariseTestFailures\(tests\)/g) ?? []).length >= 2,
)
ok(
  'the summary is cleared when a later run no longer fails',
  /delete outcomeDraft\.testFailure/.test(buildSrc),
)
ok(
  'a summary is never left beside a verdict that is not a failure',
  /outcome\.checkTests !== "fail"[\s\S]{0,120}delete outcome\.testFailure/.test(buildSrc),
)
ok(
  'the card is handed the summary',
  /testFailure: outcome\.testFailure/.test(buildSrc),
)
ok(
  'and the honest-status log line carries the reason beside the verdict',
  /testFailureLine\(outcome\.testFailure/.test(buildSrc),
)
ok(
  'build.ts gives the dispatcher a way to run the suite',
  /runProjectTests: \(\) => runTests\(projectId\)/.test(buildSrc),
)

// The tool loop had NO writer for checkTests at all after `run_tests` was
// deleted on 2026-12-09, so the nudge's tests branch was dead code.
const runGuard = dispatchSrc.indexOf('if (\n            options.runProjectTests &&')
const runCall = dispatchSrc.indexOf('await options.runProjectTests()')
const recordVerdict = dispatchSrc.indexOf('gateResults.checkTests =\n')
const objectionsAt = dispatchSrc.indexOf('const objections = unfinishedGates(')
ok(
  'the tool loop runs the suite, behind the option that supplies it',
  runGuard > -1 && runCall > runGuard,
)
ok(
  'the run records a verdict on the gate',
  recordVerdict > runCall,
)
ok(
  'and it happens BEFORE the objections are computed, or the nudge would have nothing to say',
  objectionsAt > recordVerdict,
)
ok(
  'it only does so when the project actually has a test file',
  /hasTestFiles\(/.test(dispatchSrc),
)
ok(
  'and only once per build',
  /testsRunAtBreak/.test(dispatchSrc),
)
ok(
  'a run that could not happen never becomes a pass',
  /tests\.outcome !== "unavailable"/.test(dispatchSrc),
)
ok(
  'and the nudge is given the summary the run produced',
  /gateNudgeMessage\([\s\S]{0,200}gateResults\.testFailure/.test(dispatchSrc),
)

console.log(failures === 0 ? '\nAll test-failure cases passed.' : `\n${failures} case(s) failed.`)
if (failures > 0) process.exit(1)
