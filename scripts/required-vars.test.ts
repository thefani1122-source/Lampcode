/**
 * THE BOOT BANNER MUST NAME THE CREDENTIAL THIS DEPLOYMENT ACTUALLY NEEDS.
 *
 * `REQUIRED_VARS` was a fixed list with `ANTHROPIC_API_KEY` on it. Production
 * runs `LLM_PROVIDER_MODE=openai`, where `build.ts` chooses the provider before
 * that key is ever consulted — `dispatcher.ts` says so in its own comment,
 * "ANTHROPIC_API_KEY is not set on the service" — so every production boot
 * printed MISSING REQUIRED ENVIRONMENT VARIABLES naming a variable this
 * deployment does not use. That is how a banner stops being read. Meanwhile the
 * three it does need are all `.optional()` and were on no list at all, so a
 * deployment with no model credential booted green and failed at the first
 * dispatch, inside a build the user was already waiting for. CLAUDE.md's own
 * warning applies: "a green deploy is not evidence the app is configured" — and
 * this banner is the only thing that was ever going to say otherwise.
 *
 * BOTH DIRECTIONS, because the cheap way to stop naming the wrong variable is
 * to stop naming any: an absent infrastructure variable must still be named,
 * and the boot must still SUCCEED either way, since this is a warning and not a
 * gate. A warning that kills a boot is bite #30 all over again.
 *
 * Behavioural, through a real child process, for the reason `env-empty.test.ts`
 * gives: what a boot prints cannot be shown by reading source. An empty string
 * is how a variable is UNSET for the child — `definedEnv` drops it (bite #30),
 * which is the same path a blank box in a dashboard takes.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

let failures = 0
const ok = (name: string, cond: boolean, detail?: string): void => {
  if (cond) {
    console.log(`✔ ${name}`)
  } else {
    failures++
    console.log(`✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const probe = fileURLToPath(new URL('./fixtures/config-boot-probe.fixture.ts', import.meta.url))

const boot = (overrides: Record<string, string>) => {
  const r = spawnSync('node_modules/.bin/tsx', [probe], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, ...overrides },
  })
  return { exited: r.error === undefined, code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

/**
 * A fully configured gateway route, so nothing on the MODEL side is missing.
 *
 * `DATABASE_URL` is deliberately unset in every boot here: it guarantees the
 * banner prints, which is what stops every "does NOT ask for X" case below
 * being vacuous. Without it those cases pass on any machine whose environment
 * is complete enough that no banner appears at all — and this container is not
 * such a machine today, which is exactly the accident worth not relying on.
 */
const GATEWAY = {
  DATABASE_URL: '',
  LLM_PROVIDER_MODE: 'openai',
  LLM_ENDPOINT_URL: 'https://example.openai.azure.com/openai',
  LLM_API_KEY: 'k',
  LLM_MODEL_NAME: 'deployment-name',
}

// ── the OpenAI-compatible route ─────────────────────────────────────────────
const openaiOk = boot(GATEWAY)
ok(
  'a configured gateway route boots',
  openaiOk.exited && openaiOk.code === 0,
  `exit ${String(openaiOk.code)} — ${openaiOk.out.slice(-400)}`,
)
ok(
  'and does NOT ask for ANTHROPIC_API_KEY, which that route never reads',
  /MISSING REQUIRED ENVIRONMENT VARIABLES/.test(openaiOk.out)
  && !/ANTHROPIC_API_KEY/.test(openaiOk.out),
  openaiOk.out.slice(-600),
)

const noKey = boot({ ...GATEWAY, LLM_API_KEY: '' })
ok(
  'a gateway route with no LLM_API_KEY names it',
  /LLM_API_KEY/.test(noKey.out),
  noKey.out.slice(-600),
)
ok(
  'and says what it is for, not just that it is absent',
  /LLM_API_KEY[^\n]*bearer/i.test(noKey.out),
  'the preflight already carries a sentence per variable; the banner must print it',
)
ok(
  'but still boots — this is a warning, not a gate',
  noKey.exited && noKey.code === 0,
  `exit ${String(noKey.code)} — killing the boot over a warning is bite 30`,
)

for (const name of ['LLM_ENDPOINT_URL', 'LLM_MODEL_NAME'] as const) {
  const r = boot({ ...GATEWAY, [name]: '' })
  ok(`an absent ${name} is named too`, new RegExp(name).test(r.out), r.out.slice(-500))
}

// ── the Anthropic route ─────────────────────────────────────────────────────
const anthropicMissing = boot({
  DATABASE_URL: '',
  LLM_PROVIDER_MODE: 'anthropic',
  ANTHROPIC_API_KEY: '',
  LLM_API_KEY: '',
  LLM_ENDPOINT_URL: '',
  LLM_MODEL_NAME: '',
})
ok(
  'the anthropic route with no key names ANTHROPIC_API_KEY',
  /ANTHROPIC_API_KEY/.test(anthropicMissing.out),
  anthropicMissing.out.slice(-600),
)
ok(
  'and does not also demand the gateway three, which that route never reads',
  /MISSING REQUIRED ENVIRONMENT VARIABLES/.test(anthropicMissing.out)
  && !/LLM_API_KEY|LLM_ENDPOINT_URL|LLM_MODEL_NAME/.test(anthropicMissing.out),
  anthropicMissing.out.slice(-600),
)
ok(
  'and still boots',
  anthropicMissing.exited && anthropicMissing.code === 0,
  `exit ${String(anthropicMissing.code)}`,
)

const anthropicOk = boot({
  DATABASE_URL: '',
  LLM_PROVIDER_MODE: 'anthropic',
  ANTHROPIC_API_KEY: 'sk-x',
  LLM_API_KEY: '',
  LLM_ENDPOINT_URL: '',
  LLM_MODEL_NAME: '',
})
ok(
  'a configured anthropic route asks for no model credential at all',
  /MISSING REQUIRED ENVIRONMENT VARIABLES/.test(anthropicOk.out)
  && !/ANTHROPIC_API_KEY|LLM_API_KEY|LLM_ENDPOINT_URL|LLM_MODEL_NAME/.test(anthropicOk.out),
  anthropicOk.out.slice(-600),
)

// ── the other direction: the banner still works ─────────────────────────────
// The cheap way to pass everything above is to delete the banner.
const noDb = boot({ ...GATEWAY, DATABASE_URL: '' })
ok(
  'an absent infrastructure variable is still named',
  /DATABASE_URL/.test(noDb.out),
  noDb.out.slice(-600),
)
ok(
  'and the banner itself is still printed',
  /MISSING REQUIRED ENVIRONMENT VARIABLES/.test(noDb.out),
  noDb.out.slice(-600),
)
ok('and that boot survives too', noDb.exited && noDb.code === 0, `exit ${String(noDb.code)}`)

// ── the driver, which only decides whether E2B_API_KEY is also required ─────
const badDriver = boot({ ...GATEWAY, SANDBOX_DRIVER: 'nonsense' })
ok(
  'an unparsable SANDBOX_DRIVER does not kill the boot',
  badDriver.exited && badDriver.code === 0,
  `exit ${String(badDriver.code)} — selectSandboxDriver throws; a warning must not`,
)
const localDriver = boot({ ...GATEWAY, SANDBOX_DRIVER: 'local', E2B_API_KEY: '' })
ok(
  'the local driver does not ask for E2B_API_KEY',
  /MISSING REQUIRED ENVIRONMENT VARIABLES/.test(localDriver.out)
  && !/E2B_API_KEY/.test(localDriver.out),
  localDriver.out.slice(-500),
)
const e2bDriver = boot({ ...GATEWAY, SANDBOX_DRIVER: 'e2b', E2B_API_KEY: '' })
ok(
  'the e2b driver does',
  /E2B_API_KEY/.test(e2bDriver.out),
  e2bDriver.out.slice(-500),
)

// ── the source, for the one claim a boot cannot show ────────────────────────
// Line by line, never the block regex (bite 27).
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
ok(
  'the comment stripper left the file roughly whole',
  src.length > raw.length * 0.25 && src.includes('REQUIRED_VARS'),
  `${raw.length} -> ${src.length}`,
)

const list = src.slice(src.indexOf('const REQUIRED_VARS = ['))
const listBody = list.slice(0, list.indexOf('] as const'))
ok(
  'the required list is non-empty, so the checks above are not vacuous',
  (listBody.match(/"/g) ?? []).length >= 8,
  listBody,
)
ok(
  'ANTHROPIC_API_KEY is not in it',
  !listBody.includes('ANTHROPIC_API_KEY'),
  'a fixed list cannot be right for both model routes',
)
ok(
  'and the model credential comes from buildPreflight, not a second list here',
  /buildPreflight\(process\.env/.test(src),
  'a second provider-aware list is the duplication bite 4 is about',
)

console.log(failures === 0 ? '\nAll required-vars cases passed' : `\n${failures} case(s) failed`)
process.exit(failures === 0 ? 0 : 1)
