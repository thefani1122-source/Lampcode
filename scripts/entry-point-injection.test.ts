/**
 * The parser must not invent `src/index.tsx`, and the stylesheet repair must
 * not run on a framework where that file is not an entry point.
 *
 * Build 9275a67b was a Next.js project. Its log carries four copies of
 * `[e2b] generated entry point dropped the stylesheet import — re-added
 * filename="src/index.tsx"` (15:43:10, 15:43:13, 15:44:10, 15:44:19) on a
 * build whose model never wrote that file and whose prompt forbids it from
 * writing it. `parseFilesFromContent` was injecting it on every parse —
 * twenty callers, exactly one of which filtered it back out — and the copy it
 * injected was `template.ts`'s own INDEX_TSX minus the `import './styles.css'`
 * line, which is precisely what `patchEntryStylesheet` then "repaired", into
 * a `src/styles.css` the Next.js template does not have.
 *
 * These cases hold both halves and, as importantly, the reason nothing needed
 * the injection: the template writes the file itself, stylesheet import and
 * all. A case reads that out of the template, because if that ever stops being
 * true the argument for this whole change stops with it.
 */
import { readFileSync } from 'node:fs'
import {
  findMissingFullstackFiles,
  parseFilesFromContent,
  validateSandpackFiles,
} from '../src/agents/file-parser.js'

let failures = 0
const ok = (name: string, cond: boolean): void => {
  if (cond) { console.log(`✔ ${name}`) } else { failures++; console.log(`✘ ${name}`) }
}

// ── behaviour: the parser returns what the model wrote, and nothing else ─────

const paths = (reply: string): string[] => parseFilesFromContent(reply).map((f) => f.path)

const nextReply = [
  '```filename:app/page.tsx',
  'export default function Page() { return <main>hi</main> }',
  '```',
  '```filename:app/layout.tsx',
  "import './globals.css'",
  'export default function Layout({ children }: { children: React.ReactNode }) {',
  '  return <html><body>{children}</body></html>',
  '}',
  '```',
].join('\n')

const nextPaths = paths(nextReply)
ok('a Next.js reply parses its own two files', nextPaths.includes('app/page.tsx') && nextPaths.includes('app/layout.tsx'))
ok(
  'and the parser does NOT add src/index.tsx to it',
  !nextPaths.includes('src/index.tsx'),
)
ok('and adds nothing else at all', nextPaths.length === 2)

// The other direction, which is the one a lazy fix breaks: a model that DID
// write the entry point must still get it through.
const reactPaths = paths([
  '```filename:src/App.tsx',
  'export default function App() { return <div /> }',
  '```',
  '```filename:src/index.tsx',
  "import './styles.css'",
  'console.log("mine")',
  '```',
].join('\n'))
ok('a reply that DID write src/index.tsx still yields it', reactPaths.includes('src/index.tsx'))
ok(
  'and yields the model\'s own content, not a template copy',
  (parseFilesFromContent('```filename:src/index.tsx\nconsole.log("mine")\n```')[0]?.code ?? '').includes('console.log("mine")'),
)

// An empty reply must stay empty. The injection's worst property was that it
// manufactured a file out of nothing, so a build with no output looked like a
// build with one.
ok('a reply with no fences yields no files', parseFilesFromContent('I could not do that.').length === 0)

// ── behaviour: the validator no longer reports a template-owned file ─────────

const vNext = validateSandpackFiles({
  'src/App.tsx': 'export default function App() { return null }',
}, 'src/App.tsx')
ok(
  'validateSandpackFiles no longer reports Missing src/index.tsx',
  !vNext.errors.some((e) => e.includes('src/index.tsx')),
)
ok('and a React/Vite project with only its entry point validates', vNext.valid)

// package.json joined src/index.tsx on 2026-12-17, on the evidence that was
// always true of it: the template writes one and BAKED_FILES protects it, so a
// build that emits none is CORRECT. The case that used to live here asserted
// the opposite — it pinned the false claim, which is why it had to be rewritten
// rather than repaired.
ok(
  'and it no longer claims a template-owned package.json is missing',
  !validateSandpackFiles({}, 'src/App.tsx').errors.some((e) => e.includes('package.json')),
)

// The entry point IS still demanded — this is the half that must not be lost,
// because the cheap way to stop making false claims is to stop checking.
ok(
  'but a build with no entry point at all is still reported',
  validateSandpackFiles({}, 'src/App.tsx').errors.includes('Missing src/App.tsx'),
)
ok(
  'and an entry point with no default export is still reported',
  validateSandpackFiles({ 'src/App.tsx': 'export function App() {}' }, 'src/App.tsx')
    .errors.includes('src/App.tsx has no default export'),
)

// ── the entry point follows the FRAMEWORK, not a React/Vite literal ──────────
// nextjs is DEFAULT_BUILD_FRAMEWORK and has app/page.tsx; it has no src/App.tsx
// at all, so the old hardcoded assertion reported every Next.js build through
// here as missing a file its framework does not use (bite 4).
const vNextjs = validateSandpackFiles({
  'app/page.tsx': 'export default function Page() { return null }',
}, 'app/page.tsx')
ok('a Next.js build is not asked for src/App.tsx', !vNextjs.errors.some((e) => e.includes('src/App.tsx')))
ok('and a Next.js build with its own entry point validates', vNextjs.valid)
ok(
  'while a Next.js build with no page IS reported',
  validateSandpackFiles({}, 'app/page.tsx').errors.includes('Missing app/page.tsx'),
)
// TanStack routes export `const Route`, never a default, so demanding one there
// would be the same false claim in a new costume.
ok(
  'a TanStack route is not required to have a default export',
  validateSandpackFiles(
    { 'app/routes/index.tsx': 'export const Route = createFileRoute("/")({})' },
    'app/routes/index.tsx',
  ).valid,
)

// ── behaviour: the python gate no longer demands it either ──────────────────
// This list is what the injection was silently satisfying. Left alone, removing
// the injection would have made a python build pay for a focused retry and then
// warn the user about a file the template had already written.

const pyFiles: Record<string, string> = {
  'src/server/main.py': 'app = FastAPI()',
  'requirements.txt': 'fastapi',
  'src/db/types.ts': 'export type Row = { id: string }',
  'src/db/schema.sql': 'create table t (id uuid);',
  'src/lib/api.ts': 'export const API_BASE = ""',
  'src/App.tsx': 'export default function App() { return null }',
}
for (const db of ['supabase', 'mongodb', 'none'] as const) {
  const missing = findMissingFullstackFiles(pyFiles, 'react', db, 'python')
  ok(
    `a python/${db} build with no src/index.tsx is not reported incomplete`,
    !missing.includes('src/index.tsx'),
  )
}
ok(
  'and the python gate still reports a file the model really must write',
  findMissingFullstackFiles({ ...pyFiles, 'src/App.tsx': '' }, 'react', 'supabase', 'python').includes('src/App.tsx'),
)
ok(
  'and still reports its own backend entry point',
  findMissingFullstackFiles({ ...pyFiles, 'src/server/main.py': '' }, 'react', 'supabase', 'python').includes('src/server/main.py'),
)

// ── source: the shared comment stripper (bite 27) ────────────────────────────

const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
    })
    .join('\n')

const parserRaw = readFileSync('src/agents/file-parser.ts', 'utf8')
const parserSrc = stripComments(parserRaw)
const e2bRaw = readFileSync('src/preview/e2b-service.ts', 'utf8')
const e2bSrc = stripComments(e2bRaw)
const buildRaw = readFileSync('src/build/run-fast-build.ts', 'utf8')
const buildSrc = stripComments(buildRaw)

// The block-comment stripper eats build.ts whole (prompt text carries `/*`
// inside glob patterns in string literals), so this one is line-by-line — and
// the guard is that code from the very END of each file survives, not a size
// ratio, which these three files' comment volume makes meaningless.
ok(
  'stripping file-parser.ts kept the code at the end of it',
  parserSrc.length < parserRaw.length
  && parserSrc.includes('const paragraphs = prose.split(/\\n{2,}/)'),
)
ok(
  'stripping e2b-service.ts kept the code at the end of it',
  e2bSrc.length < e2bRaw.length
  && e2bSrc.includes('"[e2b] preview screenshot failed"'),
)
ok(
  'stripping run-fast-build.ts kept the code at the end of it',
  buildSrc.length < buildRaw.length
  && buildSrc.includes('runningSessions.delete(sessionId)'),
)

// ── source: the injection and its dead template copy are gone ───────────────

ok(
  'DEFAULT_INDEX_TSX no longer exists in the parser',
  !/DEFAULT_INDEX_TSX/.test(parserSrc),
)
ok(
  'and nothing in src/ references it',
  !/DEFAULT_INDEX_TSX/.test(stripComments(
    [
      'src/agents/file-parser.ts',
      'src/build/run-fast-build.ts',
      'src/preview/e2b-service.ts',
    ].map((f) => readFileSync(f, 'utf8')).join('\n'),
  )),
)
ok(
  'the parser never writes src/index.tsx into its own output map',
  !/fileMap\.set\(\s*["']src\/index\.tsx["']/.test(parserSrc),
)

// ── source: patchEntryStylesheet is told the framework, at every call ───────

const patchDecl = e2bSrc.slice(e2bSrc.indexOf('function patchEntryStylesheet'))
ok(
  'patchEntryStylesheet declares a required framework parameter',
  /function patchEntryStylesheet\(([\s\S]{0,400}?)\)/.test(patchDecl)
  && /framework:\s*FullstackFramework,?\s*\)/.test(patchDecl.slice(0, 500)),
)
ok(
  'and it is required, not defaulted — a new caller has to say',
  !/framework:\s*FullstackFramework\s*=/.test(patchDecl.slice(0, 500)),
)
ok(
  'and it declines on any framework but react',
  /if \(framework !== "react"\) return;/.test(patchDecl.slice(0, 900)),
)

// `function ` excluded, or the declaration itself counts as a third call site.
const calls = [...e2bSrc.matchAll(/(function\s+)?patchEntryStylesheet\(([^)]*)\)/g)]
  .filter((m) => m[1] === undefined)
  .map((m) => m[2] ?? '')
ok('both call sites are still there', calls.length === 2)
ok(
  'and every one of them passes a framework',
  calls.length === 2 && calls.every((args) => /framework/.test(args)),
)

// ── source: the framework that gates a file edit is RESOLVED, not guessed ───
// bite 32 — sandboxFrameworks is an in-memory Map, empty after a restart while
// the sandbox keeps running, so the raw `?? "react"` fallback hands a Next.js
// project the word "react". Since this change that word decides whether a
// stylesheet import gets written, so the check had to go to Redis (bite 28).

const writeFn = e2bSrc.slice(e2bSrc.indexOf('export async function writeFilesToSandbox'))
const writeBody = writeFn.slice(0, writeFn.indexOf('patchServerWebSocket'))
ok(
  'writeFilesToSandbox resolves the framework through resolveFramework',
  /const framework = await resolveFramework\(projectId\)/.test(writeBody),
)
ok(
  'and no longer reads it from the in-memory map with a raw react fallback',
  !/const framework = sandboxFrameworks\.get\(projectId\) \?\? "react"/.test(writeBody),
)

// ── source: build.ts's now-dead filter is gone, not merely bypassed ─────────

ok(
  'build.ts no longer filters src/index.tsx back out of the first parse',
  !/parsedFiles\.filter\(\(f\) => f\.path !== "src\/index\.tsx"\)/.test(buildSrc),
)

// ── source: the reason nothing needed the injection ─────────────────────────
// If either of these stops holding, the change above is wrong and this suite
// should be the thing that says so.

const templateRaw = readFileSync('e2b-template/template.ts', 'utf8')
const indexDecl = templateRaw.slice(
  templateRaw.indexOf('const INDEX_TSX = `'),
  templateRaw.indexOf('const APP_TSX'),
)
ok(
  "the react template still writes src/index.tsx itself",
  /writeFileCommand\('\/home\/user\/app\/src\/index\.tsx', INDEX_TSX\)/.test(templateRaw),
)
ok(
  "and its copy still carries the stylesheet import the injected one dropped",
  indexDecl.includes("import './styles.css'"),
)

const nextTemplateRaw = readFileSync('e2b-template/template-nextjs-ubuntu.ts', 'utf8')
ok(
  'the Next.js template writes app/globals.css',
  /writeFileCommand\('\/home\/user\/app\/app\/globals\.css'/.test(nextTemplateRaw),
)
ok(
  'and has no src/styles.css for a repaired import to point at',
  !/src\/styles\.css/.test(nextTemplateRaw),
)
ok(
  'and no src/index.tsx of its own',
  !/writeFileCommand\('\/home\/user\/app\/src\/index\.tsx'/.test(nextTemplateRaw),
)

console.log(failures === 0 ? '\nAll entry-point-injection cases passed' : `\n${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
