/**
 * What the app does when the input is wrong. Run by `npm test`.
 *
 * Every other check here reads traffic the app produced with values the app
 * chose. The inputs that break handlers are the ones nobody sent, so this is
 * the only check that supplies its own — and the only one whose own safety
 * needs stating: it is READ-ONLY by design, because a POST fuzz against a
 * generated app could fire an email, call a webhook or start a payment.
 *
 * The end-to-end cases run the real script against a deliberately broken
 * server and a hardened one, the same way the authorization probe is verified.
 * A probe with false positives gets switched off; one with false negatives is
 * worse than none.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INPUT_FUZZ_SCRIPT,
  formatFuzzReport,
  fuzzCasesFor,
  parseFuzzReport,
  planInputFuzz,
} from "../src/verify/input-fuzz.js";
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

// ── which inputs to try ──────────────────────────────────────────────────
{
  const labels = fuzzCasesFor("/api/orders/7").map((c) => c.label);
  ok("an id is made non-numeric, negative, zero, enormous and empty",
     ["a non-numeric id", "a negative id", "a zero id", "an enormous id", "an empty id"]
       .every((l) => labels.includes(l)), JSON.stringify(labels));
  ok("the mutated path keeps everything else",
     fuzzCasesFor("/api/orders/7").every((c) => c.path.startsWith("/api/orders/")));
  // /api/teams/3/members/7 is about the member; mutating the team asks a
  // different question and would attribute the answer to the wrong endpoint.
  ok("only the LAST numeric segment is mutated",
     fuzzCasesFor("/api/teams/3/members/7").every((c) => c.path.startsWith("/api/teams/3/members/")));
  ok("a query parameter the app sent is made wrong",
     fuzzCasesFor("/api/x?limit=10").some((c) => c.label.startsWith("limit=")));
  ok("and the other parameters are left alone",
     fuzzCasesFor("/api/x?limit=10&page=2").filter((c) => c.label.startsWith("limit="))
       .every((c) => c.path.includes("page=2")));
  // A parameter nobody sent is not evidence about anything.
  ok("a path with no id and no query has nothing to get wrong",
     fuzzCasesFor("/api/me").length === 0);
  ok("the number of cases is bounded", fuzzCasesFor("/api/x/1?a=1&b=2&c=3").length <= 6);
}

// ── which endpoints to probe ─────────────────────────────────────────────
{
  const ex: Exchange[] = [
    { method: "GET", path: "/api/orders/7", status: 200 },
    { method: "GET", path: "/api/orders/8", status: 200 },
    { method: "GET", path: "/api/me", status: 200 },
    { method: "POST", path: "/api/orders/1", status: 201 },
    { method: "DELETE", path: "/api/orders/1", status: 204 },
    { method: "GET", path: "/api/gone/1", status: 500 },
  ];
  const plan = planInputFuzz(ex);
  const endpoints = plan.map((t) => t.endpoint);
  ok("by-id calls fold into one endpoint", endpoints.filter((e) => e === "/api/orders/:id").length === 1);
  // The whole safety argument: nothing that writes is ever replayed.
  ok("a POST is never fuzzed", !plan.some((t) => t.original === "/api/orders/1" && t.endpoint !== "/api/orders/:id")
     && !endpoints.includes("/api/orders/:id/post"));
  ok("only GETs are planned at all",
     planInputFuzz([{ method: "POST", path: "/api/x/1", status: 201 }]).length === 0);
  ok("nor a DELETE", planInputFuzz([{ method: "DELETE", path: "/api/x/1", status: 204 }]).length === 0);
  ok("an endpoint with nothing to mutate is skipped", !endpoints.includes("/api/me"));
  ok("an endpoint that already failed is skipped", !endpoints.includes("/api/gone/:id"));
  ok("the number of endpoints is bounded",
     planInputFuzz(Array.from({ length: 30 }, (_, i) => ({
       method: "GET", path: `/api/t${i}/1`, status: 200,
     }))).length === 8);
}

// ── reading the report ───────────────────────────────────────────────────
{
  const line = (payload: unknown) => `LAMPCODE_FUZZ:${JSON.stringify(payload)}`;
  ok("no marked line is not a pass", parseFuzzReport("noise") === null);
  ok("and the formatter says so", formatFuzzReport(null).includes("not a pass"));
  ok("a fatal run says why", (parseFuzzReport(line({ fatal: "boom" }))?.reason ?? "").includes("boom"));

  const crash = parseFuzzReport(line({ results: [{
    endpoint: "/api/x/:id", baseline: { status: 200 },
    cases: [{ label: "a non-numeric id", status: 500, body: "Error\\n    at handler (/home/user/app/x.ts:1:1)" }],
  }] }));
  ok("a 5xx on bad input is a finding", crash?.findings.some((f) => f.kind === "crash-on-input"));
  ok("and a stack trace in the body is its own finding",
     crash?.findings.some((f) => f.kind === "leaks-internals"), JSON.stringify(crash?.findings));

  const quiet = parseFuzzReport(line({ results: [{
    endpoint: "/api/x/:id", baseline: { status: 200 },
    cases: [{ label: "a non-numeric id", status: 500, body: "Something went wrong" }],
  }] }));
  ok("a 5xx with a plain message is a crash but not a leak",
     quiet?.findings.some((f) => f.kind === "crash-on-input") &&
     !quiet?.findings.some((f) => f.kind === "leaks-internals"));

  const accepts = parseFuzzReport(line({ results: [{
    endpoint: "/api/x/:id", baseline: { status: 200 },
    cases: [{ label: "a negative id", status: 200, body: "{}" }],
  }] }));
  ok("a 2xx for a meaningless id is a finding", accepts?.findings.some((f) => f.kind === "accepts-nonsense"));

  // When the probe cannot reach the endpoint at all (the app's own call was
  // authenticated and this one is not), a 2xx would be noise about something
  // else entirely.
  const unreachable = parseFuzzReport(line({ results: [{
    endpoint: "/api/x/:id", baseline: { status: 401 },
    cases: [{ label: "a negative id", status: 200, body: "{}" }],
  }] }));
  ok("a 2xx is ignored when the unmutated path did not succeed either",
     unreachable?.findings.length === 0, JSON.stringify(unreachable?.findings));

  const good = parseFuzzReport(line({ results: [{
    endpoint: "/api/x/:id", baseline: { status: 200 },
    cases: [{ label: "a non-numeric id", status: 400, body: "{}" }],
  }] }));
  ok("a 4xx is correct and not a finding", good?.findings.length === 0);
  ok("and the endpoint is recorded as validating", good?.validated.includes("/api/x/:id"));

  // The read-only limit must be stated every time, or a clean result reads as
  // "input handling is fine", which is more than this can claim.
  for (const [label, text] of [
    ["a clean result", formatFuzzReport(good!)],
    ["a result with findings", formatFuzzReport(crash!)],
    ["nothing probed", formatFuzzReport({ findings: [], validated: [], probed: 0 })],
    ["no report at all", formatFuzzReport(null)],
  ] as const) {
    ok(`${label} still says no write was tested`,
       text.includes("DID NOT CHECK") && text.includes("UNVERIFIED"), text.slice(0, 120));
  }
}

// ── END TO END, against a real server ────────────────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), "lampcode-fuzz-"));
  const script = join(dir, "fuzz.mjs");
  writeFileSync(script, INPUT_FUZZ_SCRIPT);

  const serve = (hardened: boolean): Promise<{ server: Server; port: number }> =>
    new Promise((resolve) => {
      const server = createServer((req, res) => {
        const m = /^\/api\/orders\/([^?]*)/.exec(req.url ?? "");
        const raw = m?.[1] ?? "";
        if (hardened) {
          if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid id" }));
            return;
          }
          // It LOOKS THE ROW UP, which is the part a first version of this
          // fixture left out — it answered 200 with a row it invented, so the
          // probe correctly reported that an id of twenty digits was served.
          // The probe was right and the fixture was not a real app.
          if (Number(raw) > 10) { res.writeHead(404); res.end(JSON.stringify({ error: "not found" })); return; }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: Number(raw) }));
          return;
        }
        // Broken on purpose: throws on a non-numeric id and leaks the trace,
        // and happily serves a negative one.
        if (raw !== "" && !/^\d+$/.test(raw)) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("TypeError: cannot parse id\n    at handler (/home/user/app/src/server/orders.ts:12:5)");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: Number(raw || 0) }));
      });
      server.listen(0, "127.0.0.1", () => {
        resolve({ server, port: (server.address() as { port: number }).port });
      });
    });

  const run = async (hardened: boolean) => {
    const { server, port } = await serve(hardened);
    try {
      const targets = planInputFuzz([{ method: "GET", path: "/api/orders/7", status: 200 }]);
      const input = join(dir, `in-${hardened ? "hard" : "weak"}.json`);
      writeFileSync(input, JSON.stringify({ base: `http://127.0.0.1:${port}`, targets }));
      // execFile and NOT execFileSync: the synchronous form blocks this
      // process's event loop and the server under test lives in it, so every
      // request would time out and read as a clean result.
      const { stdout } = await promisify(execFile)(process.execPath, [script, input], {
        encoding: "utf8", timeout: 60_000,
      });
      return parseFuzzReport(stdout);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  };

  const weak = await run(false);
  ok("against a BROKEN server it reports the crash",
     weak?.findings.some((f) => f.kind === "crash-on-input"), JSON.stringify(weak));
  ok("and the leaked stack trace",
     weak?.findings.some((f) => f.kind === "leaks-internals"), JSON.stringify(weak?.findings));
  ok("and that it served a meaningless id",
     weak?.findings.some((f) => f.kind === "accepts-nonsense"), JSON.stringify(weak?.findings));

  const hard = await run(true);
  ok("against a VALIDATING server it reports nothing",
     hard !== null && hard.findings.length === 0, JSON.stringify(hard));
  ok("and records the endpoint as validating", hard?.validated.includes("/api/orders/:id"));

  rmSync(dir, { recursive: true, force: true });
}

// ── it runs WITHOUT being asked ──────────────────────────────────────────
{
  const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
  const dispatcher = read("agents/dispatcher.ts");
  ok("the dispatcher creates the once-per-build flag",
     /const inputsProbed = \{ value: false \}/.test(dispatcher));
  ok("and passes it into the tool context", /\n\s*inputsProbed,/.test(dispatcher));

  const shared = read("agents/tools/shared.ts");
  ok("the page check runs the fuzzer", /fuzzInputs\(/.test(shared));
  ok("only once per build", /ctx\.inputsProbed && !ctx\.inputsProbed\.value/.test(shared));
  ok("and only when there is something to mutate", /planInputFuzz\(recorded\)\.length > 0/.test(shared));
  const call = shared.indexOf("await fuzzInputs(");
  const consume = shared.indexOf("ctx.inputsProbed.value = true");
  ok("the attempt is consumed only after it ran", call >= 0 && consume > call, `call=${call} consume=${consume}`);
}

console.log(failures === 0 ? "\nAll input-fuzz cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
