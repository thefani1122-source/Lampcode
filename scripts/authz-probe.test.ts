/**
 * Does the app check WHO is asking. Run by `npm test`.
 *
 * Broken Object-Level Authorization has been OWASP API #1 since 2019 and is
 * invisible to every other check here for a structural reason: the malicious
 * request is byte-for-byte identical to a legitimate one (AuthProbe, arXiv
 * 2607.20574). The page renders, the types compile, the tests pass, the
 * traffic looks clean, and anyone with the URL can read the data.
 *
 * The end-to-end cases follow that paper's own evaluation shape: run the real
 * probe against a deliberately broken server and against a hardened one, and
 * require that it finds everything planted in the first and nothing in the
 * second. A security check with false positives gets switched off, and one
 * with false negatives is worse than none.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTHZ_PROBE_SCRIPT,
  bodyFingerprint,
  formatAuthzReport,
  idVariants,
  parseAuthzReport,
  planAuthzProbe,
  type AuthzCandidate,
} from "../src/verify/authz-probe.js";
import type { Exchange } from "../src/verify/http-shape.js";

let failures = 0;
// `boolean | undefined`, because most subjects here are reached through `?.`
// on a report that may not have parsed. `undefined` takes the failure branch,
// which is both the existing behaviour and the right one: a premise that did
// not hold is not a passing assertion.
function ok(name: string, condition: boolean | undefined, detail = ""): void {
  if (condition === true) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

// ── a digest that answers "is this a different row" ──────────────────────
ok("key order does not change a fingerprint",
   bodyFingerprint({ a: 1, b: "xx" }) === bodyFingerprint({ b: "xx", a: 1 }));
ok("two different rows of the same shape fingerprint the SAME",
   bodyFingerprint({ id: 1, name: "aa" }) === bodyFingerprint({ id: 2, name: "bb" }),
   "the digest is shape-and-size: it must not change with every timestamp");
ok("a different shape fingerprints differently",
   bodyFingerprint({ id: 1 }) !== bodyFingerprint({ id: 1, extra: 2 }));
ok("a longer string is a different fingerprint",
   bodyFingerprint({ n: "a" }) !== bodyFingerprint({ n: "aaaa" }));
ok("a list records its length", bodyFingerprint([1, 2]) !== bodyFingerprint([1, 2, 3]));
ok("a deeply nested value terminates", bodyFingerprint((() => {
  let deep: unknown = 1;
  for (let i = 0; i < 30; i++) deep = { next: deep };
  return deep;
})()).length < 200);

// ── which identifiers to walk ────────────────────────────────────────────
ok("the id is varied both ways, plus 1 and a far one",
   JSON.stringify(idVariants("/api/orders/7")) ===
     JSON.stringify(["/api/orders/6", "/api/orders/8", "/api/orders/1", "/api/orders/999999"]),
   JSON.stringify(idVariants("/api/orders/7")));
// /api/teams/3/members/7 identifies the MEMBER; walking the team is a
// different question and would attribute the answer to the wrong endpoint.
ok("only the LAST numeric segment is varied",
   idVariants("/api/teams/3/members/7").every((p) => p.startsWith("/api/teams/3/members/")));
ok("a path with no id yields nothing", idVariants("/api/me").length === 0);
ok("id 1 is not varied below zero", !idVariants("/api/x/1").some((p) => p.includes("/0")));

// ── what is worth replaying ──────────────────────────────────────────────
{
  const ex: Exchange[] = [
    { method: "GET", path: "/api/orders/7", status: 200, hadAuth: true, responseBody: { id: 7 } },
    { method: "GET", path: "/api/orders/8", status: 200, hadAuth: true, responseBody: { id: 8 } },
    { method: "get", path: "/api/me", status: 200, hadAuth: true, responseBody: { id: 1 } },
    { method: "GET", path: "/api/public", status: 200, hadAuth: false, responseBody: [1] },
    { method: "POST", path: "/api/orders", status: 201, hadAuth: true, responseBody: { id: 9 } },
    { method: "DELETE", path: "/api/orders/7", status: 204, hadAuth: true, responseBody: {} },
    { method: "GET", path: "/api/gone", status: 404, hadAuth: true, responseBody: {} },
    { method: "GET", path: "/api/html", status: 200, hadAuth: true, responseNotJson: true },
  ];
  const plan = planAuthzProbe(ex);
  const endpoints = plan.map((c) => c.endpoint);
  ok("the two by-id calls become ONE endpoint", endpoints.filter((e) => e === "/api/orders/:id").length === 1);
  ok("a lower-cased method still counts", endpoints.includes("/api/me"));
  // A call the app itself makes anonymously says nothing: the data may be
  // public by design.
  ok("a call the app made WITHOUT credentials is not replayed", !endpoints.includes("/api/public"));
  // A replayed mutation would change the data it is measuring.
  ok("a POST is never replayed", !plan.some((c) => c.method !== "GET"));
  ok("nor a DELETE", plan.every((c) => c.path !== "/api/orders/7" || c.method === "GET"));
  ok("a call that already failed has no contract to compare", !endpoints.includes("/api/gone"));
  ok("a non-JSON response is not probed", !endpoints.includes("/api/html"));
  ok("the by-id candidate carries id variants",
     (plan.find((c) => c.endpoint === "/api/orders/:id")?.variants.length ?? 0) > 0);
  ok("and /api/me carries none", plan.find((c) => c.endpoint === "/api/me")?.variants.length === 0);

  const many: Exchange[] = Array.from({ length: 40 }, (_, i) => ({
    method: "GET", path: `/api/thing${i}`, status: 200, hadAuth: true, responseBody: { i },
  }));
  ok("the number probed is bounded", planAuthzProbe(many).length === 12);
}

// ── reading the probe's report ───────────────────────────────────────────
{
  ok("no marked line is not a pass", parseAuthzReport("noise") === null);
  ok("and the formatter says so, plainly",
     formatAuthzReport(null).includes("NOTHING was checked") &&
     formatAuthzReport(null).includes("not a pass"));

  const fatal = parseAuthzReport('LAMPCODE_AUTHZ:{"fatal":"browser gone"}');
  ok("a fatal probe reports why", (fatal?.reason ?? "").includes("browser gone"));

  const enforced = parseAuthzReport('LAMPCODE_AUTHZ:' + JSON.stringify({
    results: [{ endpoint: "/api/x", path: "/api/x", expected: "{}", withoutAuth: { status: 401, empty: true }, variants: [] }],
  }));
  ok("a 401 without credentials is correct, not a finding",
     enforced?.findings.length === 0 && enforced?.enforced.includes("/api/x"));

  // 2xx with an EMPTY body may be row-level security filtering by user, which
  // is correct. Reporting it would be a false positive on a safe app.
  const empty = parseAuthzReport('LAMPCODE_AUTHZ:' + JSON.stringify({
    results: [{ endpoint: "/api/x", path: "/api/x", expected: "[1:]", withoutAuth: { status: 200, empty: true, json: true, fingerprint: "[0:]" }, variants: [] }],
  }));
  ok("an empty 2xx is NOT reported — it may be RLS doing its job", empty?.findings.length === 0);

  const leak = parseAuthzReport('LAMPCODE_AUTHZ:' + JSON.stringify({
    results: [{
      endpoint: "/api/orders/:id", path: "/api/orders/7", expected: "{id:number}",
      withoutAuth: { status: 200, empty: false, json: true, fingerprint: "{id:number}" },
      variants: [
        { path: "/api/orders/8", status: 200, empty: false, fingerprint: "{id:number,extra:string}" },
        { path: "/api/orders/999999", status: 404, empty: true, fingerprint: "" },
      ],
    }],
  }));
  ok("an endpoint answering unauthenticated with data is a finding",
     leak?.findings.some((f) => f.kind === "missing-auth"));
  ok("and a DIFFERENT record for another id is the severe one",
     leak?.findings.some((f) => f.kind === "anonymous-enumeration"), JSON.stringify(leak?.findings));
  // A variant whose body fingerprints the SAME is probably the same row served
  // again, not another user's.
  const same = parseAuthzReport('LAMPCODE_AUTHZ:' + JSON.stringify({
    results: [{
      endpoint: "/api/orders/:id", path: "/api/orders/7", expected: "{id:number}",
      withoutAuth: { status: 200, empty: false, json: true, fingerprint: "{id:number}" },
      variants: [{ path: "/api/orders/8", status: 200, empty: false, fingerprint: "{id:number}" }],
    }],
  }));
  ok("an identical fingerprint is not called enumeration",
     !same?.findings.some((f) => f.kind === "anonymous-enumeration"));

  // The honest limit must be stated EVERY time, or a clean result reads as a
  // stronger claim than this probe can make.
  const clean = formatAuthzReport({ findings: [], enforced: ["/api/x"], probed: 1 });
  ok("a clean result still says what was not checked",
     clean.includes("DID NOT CHECK") && clean.includes("two accounts") && clean.includes("UNVERIFIED"),
     clean);
  ok("and so does a result with findings",
     formatAuthzReport(leak!).includes("DID NOT CHECK"));
  ok("nothing probed is reported as not-evidence",
     formatAuthzReport({ findings: [], enforced: [], probed: 0 }).includes("not evidence"));
}

// ── END TO END, against a real server ────────────────────────────────────
// The probe is only worth anything if it finds a planted hole and leaves a
// hardened app alone. Both are checked with the REAL script, against a real
// HTTP server, because that is the only thing that proves the fetch, the
// absence of credentials and the differencing all work together.
{
  const dir = mkdtempSync(join(tmpdir(), "lampcode-authz-"));
  const script = join(dir, "probe.mjs");
  writeFileSync(script, AUTHZ_PROBE_SCRIPT);

  const serve = (hardened: boolean): Promise<{ server: Server; port: number }> =>
    new Promise((resolve) => {
      const server = createServer((req, res) => {
        const authed = Boolean(req.headers.authorization);
        if (hardened && !authed) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const m = /^\/api\/orders\/(\d+)$/.exec(req.url ?? "");
        if (m) {
          const id = Number(m[1]);
          if (id > 1000) { res.writeHead(404); res.end("{}"); return; }
          res.writeHead(200, { "content-type": "application/json" });
          // A DIFFERENT record per id, which is what enumeration looks like.
          res.end(JSON.stringify({ id, customer: "x".repeat(id), total: id * 10 }));
          return;
        }
        res.writeHead(404); res.end("{}");
      });
      server.listen(0, "127.0.0.1", () => {
        resolve({ server, port: (server.address() as { port: number }).port });
      });
    });

  const run = async (hardened: boolean) => {
    const { server, port } = await serve(hardened);
    try {
      const candidates: AuthzCandidate[] = planAuthzProbe([
        { method: "GET", path: "/api/orders/7", status: 200, hadAuth: true, responseBody: { id: 7, customer: "xxxxxxx", total: 70 } },
      ]);
      const input = join(dir, `in-${hardened ? "hard" : "weak"}.json`);
      writeFileSync(input, JSON.stringify({ base: `http://127.0.0.1:${port}`, candidates }));
      // execFile and NOT execFileSync. The synchronous form blocks THIS
      // process's event loop, and the server under test is in this process —
      // so it can never accept the connection and every probe times out,
      // which reads exactly like a clean result. Diagnosed the slow way:
      // the server logged no request at all, and the probe was nearly
      // "fixed" for a fault that was in this harness.
      const { stdout } = await promisify(execFile)(process.execPath, [script, input], {
        encoding: "utf8", timeout: 60_000,
      });
      return parseAuthzReport(stdout);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  };

  const weak = await run(false);
  ok("against a VULNERABLE server it reports missing authentication",
     weak?.findings.some((f) => f.kind === "missing-auth"), JSON.stringify(weak));
  ok("and reports anonymous enumeration of the ids",
     weak?.findings.some((f) => f.kind === "anonymous-enumeration"), JSON.stringify(weak?.findings));

  const hard = await run(true);
  ok("against a HARDENED server it reports nothing",
     hard !== null && hard.findings.length === 0, JSON.stringify(hard));
  ok("and records that the endpoint refused anonymous access",
     hard?.enforced.includes("/api/orders/:id"), JSON.stringify(hard?.enforced));

  rmSync(dir, { recursive: true, force: true });
}

// ── it runs WITHOUT being asked ──────────────────────────────────────────
// A hole the model never thinks about is a hole that ships, so the probe is
// driven from the page check rather than only from its own tool. Every link
// below is silent when broken: no flag means it never runs, no gate means it
// runs on every check, and consuming the flag too early means an unavailable
// sandbox burns the single attempt. Read as text because the dispatcher and
// shared.ts pull in e2b-service, whose Redis client keeps the event loop alive.
{
  const read = (path: string): string =>
    readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

  const dispatcher = read("agents/dispatcher.ts");
  ok("the dispatcher creates the once-per-build flag",
     /const authzProbed = \{ value: false \}/.test(dispatcher));
  ok("and passes it into the tool context", /\n\s*authzProbed,/.test(dispatcher));

  const shared = read("agents/tools/shared.ts");
  ok("the page check runs the probe", /probeAuthorization\(/.test(shared),
     "waiting to be asked is how a security hole ships");
  ok("only once per build", /ctx\.authzProbed && !ctx\.authzProbed\.value/.test(shared));
  ok("and only when there is an authenticated call to replay",
     /planAuthzProbe\(recorded\)\.length > 0/.test(shared),
     "before a login there is nothing whose authorization could be tested");

  // The attempt must be consumed AFTER the result is known, or an unavailable
  // sandbox spends it — the same ordering bug the interaction probe had.
  const probeCall = shared.indexOf("await probeAuthorization(");
  const consume = shared.indexOf("ctx.authzProbed.value = true");
  ok("the attempt is consumed only after the probe actually ran",
     probeCall >= 0 && consume > probeCall, `call=${probeCall} consume=${consume}`);
  ok("and a clean result still says what was not checked",
     shared.includes("still UNVERIFIED"),
     "a silent pass would read as 'authorization is fine', which this cannot claim");
}

console.log(failures === 0 ? "\nAll authz-probe cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
