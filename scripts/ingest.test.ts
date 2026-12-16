/**
 * Repository ingestion: what this server will fetch, and what of it it holds.
 * Run by `npm test`.
 *
 * Two things are being protected. The first is a security boundary: the server
 * fetches a reference a user supplies, so anything but a host-locked parser
 * turns this into a server-side request forgery surface. The second is a memory
 * boundary measured against a 1 GB container, where RSS grows ~37 MB per MB of
 * source — so what is held has to be chosen and the choice has to be stated.
 */
import { readFileSync } from "node:fs";
import {
  parseRepoReference,
  tarballUrl,
  cloneUrl,
} from "../src/ingest/source.js";
import {
  DEFAULT_CAPS,
  isAnalyzablePath,
  planIngest,
} from "../src/ingest/filter.js";
import {
  MAX_ARCHIVE_BYTES,
  REPO_DIR,
  assertShellSafe,
  cloneCommand,
  extractCommand,
  headCommitCommand,
  ingestRepository,
  isCommitSha,
  listCommand,
  parseListing,
  type IngestDeps,
} from "../src/ingest/clone.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}
const accepted = (raw: string) => {
  const r = parseRepoReference(raw);
  return r.ok ? r.repo : null;
};
const rejection = (raw: string) => {
  const r = parseRepoReference(raw);
  return r.ok ? null : r.reason;
};

// ── what is accepted ──────────────────────────────────────────────────────
ok("owner/repo shorthand", JSON.stringify(accepted("facebook/react")) === '{"owner":"facebook","repo":"react"}');
ok("owner/repo@branch names a ref",
   JSON.stringify(accepted("facebook/react@main")) === '{"owner":"facebook","repo":"react","ref":"main"}');
ok("a full https URL", accepted("https://github.com/facebook/react")?.repo === "react");
ok("a /tree/<branch> URL carries the branch",
   accepted("https://github.com/facebook/react/tree/19-stable")?.ref === "19-stable");
ok("a trailing .git is stripped, because that is how remotes are pasted",
   accepted("https://github.com/facebook/react.git")?.repo === "react");
ok("shorthand with .git too", accepted("facebook/react.git")?.repo === "react");
ok("dots and hyphens are legal in a repo name", accepted("vercel/next.js")?.repo === "next.js");

// ── the security boundary ─────────────────────────────────────────────────
// Hostname EQUALITY, never a suffix test. github.com.evil.com is not GitHub,
// and a suffix check is the classic way to believe that it is.
ok("a lookalike host is rejected and named",
   (rejection("https://github.com.evil.com/a/b") ?? "").includes("github.com.evil.com"),
   `got: ${rejection("https://github.com.evil.com/a/b")}`);
for (const [label, url] of [
  ["loopback", "https://localhost/a/b"],
  ["the cloud metadata address", "https://169.254.169.254/a/b"],
  ["a private address", "https://10.0.0.5/a/b"],
  ["an internal hostname", "https://redis.internal/a/b"],
] as const) {
  ok(`${label} is rejected`, rejection(url) !== null, `accepted: ${url}`);
}
ok("plain http is refused by protocol, before any host question",
   (rejection("http://github.com/a/b") ?? "").includes("https"));
ok("an SSH remote is refused with the thing to paste instead",
   (rejection("git@github.com:a/b.git") ?? "").includes("https://github.com"));
ok("git:// is refused too", rejection("git://github.com/a/b") !== null);
ok("userinfo in the URL is refused", rejection("https://user:pw@github.com/a/b") !== null);
ok("a port is refused", rejection("https://github.com:8080/a/b") !== null);
ok("path traversal is refused", rejection("https://github.com/a/../../etc/passwd") !== null);
ok("percent-encoded traversal is refused", rejection("https://github.com/a/%2e%2e/b") !== null);

// ── rejections a person has to be able to act on ─────────────────────────
ok("nothing at all says so", (rejection("") ?? "").includes("no repository"));
ok("a bare word is told the two accepted shapes",
   (rejection("react") ?? "").includes("owner/repo"));
ok("three segments of shorthand is not a repository", rejection("a/b/c") !== null);
ok("an over-long reference is refused", rejection("a/" + "b".repeat(3000)) !== null);
ok("an invalid owner is named", (rejection("-bad-/repo") ?? "").includes("-bad-"));
ok("a non-string is refused", rejection(undefined as unknown as string) !== null);

// ── the URLs built from an accepted reference ────────────────────────────
ok("the tarball URL is the one-request endpoint",
   tarballUrl({ owner: "a", repo: "b" }) === "https://api.github.com/repos/a/b/tarball");
ok("and it carries the ref when there is one",
   tarballUrl({ owner: "a", repo: "b", ref: "v1" }) === "https://api.github.com/repos/a/b/tarball/v1");
ok("the clone URL is the public one", cloneUrl({ owner: "a", repo: "b" }) === "https://github.com/a/b.git");

// ── what is worth holding ────────────────────────────────────────────────
for (const path of [
  "src/index.ts", "app/page.tsx", "lib/util.js", "README.md",
  "package.json", "tsconfig.json", ".github/workflows/ci.yml", ".env.example",
  "Dockerfile", "src/styles.css", "api/main.py",
]) {
  ok(`kept: ${path}`, isAnalyzablePath(path) === true);
}
for (const path of [
  "node_modules/react/index.js", "src/node_modules/x/y.js",
  ".git/config", "dist/bundle.js", "build/out.js", ".next/server/page.js",
  "coverage/lcov.info", "target/debug/app", "__pycache__/x.pyc", ".venv/bin/python",
  "package-lock.json", "yarn.lock", "Cargo.lock", "go.sum",
  ".env", ".env.local", ".env.production",
  "public/logo.png", "fonts/Inter.woff2", "docs/guide.pdf", "model.safetensors",
  "static/app.min.js", "dist/vendor.bundle.js", "src/index.js.map",
  "../outside/x.ts", "src/../../etc/passwd",
  ".vscode/settings.json", ".idea/workspace.xml",
]) {
  ok(`skipped: ${path}`, isAnalyzablePath(path) === false);
}
// An env file may hold live credentials. Its example documents the NAMES, which
// is the part a reader actually needs, so that one is deliberately kept.
ok(".env is refused but .env.example is kept",
   !isAnalyzablePath("config/.env") && isAnalyzablePath("config/.env.example"));

// ── the budget, and saying what it cost ──────────────────────────────────
{
  const entries = [
    { path: "src/a.ts", bytes: 1000 },
    { path: "node_modules/x/y.js", bytes: 1000 },
    { path: "src/huge.ts", bytes: DEFAULT_CAPS.maxFileBytes + 1 },
    { path: "deep/er/still/z.ts", bytes: 1000 },
    { path: "b.ts", bytes: 1000 },
  ];
  const plan = planIngest(entries);
  ok("non-source is excluded", !plan.include.includes("node_modules/x/y.js"));
  ok("a file over the per-file cap is excluded", !plan.include.includes("src/huge.ts"));
  ok("and the reason names the size",
     plan.excluded.some((e) => e.path === "src/huge.ts" && /KB, over the/.test(e.reason)),
     JSON.stringify(plan.excluded));
  ok("shallower paths come first, deterministically",
     JSON.stringify(plan.include) === '["b.ts","src/a.ts","deep/er/still/z.ts"]',
     JSON.stringify(plan.include));
  ok("bytes are the bytes of what was kept", plan.bytes === 3000);
  ok("nothing was truncated by the repository budget", plan.truncated === false);
  ok("the summary explains the skips without crying truncation",
     (plan.summary ?? "").includes("skipped as non-source"), plan.summary);
}
{
  // Over the file-count cap: the caller must be told, and told what it means.
  const many = Array.from({ length: DEFAULT_CAPS.maxFiles + 50 }, (_, i) => ({
    path: `src/f${String(i).padStart(5, "0")}.ts`,
    bytes: 10,
  }));
  const plan = planIngest(many);
  ok("the file-count cap is honoured", plan.include.length === DEFAULT_CAPS.maxFiles);
  ok("and truncation is reported", plan.truncated === true);
  ok("the count of what was left out is complete, not just what was listed",
     plan.excludedCount === 50 && plan.excluded.length <= 20,
     `count=${plan.excludedCount} listed=${plan.excluded.length}`);
  ok("the summary warns that a missing file is not an absent reference",
     (plan.summary ?? "").includes("cannot be resolved"), plan.summary);
}
{
  // Over the byte cap, under the file cap. Every file must also be under the
  // PER-FILE cap, or that one bites first — which is correct, and is what a
  // first draft of this case got wrong by giving one file the whole budget.
  const each = DEFAULT_CAPS.maxFileBytes - 1;
  const count = Math.ceil(DEFAULT_CAPS.maxBytes / each) + 2;
  const plan = planIngest(
    Array.from({ length: count }, (_, i) => ({ path: `f${String(i).padStart(3, "0")}.ts`, bytes: each })),
  );
  ok("the byte budget is honoured",
     plan.bytes <= DEFAULT_CAPS.maxBytes && plan.include.length < count,
     `kept ${plan.include.length}/${count} files, ${plan.bytes} bytes`);
  ok("and a budget running dry counts as truncation", plan.truncated === true);
  ok("while the per-file cap alone does NOT",
     planIngest([
       { path: "small.ts", bytes: 10 },
       { path: "huge.ts", bytes: DEFAULT_CAPS.maxFileBytes + 1 },
     ]).truncated === false,
     "one skipped bundle is a listed exclusion, not an exhausted budget");
}
ok("an empty repository plans to nothing, without a summary",
   planIngest([]).include.length === 0 && planIngest([]).summary === undefined);


// ── the commands that reach a shell ───────────────────────────────────────
// Every producer of a RepoRef charset-validates it, so this is the assertion
// at the boundary rather than the only guard. A future caller that builds a
// RepoRef some other way must not be able to turn it into shell injection.
for (const nasty of [
  "a;rm -rf /", "a$(whoami)", "a`id`", "a b", "a'b", 'a"b', "a|b", "a&b", "a>b", "a\nb", "",
]) {
  let threw = false;
  try { assertShellSafe(nasty, "test value"); } catch { threw = true; }
  ok(`a shell metacharacter is refused: ${JSON.stringify(nasty)}`, threw);
}
ok("an ordinary ref is allowed through", (() => {
  try { assertShellSafe("release/v1.2.3-rc.1", "ref"); return true; } catch { return false; }
})());

{
  const cmd = cloneCommand({ owner: "facebook", repo: "react" });
  ok("the clone is shallow", cmd.includes("--depth 1"));
  ok("and single-branch, so a ref does not drag every branch in", cmd.includes("--single-branch"));
  ok("it clones the public URL", cmd.includes("https://github.com/facebook/react.git"));
  ok("it clears the target first, so re-ingesting is idempotent", /rm -rf '[^']+' && mkdir -p/.test(cmd));
  ok("it targets the repo directory, never the app Vite serves", cmd.includes(REPO_DIR));
  ok("no branch flag when no ref was asked for", !cmd.includes("--branch"));
  ok("and a branch flag when one was",
     cloneCommand({ owner: "a", repo: "b", ref: "main" }).includes("--branch 'main'"));
  let threw = false;
  try { cloneCommand({ owner: "a", repo: "b", ref: "x;id" }); } catch { threw = true; }
  ok("an unsafe ref cannot build a clone command", threw);
}

// A commit is a reachable ref — `owner/repo@<sha>` parses — and
// `git clone --branch <sha>` fails outright, so it takes the fetch-by-SHA form.
{
  ok("a 40-character hex ref reads as a commit", isCommitSha("0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c"));
  ok("git's 7-character shorthand too", isCommitSha("0f1e2d3"));
  ok("a branch name does not", !isCommitSha("main"));
  ok("nor a release tag", !isCommitSha("v1.2.3"));
  // "deadbeef" IS valid hex and IS a plausible short SHA; treating it as one is
  // correct even though it reads like a word.
  ok("an all-hex word is treated as a commit, which is correct", isCommitSha("deadbeef"));

  const sha = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";
  const cmd = cloneCommand({ owner: "a", repo: "b", ref: sha });
  ok("a commit ref does NOT use --branch, which cannot take one", !cmd.includes("--branch"));
  ok("it fetches the commit directly", cmd.includes(`fetch --depth 1 -q origin '${sha}'`));
  ok("and checks out FETCH_HEAD", cmd.includes("checkout -q FETCH_HEAD"));
  ok("still shallow", cmd.includes("--depth 1"));
  ok("and still clears the target first", /^rm -rf '[^']+' && mkdir -p/.test(cmd));
  ok("a branch still uses the plain clone",
     cloneCommand({ owner: "a", repo: "b", ref: "main" }).includes("git clone --depth 1 --single-branch --branch 'main'"));
}
ok("extraction strips the tarball's wrapper directory", extractCommand().includes("--strip-components=1"));
{
  // The archive is a copy of a PRIVATE repository sitting in a sandbox where
  // the model has a shell, so the cleanup cannot be conditional. A first
  // version chained it with `&&` — which skips it on a tar failure, exactly
  // when a half-extracted private repo is most likely to be left behind — and
  // the comment above it claimed the opposite.
  const cmd = extractCommand();
  ok("the archive is deleted", /rm -f '[^']*\.tar\.gz'/.test(cmd));
  ok("and deleted UNCONDITIONALLY, not only when tar succeeded",
     !/--strip-components=1 -C '[^']+' && rm -f/.test(cmd) && /rc=\$\?/.test(cmd),
     cmd);
  ok("while still failing the command when tar failed", /exit \$rc/.test(cmd), cmd);
}
ok("the listing is NUL-separated, because a path may contain a newline",
   listCommand().includes("\\0") && listCommand().includes("head -z"));
ok("the listing reports paths relative to the root", listCommand().includes("%P"));
ok("the commit is read with rev-parse", headCommitCommand().includes("rev-parse HEAD"));

// ── parsing that listing ─────────────────────────────────────────────────
{
  const entries = parseListing("120\tsrc/a.ts\0" + "9\tweird\nname.ts\0" + "7\ttab\there.ts\0");
  ok("a normal record parses", entries.some((e) => e.path === "src/a.ts" && e.bytes === 120));
  ok("a path containing a NEWLINE survives", entries.some((e) => e.path === "weird\nname.ts"));
  ok("a path containing a TAB keeps everything after the first one",
     entries.some((e) => e.path === "tab\there.ts"), JSON.stringify(entries));
  ok("malformed records are skipped rather than fatal",
     parseListing("nonsense\0\0\t\0-5\tx.ts\0").length === 0,
     JSON.stringify(parseListing("nonsense\0\0\t\0-5\tx.ts\0")));
}

// ── ingestion, with the sandbox and the network faked ────────────────────
function fakeDeps(over: Partial<IngestDeps> & { commands?: string[] } = {}): IngestDeps & { commands: string[] } {
  const commands: string[] = over.commands ?? [];
  return {
    commands,
    run: over.run ?? (async (command: string) => {
      commands.push(command);
      if (command.includes("rev-parse")) return { ran: true, exitCode: 0, stdout: "abc123\n", stderr: "" };
      if (command.includes("find ")) {
        return { ran: true, exitCode: 0, stdout: "100\tsrc/a.ts\0" + "50\tREADME.md\0" + "900\tnode_modules/x.js\0", stderr: "" };
      }
      return { ran: true, exitCode: 0, stdout: "", stderr: "" };
    }),
    write: over.write ?? (async () => {}),
    fetchArchive: over.fetchArchive ?? (async () => ({ ok: true, status: 200, bytes: new Uint8Array([1, 2, 3]) })),
    ...(over.onLog ? { onLog: over.onLog } : {}),
  };
}
const repo = { owner: "acme", repo: "app" };

{
  const deps = fakeDeps();
  const out = await ingestRepository({ repo, deps });
  ok("a public clone succeeds", out.ok === true, JSON.stringify(out));
  ok("and reports the commit", out.commit === "abc123");
  ok("and holds only the source", JSON.stringify(out.plan?.include) === '["README.md","src/a.ts"]',
     JSON.stringify(out.plan?.include));
  ok("the public path never downloads an archive", !deps.commands.some((c) => c.includes("tar -xzf")));
}

// THE SECURITY PROPERTY: the token is a header, never a command.
{
  const deps = fakeDeps();
  const out = await ingestRepository({ repo, token: "ghp_SUPERSECRET_VALUE", deps });
  ok("a private fetch succeeds", out.ok === true, JSON.stringify(out));
  ok("the archive is extracted in the sandbox", deps.commands.some((c) => c.includes("tar -xzf")));
  ok("the token appears in NO command sent to the sandbox",
     !deps.commands.some((c) => c.includes("ghp_SUPERSECRET_VALUE")),
     deps.commands.join(" | "));
  ok("and the private path does not clone", !deps.commands.some((c) => c.includes("git clone")));
}

// ── failures that have to be explained, not just returned ────────────────
{
  const out = await ingestRepository({
    repo,
    deps: fakeDeps({ run: async (c: string) => c.includes("git clone")
      ? { ran: true, exitCode: 128, stdout: "", stderr: "fatal: repository not found" }
      : { ran: true, exitCode: 0, stdout: "", stderr: "" } }),
  });
  ok("a missing public repo suggests connecting GitHub",
     out.ok === false && (out.reason ?? "").includes("connect GitHub"), out.reason);
}
{
  const out = await ingestRepository({ repo, deps: fakeDeps({ run: async () => ({ ran: false, exitCode: null, stdout: "", stderr: "" }) }) });
  ok("no sandbox is said plainly", out.ok === false && (out.reason ?? "").includes("no sandbox"), out.reason);
}
for (const [status, want] of [[404, "404"], [401, "refused"], [403, "refused"], [500, "500"]] as const) {
  const out = await ingestRepository({
    repo, token: "t",
    deps: fakeDeps({ fetchArchive: async () => ({ ok: false, status }) }),
  });
  ok(`GitHub ${status} produces an actionable reason`,
     out.ok === false && (out.reason ?? "").includes(String(want)), out.reason);
}
{
  // The ceiling is injected rather than allocated against: the honest version
  // of this case was a 256 MB buffer inside npm test, on a 1 GB container.
  const deps = fakeDeps();
  const out = await ingestRepository({
    repo, token: "t", maxArchiveBytes: 8,
    deps: { ...deps, fetchArchive: async () => ({ ok: true, status: 200, bytes: new Uint8Array(9) }) },
  });
  ok("an oversized archive is refused before it is written",
     out.ok === false && (out.reason ?? "").includes("download ceiling"), out.reason);
  ok("and nothing was extracted in the sandbox",
     !deps.commands.some((c) => c.includes("tar -xzf")), deps.commands.join(" | "));
  ok("the real default ceiling is still a sane size",
     MAX_ARCHIVE_BYTES === 256 * 1024 * 1024);
}
{
  const out = await ingestRepository({
    repo,
    deps: fakeDeps({ run: async (c: string) => c.includes("find ")
      ? { ran: true, exitCode: 0, stdout: "", stderr: "" }
      : { ran: true, exitCode: 0, stdout: "", stderr: "" } }),
  });
  ok("an empty tree is reported rather than treated as success",
     out.ok === false && (out.reason ?? "").includes("no files"), out.reason);
}
{
  const out = await ingestRepository({
    repo,
    deps: fakeDeps({ run: async (c: string) => c.includes("find ")
      ? { ran: true, exitCode: 0, stdout: "900\tnode_modules/x.js\0" + "50\tlogo.png\0", stderr: "" }
      : { ran: true, exitCode: 0, stdout: "", stderr: "" } }),
  });
  ok("a repository with no source says exactly that",
     out.ok === false && (out.reason ?? "").includes("looked like source"), out.reason);
}
{
  const out = await ingestRepository({
    repo,
    deps: fakeDeps({ run: async () => { throw new Error("sandbox exploded"); } }),
  });
  ok("a thrown dependency is reported, never rethrown",
     out.ok === false && (out.reason ?? "").includes("sandbox exploded"), out.reason);
}

// ── the directory must not be one that already means something ───────────
// Every command here starts with `rm -rf REPO_DIR`. If the project directory
// or TOOLS_DIR ever moved onto the same path, ingesting a repository would
// delete the generated app or the baked check scripts. Read as text because
// e2b-service cannot be imported outside the server process (CLAUDE.md #9).
//
// The project directory moved on 2026-12-16: it is `E2B_PROJECT_DIR` in
// `sandbox-driver.ts` now, beside the template that bakes it in, and
// e2b-service reads it off the handle as `sandbox.projectDir`. So this case
// reads two files instead of one. TOOLS_DIR did NOT move — it is still a
// module constant, because the sandbox-side tool scripts are E2B's and have
// no equivalent on another substrate yet.
{
  const e2b = readFileSync(new URL("../src/preview/e2b-service.ts", import.meta.url), "utf8");
  const sandboxDriver = readFileSync(
    new URL("../src/preview/sandbox-driver.ts", import.meta.url), "utf8");
  const dirOf = (name: string, src: string): string | null => {
    const m = new RegExp(`const ${name} = "([^"]+)"`).exec(src);
    return m?.[1] ?? null;
  };
  const project = dirOf("E2B_PROJECT_DIR", sandboxDriver);
  const tools = dirOf("TOOLS_DIR", e2b);
  ok("the sandbox's own directories are still findable", project !== null && tools !== null,
     `E2B_PROJECT_DIR=${project} TOOLS_DIR=${tools} — if the shape changed, update this test rather than deleting it`);
  for (const [name, dir] of [["E2B_PROJECT_DIR", project], ["TOOLS_DIR", tools]] as const) {
    if (dir === null) continue;
    ok(`the ingest directory is not ${name}`, dir !== REPO_DIR,
       `both are ${dir} — ingesting would rm -rf it`);
    ok(`and neither contains the other (${name})`,
       !dir.startsWith(REPO_DIR + "/") && !REPO_DIR.startsWith(dir + "/"),
       `${REPO_DIR} vs ${dir}`);
  }
}

console.log(failures === 0 ? "\nAll ingest cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
