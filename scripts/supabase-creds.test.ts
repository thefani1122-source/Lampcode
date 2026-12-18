/**
 * Cases for reading a Supabase project's URL and anon key off an MCP result.
 * Run by `npm test`.
 *
 * MEASURED 2026-10-18, and the reason these exist. Connecting a project failed
 * four times with "the project returned no URL or anon key" while BOTH tool
 * calls succeeded and not one warning was logged — because the extractor read
 * only `content[].text`, and this server answers these two tools in
 * `structuredContent`. A tool that returns nothing and a tool that returns
 * somewhere else are indistinguishable when you only look in one place.
 *
 * The fixtures below are the REAL shapes, copied from live calls against
 * project `wdzbancieifhheugtxph` — not invented ones. A case built on a guessed
 * shape would have passed happily while production kept failing, which is
 * exactly what the previous code did.
 */

import {
  assertNotError,
  buildSupabaseMigrationArgs,
  buildSupabaseMcpUrl,
  buildSupabaseProjectCredentialArgs,
  extractAnonKey,
  extractProjectList,
  projectRefProblem,
  supabaseCredentialExpired,
} from "../src/mcp/supabase-mcp.js";
import { readFileSync } from "node:fs";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}
function ok(name: string, cond: boolean): void {
  check(name, cond, true);
}

const LEGACY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSJ9.sig-part";
const PUBLISHABLE = "sb_publishable_XPMxTRr5o0o0otb5IYl3KA_rU-enaRU";

/** The live shape of get_publishable_keys. */
const KEYS_PAYLOAD = {
  keys: [
    { api_key: LEGACY, name: "anon", type: "legacy", disabled: false, id: "anon" },
    { api_key: PUBLISHABLE, name: "default", type: "publishable", disabled: false, id: "22cc38cd" },
  ],
};

// ── project-scoped MCP call construction ─────────────────────────────────────

const scopedReadUrl = buildSupabaseMcpUrl("project-ref", true);
check("project_ref stays on the scoped MCP URL", scopedReadUrl.searchParams.get("project_ref"), "project-ref");
check("read-only discovery keeps read_only=true", scopedReadUrl.searchParams.get("read_only"), "true");

const projectCredentialArgs = buildSupabaseProjectCredentialArgs();
check("get_project_url sends no project_id in a scoped session", projectCredentialArgs, {});
check("get_publishable_keys sends no project_id in a scoped session", projectCredentialArgs, {});
check(
  "apply_migration sends only name and query in a scoped session",
  buildSupabaseMigrationArgs("initial_schema", "create table public.items (id int);"),
  { name: "initial_schema", query: "create table public.items (id int);" },
);

// ── the regression ───────────────────────────────────────────────────────────

// structuredContent with an EMPTY content array: the exact production failure.
check(
  "a key in structuredContent is found when content is empty",
  extractAnonKey({ text: "", data: KEYS_PAYLOAD }),
  LEGACY,
);

// The same server, answering in text instead. Both must work, because which
// one a server uses is not ours to control.
check(
  "and the same payload as text still works",
  extractAnonKey({ text: JSON.stringify(KEYS_PAYLOAD), data: KEYS_PAYLOAD }),
  LEGACY,
);

// ── which key, and why ───────────────────────────────────────────────────────

// The legacy anon key is preferred deliberately: the whole auth.uid() story the
// prompt teaches, and the JWT the backend forwards, are built on it.
check("the legacy anon key wins over the publishable one", extractAnonKey({ text: "", data: KEYS_PAYLOAD }), LEGACY);

check(
  "a project that retired its legacy key still connects",
  extractAnonKey({ text: "", data: { keys: [KEYS_PAYLOAD.keys[1]] } }),
  PUBLISHABLE,
);

// Handing out a key that will be refused is the same class of bug as returning
// nothing: a confident answer that does not work.
check(
  "a disabled key is never handed out",
  extractAnonKey({
    text: "",
    data: { keys: [{ ...KEYS_PAYLOAD.keys[0], disabled: true }, KEYS_PAYLOAD.keys[1]] },
  }),
  PUBLISHABLE,
);

ok("every key disabled yields nothing, not a bad key", extractAnonKey({
  text: "",
  data: { keys: [{ ...KEYS_PAYLOAD.keys[0], disabled: true }] },
}) === null);

// ── older and simpler shapes, kept working ───────────────────────────────────

check("a single-object anon_key shape still works", extractAnonKey({ text: "", data: { anon_key: LEGACY } }), LEGACY);
check("a bare key in prose is the last resort", extractAnonKey({ text: `your key is ${LEGACY} ok`, data: null }), LEGACY);
check("a bare publishable key in prose too", extractAnonKey({ text: `key: ${PUBLISHABLE}`, data: null }), PUBLISHABLE);


// ── found wherever it sits ───────────────────────────────────────────────────
// Two deployments were spent guessing WHERE the answer lives — content[].text,
// then structuredContent — and it was in neither. These pin the third answer:
// values this distinctive are found by what they ARE.

check(
  "a key buried in an unexpected envelope is still found",
  extractAnonKey({ text: JSON.stringify({ result: { data: { items: [{ secret: LEGACY }] } } }), data: null }),
  LEGACY,
);

check(
  "and so is a publishable one",
  extractAnonKey({ text: JSON.stringify({ weird: { nesting: [[{ k: PUBLISHABLE }]] } }), data: null }),
  PUBLISHABLE,
);

ok(
  "an envelope with no key at all still yields null",
  extractAnonKey({ text: JSON.stringify({ result: { data: { items: [] } } }), data: null }) === null,
);


// ── a failed tool call is not an empty answer ────────────────────────────────
// THE bug, found on the third attempt. client.callTool() rejects only on
// protocol failures; a tool that RAN and FAILED resolves normally with
// isError: true and the reason in its text. So every try/catch here caught
// nothing, every warning stayed silent, and two deploys were spent arguing
// about where the answer lived when there was no answer at all.

check(
  "an isError result throws instead of reading as empty",
  (() => {
    try {
      assertNotError(
        { isError: true, content: [{ type: "text", text: "Unauthorized. Check the token scope." }] },
        "get_project_url",
      );
      return "did not throw";
    } catch (e) {
      return (e as Error).message;
    }
  })(),
  "get_project_url failed: Unauthorized. Check the token scope.",
);

ok(
  "a normal result passes straight through",
  (() => {
    try {
      assertNotError({ content: [{ type: "text", text: "{}" }] }, "x");
      return true;
    } catch {
      return false;
    }
  })(),
);

ok(
  "isError false is not treated as an error",
  (() => {
    try {
      assertNotError({ isError: false, content: [] }, "x");
      return true;
    } catch {
      return false;
    }
  })(),
);

check(
  "an isError result with no text still names the tool",
  (() => {
    try {
      assertNotError({ isError: true, content: [] }, "get_publishable_keys");
      return "did not throw";
    } catch (e) {
      return (e as Error).message;
    }
  })(),
  "get_publishable_keys failed: (no message)",
);

// ── nothing is nothing ───────────────────────────────────────────────────────

ok("an empty result yields null", extractAnonKey({ text: "", data: null }) === null);
ok("an empty key list yields null", extractAnonKey({ text: "", data: { keys: [] } }) === null);
ok("unrelated prose yields null", extractAnonKey({ text: "no keys were found", data: null }) === null);


// ── which project, and why the owner's reconnect kept not sticking ──────────
//
// MEASURED 2026-12-10, from the live row. The owner reconnected Supabase and
// the build still reported "No Supabase project is selected for this
// connection". `user_mcp_connections` for that account held
// `provider_slug: "supabase"`, connected 10:52 that morning, with `meta` of
// exactly `{url, auth}` — no project ref — and there was no `user_integrations`
// Supabase row at all. So `getUserSupabaseMcpAuth` returned a token with no
// ref, `buildSupabaseMcpUrl` left the session unscoped, every project-scoped
// tool asked for `project_id` in its arguments, and the migration, the anon-key
// lookup and the model's own inspection tool all failed together. Bite 33 put a
// readable refusal in front of the user; what it could not do was make the
// remedy work, because none of the six insert sites asks Supabase anything.
//
// The ref is discoverable: an unscoped session can list projects.

/** Comment-only lines out, LINE BY LINE — bite 27, and never the block regex. */
function codeOnly(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

{
  const ONE = { projects: [{ id: "abcdefghijklmnopqrst", name: "relayops" }] };
  check(
    "one project in the usual envelope resolves to its ref",
    extractProjectList({ text: "", data: ONE }),
    [{ ref: "abcdefghijklmnopqrst", name: "relayops" }],
  );
  check(
    "a bare array is accepted too",
    extractProjectList({ text: "", data: [{ ref: "abcdefghijklmnopqrst", name: "p" }] }),
    [{ ref: "abcdefghijklmnopqrst", name: "p" }],
  );
  check(
    "the list can arrive as text instead of structuredContent",
    extractProjectList({ text: JSON.stringify(ONE), data: null }),
    [{ ref: "abcdefghijklmnopqrst", name: "relayops" }],
  );
  check(
    "a numeric id is NOT taken for a project ref",
    extractProjectList({ text: "", data: [{ id: 41, name: "p" }] }),
    [],
  );
  check(
    "an entry with no usable ref is dropped, not guessed at",
    extractProjectList({ text: "", data: [{ name: "no ref here" }] }),
    [],
  );
  check(
    "a project with no name falls back to its ref rather than an empty label",
    extractProjectList({ text: "", data: [{ id: "abcdefghijklmnopqrst" }] }),
    [{ ref: "abcdefghijklmnopqrst", name: "abcdefghijklmnopqrst" }],
  );
  check(
    "the same project listed twice is counted once",
    extractProjectList({ text: "", data: [{ id: "abcdefghijklmnopqrst" }, { ref: "abcdefghijklmnopqrst" }] }).length,
    1,
  );
  check("prose is not a project list", extractProjectList({ text: "no projects", data: null }), []);
}

{
  // Each state has to say what to DO. An absence that cannot say why it is
  // there is bite 25, and this is the message the owner reads on the receipt.
  ok("a resolved project has no problem to report", projectRefProblem({ kind: "resolved", projectRef: "abcdefghijklmnopqrst", name: null }) === null);
  const ambiguous = projectRefProblem({
    kind: "ambiguous",
    projects: [{ ref: "abcdefghijklmnopqrst", name: "relayops" }, { ref: "tsrqponmlkjihgfedcba", name: "other" }],
  });
  ok("several projects names them and asks for a choice", /relayops/.test(ambiguous ?? "") && /choose the project/.test(ambiguous ?? ""));
  ok("and never claims one was used", !/applied to/.test((ambiguous ?? "").replace("applied to any of them", "")));
  ok("no project at all says to create one", /no project to use yet/.test(projectRefProblem({ kind: "none" }) ?? ""));
  const unavailable = projectRefProblem({
    kind: "unavailable", category: "transport_error", reason: "transport_error: socket hang up",
  });
  ok("a lookup that failed carries the reason it gave", /socket hang up/.test(unavailable ?? ""));
  ok("and does not blame the token", !/token is wrong|invalid token/i.test(unavailable ?? ""));
}

{
  // ── an expired credential is its own cause, with its own remedy ───────────
  //
  // Build 320fe9cc, 2026-12-15, nine seconds in:
  //   [mcp] Supabase project list failed stage=list_projects category=http_401
  // twice, with {"message":"Invalid access token"}. The owner had reconnected
  // Supabase before that build; the token had simply expired and nothing
  // refreshes it or notices. Every other unavailable cause is answered by
  // "reconnect and choose a project" — this one is answered by reconnecting
  // alone, and telling someone to re-choose a project they already chose sends
  // them round a loop that cannot fix anything.
  const expired = { kind: "unavailable" as const, category: "http_401", reason: 'http_401: {"message":"Invalid access token"}' };
  const revoked = { kind: "unavailable" as const, category: "http_403", reason: "http_403: forbidden" };
  const slow = { kind: "unavailable" as const, category: "timeout", reason: "timeout: took too long" };

  ok("a 401 is recognised as an expired credential", supabaseCredentialExpired(expired));
  ok("a 403 counts too — a revoked token is the same situation from here", supabaseCredentialExpired(revoked));
  ok("a timeout is NOT an expired credential", !supabaseCredentialExpired(slow));
  ok("and neither is a resolved project", !supabaseCredentialExpired({ kind: "resolved", projectRef: "abcdefghijklmnopqrst", name: null }));
  ok("nor an ambiguous one", !supabaseCredentialExpired({ kind: "ambiguous", projects: [] }));

  const msg = projectRefProblem(expired) ?? "";
  ok("the expired message says the authorisation expired", /authorisation has expired/i.test(msg));
  ok("and says to connect it again", /connect it again/i.test(msg));
  // The whole point of a separate branch: it must NOT repeat the instruction
  // the owner already followed twice.
  ok("and does NOT tell them to choose a project", !/choose a project|choose the project/i.test(msg));
  ok("and still says nothing was applied", /nothing was applied/i.test(msg));

  // The other causes keep the old sentence, so this branch cannot have
  // swallowed them.
  ok("a timeout still gets the choose-a-project remedy", /choose a project/i.test(projectRefProblem(slow) ?? ""));
}

{
  // ── and the sentence has to LEAVE the log ────────────────────────────────
  //
  // Bite 25. `projectRefProblem` was computed and handed to `logger.warn` and
  // to nothing else, so on a 401 the caller got a truthy auth with no ref, went
  // ahead and applied a schema, and the refusal the user saw blamed the project
  // selection instead of the dead token.
  const integ = codeOnly(readFileSync("src/server/routes/integrations.ts", "utf8"));
  ok(
    "the problem sentence is returned to the caller, not only logged",
    /return \{ accessToken: token, problem \}/.test(integ),
  );
  ok(
    "and the returned shape declares it",
    /problem\?: string/.test(integ),
  );
  const buildSrc = codeOnly(readFileSync("src/build/run-fast-build.ts", "utf8"));
  ok(
    "the build path checks it before applying a schema",
    /if \(auth\?\.problem\)/.test(buildSrc),
  );
  ok(
    "and records the sentence as the reason, rather than 'no Supabase connected'",
    /schemaApply = \{ ran: false, ok: false, error: auth\.problem \}/.test(buildSrc),
  );
  ok(
    "and still tells the user on the preview log",
    /Tables were not created\./.test(buildSrc),
  );
  // The healthy path must survive: the cheap way to pass everything above is to
  // stop applying schemas at all.
  ok(
    "a connection with no problem still applies the schema",
    /\} else if \(auth\) \{/.test(buildSrc) && /applySupabaseSchema\(auth,/.test(buildSrc),
  );
}

{
  const integ = codeOnly(readFileSync("src/server/routes/integrations.ts", "utf8"));
  ok(
    "the shared read resolves a missing project ref instead of returning a token nothing can use",
    /resolveSupabaseProjectRef\(\{ accessToken: token \}\)/.test(integ),
  );
  ok(
    "and writes it back, so the lookup is paid for once",
    /projectRef: resolved\.projectRef/.test(integ) && /\.set\(\{[\s\S]{0,400}?encryptedCreds: enc\.encrypted/.test(integ),
  );
  ok(
    "a failure to store it never fails the connection",
    /could not store the resolved Supabase project ref/.test(integ),
  );
  ok(
    "an unresolvable project is said out loud with what to do",
    /projectRefProblem\(resolved\)/.test(integ),
  );
  // The empty-anon-key return: a non-null result means "connected WITH
  // credentials" to everything upstream, while writePreviewEnv tests
  // `if (url && anon)` and wrote nothing. Connected, and silent.
  ok(
    "a project with no readable anon key is not reported as credentials",
    !/anonKey: creds\?\.anonKey \?\? ""/.test(integ),
  );
  ok(
    "and says why the preview will have none",
    /no anon key could be read, so the preview gets no credentials/.test(integ),
  );
}

{
  // The other half of the preview's "SETUP REQUIRED / Connect Supabase" card.
  // NEXT_PUBLIC_* is the ONLY way Next.js exposes a value to the browser, and
  // nextjs is DEFAULT_BUILD_FRAMEWORK, and the prompt has been telling every
  // Next.js build to read exactly those two names. The writer emitted only the
  // Vite spelling, so the app could not see its own database. Bite 4.
  const e2b = codeOnly(readFileSync("src/preview/e2b-service.ts", "utf8"));
  ok(
    "the preview env carries the Next.js spelling",
    /NEXT_PUBLIC_SUPABASE_URL=\$\{url\}/.test(e2b) && /NEXT_PUBLIC_SUPABASE_ANON_KEY=\$\{anon\}/.test(e2b),
  );
  ok(
    "and still carries the Vite spelling, which React builds read",
    /VITE_SUPABASE_URL=\$\{url\}/.test(e2b) && /VITE_SUPABASE_ANON_KEY=\$\{anon\}/.test(e2b),
  );
  ok(
    "and the server-side spelling, which has no public prefix",
    /SUPABASE_URL=\$\{url\}/.test(e2b),
  );
  // A service-role key must never become public. The whole point of the
  // prefixed names is that Vite and Next both EXPOSE them to the browser.
  ok(
    "no service-role key is ever given a public prefix",
    !/(?:NEXT_PUBLIC|VITE)_SUPABASE_SERVICE/.test(e2b),
  );
  const prompt = codeOnly(readFileSync("src/agents/prompt-builder.ts", "utf8"));
  ok(
    "the Next.js contract still names the variables this writer now provides",
    /NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY/.test(prompt),
  );
}

{
  // The receipt's own rows. `check_types` and `run_tests` were deleted as
  // VERDICT tools on 2026-12-09 and nothing took over the RECORDING, so build
  // 88b79822 ran a real type check (and the model ran the suite itself) while
  // the card read "not checked" for both.
  const build = codeOnly(readFileSync("src/build/run-fast-build.ts", "utf8"));
  ok(
    "the type-check loop records the verdict it already measures",
    /if \(!unavailable\) \{[\s\S]{0,200}?gate: "types"/.test(build),
  );
  // This case first read `/runTests\(projectId\)[\s\S]{0,500}?gate: "tests"/`
  // and a canary that stopped the suite from running left it GREEN — because
  // `revalidateStaleGates` has its own runTests/record pair further down and
  // the regex matched that one. The property is that there are now TWO call
  // sites and TWO recordings: the stale-revalidation one, and the one that
  // runs unconditionally after every build.
  const testRuns = (build.match(/await runTests\(projectId\)/g) ?? []).length;
  const testRecords = (build.match(/gate: "tests"/g) ?? []).length;
  check("the generated suite is actually run after the build, not only on revalidation", testRuns >= 2, true);
  check("and both runs record what they found", testRecords >= 2, true);
  ok(
    "the post-build run is guarded on a live sandbox rather than assuming one",
    /if \(hasSandbox\(projectId\) && !sandboxWriteFailed\) \{[\s\S]{0,300}?await runTests\(projectId\)/.test(build),
  );
  ok(
    "a suite that does not exist is \"none\", not a pass",
    /outcome === "none" \? "none"/.test(build),
  );
  ok(
    "and a gate that could not run records nothing at all",
    /outcome !== "unavailable"/.test(build),
  );
}

console.log(
  failures === 0 ? "\nAll Supabase cred cases passed." : `\n${failures} Supabase cred case(s) FAILED`,
);
process.exit(failures === 0 ? 0 : 1);
