/**
 * `page.evaluate()` takes exactly ONE argument, and we passed four for a month.
 *
 * Found 2026-12-10 from a real build (`build_sessions` 88b79822). The page gate
 * reported route `/` as **unreachable** with the reason
 * `"Too many arguments. If you need to pass more than 1 argument to the
 * function wrap them in an object."` — which is Playwright's own error, raised
 * before the callback ever runs. `RENDER_SCRIPT`'s content inspection was
 * calling `page.evaluate(fn, a, b, c, d)`. The throw landed in the route
 * catch, so every build of every app since 2026-11-08 (the 3-argument form,
 * `4f7ae7f`) and 2026-11-12 (the 4-argument form, `f9df62a`) reported its
 * pages unverifiable while the app rendered perfectly. That is the cause
 * behind "twelve of the fourteen rows since 2026-11-10 end with
 * check_page: fail" and "zero verified successes across 27 builds".
 *
 * Measured end to end the same day, against the real Chromium in a container,
 * with a real local page: the shipped script returns `unreachable: []` and a
 * full text + layout reading, and the four-argument form reconstructed from it
 * returns `unreachable: ["/"]` with that exact sentence. Both runs' pre-flight
 * GET answered 200, so the server was never the problem.
 *
 * Why a STATIC guard and not that end-to-end run: `playwright` is not a
 * dependency of this repo — it is installed inside the E2B template — so a
 * behavioural case here would fail CI on a machine that has no browser, and
 * `npm test` must cost nothing and need nothing. The measurement is recorded in
 * HISTORY.md; what is guarded here is the SHAPE, for every caller, including
 * the ones not written yet.
 *
 * The argument counter is itself driven behaviourally first, including on the
 * exact old snippet, because a guard that cannot be shown to fire is not a
 * guard (bite 27).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

let failed = 0;
function ok(name: string, got: unknown, want: unknown = true): void {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  if (!pass) {
    failed += 1;
    console.log(`✘ ${name}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`);
  } else {
    console.log(`✔ ${name}`);
  }
}

/**
 * Drop comment-only lines, LINE BY LINE.
 *
 * Never the `/\*[\s\S]*?\*\/` form: these files carry script text and glob
 * patterns inside string literals, so one `/*` can pair with a `*\/` thousands
 * of lines away and eat everything between (bite 27). A case below asserts the
 * stripped source is still roughly the size of the original.
 */
function stripCommentLines(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

const OPENERS = "([{";
const CLOSERS = ")]}";

/**
 * How many top-level arguments the call whose `(` sits at `openIndex` receives.
 *
 * Returns null when the parentheses never balance, which is a reason to look
 * rather than a reason to pass. Quotes and backticks are tracked so a comma
 * inside a string is not an argument separator, and every nested bracket
 * raises the depth, so a comma inside the callback body or inside a
 * destructured parameter list is not one either.
 */
export function topLevelArgCount(src: string, openIndex: number): number | null {
  let depth = 0;
  let args = 1;
  let quote: string | null = null;
  let sawContent = false;
  for (let i = openIndex; i < src.length; i += 1) {
    const ch = src[i]!;
    if (quote) {
      if (ch === "\\") { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      // A quoted value is content: a call assembled by string concatenation
      // (`p.evaluate(' + EXTRACTOR + ')`) has one argument, not none.
      if (depth === 1) sawContent = true;
      quote = ch;
      continue;
    }
    if (OPENERS.includes(ch)) { depth += 1; continue; }
    if (CLOSERS.includes(ch)) {
      depth -= 1;
      if (depth === 0) return sawContent ? args : 0;
      continue;
    }
    if (depth === 1) {
      if (ch === ",") args += 1;
      else if (!/\s/.test(ch)) sawContent = true;
    }
  }
  return null;
}

const CALL = /\.evaluate(?:Handle)?\s*\(/g;

/** Every `.evaluate(...)` / `.evaluateHandle(...)` call in a source text. */
function evaluateCalls(src: string): { line: number; args: number | null }[] {
  const found: { line: number; args: number | null }[] = [];
  CALL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CALL.exec(src)) !== null) {
    const openIndex = src.indexOf("(", m.index);
    found.push({
      line: src.slice(0, m.index).split("\n").length,
      args: topLevelArgCount(src, openIndex),
    });
  }
  return found;
}

// ── the counter, driven directly ────────────────────────────────────────────
{
  const one = 'await page.evaluate(() => document.title)';
  ok("counts a no-argument callback as one argument", evaluateCalls(one)[0]?.args, 1);

  const two = 'await page.evaluate((a) => a.x, { x: 1 })';
  ok("counts a callback plus one object as two", evaluateCalls(two)[0]?.args, 2);

  // The exact shape that was shipped, commas in the parameter list and all.
  const old = 'await page.evaluate((cap, pattern, needContent, needSurface) => {\n'
    + '  return { cap, pattern, needContent, needSurface }\n'
    + '}, MAX_TEXT, RE.source, A, B)';
  ok("counts the four-argument form that broke the gate as five", evaluateCalls(old)[0]?.args, 5);

  const nested = 'await page.evaluate(({ a, b }) => [a, b].join(","), { a: 1, b: 2 })';
  ok("a comma inside a destructured parameter is not an argument", evaluateCalls(nested)[0]?.args, 2);

  const inString = 'await page.evaluate(() => "a, b, c")';
  ok("a comma inside a string literal is not an argument", evaluateCalls(inString)[0]?.args, 1);

  const concat = `'  out = await p.evaluate(' + EXTRACTOR + ');'`;
  ok("a call assembled by string concatenation reads as one argument", evaluateCalls(concat)[0]?.args, 1);

  ok("unbalanced parentheses are reported, not guessed", evaluateCalls("await p.evaluate((x) => x")[0]?.args, null);
}

// ── the stripper, driven directly ──────────────────────────────────────────
{
  ok(
    "a comment-only line goes",
    stripCommentLines("const a = 1\n// gone\nconst b = 2"),
    "const a = 1\nconst b = 2",
  );
  ok(
    "a block comment's body goes line by line",
    stripCommentLines("keep\n/* one\n * two\n */\nkeep2").split("\n").filter((l) => l !== ""),
    ["keep", "keep2"],
  );
  // The line that destroyed build.ts under the usual /\*[\s\S]*?\*\// form:
  // a glob inside a string literal. It is code and it must survive.
  ok(
    "a glob pattern inside a string literal survives",
    stripCommentLines('const p = "app/**/route.ts"').includes('app/**/route.ts'),
  );
  ok(
    "and so does code that merely mentions a comment marker",
    stripCommentLines('const s = "// not a comment"'),
    'const s = "// not a comment"',
  );
}

// ── the rule, over every source file ───────────────────────────────────────
function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) tsFiles(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

{
  const files = [...tsFiles("src"), ...tsFiles("e2b-template")];
  ok("there are source files to scan", files.length > 100);

  const offenders: string[] = [];
  const unbalanced: string[] = [];
  let calls = 0;
  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    const code = stripCommentLines(raw);
    // Bite 27's second half, in the only form that is true of THIS codebase:
    // a byte ratio says nothing here, because these files are deliberately
    // more comment than code and several legitimately strip to a quarter of
    // their size. What must hold is that the stripper never removes the thing
    // being scanned — so a file whose raw text has an evaluate call must still
    // have one afterwards, and no file may strip to nothing at all.
    if (raw.trim() !== "" && code.trim() === "") {
      failed += 1;
      console.log(`✘ comment stripping emptied ${file}`);
    }
    if (/\.evaluate(?:Handle)?\s*\(/.test(raw) && !/\.evaluate(?:Handle)?\s*\(/.test(code)) {
      failed += 1;
      console.log(`✘ comment stripping removed the evaluate call in ${file}`);
    }
    for (const call of evaluateCalls(code)) {
      calls += 1;
      if (call.args === null) unbalanced.push(`${file}:${call.line}`);
      else if (call.args > 2) offenders.push(`${file}:${call.line} takes ${call.args} arguments`);
    }
  }

  ok("the scan actually found evaluate calls", calls >= 8);
  ok("no evaluate call passes more than one argument after its callback", offenders, []);
  ok("every evaluate call's parentheses balance", unbalanced, []);
}

// ── the fixed call specifically ─────────────────────────────────────────────
{
  const code = stripCommentLines(readFileSync("src/verify/render.ts", "utf8"));
  ok(
    "the content inspection takes a single destructured object",
    /page\.evaluate\(\(\{\s*cap,\s*emptyStatePattern,\s*requireInitialContent,\s*requireCollectionSurface\s*\}\)\s*=>/.test(code),
  );
  ok(
    "and is handed one object literal, not four positional values",
    /\}, \{\s*\n\s*cap: MAX_TEXT,/.test(code),
  );
  ok(
    "the positional form is gone",
    /\}, MAX_TEXT, INITIAL_EMPTY_STATE_RE\.source/.test(code),
    false,
  );
  // The reason the gate could name the cause at all: bite 32's work. If the
  // route catch stops recording the message, this bug class goes silent again.
  ok(
    "a failed inspection still records the browser's own message",
    /unreachableReasons\[route\] = \{/.test(code) && /message: String\(err/.test(code),
  );
}

console.log(failed === 0 ? "\nAll page-evaluate-args cases passed." : `\n${failed} case(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
