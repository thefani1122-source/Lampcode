/**
 * A build must be able to say what it ran on.
 *
 * WHY — 2026-12-14, from build `9275a67b`. The question was "did it reason, and
 * on which transport". The evidence available was three absences: no
 * "Provider refused" lines (so the chat transport's pin never fired), no
 * "responses" lines (so the 404 fallback never fired), and about forty
 * `[reasoning] summary: via=field` lines. The transport was inferred from two
 * warnings that did not appear — and `MODAL_REASONING_EFFORT` cannot be read
 * back through the Railway connector either, so the effort could not be stated
 * at all.
 *
 * The thing recorded is the EFFECTIVE value. Config and reality disagree by
 * design on both transports, and only the gateway knows which won.
 *
 * Costs nothing, needs no credentials, opens no socket.
 */
import { readFileSync } from "node:fs";
import {
  clearDispatchRecord,
  dispatchSummary,
  dispatchSummaryLine,
  recordDispatch,
  recordedSessionCount,
  resetDispatchRecords,
  type DispatchFacts,
} from "../src/agents/dispatch-record.js";
import { effectiveReasoningEffort, noteToolReasoningRefusal } from "../src/agents/modal-gateway.js";
import { responsesReasoningEffort } from "../src/agents/responses-gateway.js";

let failures = 0
const ok = (name: string, cond: boolean): void => {
  if (cond) { console.log(`✔ ${name}`) } else { failures++; console.log(`✘ ${name}`) }
}

const facts = (over: Partial<DispatchFacts> = {}): DispatchFacts => ({
  transport: "responses", model: "gpt-6-sol", reasoningEffort: "medium", withTools: true, ...over,
})

// ── null means NOT RECORDED, never "no transport" ───────────────────────────
resetDispatchRecords()
ok('an unknown session reads as null, not as an empty tally', dispatchSummary('nope') === null)

recordDispatch('s1', facts())
recordDispatch('s1', facts())
recordDispatch('s1', facts({ transport: 'chat', reasoningEffort: 'none' }))
const s1 = dispatchSummary('s1')
ok('every dispatch is counted', s1?.dispatches === 3)
ok('transports are tallied separately', s1?.transports.responses === 2 && s1?.transports.chat === 1)
ok('the model is tallied by the name actually sent', s1?.models['gpt-6-sol'] === 3)
ok('and so is the effort that was really carried', s1?.reasoningEfforts['medium'] === 2 && s1?.reasoningEfforts['none'] === 1)
ok('tool-carrying dispatches are counted, because that is what the pin turns on', s1?.withTools === 3)

// ── "no field sent" is not "none" ───────────────────────────────────────────
// Bite 16 exists because those two were confused once already: `off` omits the
// field and leaves the model's OWN default effort in force, which is precisely
// what the provider was refusing.
resetDispatchRecords()
recordDispatch('s2', facts({ reasoningEffort: null }))
recordDispatch('s2', facts({ reasoningEffort: 'none' }))
const s2 = dispatchSummary('s2')
ok('a null effort is stored under its own key', s2?.reasoningEfforts['(none sent)'] === 1)
ok('and is not folded into "none"', s2?.reasoningEfforts['none'] === 1)

// ── attribution ─────────────────────────────────────────────────────────────
// A tally on the wrong build is worse than no tally, which is the whole
// complaint this module answers.
resetDispatchRecords()
recordDispatch(undefined, facts())
recordDispatch('', facts())
recordDispatch('s3', facts())
ok('a dispatch with no session is dropped, not pooled under a shared key',
  dispatchSummary('s3')?.dispatches === 1 && recordedSessionCount() === 1)

// ── the summary is a copy ───────────────────────────────────────────────────
// The audit, the repair loops and the review all dispatch after the loop ends,
// so a caller holding a summary must not have it mutated under them.
resetDispatchRecords()
recordDispatch('s4', facts())
const held = dispatchSummary('s4')
recordDispatch('s4', facts({ transport: 'chat' }))
ok('a held summary is not mutated by a later dispatch', held?.dispatches === 1)
ok('and the live record did advance', dispatchSummary('s4')?.dispatches === 2)

// ── bounded, because this is a long-lived process ───────────────────────────
resetDispatchRecords()
for (let i = 0; i < 100; i++) recordDispatch(`sess${i}`, facts())
ok('the oldest session is evicted rather than kept for ever', dispatchSummary('sess0') === null)
ok('and a recent one survives', dispatchSummary('sess99')?.dispatches === 1)

resetDispatchRecords()
recordDispatch('s5', facts())
clearDispatchRecord('s5')
ok('clearing a session forgets it', dispatchSummary('s5') === null)

// ── the log line ────────────────────────────────────────────────────────────
ok('the line says not-recorded rather than inventing a transport',
  dispatchSummaryLine(null) === 'dispatch=not-recorded')
resetDispatchRecords()
recordDispatch('s6', facts())
recordDispatch('s6', facts({ transport: 'chat', reasoningEffort: null }))
const line = dispatchSummaryLine(dispatchSummary('s6'))
ok('the line carries both transports', line.includes('responses:1') && line.includes('chat:1'))
ok('the model', line.includes('gpt-6-sol:2'))
ok('and the efforts, with "no field sent" visible as itself',
  line.includes('medium:1') && line.includes('(none sent):1'))

// ── the EFFECTIVE effort, not the configured one ────────────────────────────
// These invariants hold whatever MODAL_REASONING_EFFORT is set to in the
// environment this suite runs in, which is the point: the suite must not need
// to reach into config to be worth anything.
// Both take the configured value as a parameter, defaulted from config. The
// branches worth proving are unreachable otherwise: a process set to `medium`
// can never exercise the `"off"` or `"none"` mappings.
ok('"off" means no reasoning field at all, on the chat transport',
  effectiveReasoningEffort('m', false, 'off') === null)
ok('and a configured effort is sent as itself',
  effectiveReasoningEffort('m', false, 'medium') === 'medium')
ok('"off" means no reasoning field on the Responses transport too',
  responsesReasoningEffort('off') === null)
ok('the Responses transport NEVER asks for "none" — that is the other transport\'s escape hatch',
  responsesReasoningEffort('none') === 'medium')
ok('and passes every real effort through unchanged',
  responsesReasoningEffort('xhigh') === 'xhigh' && responsesReasoningEffort('low') === 'low')
ok('this deployment\'s own configured value resolves to something recordable',
  (() => { const e = responsesReasoningEffort(); return e === null || (typeof e === 'string' && e.length > 0) })())

// ── the wiring, asserted against source ─────────────────────────────────────
const stripComments = (src: string): string =>
  src.split('\n').filter((l) => {
    const t = l.trim()
    return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
  }).join('\n')

const read = (p: string): string => stripComments(readFileSync(p, 'utf8'))
const modal = read('src/agents/modal-gateway.ts')
const responses = read('src/agents/responses-gateway.ts')
const anthropic = read('src/agents/model-gateway.ts')
const dispatcher = read('src/agents/dispatcher.ts')
const build = read('src/build/run-fast-build.ts')

ok('the chat transport records what it sent', /recordDispatch\([\s\S]{0,200}transport: "chat"/.test(modal))
ok('the Responses transport records what it sent', /recordDispatch\([\s\S]{0,200}transport: "responses"/.test(responses))
// An absent transport must read as "not recorded", so the Anthropic path
// cannot be the one that stays silent.
ok('and so does the Anthropic path, rather than leaving the field absent',
  /recordDispatch\([\s\S]{0,200}transport: "anthropic"/.test(anthropic))

// The pin must win over the configured value, on exactly the requests where the
// two differ: a tool-carrying request to a model the provider has refused. This
// is the branch that makes `MODAL_REASONING_EFFORT=medium` a lie on the chat
// transport, and it is the reason the EFFECTIVE value is what gets recorded.
//
// Driven behaviourally rather than by reading the order of two lines, because
// the ordering is the implementation and the precedence is the property. The
// pinned set is written only from a provider refusal, so a model is put in it
// here by the exported hook that does that.
noteToolReasoningRefusal('pinned-model')
ok("a pinned model reasons at none even while the environment says otherwise",
  effectiveReasoningEffort('pinned-model', true, 'xhigh') === 'none')
ok("and the pin applies only to requests that carry tools",
  effectiveReasoningEffort('pinned-model', false, 'xhigh') === 'xhigh')
// The ordering case. `off` means "send no reasoning field", which leaves the
// model's OWN default effort in force — exactly what the provider refused. So
// the pin has to be read FIRST: a pinned model with tools must send `none`
// even while the environment says send nothing at all.
ok("and it is read before \"off\", which would otherwise resend the refused request",
  effectiveReasoningEffort('pinned-model', true, 'off') === 'none')
ok("while an unpinned model keeps the configured effort",
  effectiveReasoningEffort('other-model', true, 'xhigh') === 'xhigh')

// Inside the object literal, not merely somewhere after it: `sessionId` is a
// local in this scope and appears in the logger call a few lines below, so a
// windowed match passes while the field itself is gone.
const reqOpenAt = dispatcher.indexOf('const gatewayRequest = {')
const reqCloseAt = dispatcher.indexOf('};', reqOpenAt)
ok('the dispatcher tells the gateway which build this is',
  reqOpenAt > -1
  && reqCloseAt > reqOpenAt
  && /(^|\s)sessionId,/.test(dispatcher.slice(reqOpenAt, reqCloseAt)))

// Read LATE. The audit, the repair loops and the review all dispatch after the
// tool loop, so a tally taken beside the loop's own fields would describe part
// of the build while reading like all of it.
const draftAt = build.indexOf('outcomeDraft = {')
const readAt = build.indexOf('const dispatchFacts = dispatchSummary(sessionId)')
const auditAt = build.indexOf('await auditCompletion(')
ok('the build reads the tallies after the loop ends', readAt > draftAt)
ok('and after the audit has had its own dispatch', auditAt > -1 && readAt > auditAt)
ok('the tallies land on the row', /\{ dispatch: dispatchFacts \}/.test(build))
ok('absent is a real state: nothing is written when nothing was recorded',
  /dispatchFacts \? \{ dispatch: dispatchFacts \} : \{\}/.test(build))
ok('the honest-status line carries them too', /dispatchSummaryLine\(dispatchFacts\)/.test(build))
ok('and the session is forgotten once the row holds it',
  /clearDispatchRecord\(sessionId\)/.test(build))

// The module must stay loadable without the server graph (bite 9) — its whole
// reason for being its own file, like token-budget.ts beside it.
const moduleRaw = readFileSync('src/agents/dispatch-record.ts', 'utf8')
ok('the record module imports nothing at all', !/^import /m.test(moduleRaw))

console.log(failures === 0 ? '\nAll dispatch-record cases passed.' : `\n${failures} case(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
