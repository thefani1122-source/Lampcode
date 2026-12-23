/**
 * Two 2026-12-08 fixes, both found on one real build
 * (session f0f21940-2ec1-456c-8f00-bf8ccca1363e).
 *
 * (a) A REPAIR THAT CANNOT SEE ITS FILES. The orphan/wiring branch of the
 *     syntax-and-orphan loop asked for "the COMPLETE corrected file for
 *     whichever file(s) you change" while sending nothing but a list of export
 *     names, and it dispatches with no tools, so the model could not go and
 *     read them. It did the only honest thing left — asked the USER to paste
 *     `components/AppShell.tsx` — into a repair dispatch no user can answer.
 *     Its sibling syntax branch has always sent `f.code`.
 *
 *     Three further holes in the same shape: four sites wrote
 *     `allFiles[p] ?? ""`, which hands the model an EMPTY fenced block for a
 *     path the record does not hold (a model shown an empty file returns a
 *     complete replacement written from memory, deleting the real one), and the
 *     broken-import repair showed `.slice(0, 3)` files while naming all of
 *     them — 32, on the measured build.
 *
 * (b) A PREVIEW BUDGET THAT COULD NOT BE MET. `E2B_PREVIEW_TIMEOUT_MS` was a
 *     flat 90_000 covering boot + file writes + install + readiness, while
 *     `readyPollTimeoutMs` in e2b-service.ts gives `next dev` 90_000 for its
 *     cold compile ALONE. Next.js is `DEFAULT_BUILD_FRAMEWORK`, so the default
 *     build's preview was budgeted exactly what its last step needs. Measured:
 *     `createPreviewSandbox (fallback) exceeded 90000ms`, after which
 *     check_page, check_types and the tests all read "not checked".
 *
 * Both halves of (b) have to ship together: the client keeps its own deadline
 * and only honours a server value, so a backend budget the client never hears
 * about is the shorter of the two.
 */
import { readFileSync } from 'node:fs'
import { repairFilesBlock, formatFilesForRepair } from '../src/verify/audit-repair.js'

let failures = 0
const ok = (name: string, cond: boolean, detail?: string): void => {
  if (cond) {
    console.log(`✔ ${name}`)
  } else {
    failures++
    console.log(`✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/**
 * Comments can satisfy a source assertion, or break one (bite 27).
 *
 * LINE-BASED on purpose. The obvious version — `src.replace(/\/\*[\s\S]*?\*\//g,
 * '')` — destroys this particular file: build.ts carries prompt text with glob
 * patterns like `app/**\/route.ts` in string literals, so a `/*` in one string
 * pairs with a `*\/` thousands of lines later and the span between them is
 * eaten. Measured while writing this suite: 361,155 chars became 118,054, and
 * six source assertions below went green on code that had simply vanished.
 * That is bite 27 in its purest form — the assertion was wrong, not the code.
 *
 * So only whole comment lines go, which cannot swallow code that shares a line
 * with nothing.
 */
const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
    })
    .join('\n')

const buildSrc = readFileSync(new URL('../src/build/run-fast-build.ts', import.meta.url), 'utf8')
const buildCode = stripComments(buildSrc)
const wsSrc = stripComments(
  readFileSync(new URL('../src/websocket/server.ts', import.meta.url), 'utf8'),
)
const e2bSrc = readFileSync(new URL('../src/preview/e2b-service.ts', import.meta.url), 'utf8')

// The meta-assertion: a stripper that silently stops working takes every
// source assertion below quiet with it.
ok(
  'stripComments drops comment lines and keeps code lines',
  (() => {
    const out = stripComments(['const a = 1', '// gone', '/** gone', ' * gone', ' */', 'const b = 2'].join('\n'))
    return out.includes('const a = 1') && out.includes('const b = 2') && !out.includes('gone')
  })(),
)
// The property that matters here, and the one the naive stripper fails.
ok(
  'stripComments does not eat code between a glob string and a later one',
  (() => {
    const out = stripComments(['const g = "app/**/*.ts"', 'const keep = 1', 'const h = "x/*.ts"'].join('\n'))
    return out.includes('const keep = 1')
  })(),
)
ok(
  'stripComments leaves build.ts almost whole',
  // build.ts is ~35% comment by design, so the bar is "not devoured": the
  // naive stripper left 33% of it, this one leaves 65%.
  buildCode.length > buildSrc.length * 0.5,
  `${buildCode.length} of ${buildSrc.length}`,
)

// ── (a) repairFilesBlock ─────────────────────────────────────────────────────

ok(
  'the named files come back as fenced blocks',
  (() => {
    const out = repairFilesBlock({ 'a.ts': 'AAA', 'b.ts': 'BBB' }, ['a.ts', 'b.ts'])
    return out !== null && out.includes('```filename:a.ts') && out.includes('AAA') &&
      out.includes('```filename:b.ts') && out.includes('BBB')
  })(),
)

// THE BUG. An absent path must be left out, never faked as empty.
ok(
  'a path the record does not hold is omitted, not sent as an empty fence',
  (() => {
    const out = repairFilesBlock({ 'a.ts': 'AAA' }, ['a.ts', 'gone.ts'])
    return out !== null && out.includes('AAA') && !out.includes('```filename:gone.ts')
  })(),
)
ok(
  'an empty string is treated as absent too',
  (() => {
    const out = repairFilesBlock({ 'a.ts': 'AAA', 'empty.ts': '' }, ['a.ts', 'empty.ts'])
    return out !== null && !out.includes('```filename:empty.ts')
  })(),
)

// `null`, so a caller can skip the dispatch rather than pay for a prompt that
// asks for complete files and shows none.
ok('nothing showable returns null', repairFilesBlock({}, ['a.ts']) === null)
ok('an empty path list returns null', repairFilesBlock({ 'a.ts': 'AAA' }, []) === null)
ok(
  'every path missing returns null',
  repairFilesBlock({ 'a.ts': 'AAA' }, ['x.ts', 'y.ts']) === null,
)

// Only the asked-for files: a repair must not be handed the whole project by
// accident, and the caller chose this list for a reason.
ok(
  'files outside the path list are not included',
  (() => {
    const out = repairFilesBlock({ 'a.ts': 'AAA', 'other.ts': 'OTHER' }, ['a.ts'])
    return out !== null && out.includes('AAA') && !out.includes('OTHER')
  })(),
)

// It inherits formatFilesForRepair's budget, which keeps whole files only and
// NAMES what it dropped — the one property that stops a partial file being
// returned as a complete one.
ok(
  'an oversized file is named rather than truncated',
  (() => {
    const huge = 'x'.repeat(200_000)
    const out = repairFilesBlock({ 'big.ts': huge, 'small.ts': 'S' }, ['big.ts', 'small.ts'])
    return (
      out !== null &&
      out.includes('```filename:small.ts') &&
      !out.includes('```filename:big.ts') &&
      out.includes('big.ts') &&
      out.includes('not shown here')
    )
  })(),
)
ok(
  'repairFilesBlock delegates to formatFilesForRepair, not its own formatter',
  repairFilesBlock({ 'a.ts': 'AAA' }, ['a.ts']) === formatFilesForRepair({ 'a.ts': 'AAA' }),
)

// Duplicate paths are what `[...new Set(...)]` at the import-repair site is
// for; the helper must not double a file if a caller forgets.
ok(
  'a repeated path appears once',
  (() => {
    const out = repairFilesBlock({ 'a.ts': 'AAA' }, ['a.ts', 'a.ts'])
    return out !== null && out.split('```filename:a.ts').length === 2
  })(),
)

// ── (a) the call sites ───────────────────────────────────────────────────────

// Narrowly the FENCE construction. A bare `allFiles[path] ?? ""` elsewhere is
// not this bug — the security-fix dispatch builds `{ path, content }` objects
// from paths it has already filtered on `allFiles[path] !== undefined`, so its
// `?? ""` is unreachable and feeds no fenced block.
ok(
  'no repair site fences `allFiles[p] ?? ""` into a prompt any more',
  !/filename:\$\{[^}]*\}[^`]*\$\{allFiles\[/.test(buildCode),
  'the empty-fence hole is back',
)
// Likewise narrowly the import repair. `scores.slice(0, 3)` in the relevance
// picker is a ranking, not a repair cap, and it checks each file is present.
ok(
  'the broken-import repair no longer caps the files it shows at three',
  !/new Set\(broken\.map\(\(b\) => b\.path\)\)\]?\s*\n?\s*\.slice\(/.test(buildCode),
)
// Three since 2026-12-23: the dead-code cut was the fourth, and it is made by
// program now (dead-code-cut.ts), so it has no prompt to show files in.
ok(
  'all three repair prompts go through repairFilesBlock',
  (buildCode.match(/repairFilesBlock\(/g) ?? []).length >= 3,
  `found ${(buildCode.match(/repairFilesBlock\(/g) ?? []).length}`,
)

// The orphan branch: the actual bug. It must send file CONTENT, and it must
// send the snapshot the CHECK judged — not a record built again later, which
// could disagree with the finding the model is being asked to fix.
ok(
  'the orphan branch sends the project files',
  /exported but never imported[\s\S]{0,1200}formatFilesForRepair\(projectNow\)/.test(buildCode),
)
ok(
  'the orphan branch is shown the same snapshot findOrphanExports judged',
  /projectNow\s*=\s*\{[\s\S]{0,400}\};\s*orphans\s*=\s*findOrphanExports\(projectNow\)/.test(
    buildCode,
  ),
)
// If the whole-project record is built inside the try and the try throws,
// `orphans` stays empty and the branch is skipped — so the two can never
// disagree about what the model saw. That only holds while `projectNow` is
// declared with an empty default.
ok(
  'projectNow defaults to empty, so a throwing check cannot leak a stale snapshot',
  /let projectNow: Record<string, string> = \{\};/.test(buildCode),
)

// ── (b) the preview budget ───────────────────────────────────────────────────

const previewTimeoutMs = (framework: string): number => {
  // Mirrors build.ts. Asserted against the source below rather than imported,
  // because importing build.ts drags in the whole server graph (bite 9).
  return framework === 'nextjs' || framework === 'tanstack' ? 180_000 : 90_000
}

ok('the flat E2B_PREVIEW_TIMEOUT_MS constant is gone', !buildCode.includes('E2B_PREVIEW_TIMEOUT_MS'))
ok(
  'build.ts defines previewTimeoutMs over the framework',
  /function previewTimeoutMs\(framework: FullstackFramework\): number/.test(buildCode),
)
ok(
  'its numbers are the ones asserted here',
  /framework === "nextjs" \|\| framework === "tanstack" \? 180_000 : 90_000/.test(buildCode),
)

// The arithmetic that made the old number impossible: the cold-compile poll
// alone is as long as the whole old budget. Read from e2b-service.ts so this
// case goes red if that poll is ever raised past the sandbox budget again.
const readyPoll = /return framework === "nextjs" \|\| framework === "tanstack" \? (\d+)_000 : (\d+)_000;/
  .exec(e2bSrc)
ok('readyPollTimeoutMs still has readable numbers', readyPoll !== null)
if (readyPoll) {
  const nextReady = Number(readyPoll[1]) * 1000
  const viteReady = Number(readyPoll[2]) * 1000
  ok(
    'the Next.js sandbox budget leaves room beyond its own readiness poll',
    previewTimeoutMs('nextjs') > nextReady,
    `budget ${previewTimeoutMs('nextjs')} vs poll ${nextReady}`,
  )
  ok(
    'the React/Vite budget leaves room beyond its readiness poll',
    previewTimeoutMs('react') > viteReady,
  )
}

// POST_BUILD_WAIT_MS is the outer ceiling; a sandbox budget above it would be
// unreachable, which is the same mistake one level up.
const postBuild = /const POST_BUILD_WAIT_MS = (\d+)_000;/.exec(buildCode)
ok('POST_BUILD_WAIT_MS is readable', postBuild !== null)
if (postBuild) {
  const outer = Number(postBuild[1]) * 1000
  ok(
    'every framework budget fits inside POST_BUILD_WAIT_MS',
    previewTimeoutMs('nextjs') < outer && previewTimeoutMs('react') < outer,
    `outer ${outer}`,
  )
}

ok(
  'both withTimeout sites use the computed budget',
  (buildCode.match(/previewBudgetMs,/g) ?? []).length === 2,
  `found ${(buildCode.match(/previewBudgetMs,/g) ?? []).length}`,
)
ok(
  'the budget is computed once, from the build\'s framework',
  /const previewBudgetMs = previewTimeoutMs\(fullstackFramework\);/.test(buildCode),
)

// The half that makes it visible. The client keeps its own deadline, so the
// server has to say what its budget is or the client's shorter one wins.
ok(
  'emitPreviewLoading accepts a timeoutMs',
  /emitPreviewLoading\(sessionId: string, data: \{ sessionId: string; timeoutMs\?: number \}\)/.test(
    wsSrc,
  ),
)
ok(
  'no emitPreviewLoading call site sends sessionId alone',
  !/emitPreviewLoading\(sessionId, \{ sessionId \}\)/.test(buildCode),
)
ok(
  'every emitPreviewLoading call carries a budget',
  (() => {
    const calls = buildCode.match(/emitPreviewLoading\(sessionId, \{[^}]*\}/g) ?? []
    return calls.length >= 3 && calls.every((c) => c.includes('timeoutMs'))
  })(),
  `calls: ${(buildCode.match(/emitPreviewLoading\(sessionId, \{[^}]*\}/g) ?? []).length}`,
)

console.log(failures === 0 ? '\nAll repair-context cases passed' : `\n${failures} case(s) failed`)
process.exit(failures === 0 ? 0 : 1)
