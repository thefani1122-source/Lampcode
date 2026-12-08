/**
 * Why a browser check failed must SURVIVE to the model and the owner.
 *
 * Reported from the product on 2026-12-08: an "EXTREME BUILD CHALLENGE" build
 * got `check_page` saying only "the route was declared but the browser could
 * not be driven to it", over and over. The model ran a fresh production build,
 * a type check, the test suite and a direct browser journey chasing it, then
 * concluded — correctly — "No source change would honestly clear that verdict
 * based on the evidence available." It was right. `render.ts` caught the error
 * and pushed the route name alone; the exception went nowhere. `out.fatal` was
 * written by the script and parsed by nobody.
 *
 * These cases pin the whole path: the script records it, the parser keeps it,
 * and the sentence the model reads names it.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseRenderReport, RENDER_SCRIPT, type RenderReport } from '../src/verify/render.js'
import { summarisePageFailure } from '../src/verify/page-failure.js'

let failures = 0
const ok = (name: string, cond: boolean, why = ''): void => {
  if (cond) { console.log(`✔ ${name}`) } else { failures++; console.log(`✘ ${name}${why ? `\n    ${why}` : ''}`) }
}

const wrap = (o: unknown): string => 'LAMPCODE_RENDER:' + JSON.stringify(o)
const reasonsFor = (report: RenderReport, route = '/'): string => {
  const s = summarisePageFailure(report)
  return (s?.routes.find((r) => r.route === route)?.reasons ?? []).join(' | ')
}

// ── The script itself records what it used to throw away ────────────────────
{
  ok('the script captures the navigation error instead of discarding it',
     /unreachableReasons\[route\]\s*=/.test(RENDER_SCRIPT),
     'the catch used to be `out.unreachable.push(route)` with err unused')
  ok('it records whether the page had actually opened before the failure',
     /navigated\s*=\s*true/.test(RENDER_SCRIPT) && /navigated,/.test(RENDER_SCRIPT),
     'otherwise an inspection failure is reported as "unreachable", which is untrue')
  ok('it asks the server over plain HTTP before launching the browser',
     /out\.preflight\s*=/.test(RENDER_SCRIPT) && /await fetch\(base/.test(RENDER_SCRIPT),
     'this is the only check that separates a dead port from a browser problem')
  ok('the preflight runs BEFORE chromium.launch, so a broken browser cannot hide it',
     RENDER_SCRIPT.indexOf('out.preflight') < RENDER_SCRIPT.indexOf('chromium.launch()'))
  // The script is a String.raw template literal: one backtick ends it.
  const body = RENDER_SCRIPT
  ok('the script body contains no backtick that would terminate its own literal',
     !body.includes('`'))
}

// ── The parser keeps all three ──────────────────────────────────────────────
{
  const r = parseRenderReport(wrap({
    routes: [], unreachable: ['/'],
    unreachableReasons: { '/': { navigated: false, message: 'net::ERR_CONNECTION_REFUSED at http://localhost:5173/' } },
    preflight: { ok: false, error: 'fetch failed' },
  }))
  assert.ok(r)
  ok('the reason survives parsing', r.unreachableReasons?.['/']?.message.includes('ERR_CONNECTION_REFUSED') === true)
  ok('the navigated flag survives parsing', r.unreachableReasons?.['/']?.navigated === false)
  ok('a failed preflight survives parsing', r.preflight?.ok === false)

  const warm = parseRenderReport(wrap({ routes: [], unreachable: ['/'], preflight: { ok: true, status: 200, ms: 31 } }))
  ok('a successful preflight keeps its status and timing',
     warm?.preflight?.ok === true && warm.preflight.status === 200 && warm.preflight.ms === 31)

  // Unknown-vs-none: a report from before this change must stay distinguishable
  // from one that genuinely recorded nothing.
  const old = parseRenderReport(wrap({ routes: [], unreachable: ['/'] }))
  ok('an older report carries NO reasons key rather than an empty one',
     old !== null && old.unreachableReasons === undefined && old.preflight === undefined)
  ok('a malformed reason entry is dropped rather than parsed into a blank one',
     parseRenderReport(wrap({ routes: [], unreachable: ['/'], unreachableReasons: { '/': { navigated: true } } }))?.unreachableReasons === undefined)
}

// ── What the model actually reads ───────────────────────────────────────────
{
  const dead = parseRenderReport(wrap({
    routes: [], unreachable: ['/'],
    unreachableReasons: { '/': { navigated: false, message: 'connect ECONNREFUSED 127.0.0.1:5173' } },
    preflight: { ok: false, error: 'fetch failed' },
  }))!
  const deadText = reasonsFor(dead)
  ok('a dead preview names the port error the model could never see before',
     deadText.includes('ECONNREFUSED'))
  ok('and says plainly that this is the environment, not the app',
     /do not rewrite working files/i.test(deadText),
     'without this the model spends rounds rewriting code to chase infrastructure')

  const up = parseRenderReport(wrap({
    routes: [], unreachable: ['/'],
    unreachableReasons: { '/': { navigated: false, message: 'Timeout 12000ms exceeded.' } },
    preflight: { ok: true, status: 200, ms: 42 },
  }))!
  const upText = reasonsFor(up)
  ok('a live server with a failed navigation says the server answered',
     upText.includes('HTTP 200') && upText.includes('42ms'))
  ok('and does NOT tell the model to leave its code alone — here the page may be at fault',
     !/do not rewrite working files/i.test(upText))

  const opened = parseRenderReport(wrap({
    routes: [], unreachable: ['/dash'],
    unreachableReasons: { '/dash': { navigated: true, message: 'page.evaluate: Execution context was destroyed' } },
    preflight: { ok: true, status: 200, ms: 10 },
  }))!
  const openedText = reasonsFor(opened, '/dash')
  ok('a route that OPENED and then failed inspection is not called unreachable',
     openedText.includes('the page opened but inspecting it failed'),
     'the old catch merged these two and reported both as "could not be driven to"')
  ok('and it still counts as unverified rather than quietly passing',
     summarisePageFailure(opened) !== null)

  const fatal = parseRenderReport(wrap({
    routes: [], unreachable: [], fatal: "browserType.launch: Executable doesn't exist",
  }))!
  ok('a sweep that died before any route reports the fatal, not a shrug',
     reasonsFor(fatal, '(none)').includes("Executable doesn't exist"),
     'out.fatal was written by the script and read by nobody')

  // The old sentence must not come back as the only thing said.
  const bare = parseRenderReport(wrap({ routes: [], unreachable: ['/'] }))!
  ok('with no reason recorded at all it still says something true',
     reasonsFor(bare).includes('could not be driven to it'))
}

// ── The port the browser is pointed at ──────────────────────────────────────
{
  const src = readFileSync('src/preview/e2b-service.ts', 'utf-8')
  // Line-based stripping: a block-comment regex eats string literals that
  // contain glob patterns (bite 27).
  const stripped = src.split('\n')
    .filter((l) => { const t = l.trim(); return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) })
    .join('\n')
  ok('the comment stripper left most of the file intact',
     stripped.length > src.length * 0.5, `${src.length} -> ${stripped.length}`)

  ok('a framework resolver exists that falls back to Redis, not straight to react',
     /async function resolveFramework/.test(stripped) && /await loadFramework\(projectId\)/.test(stripped))
  ok('the full-page sweep resolves the framework instead of assuming react',
     /routes, requireInitialContent, requireCollectionSurface \}/.test(stripped) &&
     /devPort\(await resolveFramework\(projectId\)\)\}`, routes, requireInitialContent/.test(stripped),
     'devPort("react") is 5173; a Next.js app listens on 3000, and the map is empty after a restart')
  ok('the preview screenshot resolves it too',
     /const framework = await resolveFramework\(projectId\);\n\s*const port = devPort\(framework\);/.test(stripped))
  ok('the screenshot no longer swallows a failed navigation',
     !/catch \{\}\nawait p\.waitForTimeout/.test(stripped) && /NAVFAIL:/.test(stripped),
     'it used to screenshot a blank tab and caption it "what the app looked like"')
  ok('and the caller turns that into null plus a logged reason, never a picture',
     /NAVFAIL/.test(stripped) && /no screenshot taken/.test(stripped))
}

// ── A migration with no project selected ────────────────────────────────────
// The same build's receipt said "Tables: I could NOT create them in your
// Supabase. The reason it gave: {"error":{"name":"ZodError", … "path":
// ["project_id"] …}}". `apply_migration` takes project_id from the MCP
// session's SCOPE, which is only set when a projectRef is held. The hardened
// connect path already refuses a Supabase connection without one — but
// user_mcp_connections has six insert sites and the other five take a generic
// slug, so the OAuth door walks straight past it. Bite 23: guard every caller.
{
  const { applySupabaseSchema } = await import('../src/mcp/supabase-mcp.js')

  const noProject = await applySupabaseSchema({ accessToken: 'sbp_fake' }, 'init', 'create table t (id int);')
  ok('a migration with no project selected is refused before any network call',
     noProject.ok === false)
  ok('and the refusal names the missing project, not a ZodError',
     noProject.error !== null && /project/i.test(noProject.error) && !/ZodError/i.test(noProject.error))
  ok('and it says the token is fine, so nobody regenerates a working token',
     noProject.error !== null && /token is fine/i.test(noProject.error))
  ok('and it names the remedy: reconnect and pick the project',
     noProject.error !== null && /reconnect/i.test(noProject.error) && /choose the project/i.test(noProject.error))
  ok('and it is explicit that NO tables were created',
     noProject.error !== null && /no tables were created/i.test(noProject.error))

  // An empty migration is still a correct no-op, project or not.
  const empty = await applySupabaseSchema({ accessToken: 'sbp_fake' }, 'init', '   ')
  ok('an empty migration stays a no-op success and is not dragged into the guard',
     empty.ok === true && empty.error === null)

  const src = readFileSync('src/mcp/supabase-mcp.ts', 'utf-8')
  const stripped = src.split('\n')
    .filter((l) => { const t = l.trim(); return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) })
    .join('\n')
  ok('the guard sits at the point of USE, so a new connect door cannot route around it',
     /if \(!auth\.projectRef\)/.test(stripped) &&
     stripped.indexOf('if (!auth.projectRef)') < stripped.indexOf('apply_migration'))
}

console.log(failures === 0 ? '\nAll browser-failure-reason cases passed.' : `\n${failures} case(s) FAILED`)
if (failures > 0) process.exit(1)
