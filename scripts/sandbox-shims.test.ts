import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * Where the sandbox repair writes the shadcn primitives, and which frameworks
 * it even tries to patch.
 *
 * Two findings are pinned here. The one I went looking for was noise: on a
 * Next.js sandbox `hideViteOverlay` read an `index.html` that does not exist,
 * threw ENOENT and logged "[e2b] could not hide the Vite error overlay" on
 * EVERY write — and DEFAULT_BUILD_FRAMEWORK is nextjs, so that fired on the
 * normal path for most builds.
 *
 * The one I found while fixing it matters far more. The system prompt tells the
 * model on every framework that `@/components/ui/*` is pre-baked and free to
 * import. The Next.js template does not bake those wrapper components — it
 * installs the Radix dependencies and leaves the wrappers to this repair — and
 * the repair wrote them to `src/components/ui/`, which is not where `@/`
 * points on that template. So a model that did exactly what the prompt invited
 * produced an import that could not resolve, on the default framework.
 *
 * e2b-service.ts cannot be imported here (CLAUDE.md bite #9: importing it
 * outside the server process hangs), so these are source-text assertions. The
 * template files CAN be read as text, and they are the evidence for which
 * directory is correct — the assertions below derive the expectation from the
 * templates rather than restating it.
 */
const service = readFileSync(new URL('../src/preview/e2b-service.ts', import.meta.url), 'utf8')
const viteTemplate = readFileSync(new URL('../e2b-template/template.ts', import.meta.url), 'utf8')
const nextTemplate = readFileSync(new URL('../e2b-template/template-nextjs-ubuntu.ts', import.meta.url), 'utf8')
const tanstackTemplate = readFileSync(new URL('../e2b-template/template-tanstack.ts', import.meta.url), 'utf8')

// ── The evidence, read from the templates themselves ─────────────────────────
// If a template's alias ever changes, these fail first and name the reason,
// instead of the repair quietly writing to the wrong place again.
assert.ok(
  viteTemplate.includes('"paths": { "@/*": ["./src/*"] }'),
  'the Vite template maps @/ to ./src/, so src/ is the correct ui root there',
)
assert.ok(
  nextTemplate.includes('"paths": { "@/*": ["./*"] }'),
  'the Next.js template maps @/ to the project ROOT, not ./src/',
)
assert.ok(
  nextTemplate.includes("writeFileCommand('/home/user/app/lib/utils.ts'"),
  'the Next.js template writes its own cn() to lib/utils.ts at the root — root layout confirmed by the template, not inferred',
)
assert.ok(
  !nextTemplate.includes('/home/user/app/src/'),
  'the Next.js template writes nothing under src/, so a src/ tree there is foreign to the project',
)

// The reason the Next.js case was load-bearing rather than cosmetic: the
// template ships the Radix dependencies but none of the shadcn wrappers, so
// this repair is the ONLY thing that supplies them.
assert.ok(
  nextTemplate.includes('"@radix-ui/react-dialog"'),
  'the Next.js template installs the Radix dependencies',
)
assert.ok(
  !/components\/ui\/[a-z-]+\.tsx/.test(nextTemplate),
  'the Next.js template bakes no components/ui wrappers — the runtime repair is their only source',
)

// ── The primitives are keyed root-relative, so uiRoot alone decides ──────────
const primitives = service.match(/const PREBAKED_UI_PRIMITIVES: Record<string, string> = (\{.*?\});\n/s)
assert.ok(primitives, 'PREBAKED_UI_PRIMITIVES is still a single object literal')
const primitiveKeys = [...primitives[1]!.matchAll(/"([^"]+\.tsx?)":/g)].map((m) => m[1]!)
assert.ok(primitiveKeys.length >= 9, `expected the shadcn wrapper set, found ${primitiveKeys.length}`)
assert.ok(
  primitiveKeys.every((k) => k.startsWith('components/ui/')),
  'every primitive key is root-relative, so the framework-dependent prefix lives in exactly one place',
)
assert.ok(
  primitiveKeys.every((k) => !k.startsWith('src/')),
  'no primitive key hard-codes src/ — that was the bug',
)
assert.ok(
  primitives[1]!.includes('@/lib/utils'),
  'the wrappers import cn() from @/lib/utils, which the template puts at the root — the wrappers must sit under the same alias root to resolve',
)

// ── The ui root is chosen by framework, and the loop uses it ─────────────────
// Re-pinned 2026-12-16: the module constant PROJECT_DIR became
// `sandbox.projectDir`, so the old literal could not match. The PROPERTY is
// unchanged and is still the thing worth pinning — this is bite 35's lesson
// (a case that pins HOW instead of WHAT), so the regex names the framework
// branch and allows whatever the project directory is spelled as.
assert.ok(
  /const uiRoot = framework === "nextjs" \? [\w.]+ : `\$\{[\w.]+\}\/src`/.test(service),
  'the ui root is root-relative on nextjs and src/ elsewhere',
)
assert.ok(
  service.includes('const path = `${uiRoot}/${relPath}`'),
  'the primitives loop writes through uiRoot',
)
// This negative went VACUOUS when PROJECT_DIR was removed — the literal it
// forbade could no longer appear whatever the code did, so it would have
// passed for ever while proving nothing. That is worse than a red: a red gets
// looked at. Re-pinned to forbid the hard-coded src/ in its CURRENT spelling.
assert.ok(
  !/const path = `\$\{[\w.]+\}\/src\/\$\{relPath\}`/.test(service),
  'the primitives loop no longer hard-codes src/',
)

// ── The overlay patch does not run where there is no overlay ─────────────────
// The handle's type name is not part of the invariant — only that the
// framework reaches this function, so it cannot patch an index.html that
// Next.js does not have. Pinning the type made this go red on the 2026-12-16
// driver seam while every property it protects still held.
assert.ok(
  /async function hideViteOverlay\(sandbox: \w+, framework: FullstackFramework\)/.test(service),
  'hideViteOverlay is told which framework it is patching',
)
const overlayStart = service.indexOf('async function hideViteOverlay(')
assert.ok(overlayStart >= 0, 'hideViteOverlay is present')
const overlayEnd = service.indexOf('const PREBAKED_UI_PRIMITIVES', overlayStart)
assert.ok(overlayEnd > overlayStart, 'the overlay helper body can be bounded')
const overlayBody = service.slice(overlayStart, overlayEnd)

// Both anchors must be FOUND, not merely ordered: two bare indexOf results
// compare as ordered when one is -1, which is how an ordering assertion
// elsewhere in this suite passed while the thing it guarded was broken.
const nextGuard = overlayBody.indexOf('if (framework === "nextjs") return;')
const overlayRead = overlayBody.indexOf('await sandbox.files.read(path)')
assert.ok(nextGuard >= 0, 'the nextjs early return is present')
assert.ok(overlayRead >= 0, 'the index.html read is present')
assert.ok(
  nextGuard < overlayRead,
  'nextjs returns BEFORE the index.html read — otherwise the ENOENT warning still fires on every write',
)
assert.ok(
  overlayBody.includes('could not hide the Vite error overlay'),
  'a genuine failure on a Vite sandbox is still reported',
)

// ── vite-env.d.ts means nothing to Next.js ───────────────────────────────────
const shimStart = service.indexOf('async function patchSandboxTypeShims(')
assert.ok(shimStart >= 0, 'patchSandboxTypeShims is present')
const shimBody = service.slice(shimStart, service.indexOf('const NPM_NAME_RE', shimStart))
assert.ok(
  shimBody.includes('await hideViteOverlay(sandbox, framework)'),
  'the shim patcher passes the framework through rather than guessing',
)
const dtsGuard = shimBody.indexOf('if (framework !== "nextjs") {')
const dtsWrite = shimBody.indexOf('src/vite-env.d.ts')
assert.ok(dtsGuard >= 0, 'the vite-env.d.ts write is guarded by framework')
assert.ok(dtsWrite >= 0, 'the vite-env.d.ts write is present')
assert.ok(
  dtsGuard < dtsWrite,
  'the guard precedes the write, so Next.js never reports a missing declaration file it does not use',
)

// ── Every call site supplies the framework ───────────────────────────────────
// A default parameter or one forgotten call site would restore the old
// behaviour silently, so the count is asserted rather than the mere presence
// of one correct call.
const callSites = [...service.matchAll(/patchSandboxTypeShims\(/g)].length - 1 // minus the declaration
assert.equal(callSites, 3, `expected 3 call sites, found ${callSites}`)
const withFramework = [...service.matchAll(/patchSandboxTypeShims\(\s*sandbox,\s*(?:log|onLog|logCb)[^)]*framework/gs)].length
assert.ok(
  withFramework === 0 || withFramework === callSites,
  'no call site is left on the two-argument form',
)
assert.ok(
  !/async function patchSandboxTypeShims\([^)]*framework: FullstackFramework\s*=/s.test(service),
  'framework has no default value — a default would let a call site opt out of the fix without saying so',
)

// ── tanstack is left alone, on purpose, and the reason is recorded ───────────
// Its template defines no @/ alias at all, so `@/components/ui/*` resolves
// nowhere there. Writing the primitives to a guessed path would hide that.
assert.ok(
  !tanstackTemplate.includes('"@/*"'),
  'the tanstack template still defines no @/ alias — if that changes, its ui root needs deciding too',
)
assert.ok(
  service.includes('tanstack is deliberately left on `src/`'),
  'the tanstack gap is written down where the next reader will see it, not left as a silent omission',
)

console.log('Sandbox shim and ui-primitive placement tests passed.')
