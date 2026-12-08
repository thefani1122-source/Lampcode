/**
 * A test run must not be held open by a Redis client.
 *
 * `retryStrategy` in `src/lib/redis.ts` never returns null, so a client that
 * cannot reach Redis reconnects on a 30 s timer for ever. That is right for a
 * server and fatal for `npm test`, whose suites are `&&`-joined: one file that
 * never exits hangs the whole run **after printing a clean pass** — green and
 * never finishing, which is worse than a red.
 *
 * Measured 2026-12-08: `prompt-composition.test.ts` printed
 * "All prompt-composition tests passed" and then sat at 0.1% CPU for five
 * minutes until it was killed. It imports `prompt-builder` → `server/logger` →
 * `lib/redis`, and that is the whole chain; a script whose entire body is
 * `createRedis()` reproduced it at exit code 124 on a 20 s timeout.
 *
 * CLAUDE.md asks each such suite for an explicit `process.exit`. Fifty-eight
 * import `../src/` without one, and every new suite is another chance to
 * forget, so the hazard is removed where it is created instead.
 *
 * BEHAVIOURAL, not a source match. The failure mode is "does not exit", which
 * only a real child process can demonstrate — and a source assertion would not
 * have caught a clamp that applied to the wrong half.
 *
 * Both directions are asserted, and the second is the one that matters: the
 * cheap way to pass the first is to stop Redis reconnecting at all, which
 * would silently take rate limiting, sandbox persistence and event replay down
 * in production. So the non-test twin must still NOT exit.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

let failures = 0
const ok = (name: string, cond: boolean, detail?: string): void => {
  if (cond) {
    console.log(`✔ ${name}`)
  } else {
    failures++
    console.log(`✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const run = (
  fixture: string,
  timeoutMs: number,
): { exited: boolean; code: number | null; stdout: string } => {
  // `npx tsx` would resolve through the registry; the local binary is what
  // `npm test` itself uses and is already on disk.
  const r = spawnSync('node_modules/.bin/tsx', [fixture], {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, REDIS_URL: 'redis://127.0.0.1:6399' },
  })
  // `r.error` is what distinguishes the two outcomes. `r.signal` does NOT:
  // measured here, a child killed on timeout came back with signal `null` and
  // status 143, so testing `signal === null` read a kill as a clean exit — and
  // the case below that must go red when the clamp leaks into production would
  // have passed on a child that never exited. (The first write of this file
  // did exactly that.) On a timeout spawnSync sets `error.code = "ETIMEDOUT"`.
  return { exited: r.error === undefined, code: r.status, stdout: r.stdout ?? '' }
}

// ── A suite-named process must exit on its own ───────────────────────────────
// Generous timeout: tsx start-up plus the import graph. The thing being
// measured is minutes versus under a second, so there is no borderline case.
const underTest = run('scripts/fixtures/redis-exit-probe.test.ts', 30_000)
ok(
  'a probe created a client',
  underTest.stdout.includes('probe: client created'),
  'the fixture never ran, so nothing below means anything',
)
ok(
  'a `*.test.ts` process exits after createRedis()',
  underTest.exited,
  'it had to be killed — a Redis timer is holding the run open again',
)
ok('and it exits cleanly', underTest.code === 0, `code ${String(underTest.code)}`)

// ── A server-shaped process must NOT ─────────────────────────────────────────
// Short on purpose: this one is EXPECTED to be killed, so the timeout is the
// price of the case rather than a margin. Deliberately longer than the test
// twin took, so "it exited" cannot be an artefact of not waiting.
const notUnderTest = run('scripts/fixtures/redis-exit-probe.fixture.ts', 8_000)
ok(
  'the non-test probe created a client too',
  notUnderTest.stdout.includes('probe: client created'),
)
ok(
  'a process NOT named *.test.ts keeps reconnecting and does not exit',
  !notUnderTest.exited,
  'the clamp is leaking into production: Redis would stop reconnecting after one failure',
)

// ── The clamp cannot be undone by a caller ───────────────────────────────────
// `createRedis(overrides)` exists, and an override spread AFTER the clamp could
// reinstate an endless strategy and hang a run by accident. Source-matched
// because the ordering is the whole property and no behaviour reveals it.
const redisSrc = readFileSync(new URL('../src/lib/redis.ts', import.meta.url), 'utf8')
const code = redisSrc
  .split('\n')
  .filter((line) => {
    const t = line.trim()
    return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
  })
  .join('\n')

ok(
  'the stripper kept the code it is asked about',
  // redis.ts is about two thirds comment by design — every option in it
  // carries the measurement that chose it — so the bar is low. The real
  // guard is the second term: stripping that ate the clamp would hide it.
  code.length > redisSrc.length * 0.25 && code.includes('UNDER_TEST'),
  `${code.length} of ${redisSrc.length}`,
)
ok(
  'the test clamp is spread after `overrides`, not before',
  /\.\.\.overrides,\s*\n\s*\.\.\.\(UNDER_TEST \? \{ retryStrategy: \(\) => null \} : \{\}\),/.test(
    code,
  ),
)
ok(
  'the eager connect is skipped under a test',
  /if \(!UNDER_TEST && client\.status === "wait"\)/.test(code),
)
ok(
  'the detection reads argv, not NODE_ENV',
  /process\.argv\[1\]/.test(code) && !/NODE_ENV/.test(code),
)
ok(
  'the production retry strategy is still endless',
  /retryStrategy: \(times: number\) => Math\.min\(times \* 500, 30_000\)/.test(code),
)

console.log(
  failures === 0 ? '\nAll redis-test-safety cases passed' : `\n${failures} case(s) failed`,
)
process.exit(failures === 0 ? 0 : 1)
