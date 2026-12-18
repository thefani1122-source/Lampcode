/**
 * The page gate's fourth state: `not-applicable`.
 *
 * Measured 2026-12-05 to 2026-12-06 in production. Two analysis tasks on the
 * build path:
 *   "Is app mein dead code aur unused files dhoondo"  → checkPage: "fail"
 *   "Is project ke saare components ka ek map banao"  → checkPage: "never"
 * The first ran a page sweep on a task that produced no page. The second did
 * not run it — and was still forced to `completed`, because `never` counts as
 * unverified. Neither row had anything wrong with it.
 *
 * `not-applicable` separates "the gate does not apply" from "the gate did not
 * run". That creates a NEW path to a verified success, so most of what is
 * below is about why it cannot be used as one.
 */
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { pageGateApplies, wroteRenderableSurface, noteWrite } from '../src/agents/tools/shared.js'
import { classifyPromptIntent } from '../src/agents/prompt-intent.js'
import { buildChecksCard } from '../src/verify/checks-card.js'
import type { ToolExecutionContext } from '../src/agents/tools.js'

let failures = 0
const ok = (name: string, cond: boolean): void => {
  if (cond) { console.log(`✔ ${name}`) } else { failures++; console.log(`✘ ${name}`) }
}

const ctx = (over: Partial<ToolExecutionContext> = {}): ToolExecutionContext =>
  ({ projectId: 'p', ...over }) as ToolExecutionContext

// ── ABSENT MEANS THE GATE APPLIES ───────────────────────────────────────────
// The safety property. Every way of failing to answer must land on "gated".
ok('an absent flag gates the build', pageGateApplies(ctx()) === true)
ok('an explicit true gates the build', pageGateApplies(ctx({ taskProducesApp: true })) === true)
ok(
  'undefined gates the build',
  pageGateApplies(ctx({ taskProducesApp: undefined })) === true,
)
// Only an actual `false` can lift it, and only then alongside the file test.
ok(
  'false with nothing written lifts the gate',
  pageGateApplies(ctx({ taskProducesApp: false })) === false,
)

// ── THE LABEL IS NOT SUFFICIENT: THE FILES DECIDE ───────────────────────────
// Without this, "build me a dashboard" labelled analysis would report success
// with its page never opened. These are the cases that make the label unable
// to launder an app build.
const labelled = (files: Record<string, string>): ToolExecutionContext =>
  ctx({ taskProducesApp: false, generatedFiles: files })

for (const path of [
  'src/App.tsx',
  'App.jsx',
  'src/main.tsx',
  'app/page.tsx',
  'app/layout.tsx',
  'src/pages/Dashboard.tsx',
  'src/routes/index.tsx',
  'src/components/Card.tsx',
  'src/screens/Home.tsx',
  'src/views/List.vue',
  'src/App.svelte',
]) {
  ok(`writing ${path} brings the gate back`, pageGateApplies(labelled({ [path]: 'x' })) === true)
}

for (const path of [
  'REPORT.md',
  'docs/dead-code.md',
  'analysis.json',
  'src/lib/utils.ts',
  'package.json',
  'tsconfig.json',
]) {
  ok(`writing ${path} alone does not`, pageGateApplies(labelled({ [path]: 'x' })) === false)
}
ok(
  'one page among many non-page files is enough',
  pageGateApplies(labelled({ 'REPORT.md': 'x', 'notes.json': 'x', 'src/App.tsx': 'x' })) === true,
)
ok('an empty write map is not a surface', wroteRenderableSurface(labelled({})) === false)
ok('no write map at all is not a surface', wroteRenderableSurface(ctx()) === false)

// ── A GATE THAT DOES NOT APPLY CANNOT GO STALE ──────────────────────────────
// `"not-applicable"` is truthy. Without the guard in noteWrite it counted
// writes, and non-zero staleness sends build.ts's freshness pass into
// checkRender, which records a real pass/fail — the gate returning through the
// back door, after the decision was made.
const stale = ctx({ gateResults: { checkPage: 'not-applicable', writesAfterCheckPage: 0 } })
noteWrite(stale)
noteWrite(stale)
ok('writes are not counted against a not-applicable page gate', stale.gateResults?.writesAfterCheckPage === 0)
// The same helper must still count them for a gate that DID run, or this guard
// would have switched staleness off for everyone.
const realGate = ctx({ gateResults: { checkPage: 'pass', writesAfterCheckPage: 0 } })
noteWrite(realGate)
ok('and they are still counted against a real verdict', realGate.gateResults?.writesAfterCheckPage === 1)

// ── THE CLASSIFIER'S ANSWER IS PARSED FAIL-CLOSED ───────────────────────────
const fakeDispatcher = (body: string) =>
  ({ dispatch: async () => ({ finalContent: body, content: body }) }) as never
const classify = async (body: string) =>
  classifyPromptIntent('do something', {
    dispatcher: fakeDispatcher(body),
    sessionId: 's', userId: 'u', projectId: 'p',
  })
const producesApp = async (body: string): Promise<boolean | 'not-build'> => {
  const r = await classify(body)
  return r.type === 'build' ? r.producesApp : 'not-build'
}

ok(
  'an explicit false is honoured',
  (await producesApp('{"intent":"build","producesApp":false,"reason":"r"}')) === false,
)
for (const [label, body] of [
  ['the field is missing', '{"intent":"build","reason":"r"}'],
  ['it is null', '{"intent":"build","producesApp":null,"reason":"r"}'],
  ['it is the STRING "false"', '{"intent":"build","producesApp":"false","reason":"r"}'],
  ['it is 0', '{"intent":"build","producesApp":0,"reason":"r"}'],
  ['it is an empty string', '{"intent":"build","producesApp":"","reason":"r"}'],
  ['it is nonsense', '{"intent":"build","producesApp":"maybe","reason":"r"}'],
] as const) {
  ok(`the gate applies when ${label}`, (await producesApp(body)) === true)
}
ok(
  'an unparsable answer still reaches the build path gated',
  (await producesApp('I could not decide')) === true,
)
ok(
  'and so does a classifier that is simply down',
  (await classifyPromptIntent('build me a crm')).type === 'build' &&
    (await classifyPromptIntent('build me a crm') as { producesApp: boolean }).producesApp === true,
)
// The routing itself must be untouched by this change: query stays query.
ok(
  'a query is still a query',
  (await classify('{"intent":"query","category":"research","reason":"r"}')).type === 'query',
)

// ── THE CARD TELLS THE TRUTH ABOUT WHICH IT IS ──────────────────────────────
const naRow = buildChecksCard({
  checkPage: 'not-applicable', checkTypes: 'pass', checkTests: 'none',
  turnsExhausted: false, budgetExhausted: false,
}).rows.find((r) => r.id === 'opens')
ok('a not-applicable page gate is not shown as a pass', naRow?.status !== 'pass')
ok('nor as a failure', naRow?.status !== 'fail')
ok('it says it does not apply', naRow?.detail?.includes('does not apply') === true)
// "not checked" is a gap in the evidence and must keep reading like one.
const neverRow = buildChecksCard({
  checkPage: 'never', checkTypes: 'pass', checkTests: 'none',
  turnsExhausted: false, budgetExhausted: false,
}).rows.find((r) => r.id === 'opens')
ok('"never" still reads as not checked, not as inapplicable', neverRow?.detail === 'not checked')

// ── WIRING: the state has to reach the row, and only the page ───────────────
const buildSrc = readFileSync(new URL('../src/build/run-fast-build.ts', import.meta.url), 'utf8')
ok(
  'not-applicable is excluded from pageUnverified',
  /const pageUnverified = outcome\.checkPage === "never" \|\| outcome\.checkPage === "unavailable";/
    .test(buildSrc) && !/pageUnverified[\s\S]{0,120}not-applicable"/.test(buildSrc),
)
ok(
  'typesUnverified is untouched — code either compiles or it does not',
  /const typesUnverified = outcome\.checkTypes === "never" \|\| outcome\.checkTypes === "unavailable";/
    .test(buildSrc),
)
ok(
  'the decision is taken from the prompt intent, before the build',
  /const taskProducesApp = promptIntent\.type !== "build" \|\| promptIntent\.producesApp;/.test(buildSrc),
)
ok('and handed to the dispatcher', /^\s*taskProducesApp,$/m.test(buildSrc))
ok('and the kind is recorded on the row', /^\s*taskKind,$/m.test(buildSrc))
// The decision must be made BEFORE the gates are read, or it could be chosen
// to suit a verdict that already exists.
const decidedAt = buildSrc.indexOf('const taskProducesApp =')
const readAt = buildSrc.indexOf('const pageUnverified =')
ok('decided before the verdict is read', decidedAt >= 0 && readAt > decidedAt)

// Only the page gate gained the state. `checkTypes = "not-applicable"` would
// be nonsense, and a shared type would have allowed it.
const toolsSrc = readFileSync(new URL('../src/agents/tools.ts', import.meta.url), 'utf8')
ok(
  'GateOutcome itself was NOT widened',
  /export type GateOutcome = "pass" \| "fail" \| "unavailable";/.test(toolsSrc),
)
ok(
  'the page gate has its own type instead',
  /export type PageGateOutcome = GateOutcome \| "not-applicable";/.test(toolsSrc),
)
const dispatchSrc = readFileSync(new URL('../src/agents/dispatcher.ts', import.meta.url), 'utf8')
ok(
  'all three gate declarations use it for checkPage',
  (toolsSrc.match(/checkPage\?: PageGateOutcome;/g) ?? []).length === 1 &&
    (dispatchSrc.match(/checkPage\?: PageGateOutcome;/g) ?? []).length === 2,
)
ok(
  'and none of them widened checkTypes',
  !/checkTypes\?: PageGateOutcome;/.test(toolsSrc) && !/checkTypes\?: PageGateOutcome;/.test(dispatchSrc),
)

// The sweep obeys the predicate.
//
// There used to be TWO callers and this asserted both — bite 23's "guard every
// caller, not the obvious one", written because the sweep that actually ran on
// 2026-12-05 was the automatic one in `write-files.ts`, not `check_page`, since
// the model never asked for the check.
//
// `check_page` was deleted on 2026-12-09 (the note in `tools.ts`), so there is
// one caller again — and the one that remains is the one that was the bug. That
// makes this case MORE load-bearing than it was, not less: it is now the only
// thing standing between an analysis task and a page failure recorded against a
// build that was never meant to produce a page.
//
// So the second half is replaced rather than dropped: nothing may call the
// sweep without the predicate. A future third caller fails here.
const writeFilesSrc = readFileSync(new URL('../src/agents/tools/write-files.ts', import.meta.url), 'utf8')
ok('the automatic sweep obeys the predicate', /!pageGateApplies\(ctx\)/.test(writeFilesSrc))

const sweepCallers = execSync(
  "grep -rln 'runPageSweep(' src/ | sort",
  { encoding: 'utf8' },
).trim().split('\n').filter(Boolean)
// A new caller fails here, and the message is the caller list itself, so
// whoever hits it can see which file is missing the predicate (bite 23).
ok(
  `the sweep's only callers are shared.ts and write-files.ts — found: ${sweepCallers.join(', ')}`,
  sweepCallers.join(',') === 'src/agents/tools/shared.ts,src/agents/tools/write-files.ts',
)

console.log(failures === 0 ? '\nAll page-gate cases passed.' : `\n${failures} case(s) failed.`)
// This file MUST exit explicitly, unlike every other suite here.
//
// It imports `prompt-intent.js` to test the classifier's parse for real rather
// than by matching source text, and that pulls in server/logger, which opens a
// Redis client. The client keeps retrying a connection that is not there in a
// test environment, so the event loop never empties and the process never
// exits on its own. The suites are `&&`-joined in package.json, so without
// this line `npm test` would hang here forever after printing a clean pass —
// which is the worst possible failure mode: green, and never finishing.
process.exit(failures > 0 ? 1 : 0)
