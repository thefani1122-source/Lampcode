/**
 * An empty environment variable must mean "not set", not "set to nothing".
 *
 * On 2026-12-08 `GITHUB_MCP_CLIENT_SECRET` was created on Railway with no
 * value. Its schema is `z.string().min(1).optional()`, so absent is fine and
 * EMPTY is a violation: `parseEnv` threw at module load, the process died
 * before it could listen, and the host reported a healthcheck failure — which
 * reads like networking and is not. An optional variable for one provider's
 * OAuth took the entire product offline.
 *
 * Both directions are tested, because the cheap way to pass the first half is
 * to stop validating: a value that is PRESENT AND WRONG must still kill the
 * boot, since that is a typo the owner has to see and boot is the only place
 * anything checks it.
 *
 * The boot cases are behavioural — a real child process, read by exit code —
 * because "the server still starts" cannot be shown by reading source.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { definedEnv } from '../src/server/config.js'

let failures = 0
const ok = (name: string, cond: boolean, detail?: string): void => {
  if (cond) {
    console.log(`✔ ${name}`)
  } else {
    failures++
    console.log(`✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── definedEnv itself ───────────────────────────────────────────────────────
ok('an empty value is dropped', !('A' in definedEnv({ A: '' })))
ok('a whitespace-only value is dropped', !('A' in definedEnv({ A: '   ' })))
ok('a tab-and-newline value is dropped', !('A' in definedEnv({ A: '\t\n ' })))
ok('an undefined value is dropped', !('A' in definedEnv({ A: undefined })))
ok('a real value is kept', definedEnv({ A: 'x' })['A'] === 'x')
ok(
  'a kept value is passed through byte for byte, not trimmed',
  definedEnv({ A: ' pad ded ' })['A'] === ' pad ded ',
  'trimming a value would silently change a secret or a URL',
)
ok('"0" is kept', definedEnv({ A: '0' })['A'] === '0', '"0" is a value, not an absence')
ok('"false" is kept', definedEnv({ A: 'false' })['A'] === 'false')
ok(
  'other keys survive a dropped one',
  definedEnv({ A: '', B: 'b' })['B'] === 'b' && Object.keys(definedEnv({ A: '', B: 'b' })).length === 1,
)

// ── The boot, with a doctored environment ───────────────────────────────────
const probe = fileURLToPath(new URL('./fixtures/config-boot-probe.fixture.ts', import.meta.url))

const boot = (overrides: Record<string, string>, timeoutMs = 30_000) => {
  const r = spawnSync('node_modules/.bin/tsx', [probe], {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, ...overrides },
  })
  // `error === undefined` is the exit test. `signal` is null on a timeout kill
  // too (spawnSync sets error.code ETIMEDOUT and status 143), so reading
  // `signal === null` as a clean exit gets this backwards — measured.
  return { exited: r.error === undefined, code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

const sanity = boot({})
ok('the probe boots at all with the ambient environment', sanity.exited && sanity.code === 0, sanity.out.slice(-400))

const emptySecret = boot({ GITHUB_MCP_CLIENT_SECRET: '' })
ok(
  'an empty GITHUB_MCP_CLIENT_SECRET does not kill the boot',
  emptySecret.exited && emptySecret.code === 0,
  `exit ${String(emptySecret.code)} — ${emptySecret.out.slice(-400)}`,
)
ok(
  'and it is not reported as a validation error',
  !/GITHUB_MCP_CLIENT_SECRET/.test(emptySecret.out),
  emptySecret.out.slice(-400),
)

const emptyUrl = boot({ MCP_OAUTH_REDIRECT_URL: '' })
ok(
  'an empty url variable does not kill the boot either',
  emptyUrl.exited && emptyUrl.code === 0,
  `exit ${String(emptyUrl.code)} — ${emptyUrl.out.slice(-400)}`,
)

// `Number("")` is 0, so an empty coerced number is not merely a validation
// failure — PORT=0 fails .min(1) and kills the boot, while a variable whose
// floor is 0 would silently take 0 instead of its documented default.
const emptyPort = boot({ PORT: '' })
ok(
  'an empty PORT falls back to the default instead of coercing to 0',
  emptyPort.exited && emptyPort.code === 0 && /port=3000/.test(emptyPort.out),
  `exit ${String(emptyPort.code)} — ${emptyPort.out.slice(-400)}`,
)

// ── The other direction: validation is NOT relaxed ──────────────────────────
const badUrl = boot({ MCP_OAUTH_REDIRECT_URL: 'lampcode-api-production.up.railway.app' })
ok(
  'a present-but-invalid url still kills the boot',
  badUrl.exited && badUrl.code !== 0,
  `exit ${String(badUrl.code)} — a missing scheme is a typo the owner has to see`,
)
ok(
  'and the failure names the variable',
  /MCP_OAUTH_REDIRECT_URL/.test(badUrl.out),
  badUrl.out.slice(-400),
)

const badPort = boot({ PORT: 'eighty' })
ok(
  'a present-but-invalid number still kills the boot',
  badPort.exited && badPort.code !== 0,
  `exit ${String(badPort.code)}`,
)

// ── The filter is actually in the parse path ────────────────────────────────
// Line-based, because the usual block-comment regex pairs a `/*` inside a
// string literal with a far-away `*/` and eats the file (bite 27).
const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
    })
    .join('\n')

const raw = readFileSync(new URL('../src/server/config.ts', import.meta.url), 'utf8')
const src = stripComments(raw)
// 0.25, not 0.4: config.ts is roughly three-quarters docstring by character,
// so a higher floor fails on a correct strip. `includes('definedEnv')` is the
// guard that matters — the floor only catches a stripper that ate the file.
ok(
  'the comment stripper left the file roughly whole',
  src.length > raw.length * 0.25 && src.includes('definedEnv'),
  `${raw.length} -> ${src.length}`,
)
ok(
  'the schema is parsed against the filtered environment',
  /safeParse\(definedEnv\(process\.env\)\)/.test(src),
  'parsing process.env directly puts the empty-string hazard straight back',
)
ok(
  'nothing else parses process.env unfiltered',
  !/safeParse\(process\.env\)/.test(src),
)

console.log(failures === 0 ? '\nAll env-empty cases passed' : `\n${failures} case(s) failed`)
process.exit(failures === 0 ? 0 : 1)
