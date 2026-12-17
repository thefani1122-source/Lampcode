/**
 * THE SANDBOX AND ITS FRAMEWORK ARE ONE FACT, WRITTEN IN TWO MAPS.
 *
 * `sandboxes` says which sandbox this process holds for a project;
 * `sandboxFrameworks` says what runtime is inside it. `devPort("react")` is
 * 5173 and `devPort("nextjs")` is 3000, and `nextjs` is the DEFAULT framework
 * — so a project whose framework is forgotten gets a browser gate knocking on
 * an empty port while the dev server logs `GET / 200` the whole time, because
 * nothing is wrong with the server. That is bite 32, and it cost weeks of
 * unexplained page failures.
 *
 * The two Maps were always written together — three `set` pairs and five
 * `delete` pairs, each on adjacent lines — and nothing MADE them be. Eight
 * sites then read the second Map as `?? "react"`. Every one of those reads sat
 * behind a live `sandboxes.get`, so the fallback was dead and the port was
 * right; it was dead code waiting for a fourth unpaired writer to bring it
 * back. This suite is what stops that writer.
 *
 * WHY THIS IS A SOURCE SUITE AND NOT A BEHAVIOURAL ONE: importing
 * `e2b-service.ts` outside the server process hangs — it pulls config and Redis
 * (bite 9) — so the file is read as TEXT, the same way `review-units.ts`'s
 * baked-file list is checked. Comments are stripped LINE BY LINE, because the
 * usual block-comment regex eats everything between a `/*` inside a string
 * literal and the next `*\/` thousands of lines away (bite 27), and the
 * stripped size is asserted so the guard cannot go quiet the day stripping
 * breaks.
 */
import { readFile } from "node:fs/promises";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`✔ ${name}`);
    return;
  }
  failures += 1;
  console.log(`✘ ${name}`);
  if (detail) console.log(`    ${detail}`);
}

/** Drop comment LINES only. Never a block regex — see the header. */
function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

/** The body of a top-level `function name(...)`, by brace depth. */
function bodyOf(src: string, name: string): string | null {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) return null;
  const open = src.indexOf("{", at);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  return null;
}

function count(hay: string, needle: string): number {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0) {
    n += 1;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

async function main(): Promise<void> {
  const path = "src/preview/e2b-service.ts";
  const raw = await readFile(path, "utf8");
  const src = stripComments(raw);

  // ── The stripper's own guard ──────────────────────────────────────────────
  //
  // A stripper that ate the file makes every assertion below vacuous, and they
  // would all pass. Three guards, because a size ratio alone is weak: this file
  // really is 34% comment lines (1,270 of 3,714, measured 2026-12-17), so the
  // honest floor is a half, not most of it.
  ok(
    "stripping comments leaves at least half the file behind",
    src.length > raw.length * 0.5,
    `${raw.length} chars became ${src.length} — 0.58 when this was written`,
  );
  ok("and it did strip something", src.length < raw.length, "no comment lines were removed at all");
  for (const decl of ["const sandboxes = new Map", "const sandboxFrameworks = new Map"]) {
    ok(`the stripper keeps \`${decl}\``, src.includes(decl), "a declaration was eaten as a comment");
  }
  // The direct canary for bite 27's block-comment regex: this file carries a
  // ~17 kB single-line string of prebaked UI source. The regex form pairs a
  // `/*` inside a string literal with a `*\/` thousands of lines later and eats
  // everything between, which is how six source assertions once went green on
  // code that had vanished. If the longest line survives, that did not happen.
  const longest = (text: string): number =>
    text.split("\n").reduce((max, line) => (line.length > max ? line.length : max), 0);
  ok(
    "the longest line survives, so no block regex swallowed the file",
    longest(src) === longest(raw),
    `longest line: ${longest(raw)} chars before, ${longest(src)} after`,
  );

  // ── One writer, one deleter ───────────────────────────────────────────────

  ok(
    "`sandboxes` is written in exactly ONE place",
    count(src, "sandboxes.set(") === 1,
    `found ${count(src, "sandboxes.set(")} — every write belongs in rememberSandbox`,
  );
  ok(
    "`sandboxes` is deleted in exactly ONE place",
    count(src, "sandboxes.delete(") === 1,
    `found ${count(src, "sandboxes.delete(")} — every delete belongs in forgetSandbox`,
  );
  ok(
    "`sandboxFrameworks` is deleted in exactly ONE place",
    count(src, "sandboxFrameworks.delete(") === 1,
    `found ${count(src, "sandboxFrameworks.delete(")}`,
  );

  // TWO writes of the framework Map are correct, and the second one is named
  // rather than tolerated: `resolveFramework` repopulates the cache from Redis
  // for a project this process holds NO sandbox for, so there is no handle to
  // pair it with. Anything beyond these two is a new unpaired writer.
  ok(
    "`sandboxFrameworks` is written in exactly TWO places — rememberSandbox and the Redis cache",
    count(src, "sandboxFrameworks.set(") === 2,
    `found ${count(src, "sandboxFrameworks.set(")}`,
  );
  const resolve = bodyOf(src, "resolveFramework");
  ok(
    "and the second one is resolveFramework's cache repopulate",
    resolve !== null && resolve.includes("sandboxFrameworks.set("),
    "if that write moved, the count above is now guarding the wrong two sites",
  );
  ok(
    "which deliberately does NOT touch the sandbox Map, because it holds no handle",
    resolve !== null && !resolve.includes("sandboxes.set("),
    "a framework cached for a project with nothing live must not claim a sandbox",
  );

  // ── The pairing itself ────────────────────────────────────────────────────

  const remember = bodyOf(src, "rememberSandbox");
  ok("rememberSandbox exists", remember !== null, "the single writer is gone");
  ok(
    "rememberSandbox writes BOTH halves",
    remember !== null && remember.includes("sandboxes.set(") && remember.includes("sandboxFrameworks.set("),
    remember ?? "(no body)",
  );

  const forget = bodyOf(src, "forgetSandbox");
  ok("forgetSandbox exists", forget !== null, "the single deleter is gone");
  ok(
    "forgetSandbox drops BOTH halves",
    forget !== null && forget.includes("sandboxes.delete(") && forget.includes("sandboxFrameworks.delete("),
    forget ?? "(no body)",
  );

  // ── No site defaults the framework silently ───────────────────────────────

  ok(
    "no site reads the framework Map with a silent `?? \"react\"`",
    !src.includes('sandboxFrameworks.get(projectId) ?? "react"'),
    "that is the read that becomes port 5173 on a Next.js project (bite 32)",
  );

  const live = bodyOf(src, "frameworkOfLive");
  ok("frameworkOfLive exists", live !== null, "the single reader is gone");
  ok(
    "and a bypassed pairing is LOGGED, not defaulted in silence",
    live !== null && live.includes("logger.error("),
    "an absence has to say why it is there (bite 25); this one names the project and the wrong port",
  );
  ok(
    "its message names the consequence, not just the fault",
    live !== null && /port/i.test(live),
    "“no recorded framework” does not tell a reader that the preview check will knock on 5173",
  );

  // The routing is only worth anything if the callers actually use it. Three
  // is the floor: refreshProjectEnv, the live branch of openPreview, and the
  // after-warm read. A canary that reverts ONE call site still leaves the
  // others, so this is a floor, not an equality — what makes a revert red is
  // the `?? "react"` case above.
  ok(
    "the live reader has real callers",
    count(src, "frameworkOfLive(projectId,") >= 3,
    `found ${count(src, "frameworkOfLive(projectId,")} call sites`,
  );

  // ── And the whole point: the port function is never handed a raw read ─────
  ok(
    "devPort is never called on a raw Map read",
    !/devPort\(\s*sandboxFrameworks/.test(src),
    "the port must come from a paired read or from Redis, never from the bare Map",
  );
}

main().then(() => {
  console.log(failures === 0 ? "\nAll sandbox/framework pairing cases passed." : `\n${failures} pairing case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("sandbox/framework pairing test crashed:", err);
  process.exit(1);
});
