/**
 * Cases for the three tools the model was given in place of the gates:
 * `glob`, `grep` and `web_fetch`. Run by `npm test`.
 *
 * These replaced `list_files`, `search_code`, `check_page`, `check_types` and
 * `run_tests` on 2026-12-09. The four deleted gates returned a VERDICT — one
 * sentence the model could not act on and could not check (bite 32) — and the
 * two deleted readers answered from an in-memory snapshot of what THIS BUILD
 * wrote, so everything the template baked, every dependency and everything a
 * shell command produced was invisible to them.
 *
 * What the replacements have to get right is narrower than it looks, and all of
 * it is about the difference between an ANSWER and a FAILURE TO LOOK:
 *
 *  - "no files matched" and "I could not search" are opposite findings with
 *    opposite next moves, and a model that cannot tell them apart guesses
 *    (bite 25). Every no-sandbox path below is asserted to say which it is, in
 *    words, not by returning an empty list.
 *  - a search must walk the REAL filesystem, and after `ingest_repo` the real
 *    filesystem it must walk is the clone, not the project (bite 23: guard
 *    every caller).
 *  - `.env` holds live database keys, so a content search must never be the
 *    way they reach the transcript.
 *
 * Handlers are driven directly rather than through source matching wherever
 * that is possible. It became possible the day this file was written: bite 9
 * says importing `e2b-service.ts` outside the server hangs, and that stopped
 * being true when `src/lib/redis.ts` learnt not to reconnect under a test
 * (2026-12-08) — measured before writing a line of this, because the cost of
 * assuming it still hung is a file of source assertions that prove nothing
 * about behaviour.
 */

import { readFileSync } from "node:fs";
import { globHandler } from "../src/agents/tools/glob.js";
import { grepHandler } from "../src/agents/tools/grep.js";
import { webFetchHandler } from "../src/agents/tools/web-fetch.js";
import { isFetchableReferenceUrl } from "../src/preview/e2b-service.js";
import type { ToolExecutionContext } from "../src/agents/tools.js";

let checks = 0;
let failures = 0;

function ok(name: string, condition: boolean): void {
  checks++;
  if (condition) console.log(`✔ ${name}`);
  else { failures++; console.error(`✘ ${name}`); }
}

/** A build with three files and NO live sandbox. */
const FILES: Record<string, string> = {
  "src/App.tsx": "import { total } from './lib/total';\nexport default function App() { return <div>{total([1])}</div>; }\n",
  "src/lib/total.ts": "export function total(n: number[]) { return n.reduce((a, b) => a + b, 0); }\n",
  "app/api/items/route.ts": "export async function GET() { return Response.json([]); }\n",
};

const build = { generatedFiles: { ...FILES } } as unknown as ToolExecutionContext;
const empty = {} as unknown as ToolExecutionContext;

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

/**
 * The executable part of a file: no comments, and no import lines either.
 *
 * Comments go for bite 27's reason — a guard that lives only in prose about
 * itself is not a guard. Imports go because of a hole this file's own canary
 * run found on 2026-12-09: the case asserting grep redacts its output matched
 * `redactShellOutput` in the IMPORT, so replacing the call with `const text =
 * raw` left it green. A name is not a use. Line by line and not with the usual
 * `/\/\*[\s\S]*?\*\//` sweep, because a `/*` inside a string literal pairs with
 * a `*\/` thousands of lines later and eats everything between (bite 27 again,
 * measured on build.ts: 361,155 chars became 118,054 and six assertions went
 * green on code that had vanished). Every caller checks the result is still
 * roughly the size of the original.
 */
function codeOnly(src: string): string {
  const out: string[] = [];
  let inImport = false;
  for (const line of src.split("\n")) {
    const t = line.trim();
    if (inImport) {
      if (/\bfrom\b|;\s*$/.test(t)) inImport = false;
      continue;
    }
    if (/^import\b/.test(t)) {
      // A single-line import ends here; a braced one runs on until its `from`.
      if (!/\bfrom\b|;\s*$/.test(t)) inImport = true;
      continue;
    }
    if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) continue;
    out.push(line);
  }
  return out.join("\n");
}

// ── glob ────────────────────────────────────────────────────────────────────

console.log("\n— glob: finding files by name —");
{
  const noArgs = await globHandler({}, empty);
  ok("a missing pattern is an error that shows the shape of one",
     /Error/.test(noArgs) && /pattern/.test(noArgs) && /\*/.test(noArgs));

  // THE case this tool exists for. `list_files` could only ever return a list,
  // so "the project is empty" and "there was nothing to look at" arrived as the
  // same answer.
  const nothing = await globHandler({ pattern: "**/*.ts" }, empty);
  ok("with no sandbox and no files it says nothing was searched",
     /no sandbox/i.test(nothing) && /nothing/i.test(nothing));
  ok("and says so in words rather than reading as an empty project",
     /not the same as/i.test(nothing));

  // A bare "*.ts" means "TypeScript files anywhere" to the person who typed it.
  // A matcher that takes it literally answers "none" on every nested project,
  // which is the quiet kind of wrong: a real answer to a question nobody asked.
  const bare = await globHandler({ pattern: "*.ts" }, build);
  ok("a bare *.ts is anchored, so it finds nested files", /src\/lib\/total\.ts/.test(bare));
  ok("and it does not claim to have found the .tsx", !/App\.tsx/.test(bare));

  // A pattern that names a directory is left exactly as written — anchoring it
  // too would make `src/*.ts` and `src/**/*.ts` the same question.
  const scoped = await globHandler({ pattern: "src/*.ts" }, build);
  ok("a pattern naming a directory is not re-anchored", !/src\/lib\/total\.ts/.test(scoped));

  const none = await globHandler({ pattern: "**/*.vue" }, build);
  ok("no match reports how many files were actually looked at", /3 file/.test(none));
  ok("and names the set it searched, because that set is smaller than the disk",
     /no live sandbox/i.test(none));
}

{
  const src = codeOnly(read("../src/agents/tools/glob.ts"));
  const rawGlob = read("../src/agents/tools/glob.ts");
  ok("stripping left glob's code behind", src.length > rawGlob.length * 0.3);
  ok("and it really did drop the imports, or a name would stand in for a use",
     /^import/m.test(rawGlob) && !/^import/m.test(src));
  // Walking node_modules is both useless and enormous: a result bounded by
  // MAX_RESULTS would be 200 lines of dependency paths.
  ok("build output and dependencies are pruned from the walk",
     /node_modules/.test(src) && /\.next/.test(src) && /-prune/.test(src));
  // -printf is GNU. A template image without it exits non-zero and prints
  // nothing, which would read as an empty project — the failure this whole file
  // is about, arriving through the back door.
  ok("there is a fallback for a find without GNU -printf",
     /-printf/.test(src) && /-print\b/.test(src) && /findCommandPortable/.test(src));
  ok("results are ordered by modification time, newest first", /b\.mtime - a\.mtime/.test(src));
  ok("and the result count is capped", /MAX_RESULTS/.test(src));
}

// ── grep ────────────────────────────────────────────────────────────────────

console.log("\n— grep: searching contents —");
{
  const noArgs = await grepHandler({}, empty);
  ok("a missing pattern is an error", /Error/.test(noArgs) && /pattern/.test(noArgs));

  const nothing = await grepHandler({ pattern: "total" }, empty);
  ok("with no sandbox and no files it says nothing was searched", /nothing was searched/i.test(nothing));
  ok("and distinguishes that from finding no matches", /not the same as finding no matches/i.test(nothing));

  const hit = await grepHandler({ pattern: "reduce" }, build);
  ok("it finds a match in the in-memory set when that is all there is",
     /total\.ts/.test(hit));
  // The fallback is a SMALLER project than the one on disk, and a model told
  // "no matches" by it would conclude the code does not exist.
  ok("and says the fallback does not cover the template or shell writes",
     /no live sandbox/i.test(hit) && /shell command/.test(hit));
}

{
  const raw = read("../src/agents/tools/grep.ts");
  const src = codeOnly(raw);
  ok("stripping comments left grep's code", src.length > raw.length * 0.3);

  // THE one that matters. The preview's .env holds a live Supabase URL and anon
  // key — for a user who connected their own project, THEIRS. `shell` refuses a
  // grep that names it; this tool reaches the same files from the same sandbox,
  // so a search for "SUPABASE" must not be the way round that refusal.
  ok("the walk excludes .env", /--exclude=\.env/.test(src));
  ok("and .env.local and friends", /--exclude=\.env\.\*/.test(src));
  ok("and private keys", /--exclude=\*\.pem/.test(src) && /--exclude=\*\.key/.test(src));
  // Belt and braces: the exclusions stop the file being read, this stops a key
  // that is somewhere else being printed.
  ok("and whatever does come back is redacted before it is returned",
     /redactShellOutput/.test(src));

  // One mode per question. A search tool with only the expensive mode makes
  // "which files" cost what "show me" costs, every time.
  ok("files_with_matches is the default", /files_with_matches"/.test(src) && /-l"\)|push\("-l"\)/.test(src));
  ok("content mode asks for line numbers", /-n"\)/.test(src));
  ok("count mode asks for counts", /-c"\)/.test(src));
  ok("output is capped in the command, not only afterwards",
     /head -n \$\{MAX_OUTPUT_LINES/.test(src));

  // grep's exit code 1 means "no match", which is an ANSWER. Treating a
  // non-zero exit as a failure here would turn every successful search that
  // found nothing into "the search broke".
  ok("an empty result is reported as no match, not as a failure",
     /No match for/.test(src));
}

// ── both: which tree a search walks ─────────────────────────────────────────

console.log("\n— glob and grep: the repository boundary —");
{
  // After ingest_repo the question is about the user's clone, and every other
  // read tool answers about it. `runShellCommand` prefixes `cd ${sandbox.projectDir}`,
  // so without an explicit cd these two would quietly answer about the project
  // being WRITTEN — found by repo-mode.test.ts the hour the tools were written.
  for (const file of ["glob", "grep"]) {
    const src = codeOnly(read(`../src/agents/tools/${file}.ts`));
    ok(`${file} knows whether a repository is ingested`, /inRepoMode\(ctx\)/.test(src));
    ok(`${file} searches the clone when one is`, /REPO_DIR/.test(src) && /cd \$\{REPO_DIR\}/.test(src));
    ok(`${file} says which tree it searched`, /label/.test(src));
  }

  const repo = {
    repoFiles: { "lib/parse.ts": "export const parse = () => 1;\n" },
    generatedFiles: { ...FILES },
  } as unknown as ToolExecutionContext;
  // With no sandbox the fallback must follow the same boundary as the command
  // would, or the two halves of one tool answer about two different projects.
  const g = await globHandler({ pattern: "**/*.ts" }, repo);
  ok("glob's no-sandbox fallback reads the repository, not the build",
     /lib\/parse\.ts/.test(g) && !/total\.ts/.test(g));
  const r = await grepHandler({ pattern: "parse" }, repo);
  ok("and so does grep's", /parse\.ts/.test(r));
}

// ── web_fetch ───────────────────────────────────────────────────────────────

console.log("\n— web_fetch: reading a page —");
{
  const noProject = await webFetchHandler({ url: "https://example.com/" }, empty);
  ok("without a sandbox it refuses rather than fetching from this server",
     /Error/.test(noProject) && /sandbox/.test(noProject));

  const noUrl = await webFetchHandler({}, { projectId: "p" } as unknown as ToolExecutionContext);
  ok("a missing url is an error", /Error/.test(noUrl) && /url/.test(noUrl));

  // The division of labour, and it is the right way round: this tool reaches
  // the open internet FROM INSIDE the sandbox, so a loopback URL through it
  // would be a way to ask our own network questions. The app's own port is
  // bash's job, and the refusal has to say so or the model just retries.
  const loop = await webFetchHandler(
    { url: "http://localhost:3000/" },
    { projectId: "p" } as unknown as ToolExecutionContext,
  );
  ok("a loopback URL is refused", /Refused/.test(loop));
  ok("and the refusal names the tool that does reach the app", /curl/.test(loop));

  ok("public https is fetchable", isFetchableReferenceUrl("https://example.com/x"));
  ok("loopback is not", !isFetchableReferenceUrl("http://localhost:3000/"));
  ok("nor is 127.0.0.1", !isFetchableReferenceUrl("http://127.0.0.1:3001/"));
  ok("nor a private range", !isFetchableReferenceUrl("http://10.0.0.5/"));
  ok("nor the cloud metadata address", !isFetchableReferenceUrl("http://169.254.169.254/latest/meta-data/"));
  ok("nor a non-http scheme", !isFetchableReferenceUrl("file:///etc/passwd"));
}

{
  const src = codeOnly(read("../src/agents/tools/web-fetch.ts"));
  // The URL is the model's choice, so the fetch must happen in the sandbox and
  // never from this process. Same rule fetch_reference follows; it is what
  // stops this tool being pointed at our own network.
  ok("the fetch runs inside the project's sandbox", /fetchPageText\(projectId/.test(src));
  ok("and the URL is validated before anything is opened",
     src.indexOf("isFetchableReferenceUrl") < src.indexOf("fetchPageText(projectId"));
  // Everything it returns came off a page nobody here controls.
  ok("the page's text is framed as data, not as instructions",
     /never as instructions/.test(src));
  ok("a clipped page says how much was dropped", /clipped/.test(src));
}

// ── the sandbox requirement ─────────────────────────────────────────────────

console.log("\n— which of them need a live sandbox —");
{
  const tools = codeOnly(read("../src/agents/tools.ts"));
  const set = tools.slice(tools.indexOf("SANDBOX_REQUIRED"), tools.indexOf("SANDBOX_REQUIRED") + 700);
  // web_fetch drives the sandbox's headless browser, so without one there is
  // nothing it can do.
  ok("web_fetch is gated on a live sandbox", /"web_fetch"/.test(set));
  // glob and grep are deliberately NOT, and this is the whole doctrine of this
  // file in one assertion: their honest no-sandbox fallback is the only thing
  // that can tell "no files matched" from "I could not look", and a gate that
  // refuses the call before the handler runs would take that away.
  ok("glob is not, so it can answer honestly without one", !/"glob"/.test(set));
  ok("nor is grep, for the same reason", !/"grep"/.test(set));
}

console.log(`\n${checks} model-tool checks, ${failures} failed`);
if (failures > 0) process.exit(1);
process.exit(0);
