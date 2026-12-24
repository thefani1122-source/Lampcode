/**
 * `--driver e2b` behind a proxy (2026-12-24). Two defects, measured: e2b's own
 * undici ignores HTTPS_PROXY (ENOTFOUND api.e2b.app), and its first request
 * replaces the dispatcher Node's fetch uses, so the model's NEXT request
 * bypassed the proxy too. Driven against the real SDK, a local recording proxy
 * and an API host that does not resolve — so a request that reached the proxy
 * can only have got there because the SDK was told to use it. No network, no
 * key, nothing spent.
 */
import http from "node:http";
import net from "node:net";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) { pass += 1; console.log(`✔ ${name}`); }
  else { fail += 1; console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`); }
}

const { e2bProxyFromEnv, keepingNodeFetchDispatcher, e2bDriver } = await import("../src/preview/sandbox-driver.js");

// ── which proxy, read the way curl and npm read it ─────────────────────────
ok("no proxy variable means no proxy", e2bProxyFromEnv({}) === undefined);
ok("HTTPS_PROXY is used", e2bProxyFromEnv({ HTTPS_PROXY: "http://p:8080" }) === "http://p:8080");
ok("lower-case and HTTP_PROXY are read too, HTTPS first",
  e2bProxyFromEnv({ https_proxy: "http://a:1" }) === "http://a:1" &&
  e2bProxyFromEnv({ HTTP_PROXY: "http://b:2", HTTPS_PROXY: "http://c:3" }) === "http://c:3");
ok("an empty or blank variable is absent", e2bProxyFromEnv({ HTTPS_PROXY: "  ", HTTP_PROXY: "" }) === undefined);
ok("NO_PROXY covering e2b.app turns it off",
  [".e2b.app", "e2b.app", "*", "localhost, *.e2b.app"].every((n) => e2bProxyFromEnv({ HTTPS_PROXY: "http://p:1", NO_PROXY: n }) === undefined));
ok("…an unrelated NO_PROXY does not", e2bProxyFromEnv({ HTTPS_PROXY: "http://p:1", NO_PROXY: "localhost,.internal,b2b.app" }) === "http://p:1");
ok("…and E2B_DOMAIN is the domain it is matched against",
  e2bProxyFromEnv({ HTTPS_PROXY: "http://p:1", NO_PROXY: ".corp.example", E2B_DOMAIN: "e2b.corp.example" }) === undefined);

// ── Node's fetch keeps its dispatcher ──────────────────────────────────────
const KEY = Symbol.for("undici.globalDispatcher.1");
const g = globalThis as unknown as Record<symbol, unknown>;
await fetch("data:text/plain,x").catch(() => {});
{
  const before = g[KEY];
  const marker = { replaced: true };
  await keepingNodeFetchDispatcher(async () => { g[KEY] = marker; });
  ok("a call that replaces the dispatcher has it put back", g[KEY] === before);
  let threw = false;
  await keepingNodeFetchDispatcher(async () => { g[KEY] = marker; throw new Error("x"); }).catch(() => { threw = true; });
  ok("…even when the call throws", threw && g[KEY] === before);
}

// ── the real SDK, through a recording proxy ────────────────────────────────
const seen: string[] = [];
const proxy = http.createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  res.writeHead(401, { "content-type": "application/json" }).end('{"code":401,"message":"no"}');
});
proxy.on("connect", (req, socket: net.Socket) => {
  seen.push(`CONNECT ${req.url}`);
  socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
});
await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
const port = (proxy.address() as net.AddressInfo).port;

const saved = { HTTPS_PROXY: process.env["HTTPS_PROXY"], https_proxy: process.env["https_proxy"], HTTP_PROXY: process.env["HTTP_PROXY"], http_proxy: process.env["http_proxy"], NO_PROXY: process.env["NO_PROXY"], no_proxy: process.env["no_proxy"], E2B_API_URL: process.env["E2B_API_URL"], E2B_DOMAIN: process.env["E2B_DOMAIN"] };
try {
  for (const k of Object.keys(saved)) delete process.env[k];
  process.env["HTTPS_PROXY"] = `http://127.0.0.1:${port}`;
  process.env["E2B_API_URL"] = "http://api.lampcode-e2b-test.invalid";
  const before = g[KEY];
  let error = "";
  await e2bDriver.create("lampcode-vite", { apiKey: "e2b_not_a_real_key", timeoutMs: 5_000 }).then(
    () => { error = "it SUCCEEDED, which nothing here can make true"; },
    (e: unknown) => { error = e instanceof Error ? `${e.name}: ${e.message}` : String(e); },
  );
  ok("the SDK's request went to the proxy it was given", seen.some((l) => l.includes("api.lampcode-e2b-test.invalid")), `proxy saw ${JSON.stringify(seen)}; create said ${error.slice(0, 160)}`);
  ok("…and was refused there, not by DNS", !/ENOTFOUND|getaddrinfo/.test(error), error.slice(0, 160));
  ok("Node's fetch dispatcher is the same object after an SDK call", g[KEY] === before);
} finally {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  proxy.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
