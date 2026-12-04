/**
 * "Save said it worked and the data is not there." Run by `npm test`.
 *
 * This is the loop the founders and CTOs interviewed about agentic coding
 * named more than any other. A 400 on Save was already caught — a failing
 * status is a failing status. A 200 that persisted NOTHING looked exactly
 * like a 200 that worked.
 *
 * The rule every case below defends is the one the tenancy rule broke once
 * and had to be rewritten for: a missed match costs a downgrade, never a
 * false alarm. A list that was filtered, paginated, fetched before the write,
 * or recorded after the buffer filled up must produce silence — because an
 * app wrongly accused of losing data is worse than one not yet checked.
 */
import { readFileSync } from "node:fs";
import type { Exchange } from "../src/verify/http-shape.js";
import { TRAFFIC_MAX_EXCHANGES } from "../src/verify/traffic-recorder.js";
import {
  bodyContains,
  checkPersistence,
  collectionOf,
  formatPersistenceReport,
  identifyingValues,
  listOf,
} from "../src/verify/persistence.js";
import { buildChecksCard, type ChecksInput } from "../src/verify/checks-card.js";
import { parseExchangeList } from "../src/verify/exchange-parse.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

let seq = 0;
const post = (path: string, requestBody: unknown, status = 201): Exchange =>
  ({ method: "POST", path, status, requestBody, seq: seq++ });
const get = (path: string, responseBody: unknown, over: Partial<Exchange> = {}): Exchange =>
  ({ method: "GET", path, status: 200, responseBody, seq: seq++, ...over });
const put = (path: string, requestBody: unknown): Exchange =>
  ({ method: "PUT", path, status: 200, requestBody, seq: seq++ });

// ── 1. The three answers ───────────────────────────────────────────────────
{
  seq = 0;
  const found = checkPersistence([
    post("/api/riders", { name: "Ali Raza", city: "Lahore" }),
    get("/api/riders", [{ id: 1, name: "Ali Raza", city: "Lahore" }]),
  ]);
  ok("a write found again in a later read is confirmed",
     found.confirmed === 1 && found.findings.length === 0 && found.neverReadBack.length === 0);

  seq = 0;
  const empty = checkPersistence([
    post("/api/riders", { name: "Ali Raza" }),
    get("/api/riders", { data: [] }),
  ]);
  ok("an empty list right after a successful create is a definite finding",
     empty.findings[0]?.kind === "list-empty-after-write" && empty.findings[0]?.confidence === "exact",
     JSON.stringify(empty.findings));
  ok("and it names both the write and the read that checked it",
     empty.findings[0]?.endpoint === "/api/riders" && empty.findings[0]?.readBack === "/api/riders");

  seq = 0;
  const missing = checkPersistence([
    post("/api/riders", { name: "Ali Raza" }),
    get("/api/riders", [{ id: 1, name: "Someone Else" }]),
  ]);
  ok("a value missing from a non-empty list is only LIKELY, never definite",
     missing.findings[0]?.kind === "write-not-readable" && missing.findings[0]?.confidence === "likely");
  ok("and the finding itself offers the innocent explanations",
     /filter|page boundary|rewrites/.test(missing.findings[0]?.detail ?? ""),
     missing.findings[0]?.detail);

  seq = 0;
  const unread = checkPersistence([post("/api/riders", { name: "Ali Raza" })]);
  ok("a write nothing read back is NOT a finding",
     unread.findings.length === 0 && unread.confirmed === 0);
  ok("it is counted apart, as something unknown",
     unread.neverReadBack.length === 1 && unread.neverReadBack[0] === "POST /api/riders");
}

// ── 2. The false alarms that must never happen ─────────────────────────────
{
  // The recorder appends a record when its BODY resolves, not when the
  // response arrived, so a read listed before a write in the array may have
  // happened after it — and vice versa. Only `seq` is time.
  const before: Exchange[] = [
    { method: "GET", path: "/api/riders", status: 200, responseBody: [], seq: 9 },
    { method: "POST", path: "/api/riders", status: 201, requestBody: { name: "Ali Raza" }, seq: 10 },
  ];
  ok("a read that happened BEFORE the write is never used to judge it",
     checkPersistence(before).findings.length === 0 &&
     checkPersistence(before).neverReadBack.length === 1,
     JSON.stringify(checkPersistence(before)));

  const unordered: Exchange[] = [
    { method: "GET", path: "/api/riders", status: 200, responseBody: [{ name: "Ali Raza" }], seq: 10 },
    { method: "POST", path: "/api/riders", status: 201, requestBody: { name: "Ali Raza" }, seq: 9 },
  ];
  ok("and array order is NOT read as time order — seq decides",
     checkPersistence(unordered).confirmed === 1);

  const noSeq: Exchange[] = [
    { method: "POST", path: "/api/riders", status: 201, requestBody: { name: "Ali Raza" } },
    { method: "GET", path: "/api/riders", status: 200, responseBody: [] },
  ];
  ok("an exchange with no recorded order is left out rather than assumed",
     checkPersistence(noSeq).findings.length === 0 && checkPersistence(noSeq).neverReadBack.length === 0);

  seq = 0;
  const filtered = checkPersistence([
    post("/api/riders", { name: "Ali Raza" }),
    get("/api/riders", [{ name: "Someone Else" }], { hadQuery: true }),
  ]);
  ok("a list that carried a query string cannot convict — it may be filtered or paged",
     filtered.findings.length === 0 && filtered.neverReadBack.length === 1,
     JSON.stringify(filtered.findings));

  seq = 0;
  const failedWrite = checkPersistence([
    post("/api/riders", { name: "Ali Raza" }, 422),
    get("/api/riders", { data: [] }),
  ]);
  ok("a write that FAILED is not expected to be readable",
     failedWrite.findings.length === 0 && failedWrite.neverReadBack.length === 0);

  const atCap: Exchange[] = Array.from({ length: TRAFFIC_MAX_EXCHANGES }, (_, i) => ({
    method: i === 0 ? "POST" : "GET",
    path: "/api/riders",
    status: 200,
    seq: i,
    ...(i === 0 ? { requestBody: { name: "Ali Raza" } } : { responseBody: [] }),
  }));
  const capped = checkPersistence(atCap);
  ok("a recording that filled up reports NOTHING — absence stops being evidence",
     capped.recordingTruncated && capped.findings.length === 0 &&
     capped.neverReadBack.length === 0 && capped.confirmed === 0);
  ok("and says so in as many words, refusing to call persistence verified",
     /filled up/.test(formatPersistenceReport(capped)) &&
     /Do not report persistence as verified/.test(formatPersistenceReport(capped)));
}

// ── 3. Fields a server legitimately rewrites ───────────────────────────────
{
  const unstable = identifyingValues({
    password: "hunter2hunter",
    apiKey: "sk-abcdefghij",
    created_at: "2026-01-02T03:04:05Z",
    joinDate: "2026-01-02",
    amount: "1500",
    phone: "+92 300 1234567",
    avatarUrl: "https://example.com/a.png",
  });
  ok("a password, token, date, amount, phone or url is never searched for",
     unstable.length === 0, JSON.stringify(unstable));

  const usable = identifyingValues({ name: "Ali Raza", notes: { detail: "needs a bike" }, count: 4, ok: true });
  ok("plain text fields are, including nested ones",
     usable.includes("Ali Raza") && usable.includes("needs a bike"));
  ok("numbers are never used — `1` appears in almost any response",
     !usable.includes("4") && !usable.some((v) => /^\d+$/.test(v)));

  seq = 0;
  const nothingToLookFor = checkPersistence([
    post("/api/sessions", { password: "hunter2hunter" }),
    get("/api/sessions", [{ id: 1 }]),
  ]);
  ok("a write whose every field may be rewritten is neither confirmed nor accused",
     nothingToLookFor.findings.length === 0 && nothingToLookFor.confirmed === 0 &&
     nothingToLookFor.neverReadBack.length === 1);

  ok("the search is case-insensitive, because servers lowercase emails",
     bodyContains({ rows: [{ email: "ALI@EXAMPLE.COM" }] }, "ali@example.com"));
}

// ── 4. Which read answers for which write ──────────────────────────────────
{
  ok("a numeric row id is stripped to its collection", collectionOf("/api/riders/7") === "/api/riders");
  ok("a uuid is too", collectionOf("/api/riders/3f2504e0-4f89-11d3-9a0c-0305e82c3301") === "/api/riders");
  ok("a mongo id is too", collectionOf("/api/riders/507f1f77bcf86cd799439011") === "/api/riders");
  ok("a cuid is too", collectionOf("/api/riders/ckxyz1234567890abcdefghij") === "/api/riders");
  ok("a path with no row id is left alone", collectionOf("/api/riders") === "/api/riders");
  ok("a word is not mistaken for an id", collectionOf("/api/riders/active") === "/api/riders/active");

  seq = 0;
  const byId = checkPersistence([
    put("/api/riders/7", { city: "Karachi" }),
    get("/api/riders/7", { id: 7, city: "Karachi" }),
  ]);
  ok("a by-id read confirms a by-id update", byId.confirmed === 1);

  seq = 0;
  const viaList = checkPersistence([
    put("/api/riders/7", { city: "Karachi" }),
    get("/api/riders", [{ id: 7, city: "Karachi" }]),
  ]);
  ok("and so does a read of the collection it belongs to", viaList.confirmed === 1);

  seq = 0;
  const otherCollection = checkPersistence([
    post("/api/riders", { name: "Ali Raza" }),
    get("/api/shifts", []),
  ]);
  ok("an unrelated collection's list is never used to judge a write",
     otherCollection.findings.length === 0 && otherCollection.neverReadBack.length === 1);

  seq = 0;
  const repaired = checkPersistence([
    post("/api/riders", { name: "Ali Raza" }),
    get("/api/riders", []),
    get("/api/riders", [{ name: "Ali Raza" }]),
  ]);
  ok("the NEWEST read wins, so a later repair is not reported as a failure",
     repaired.confirmed === 1 && repaired.findings.length === 0);
}

// ── 5. Telling an empty list from no list at all ───────────────────────────
{
  ok("a bare empty array is an empty list", JSON.stringify(listOf([])) === "[]");
  ok("an empty list nested under a wrapper key is too", JSON.stringify(listOf({ data: [] })) === "[]");
  ok("rows are returned as rows", listOf({ items: [{ a: 1 }] })?.length === 1);
  ok("an object that is not a list reads as no list", listOf({ ok: true }) === null);
  ok("an array of strings is not a row list", listOf(["a", "b"]) === null);
}

// ── 6. The row the user reads ──────────────────────────────────────────────
{
  const base: ChecksInput = { checkPage: "pass", checkTypes: "pass", checkTests: "none" };
  type Persistence = NonNullable<NonNullable<ChecksInput["verification"]>["persistence"]>;
  const v = (over: Partial<Persistence>) => ({
    api: { called: true, mismatches: 0, endpointsMissed: 0 },
    authz: { called: true, openEndpoints: 0, probed: 2 },
    inputs: { called: true, findings: 0, probed: 2 },
    tenancy: { called: true, findings: 0 },
    persistence: { called: true, findings: 0, neverReadBack: 0, confirmed: 0, truncated: false, ...over },
  });
  const row = (over: Parameters<typeof v>[0]) =>
    buildChecksCard({ ...base, verification: v(over) }).rows.find((r) => r.id === "persistence");

  ok("a save that could not be read back again fails the row",
     row({ findings: 1 })?.status === "fail");
  ok("and the row says it in the user's words, not the tool's",
     /save|list/i.test(row({ findings: 1 })?.detail ?? "") &&
     row({ findings: 1 })?.label === "What you save comes back");
  ok("a save found again passes", row({ confirmed: 2 })?.status === "pass");
  ok("a save nobody read back is a SKIP, never a tick",
     row({ neverReadBack: 1 })?.status === "skip");
  ok("and that row refuses to claim the data stuck",
     /nothing here says it stuck/.test(row({ neverReadBack: 1 })?.detail ?? ""));
  ok("a confirmed save still admits the ones nothing re-read",
     /never re-read/.test(row({ confirmed: 1, neverReadBack: 2 })?.detail ?? ""));
  ok("a truncated recording gets NO row at all", row({ truncated: true, confirmed: 3 }) === undefined);
  ok("a tool nobody called gets no row either",
     buildChecksCard({
       ...base,
       verification: { ...v({}), persistence: { called: false, findings: 0, neverReadBack: 0, confirmed: 0, truncated: false } },
     }).rows.find((r) => r.id === "persistence") === undefined);
  ok("no row appears when there were no writes to judge", row({}) === undefined);

  // The shape this input arrives in is not always the shape the type says.
  // `build_outcome` is jsonb, and a row written by the build BEFORE this
  // member existed has the other four trackers and not this one. Declaring it
  // required made the card throw on exactly those rows, which is how this
  // case came to exist.
  const olderOutcome = { ...v({}) } as Record<string, unknown>;
  delete olderOutcome["persistence"];
  let threw = false;
  let rows: unknown[] = [];
  try {
    rows = buildChecksCard({ ...base, verification: olderOutcome as ChecksInput["verification"] }).rows;
  } catch { threw = true; }
  ok("an outcome stored before this tracker existed does not crash the card", !threw);
  ok("and it simply gets no persistence row",
     !threw && (rows as Array<{ id: string }>).every((r) => r.id !== "persistence"));
}

// ── 7. The report always states its limit ──────────────────────────────────
{
  seq = 0;
  const text = formatPersistenceReport(checkPersistence([
    post("/api/riders", { name: "Ali Raza" }),
    get("/api/riders", [{ name: "Ali Raza" }]),
  ]));
  ok("the limit is printed even on a clean report",
     /LIMIT:/.test(text) && /CANNOT confirm a row is in/.test(text), text);
  ok("and it says an unread write is unknown, not fine", /unknown, not fine/.test(text));
}

// ── 8. The wiring, end to end ──────────────────────────────────────────────
{
  const recorder = readFileSync("src/verify/traffic-recorder.ts", "utf8");
  ok("the recorder stamps the order it SAW each response", /seq: __lcSeq\+\+/.test(recorder));
  ok("and declares that counter", /let __lcSeq = 0/.test(recorder));
  ok("it records WHETHER there was a query string, never what was in it",
     /hadQuery = u\.search !== ""/.test(recorder) && !/u\.search\b(?!\s*!==)/.test(recorder.replace(/hadQuery = u\.search !== ""/, "")));
  ok("the cap is one exported constant, not a number in two places",
     /export const TRAFFIC_MAX_EXCHANGES = 60;/.test(recorder) &&
     /__LC_MAX_EXCHANGES = \$\{TRAFFIC_MAX_EXCHANGES\}/.test(recorder));

  const round = parseExchangeList([
    { method: "POST", path: "/api/riders", status: 201, seq: 3, hadQuery: false },
    { method: "GET", path: "/api/riders", status: 200, seq: "nope" },
  ]);
  ok("the parser carries both across", round[0]?.seq === 3 && round[0]?.hadQuery === false);
  ok("and drops a bad order rather than substituting the array index",
     round[1]?.seq === undefined);

  const api = readFileSync("src/agents/tools/check-api.ts", "utf8");
  ok("check_api runs it on the traffic it already has", /checkPersistence\(exchanges\)/.test(api));
  ok("and a throw there cannot lose the rest of the report",
     /SAVED DATA READ BACK: could not be worked out this time/.test(api));

  const dispatcher = readFileSync("src/agents/dispatcher.ts", "utf8");
  ok("the dispatcher creates the tracker",
     /persistence: \{ called: false, findings: 0, neverReadBack: 0, confirmed: 0, truncated: false \}/.test(dispatcher));

  const schema = readFileSync("src/db/schema.ts", "utf8");
  ok("the outcome can carry it", /neverReadBack: number;/.test(schema));
  ok("and records WHY it is counted apart from findings",
     /a write nothing read back is unknown, not a fault/.test(schema));
}

console.log(failures === 0 ? "\nAll persistence cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
