/**
 * The dev-server readiness probe must not abort before a legitimately slow
 * server-rendered route answers. Run by `npm test`; costs nothing.
 *
 * THE FAILURE, build 320fe9cc, 2026-12-15. A generated Next.js app was up and
 * serving. Its own log, which the error message carried as its diagnostic:
 *
 *     ✓ Ready in 444ms
 *     GET / 200 in 7.8s (next.js: 305ms, application-code: 7.5s)
 *     GET / 200 in 7.1s (next.js: 2ms, application-code: 7.1s)
 *     ... twenty-three more
 *
 * Both probes used `AbortSignal.timeout(3_000)`. 3 < 7.1, so every probe
 * aborted, `waitForServerReady` polled the whole 90 s without a single success,
 * and threw "Dev server did not respond … Process: ALIVE" with twenty-five
 * `GET / 200` lines attached — a check contradicting its own evidence. It fired
 * three times in five minutes (15:20:12, 15:23:19, 15:25:02), the sandbox was
 * then marked dead, and every subsequent `shell` call on that build returned
 * "no live sandbox" while the model kept editing for another twelve minutes.
 *
 * These are SOURCE assertions, not behavioural ones, for bite 9's reason:
 * importing `e2b-service.ts` outside the server process hangs, so this file
 * reads it as text exactly as `entry-point-injection.test.ts` does.
 */

import { readFileSync } from 'node:fs'

let failures = 0
function ok(name: string, cond: boolean): void {
  if (cond) { console.log(`✔ ${name}`); return }
  failures++
  console.log(`✘ ${name}`)
}

// Line-by-line, for bite 27: the block-comment form pairs a `/*` inside a
// string literal with a `*/` thousands of lines later and eats the file.
const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
    })
    .join('\n')

const raw = readFileSync('src/preview/e2b-service.ts', 'utf8')
const src = stripComments(raw)

ok(
  'stripping e2b-service.ts kept the code at the end of it',
  src.length < raw.length && src.includes('"[e2b] preview screenshot failed"'),
)

// Bite 27, pinned on the shape rather than on this file. A `/*` inside a string
// literal must not pair with a `*/` far below it and eat everything between;
// the block-comment form does exactly that and is how six source assertions in
// build.ts once went green on code that had vanished.
{
  const hazard = [
    'const pattern = "src/*.ts";',
    'const kept = "survives";',
    '/* an ordinary block comment */',
  ].join('\n')
  const out = stripComments(hazard)
  ok('the stripper does not eat across a string literal', out.includes('const kept = "survives";'))
  ok('and it still removes an ordinary comment line', !out.includes('an ordinary block comment'))
}

// ── the fix itself ───────────────────────────────────────────────────────────

ok(
  'a per-probe timeout helper exists',
  /function readyProbeTimeoutMs\(framework: FullstackFramework\): number/.test(src),
)

// The measured number is 7.1 s. A bound at or under it reinstates the bug
// exactly, so the floor is asserted against the measurement rather than
// against whatever value happens to be written today.
{
  const m = src.match(/function readyProbeTimeoutMs[\s\S]*?\n\}/)
  const body = m?.[0] ?? ''
  const nums = [...body.matchAll(/(\d[\d_]*)_000/g)].map((x) => Number(x[1]!.replace(/_/g, '')) * 1000)
  ok('the helper names two bounds', nums.length === 2)
  ok(
    'the server-rendered bound clears the measured 7.1s render with headroom',
    Math.max(...nums) >= 15_000,
  )
  ok(
    'the static bound is still short enough to catch a genuinely dead server',
    Math.min(...nums) <= 10_000,
  )
  ok(
    'nextjs and tanstack are the frameworks given the longer bound',
    /framework === "nextjs" \|\| framework === "tanstack"/.test(body),
  )
}

// ── no probe may carry the old bound again ───────────────────────────────────

ok(
  'no probe in this file aborts at the old 3s',
  !/AbortSignal\.timeout\(3_000\)/.test(src),
)

// Every AbortSignal.timeout in a readiness probe must take the helper or a
// value derived from it — a fresh literal is how this regresses.
{
  const probes = [...src.matchAll(/AbortSignal\.timeout\(([^)]*)\)/g)].map((m) => m[1]!.trim())
  ok('both readiness probes are present', probes.length >= 2)
  ok(
    'no readiness probe passes a bare numeric literal',
    probes.every((p) => !/^\d[\d_]*$/.test(p)),
  )
  ok(
    'at least one probe takes the helper directly',
    probes.some((p) => p.includes('readyProbeTimeoutMs')),
  )
}

// ── the poll must stay bounded by its own deadline ───────────────────────────
//
// The original 3 s existed for a real reason, named in the comment it replaced:
// E2B's edge can accept a connection for a still-booting sandbox and never
// answer, and the deadline is only re-checked between iterations, so an
// unbounded fetch would hang the whole sandbox acquisition. Raising the bound
// must not give that back — hence the min against the remaining budget.
{
  const m = src.match(/async function waitForServerReady[\s\S]*?\n\}/)
  const body = m?.[0] ?? ''
  ok('waitForServerReady was found', body.length > 0)
  ok(
    'the probe is clamped by what is left of the deadline',
    /deadline - Date\.now\(\)/.test(body) && /Math\.min\(/.test(body),
  )
  ok(
    'and it still takes the framework bound as the other half of that clamp',
    /Math\.min\(readyProbeTimeoutMs\(framework\), remainingMs\)/.test(body),
  )
  ok(
    'a clamped probe can never be zero or negative',
    /Math\.max\(1_000,/.test(body),
  )
  // Was `res.ok || res.status < 500`, which pinned the defect itself: a page
  // that throws answers 500 from a RUNNING server, and that rule kept polling
  // it for 90 s (2026-12-23, scripts/pipeline-gates.test.ts has the account).
  ok(
    'any answer from the server ends the poll, a 500 included — only a gateway status waits',
    /if \(devServerAnswered\(res\.status\)\) return true;/.test(body),
  )
}

// ── the overall deadline is untouched ────────────────────────────────────────
//
// This change is about the PER-REQUEST bound. The 90 s/30 s budget is a
// separate decision (bite 29's "the whole operation") and must not drift here.
ok(
  'the overall poll budget is still 90s for server-rendered frameworks',
  /function readyPollTimeoutMs[\s\S]*?90_000 : 30_000/.test(src),
)

console.log(failures === 0 ? '\nAll dev-server probe cases passed.' : `\n${failures} case(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
