/**
 * commit_files — the step that was missing from the GitHub bug-fix chain.
 *
 * Before this existed the agent could ingest a repository, find the bug and
 * write the fix, then create an EMPTY branch and open an EMPTY pull request on
 * it, because nothing could put changed files on GitHub. The fix never left
 * the sandbox.
 *
 * These cases matter more than most here because this is the one tool in the
 * repo that writes to code the user owns and did not hand over. Every case
 * below is a mistake that would otherwise land in a real repository: a path
 * that escapes the tree, a commit straight onto main, a half-applied
 * multi-file change, a silently de-executed script, or a force-push over
 * somebody else's work.
 *
 * Run by `npm test`. No network: `fetch` is replaced per case, and each case
 * asserts on the REQUESTS that were made, not only on the string returned.
 */
import { readFileSync } from "node:fs";
import {
  GITHUB_WRITE_DEFS,
  githubWriteHandler,
  readCommitFiles,
} from "../src/agents/tools/github-writes.js";
import type { ToolExecutionContext } from "../src/agents/tools.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const ctx = { gitHubToken: "test-token" } as unknown as ToolExecutionContext;

type Call = { url: string; method: string; body: Record<string, unknown> | null };

/** Stands in for GitHub. `overrides` answers one URL pattern differently so a
 *  single case can bend one step without restating the whole API. */
function fakeGitHub(opts: {
  defaultBranch?: string;
  branchExists?: boolean;
  treeEntries?: Array<{ path: string; mode: string; type: string }>;
  refUpdateStatus?: number;
}): { calls: Call[]; restore: () => void } {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
    }
    calls.push({ url, method, body });

    if (/\/git\/ref\/heads\//.test(url)) {
      if (opts.branchExists === false) return json(404, { message: "Not Found" });
      return json(200, { object: { sha: "base000000000000000000000000000000000000" } });
    }
    if (/\/git\/commits\/base/.test(url)) {
      return json(200, { tree: { sha: "tree0000000000000000000000000000000000000" } });
    }
    if (/\/git\/trees\/tree0/.test(url)) {
      return json(200, { truncated: false, tree: opts.treeEntries ?? [] });
    }
    if (/\/git\/blobs$/.test(url)) {
      return json(201, { sha: `blob${calls.length}` });
    }
    if (/\/git\/trees$/.test(url)) {
      return json(201, { sha: "newtree0000000000000000000000000000000000" });
    }
    if (/\/git\/commits$/.test(url)) {
      return json(201, { sha: "newcommit00000000000000000000000000000000" });
    }
    if (/\/git\/refs\/heads\//.test(url) && method === "PATCH") {
      const status = opts.refUpdateStatus ?? 200;
      return json(status, status === 200 ? { ref: "ok" } : { message: "Update is not a fast forward" });
    }
    // The repository read, which carries the default branch.
    return json(200, { default_branch: opts.defaultBranch ?? "main" });
  }) as typeof globalThis.fetch;

  return { calls, restore: () => { globalThis.fetch = real; } };
}

const commit = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  action: "commit_files",
  repo: "acme/app",
  branch: "fix/null-guard",
  message: "Guard against a null rider",
  files: [{ path: "src/lib/api.ts", content: "export const x = 1;\n" }],
  ...over,
});

// ═══ 1. What never reaches the network ═════════════════════════════════════
{
  ok("a non-array `files` is rejected",
     readCommitFiles({ files: "src/a.ts" }).error.includes("must be an array"));
  ok("an empty `files` is rejected rather than committing nothing",
     readCommitFiles({ files: [] }).error.includes("nothing to commit"));
  ok("a path escaping the tree with .. is rejected",
     readCommitFiles({ files: [{ path: "../../etc/passwd", content: "x" }] }).error.includes('".."'));
  ok("an absolute path is rejected",
     readCommitFiles({ files: [{ path: "/etc/hosts", content: "x" }] }).error.includes("starts with a slash"));
  ok("a Windows-style path is rejected",
     readCommitFiles({ files: [{ path: "src\\lib\\api.ts", content: "x" }] }).error.includes("backslashes"));
  ok("the same path twice is rejected — one commit cannot set it twice",
     readCommitFiles({ files: [{ path: "a.ts", content: "1" }, { path: "a.ts", content: "2" }] })
       .error.includes("appears twice"));
  ok("non-string content is rejected rather than coerced",
     readCommitFiles({ files: [{ path: "a.ts", content: 42 }] }).error.includes("must be a string"));
  ok("51 files is over the cap",
     readCommitFiles({ files: Array.from({ length: 51 }, (_, i) => ({ path: `f${i}.ts`, content: "x" })) })
       .error.includes("over the limit"));
  ok("a commit over 1 MB is refused",
     readCommitFiles({ files: [{ path: "big.ts", content: "x".repeat(1_000_001) }] })
       .error.includes("over the limit"));

  const good = readCommitFiles({ files: [{ path: " src/a.ts ", content: "ok" }] });
  ok("a valid entry passes, with its path trimmed",
     good.error === "" && good.files.length === 1 && good.files[0]?.path === "src/a.ts",
     JSON.stringify(good));
}

// ═══ 2. The default branch is refused ══════════════════════════════════════
{
  const gh = fakeGitHub({ defaultBranch: "main" });
  const out = await githubWriteHandler(commit({ branch: "main" }), ctx);
  gh.restore();
  ok("committing to the default branch is refused", /Refused/.test(out) && /default branch/.test(out), out);
  ok("and the refusal names the way to do it properly",
     /create_branch/.test(out) && /create_pull_request/.test(out), out);
  ok("nothing was written while refusing",
     !gh.calls.some((c) => c.method === "POST" || c.method === "PATCH"),
     JSON.stringify(gh.calls.map((c) => `${c.method} ${c.url}`)));
}

// ═══ 3. A branch that does not exist says so ═══════════════════════════════
{
  const gh = fakeGitHub({ branchExists: false });
  const out = await githubWriteHandler(commit(), ctx);
  gh.restore();
  ok("a missing branch is reported as missing, not as a bare 404",
     /does not exist/.test(out) && /create_branch/.test(out), out);
  ok("and no blob is created for a branch that is not there",
     !gh.calls.some((c) => /\/git\/blobs$/.test(c.url)));
}

// ═══ 4. The happy path, and the shape of what it sends ═════════════════════
{
  const gh = fakeGitHub({});
  const out = await githubWriteHandler(commit({
    files: [
      { path: "src/a.ts", content: "a" },
      { path: "src/b.ts", content: "b" },
    ],
  }), ctx);
  gh.restore();

  const blobs = gh.calls.filter((c) => /\/git\/blobs$/.test(c.url));
  const trees = gh.calls.filter((c) => /\/git\/trees$/.test(c.url) && c.method === "POST");
  const commits = gh.calls.filter((c) => /\/git\/commits$/.test(c.url) && c.method === "POST");
  const patches = gh.calls.filter((c) => c.method === "PATCH");

  ok("one blob per file", blobs.length === 2, String(blobs.length));
  ok("ONE tree for the whole change", trees.length === 1, String(trees.length));
  ok("ONE commit for the whole change — a two-file fix cannot land half applied",
     commits.length === 1, String(commits.length));
  ok("the new tree is built on the base tree, so untouched files survive",
     trees[0]?.body?.["base_tree"] === "tree0000000000000000000000000000000000000",
     JSON.stringify(trees[0]?.body));
  ok("the commit's parent is the branch head that was read",
     JSON.stringify(commits[0]?.body?.["parents"]) === JSON.stringify(["base000000000000000000000000000000000000"]),
     JSON.stringify(commits[0]?.body));
  ok("the ref is moved with PATCH and no force flag",
     patches.length === 1 && patches[0]?.body?.["force"] === undefined,
     JSON.stringify(patches[0]?.body));
  ok("the result names the commit and both paths",
     /src\/a\.ts/.test(out) && /src\/b\.ts/.test(out) && /newcomm/.test(out), out);
  ok("the result says plainly that nothing is merged",
     /Nothing is merged/.test(out), out);
}

// ═══ 5. The executable bit survives ════════════════════════════════════════
{
  const gh = fakeGitHub({
    treeEntries: [
      { path: "scripts/deploy.sh", mode: "100755", type: "blob" },
      { path: "src/a.ts", mode: "100644", type: "blob" },
    ],
  });
  await githubWriteHandler(commit({
    files: [
      { path: "scripts/deploy.sh", content: "#!/bin/sh\necho hi\n" },
      { path: "src/a.ts", content: "a" },
    ],
  }), ctx);
  gh.restore();

  const tree = gh.calls.find((c) => /\/git\/trees$/.test(c.url) && c.method === "POST");
  const entries = (tree?.body?.["tree"] ?? []) as Array<{ path: string; mode: string }>;
  const sh = entries.find((e) => e.path === "scripts/deploy.sh");
  const ts = entries.find((e) => e.path === "src/a.ts");
  ok("an executable file stays executable — editing a script does not de-execute it",
     sh?.mode === "100755", JSON.stringify(sh));
  ok("a regular file stays regular", ts?.mode === "100644", JSON.stringify(ts));
}

// ═══ 6. A branch that moved is NOT overwritten ═════════════════════════════
{
  const gh = fakeGitHub({ refUpdateStatus: 422 });
  const out = await githubWriteHandler(commit(), ctx);
  gh.restore();
  ok("a non-fast-forward is reported, not forced",
     /non-fast-forward/.test(out), out);
  ok("and the report states that nothing was overwritten",
     /NOTHING was/.test(out), out);
}

// ═══ 7. The tool the model actually sees ═══════════════════════════════════
{
  const def = GITHUB_WRITE_DEFS.find((d) => d.name === "github_write");
  const props = (def?.input_schema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  const actionEnum = ((props["action"] as { enum?: string[] } | undefined)?.enum ?? []);
  ok("commit_files is offered as an action", actionEnum.includes("commit_files"), JSON.stringify(actionEnum));
  ok("`files` and `message` are in the schema",
     props["files"] !== undefined && props["message"] !== undefined, JSON.stringify(Object.keys(props)));
  ok("the description states the order a bug fix follows",
     /create_branch.*commit_files.*create_pull_request/s.test(def?.description ?? ""));
  ok("the description warns it sends whole files, not a diff",
     /whole files, never a diff/.test(def?.description ?? ""));
  ok("the description states the default branch is refused",
     /REFUSES the\s*\n?\s*"? ?default branch|REFUSES the default branch/.test((def?.description ?? "").replace(/\s+/g, " ")));

  const src = readFileSync("src/agents/tools/github-writes.ts", "utf8");
  ok("the unknown-action message lists commit_files too",
     /Supported github_write actions:[^`]*commit_files/.test(src));
  ok("commit_files rides the same approval gate as the other writes — no new registration",
     /github_write: githubWriteHandler/.test(src) && !/commit_files: /.test(src));
}

console.log(failures === 0 ? "\nAll github-commit cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
