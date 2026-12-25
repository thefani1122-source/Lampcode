/**
 * The product's own domains must be allowed to call the backend.
 *
 * Measured 2026-12-08: the frontend moved to `www.lampcode.dev` while Railway
 * had neither `FRONTEND_ORIGIN` nor `FRONTEND_URL` set, and the list held only
 * the vercel.app domain. Every API call from the new domain was rejected by
 * the browser, with nothing in the product's UI to say why — a CORS line in
 * DevTools and otherwise a site that silently does nothing.
 *
 * The matching is EXACT (`ALLOWED_ORIGINS.includes(origin)` in
 * `server/index.ts`, and the same array feeds Socket.IO in
 * `websocket/server.ts`), so apex and www are two entries, and a trailing
 * slash is a third thing again. That is why this is a list of literals rather
 * than a pattern, and why one typo in one environment variable used to be able
 * to take the whole product down.
 *
 * Behavioural: it imports the real array and matches origins the way the CORS
 * middleware does, rather than reading the source text.
 */
import { readFileSync } from 'node:fs'
import { ALLOWED_ORIGINS } from '../src/server/config.js'

let failures = 0
const ok = (name: string, cond: boolean, detail?: string): void => {
  if (cond) {
    console.log(`✔ ${name}`)
  } else {
    failures++
    console.log(`✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/** Exactly what `server/index.ts` does with an incoming Origin header. */
const allows = (origin: string): boolean => ALLOWED_ORIGINS.includes(origin)

// ── The domains the product is actually served from ─────────────────────────
ok('the production domain is allowed', allows('https://www.lampcode.dev'))
ok('the apex is allowed too', allows('https://lampcode.dev'))
ok(
  'the vercel.app domain is still allowed',
  allows('https://vibe-coder-suite.vercel.app'),
  'Vercel keeps serving it whatever custom domains exist, so removing it locks out anyone still on it',
)

// Neither may depend on an environment variable being set, which is the
// failure this file exists for.
ok(
  'the domains do not come from FRONTEND_ORIGIN or FRONTEND_URL',
  !process.env['FRONTEND_ORIGIN'] && !process.env['FRONTEND_URL']
    ? allows('https://www.lampcode.dev')
    : true,
  'with both variables unset the production domain must still be allowed',
)

// ── What must NOT be allowed ────────────────────────────────────────────────
// A credentialed allowlist that matches too much is worse than one that
// matches too little: the first is a silent hole, the second is a visible
// outage.
ok('a lookalike domain is rejected', !allows('https://lampcode.dev.evil.com'))
ok('a prefix attack is rejected', !allows('https://notlampcode.dev'))
ok('a sibling subdomain is rejected', !allows('https://evil.lampcode.dev'))
ok('plain http is rejected', !allows('http://www.lampcode.dev'))
ok('a trailing slash does not match', !allows('https://www.lampcode.dev/'))
ok('an empty origin is rejected', !allows(''))

// ── The shape of the list itself ────────────────────────────────────────────
ok(
  'every entry is an https origin with no path and no trailing slash',
  ALLOWED_ORIGINS.filter((o) => !o.startsWith('http://localhost')).every(
    (o) => /^https:\/\/[^/]+$/.test(o),
  ),
  ALLOWED_ORIGINS.join(', '),
)
ok('no entry is repeated', new Set(ALLOWED_ORIGINS).size === ALLOWED_ORIGINS.length)
ok(
  'no wildcard ever reaches the list',
  !ALLOWED_ORIGINS.some((o) => o.includes('*')),
  'credentials: true plus a wildcard is every origin with the user\'s session',
)

// ── Both consumers read this one array ──────────────────────────────────────
// Socket.IO had its own origin handling once. Two copies of an allowlist is
// the kind where one gets the new domain and the other does not, and the
// symptom is "the build runs but the page never updates".
const strip = (src: string): string =>
  src
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
    })
    .join('\n')

const indexSrc = strip(readFileSync(new URL('../src/server/index.ts', import.meta.url), 'utf8'))
const wsSrc = strip(readFileSync(new URL('../src/websocket/server.ts', import.meta.url), 'utf8'))

// Since 2026-12-25 the CORS middleware is in createApp (src/server/app.ts),
// which matches against whatever origins it is given; production gives it
// ALLOWED_ORIGINS. Socket.IO defaults to the same array when given none, and
// production gives it none. The desktop engine passes its own loopback origin.
const appSrc = strip(readFileSync(new URL('../src/server/app.ts', import.meta.url), 'utf8'))
ok(
  'the HTTP CORS middleware matches against this array',
  /origins\.includes\(origin\)/.test(appSrc) && /createApp\(\{\s*origins:\s*ALLOWED_ORIGINS\b/.test(indexSrc),
)
ok(
  'Socket.IO uses the same array',
  /opts\.origins \?\? ALLOWED_ORIGINS/.test(wsSrc) && /origin: origins/.test(wsSrc) && /createWebSocketServer\(httpServer\)/.test(indexSrc),
)
ok(
  'neither file builds an origin list of its own',
  !/origin:\s*\[\s*["'`]http/.test(indexSrc) && !/origin:\s*\[\s*["'`]http/.test(wsSrc) && !/origin:\s*\[\s*["'`]http/.test(appSrc),
)

console.log(
  failures === 0 ? '\nAll allowed-origins cases passed' : `\n${failures} case(s) failed`,
)
process.exit(failures === 0 ? 0 : 1)
