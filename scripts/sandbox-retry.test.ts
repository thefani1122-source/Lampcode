/**
 * Sandbox-start error triage. Run by `npm test`.
 *
 * WHY THIS EXISTS. `Sandbox.create` had one attempt. Any transient refusal from
 * E2B left the project with no sandbox, so every quality gate reported
 * `unavailable` and the build shipped UNVERIFIED — while src/lib/redis.ts has
 * retried 20 times since the beginning. Adding a retry is easy; classifying
 * what to retry is the part that can be quietly wrong in both directions, so
 * these cases are real provider and Node error text, not invented strings.
 */
import {
  SANDBOX_CREATE_ATTEMPTS,
  SANDBOX_CREATE_BACKOFF_MS,
  isRetryableSandboxError,
} from "../src/preview/sandbox-retry.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

function named(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

// ── must be retried: asking again plausibly succeeds ──────────────────────
const transient: Array<[string, unknown]> = [
  ["503 from the API", new Error("503 Service Unavailable")],
  ["429 rate limit", new Error("Request failed with status code 429")],
  ["too many requests, worded", new Error("Too Many Requests")],
  ["502 bad gateway", new Error("502 Bad Gateway")],
  ["504 gateway timeout", new Error("504 Gateway Timeout")],
  ["undici's bare failure", new Error("fetch failed")],
  ["an aborted request", named("TimeoutError", "The operation was aborted due to timeout")],
  ["a reset socket", new Error("read ECONNRESET")],
  ["a connect timeout", new Error("connect ETIMEDOUT 10.0.0.1:443")],
  ["a refused connection", new Error("connect ECONNREFUSED 127.0.0.1:443")],
  ["a hung socket", new Error("socket hang up")],
  ["provider at capacity", new Error("sandbox capacity exceeded, try again later")],
  ["provider overloaded", new Error("Server overloaded")],
];
for (const [label, err] of transient) {
  ok(`retries ${label}`, isRetryableSandboxError(err) === true);
}

// DNS is the case that decides the ordering: its text reads like a missing
// resource and is in fact a blip. If PERMANENT were tested first, "ENOTFOUND"
// would match "not found" and every DNS hiccup would fail a build outright.
ok("retries a DNS failure despite it reading as 'not found'",
   isRetryableSandboxError(new Error("getaddrinfo ENOTFOUND api.e2b.dev")) === true,
   "this is why transient patterns are tested before permanent ones");

// ── must NOT be retried: asking again cannot help ─────────────────────────
const permanent: Array<[string, unknown]> = [
  ["a 401", new Error("401 Unauthorized")],
  ["a bad key, worded", new Error("Invalid API key")],
  ["a missing key", new Error("missing api key")],
  ["a 403", new Error("403 Forbidden")],
  ["a 404", new Error("404 Not Found")],
  ["an unknown template", new Error("no such template: lampcode-nextjs-v4")],
  ["a template that is gone", new Error("Template not found")],
  ["an exhausted quota", new Error("You have exceeded your quota")],
  ["an unpaid account", new Error("Payment Required")],
  ["no credit", new Error("Insufficient credits remaining")],
];
for (const [label, err] of permanent) {
  ok(`does not retry ${label}`, isRetryableSandboxError(err) === false);
}

// ── anything unrecognised is retried, deliberately ────────────────────────
ok("retries an error it has never seen",
   isRetryableSandboxError(new Error("gremlins in the hypervisor")) === true,
   "a permanent error retried twice costs ~6s; a transient one not retried costs the build every gate");
ok("retries a non-Error throw", isRetryableSandboxError("just a string") === true);
ok("retries an undefined throw", isRetryableSandboxError(undefined) === true);
ok("reads the error's name, not only its message",
   isRetryableSandboxError(named("TimeoutError", "aborted")) === true,
   "the message alone says nothing here");

// ── a known limitation, pinned rather than hidden ─────────────────────────
// Transient-first ordering means a permanent error borrowing transient
// vocabulary is retried. The cost is bounded by the backoff — about six
// seconds — and then it fails exactly as it would have. Recorded so a future
// reader knows it was a decision and not an oversight.
ok("a permanent error worded transiently IS retried (accepted cost)",
   isRetryableSandboxError(new Error("quota temporarily unavailable")) === true);

// ── the constants have to agree with each other ───────────────────────────
ok("there is a backoff for every retry but the first attempt",
   SANDBOX_CREATE_BACKOFF_MS.length === SANDBOX_CREATE_ATTEMPTS - 1,
   `${SANDBOX_CREATE_ATTEMPTS} attempts but ${SANDBOX_CREATE_BACKOFF_MS.length} delays`);
ok("backoff increases", SANDBOX_CREATE_BACKOFF_MS.every((ms, i) => i === 0 || ms > SANDBOX_CREATE_BACKOFF_MS[i - 1]!));
ok("retrying stays within a few seconds",
   SANDBOX_CREATE_BACKOFF_MS.reduce((a, b) => a + b, 0) <= 10_000,
   "someone is waiting on this; it must not become a stall");

console.log(failures === 0 ? "\nAll sandbox-retry cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
