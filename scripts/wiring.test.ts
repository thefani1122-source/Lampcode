/**
 * Cases for the wiring analyser. Run by `npm test`.
 *
 * The property these protect is PRECISION, the same as the dead-code cases but
 * for the opposite reason. There, a false positive deletes working code. Here, a
 * false positive sends a repair dispatch to rewrite an element that was already
 * correct — and a repair that changes working code is a regression, not a fix.
 *
 * So most of what follows asserts that something which LOOKS hollow is left
 * alone: a button receiving its handler from a parent, a bare button inside a
 * form (which submits it by default), a link to a declared route, a fetch whose
 * backend mounts the same path under a prefix.
 */

import { readFileSync } from "node:fs";
import {
  findWiringGaps,
  tallyWiringGaps,
  repairableGaps,
  formatWiringGaps,
  formatWiringForUser,
  extractTags,
  handlerExpressions,
  isDeadHandler,
  tagAttributes,
  normalizeRoute,
  declaredRoutes,
  linkTargets,
  backendEndpoints,
  requestedEndpoints,
  maskLiterals,
} from "../src/verify/wiring.js";
import type { WiringFinding, WiringKind } from "../src/verify/wiring.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}
// `detail` is printed only on failure. It used to be absent while ten call
// sites passed one anyway: TypeScript would have said so, but this file is
// checked by `npm run typecheck`, not by `tsc -p tsconfig.json`, and the
// evidence those calls meant to show was being dropped on the floor.
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const kinds = (files: Record<string, string>) =>
  findWiringGaps(files).map((f) => f.kind).sort();

// ── tag extraction ───────────────────────────────────────────────────────────
// A regex for `<button[^>]*>` cuts both of these tags in half, and then every
// attribute test downstream reads a fragment of a tag.

const tags = (code: string, name: string) =>
  extractTags(code, name).map((t) => t.source);

check(
  "extractTags: a > inside a braced expression does not end the tag",
  tags(`<button onClick={() => setN(n > 1)}>Go</button>`, "button"),
  [`<button onClick={() => setN(n > 1)}>`],
);

check(
  "extractTags: a > inside a string does not end the tag",
  tags(`<button title="a > b">x</button>`, "button"),
  [`<button title="a > b">`],
);

check(
  "extractTags: a bare tag, with where it starts",
  extractTags(`<div><button>Save</button></div>`, "button"),
  [{ source: `<button>`, index: 5 }],
);

check(
  "extractTags: does not match a longer tag name",
  tags(`<buttonish /><FormField />`, "button").length + tags(`<FormField />`, "form").length,
  0,
);

// ── handlers injected by an asChild parent ───────────────────────────────────
// Measured against 93 hand-written files: the two false positives the rules
// produced were both this, a <button> inside <DropdownMenuTrigger asChild>,
// where Radix clones the child and injects onClick. The template ships shadcn,
// so generated apps are full of them.

check(
  "a button inside an asChild trigger is left alone",
  kinds({
    "src/Menu.tsx":
      `export function M() { return <DropdownMenu><DropdownMenuTrigger asChild>` +
      `<button className="x">Open</button>` +
      `</DropdownMenuTrigger></DropdownMenu>; }`,
  }),
  [],
);

// …but the skip must not leak onto the next control in the file. The same probe
// found a genuinely dead button a few hundred characters after a real trigger,
// and a file-wide asChild test would have hidden it.
check(
  "a bare button AFTER a closed asChild trigger is still reported",
  kinds({
    "src/Menu.tsx":
      `export function M() { return <div><DropdownMenuTrigger asChild>` +
      `<button>Open</button>` +
      `</DropdownMenuTrigger>` +
      `<button title="Switch project">Switch</button>` +
      `</div>; }`,
  }),
  ["button-no-handler"],
);

// ── attribute names ──────────────────────────────────────────────────────────
// Both of these were real bugs in the first version of the scanner. Requiring a
// following `=` made `<button disabled>` read as having no attributes, so it was
// reported as unwired. Not stripping values made a name inside a string count,
// so a labelled button was skipped as already wired.

check(
  "tagAttributes: a bare boolean attribute counts",
  tagAttributes(`<button disabled>`),
  ["disabled"],
);

check(
  "tagAttributes: a name inside a string does not",
  tagAttributes(`<button title="onClick demo">`),
  ["title"],
);

check(
  "tagAttributes: a braced value is not mined for names",
  tagAttributes(`<button onClick={() => onSubmitSomething()}>`),
  ["onClick"],
);

// ── handler expressions ──────────────────────────────────────────────────────

check(
  "handlerExpressions: nested braces are kept whole",
  handlerExpressions(`<button onClick={() => { setOpen(!open); }}>x</button>`),
  [{ name: "onClick", expr: `() => { setOpen(!open); }` }],
);

check(
  "handlerExpressions: several handlers on one element",
  handlerExpressions(`<input onChange={a} onBlur={b} />`).map((h) => h.name),
  ["onChange", "onBlur"],
);

// ── dead handler classification ──────────────────────────────────────────────

for (const dead of [
  `() => {}`,
  `(e) => {}`,
  `e => {}`,
  `async () => {}`,
  `() => {   }`,
  `() => void 0`,
  `() => undefined`,
  `function () {}`,
  `() => { console.log("clicked") }`,
  `() => { console.log(a); console.log(b); }`,
]) {
  ok(`isDeadHandler: ${dead}`, isDeadHandler(dead));
}

for (const live of [
  `handleClick`,
  `() => setOpen(true)`,
  `() => { setOpen(true); }`,
  `() => { alert("saved") }`,
  `(e) => { e.preventDefault(); save(); }`,
  `async () => { await save(); }`,
  `() => navigate("/todos")`,
]) {
  ok(`isDeadHandler leaves alone: ${live}`, !isDeadHandler(live));
}

// A named handler that happens to be empty is a MISSED finding on purpose:
// judging it means resolving the identifier, which this module does not do.
check(
  "a handler passed by name is never judged, even when its body is empty",
  kinds({
    "src/Thing.tsx":
      `function noop() {}\n` +
      `export function Thing() { return <button onClick={noop}>Go</button>; }\n`,
  }),
  [],
);

// ── buttons ──────────────────────────────────────────────────────────────────

check(
  "a bare button is reported",
  kinds({ "src/Bar.tsx": `export function Bar() { return <div><button>Save</button></div>; }` }),
  ["button-no-handler"],
);

check(
  "a button with an onClick is not",
  kinds({ "src/Bar.tsx": `export function Bar() { return <button onClick={save}>Save</button>; }` }),
  [],
);

check(
  "a button forwarding props from a wrapper is not",
  kinds({ "src/Btn.tsx": `export function Btn(props) { return <button {...props}>x</button>; }` }),
  [],
);

check(
  "a disabled button is not",
  kinds({ "src/Bar.tsx": `export function Bar() { return <button disabled>Save</button>; }` }),
  [],
);

// A bare <button> inside a form submits it — reporting it would be wrong, and
// the fix would attach a handler that double-submits. The whole file is skipped
// because finding the form boundary needs a parser.
check(
  "a bare button in a file containing a form is left alone",
  kinds({
    "src/Form.tsx":
      `export function F() { return <form onSubmit={save}><button>Save</button></form>; }`,
  }),
  [],
);

check(
  "a type=submit button outside a form is not reported",
  kinds({
    "src/Bar.tsx": `export function Bar() { return <button type="submit">Go</button>; }`,
  }),
  [],
);

// ── a dead handler is reported once, not twice ───────────────────────────────
// The element has an onClick, so the button rule must stay quiet and let the
// handler rule own the finding.
check(
  "an empty onClick yields exactly one finding",
  kinds({
    "src/Bar.tsx": `export function Bar() { return <button onClick={() => {}}>Save</button>; }`,
  }),
  ["dead-handler"],
);

// ── forms ────────────────────────────────────────────────────────────────────

check(
  "a form with no onSubmit and no action is reported",
  kinds({ "src/F.tsx": `export function F() { return <form><input /></form>; }` }),
  ["form-no-submit"],
);

check(
  "a form with onSubmit is not",
  kinds({ "src/F.tsx": `export function F() { return <form onSubmit={go}><input /></form>; }` }),
  [],
);

// ── routes and links ─────────────────────────────────────────────────────────

check("normalizeRoute: express param", normalizeRoute("/api/todos/:id"), "/api/todos/*");
check("normalizeRoute: fastapi param", normalizeRoute("/api/todos/{id}"), "/api/todos/*");
check("normalizeRoute: template literal", normalizeRoute("/api/todos/${id}"), "/api/todos/*");
check("normalizeRoute: trailing slash", normalizeRoute("/api/todos/"), "/api/todos");
check("normalizeRoute: root", normalizeRoute("/"), "/");
check("normalizeRoute: query is dropped", normalizeRoute("/api/x?y=1"), "/api/x");

check(
  "declaredRoutes: jsx and object form",
  declaredRoutes(`<Route path="/todos" /> ... { path: "/rules" }`).sort(),
  ["/rules", "/todos"],
);

check(
  "linkTargets: internal only",
  linkTargets(
    `<Link to="/todos" /><a href="https://x.com" /><a href="#top" /><a href="mailto:a@b.c" />` +
    `<a href="relative" />`,
  ),
  ["/todos"],
);

const ROUTED = {
  "src/App.tsx":
    `import { WeekGrid } from "./WeekGrid";\n` +
    `export function App() { return <Routes>` +
    `<Route path="/" element={<WeekGrid />} />` +
    `<Route path="/shifts" element={<WeekGrid />} />` +
    `</Routes>; }\n`,
  "src/Nav.tsx":
    `export function Nav() { return <nav>` +
    `<Link to="/shifts">Shifts</Link>` +
    `<Link to="/rules">Rules</Link>` +
    `</nav>; }\n`,
};

check("a link to an undeclared route is reported", kinds(ROUTED), ["dead-link"]);

check(
  "and it names the path the user would click",
  findWiringGaps(ROUTED).find((f) => f.kind === "dead-link")?.symbol,
  "/rules",
);

// Without a route table there is nothing to compare against, and an app using
// anchors for in-page navigation would have every one of them reported.
check(
  "links are not checked in a project that declares no routes",
  kinds({ "src/Nav.tsx": `export function Nav() { return <a href="/rules">Rules</a>; }` }),
  [],
);

// ── frontend and backend disagreeing about the API ───────────────────────────

check(
  "backendEndpoints: hono/express and fastapi shapes",
  backendEndpoints(
    `app.get("/api/todos", h)\n` +
    `router.post("/api/todos/:id", h)\n` +
    `@app.delete("/api/todos/{id}")\n`,
  ).sort(),
  ["/api/todos", "/api/todos/:id", "/api/todos/{id}"],
);

check(
  "requestedEndpoints: string and template forms",
  requestedEndpoints('fetch("/api/todos"); fetch(`/api/todos/${id}`); axios.get("/api/stats")').sort(),
  ["/api/stats", "/api/todos", "/api/todos/${id}"],
);

// Both halves of a path mismatch are reported, and that is deliberate: the
// frontend calling a route that does not exist and the backend defining one
// nobody calls are the SAME bug seen from either end, and the pair is what
// identifies it as a mismatch rather than a missing feature. A repair that
// fixes one path clears both findings.
check(
  "a path mismatch is reported from both sides",
  kinds({
    "src/server/index.ts": `app.get("/api/todos", h)`,
    "src/List.tsx": `export function L() { return <div onClick={() => fetch("/api/shifts")} />; }`,
  }),
  ["missing-endpoint", "orphan-endpoint"],
);

check(
  "a fetch that matches is not",
  kinds({
    "src/server/index.ts": `app.get("/api/todos", h)`,
    "src/List.tsx": `export function L() { return <div onClick={() => fetch("/api/todos")} />; }`,
  }),
  [],
);

// The backend mounts its router under /api and so declares the bare path. Both
// spellings have to count or every correct full-stack app is reported.
check(
  "a backend route declared without the /api prefix still matches",
  kinds({
    "src/server/index.ts": `router.get("/todos", h)`,
    "src/List.tsx": `export function L() { return <div onClick={() => fetch("/api/todos")} />; }`,
  }),
  [],
);

check(
  "a path parameter matches a template literal call",
  kinds({
    "src/server/index.ts": "app.delete(\"/api/todos/:id\", h)",
    "src/List.tsx":
      "export function L() { return <div onClick={() => fetch(`/api/todos/${id}`)} />; }",
  }),
  [],
);

check(
  "an endpoint no frontend file calls is reported",
  kinds({
    "src/server/index.ts": `app.get("/api/todos", h)\napp.get("/api/stats", h)`,
    "src/List.tsx": `export function L() { return <div onClick={() => fetch("/api/todos")} />; }`,
  }),
  ["orphan-endpoint"],
);

// A frontend that makes no API calls at all is more likely unfinished than
// wrong about every endpoint, and reporting the whole backend is noise.
check(
  "the backend is not reported when the frontend calls nothing",
  kinds({
    "src/server/index.ts": `app.get("/api/todos", h)`,
    "src/List.tsx": `export function L() { return <div />; }`,
  }),
  [],
);

check(
  "fetches are not checked in a project with no backend",
  kinds({ "src/List.tsx": `export function L() { return <div onClick={() => fetch("/api/x")} />; }` }),
  [],
);

// ── a dev-only host baked into frontend code ─────────────────────────────────
// The one rule here that catches a bug invisible in the preview, because in the
// preview it WORKS: localhost:3001 resolves inside the sandbox and nowhere else,
// so the feature is live for exactly one viewer. A sibling of missing-endpoint
// and a different class — there the two halves disagree about the PATH; here
// they agree perfectly and the HOST is wrong.

check(
  "a hardcoded dev host in frontend code is reported",
  kinds({ "src/lib/api.ts": `export const get = () => fetch("http://localhost:3001/api/todos")` }),
  ["hardcoded-dev-host"],
);

check(
  "and it names the host so the fix is obvious",
  findWiringGaps({
    "src/lib/api.ts": `export const get = () => fetch("http://127.0.0.1:3001/api/todos")`,
  })[0]?.symbol,
  "http://127.0.0.1:3001",
);

check(
  "0.0.0.0 counts too",
  kinds({ "src/lib/api.ts": `export const u = "http://0.0.0.0:5173/x"` }),
  ["hardcoded-dev-host"],
);

// A CORS allow-list, a database URL and a bound address all name localhost
// legitimately, and none of them ships to a browser.
check(
  "a backend file naming localhost is left alone",
  kinds({
    "src/server/index.ts":
      `app.use(cors({ origin: "http://localhost:5173" }))\napp.get("/api/x", h)`,
    "src/List.tsx": `export function L() { return <div onClick={() => fetch("/api/x")} />; }`,
  }),
  [],
);

// vite.config.ts IS the proxy. The template owns it (BAKED_FILES) and it must
// never be reported.
check(
  "the baked vite config is left alone",
  kinds({
    "vite.config.ts": `export default { server: { proxy: { "/api": { target: "http://localhost:3001" } } } }`,
  }),
  [],
);

check(
  "a comment mentioning localhost is not a finding",
  kinds({ "src/lib/api.ts": `// talks to http://localhost:3001 in dev\nexport const x = 1` }),
  [],
);

check(
  "a bare port is not guessed at",
  kinds({ "src/lib/api.ts": `export const PORT_NOTE = "backend runs on :3001"` }),
  [],
);

check(
  "the same host twice in one file is one finding",
  kinds({
    "src/lib/api.ts":
      `fetch("http://localhost:3001/api/a")\nfetch("http://localhost:3001/api/b")`,
  }),
  ["hardcoded-dev-host"],
);

// The fix is single and obvious — route it through API_BASE — so unlike the two
// product-decision kinds, this one dispatches.
check(
  "a dev host is repairable",
  repairableGaps(
    findWiringGaps({ "src/lib/api.ts": `fetch("http://localhost:3001/api/a")` }),
  ).map((f) => f.kind),
  ["hardcoded-dev-host"],
);

// The instructed shape must not trip its own rule.
check(
  "the API_BASE pattern the prompt now asks for is clean",
  kinds({
    "src/lib/api.ts":
      `const API_BASE = import.meta.env.VITE_API_URL ?? ''\n` +
      `export const getTodos = () => fetch(API_BASE + '/api/todos')`,
  }),
  [],
);

// ── placeholder copy ─────────────────────────────────────────────────────────

check(
  "stub copy that shipped is reported",
  kinds({ "src/Rules.tsx": `export function R() { return <div>Coming soon</div>; }` }),
  ["placeholder-text"],
);

check(
  "ordinary copy is not",
  kinds({ "src/Rules.tsx": `export function R() { return <div>Shift rules</div>; }` }),
  [],
);

// ── scope ────────────────────────────────────────────────────────────────────

check("an empty project yields nothing", findWiringGaps({}), []);

check(
  "a test file is not analysed",
  kinds({ "src/App.test.tsx": `it("x", () => { render(<button>Save</button>); })` }),
  [],
);

check(
  "a non-JSX file is not scanned for elements",
  kinds({ "src/util.ts": `export const x = "<button>Save</button>";` }),
  [],
);

// ── tally and report ─────────────────────────────────────────────────────────

const HOLLOW = {
  "src/App.tsx":
    `export function App() { return <Routes><Route path="/" element={<H />} /></Routes>; }`,
  "src/H.tsx":
    `export function H() { return <div>` +
    `<button>Save</button>` +
    `<button onClick={() => {}}>Delete</button>` +
    `<Link to="/rules">Rules</Link>` +
    `<p>Coming soon</p>` +
    `</div>; }`,
};

const t = tallyWiringGaps(findWiringGaps(HOLLOW));
check("the tally counts dead handlers", t.deadHandlers, 1);
check("the tally counts bare buttons", t.bareButtons, 1);
check("the tally counts dead links", t.deadLinks, 1);
check("the tally counts placeholder copy", t.placeholders, 1);
check("the tally totals", t.total, 4);

// ── what a repair loop is allowed to act on ──────────────────────────────────
// The two left out are not the mild ones. They are the two whose fix is a
// product decision: an endpoint nothing calls is fixed by building its UI or by
// deleting it, which are opposite outcomes, and "coming soon" is fixed by
// building the feature. Dispatching on either lets the loop choose for the user.

check(
  "the repairable set excludes the two that need a product decision",
  repairableGaps(
    findWiringGaps({
      "src/server/index.ts": `app.get("/api/todos", h)\napp.get("/api/stats", h)`,
      "src/H.tsx":
        `export function H() { return <div>` +
        `<button>Save</button>` +
        `<p>Coming soon</p>` +
        `<div onClick={() => fetch("/api/todos")} />` +
        `</div>; }`,
    }),
  ).map((f) => f.kind),
  ["button-no-handler"],
);

check(
  "and a clean project has nothing to repair",
  repairableGaps(findWiringGaps({ "src/H.tsx": `export function H() { return <div />; }` })),
  [],
);

const empty = tallyWiringGaps([]);
check("an empty tally is all zeroes", empty.total, 0);

const report = formatWiringGaps(findWiringGaps(HOLLOW));
ok("the report counts the findings", report.startsWith("4 thing(s)"));
ok("the report names the file", report.includes("src/H.tsx"));
ok(
  "the report forbids satisfying a finding by deleting the element",
  report.includes("Do not satisfy a finding by deleting the element"),
);
ok(
  "a clean project reports that it is clean",
  formatWiringGaps([]).includes("Nothing hollow found"),
);

// ── what the USER is told ────────────────────────────────────────────────────
// The repair loop deliberately declines two of the seven kinds, so those
// findings only exist for the user's next prompt. Unsaid, that design decision
// is indistinguishable from the check not working.

const gap = (kind: WiringKind, symbol: string): WiringFinding => ({
  kind,
  path: "src/H.tsx",
  symbol,
  detail: "irrelevant to the user-facing text",
});

check(
  "a clean build says nothing at all",
  formatWiringForUser([], 0),
  [],
);

check(
  "a build where everything was repaired says so, in the singular",
  formatWiringForUser([], 1),
  ["One control in the app wasn't connected to anything — I wired it up."],
);

check(
  "and in the plural",
  formatWiringForUser([], 3),
  ["3 controls in the app weren't connected to anything — I wired them up."],
);

// The two groups are different claims: one is our failure, the other is a
// question. They must not be blended into one list.
check(
  "what could not be fixed and what was declined are kept apart",
  formatWiringForUser(
    [gap("button-no-handler", "<button>"), gap("orphan-endpoint", "/api/stats")],
    2,
  ),
  [
    "2 controls in the app weren't connected to anything — I wired them up.",
    "I couldn't finish wiring everything. These still don't work:",
    "  • a button that isn't connected to anything",
    "And these I've left for you to decide:",
    "  • something the server can already do that nothing in the app uses yet",
    "Tell me which of these you want and I'll build it.",
  ],
);

// This exact line was wrong on the first write — built by patching a plural
// string, which produced "One thing things I've left".
check(
  "a single declined finding reads as singular",
  formatWiringForUser([gap("placeholder-text", "Coming soon")], 0),
  [
    "One thing I've left for you to decide:",
    '  • a section that still says it\'s "coming soon" instead of being built',
    "Tell me which of these you want and I'll build it.",
  ],
);

check(
  "several declined findings read as plural",
  formatWiringForUser(
    [gap("placeholder-text", "Coming soon"), gap("orphan-endpoint", "/api/stats")],
    0,
  )[0],
  "A few things I've left for you to decide:",
);

// The hardest one to word: the user is looking at a preview where this WORKS,
// so the line has to explain that it works only here, without naming a host or
// a file.
check(
  "a dev host is explained as preview-only, in the user's terms",
  formatWiringForUser([gap("hardcoded-dev-host", "http://localhost:3001")], 0),
  [
    "I couldn't finish wiring everything. These still don't work:",
    "  • a part of the app that only works on this preview and would break for anyone else",
    "Tell me which of these you want and I'll build it.",
  ],
);

// A route path is the one symbol here already in the user's language — they
// asked for that page by name.
check(
  "a dead link names the page the user asked for",
  formatWiringForUser([gap("dead-link", "/rules")], 0)[1],
  "  • a link to a page that doesn't exist (/rules)",
);

check(
  "but not when there are too many to read",
  formatWiringForUser(
    ["/a", "/b", "/c", "/d"].map((p) => gap("dead-link", p)),
    0,
  )[1],
  "  • 4 links to pages that don't exist",
);

// No file path and no code identifier may reach the user. The same split the
// completion audit had to make after its card was pulled for talking like a
// maintainer.
ok(
  "nothing shown to the user names a file or an identifier",
  formatWiringForUser(
    [
      gap("dead-handler", "onClick"),
      gap("missing-endpoint", "/api/shifts"),
      gap("placeholder-text", "Coming soon"),
    ],
    1,
  ).every((l) => !l.includes("src/") && !l.includes(".tsx") && !l.includes("onClick")),
);

// ── a real shape: the ROTA failure, one level down ────────────────────────────
// Four views written, imported, routed — and every control inside them inert.
// Every gate we have passes this: it renders, it type-checks, and a test that
// imports the rule engine directly passes whether or not any of this is wired.
const ROTA_LIKE = {
  "src/App.tsx":
    `import { WeekGrid } from "./views/WeekGrid";\n` +
    `export function App() { return <Routes>` +
    `<Route path="/" element={<WeekGrid />} />` +
    `</Routes>; }\n`,
  "src/views/WeekGrid.tsx":
    `export function WeekGrid() {\n` +
    `  return (<div>\n` +
    `    <button onClick={() => {}}>Publish</button>\n` +
    `    <Link to="/conflicts">Conflicts</Link>\n` +
    `  </div>);\n` +
    `}\n`,
};

check(
  "the hollow-app shape is caught in full",
  kinds(ROTA_LIKE),
  ["dead-handler", "dead-link"],
);

// ── The prompt has to ASK for what this file measures ───────────────────────
// Asked by the owner 2026-10-23: the original idea was "analyse the request,
// then build a product where every function, every page, every button works".
// Half of it survived — the prompt says "no coming soon sections" and "build
// COMPLETE apps" — and that half is about how MANY features there are.
//
// This file measures seven ways a control can render and do nothing, and the
// prompt named roughly two of them. We were checking afterwards for something
// we never asked for up front, which is the drift this repo keeps finding.
{
  const prompt = readFileSync(new URL("../src/agents/prompt-builder.ts", import.meta.url), "utf8");
  const asks = (what: string, needle: string): void =>
    ok(`the prompt asks for: ${what}`, prompt.includes(needle));

  ok("the prompt prioritizes the requested workflow without scope inflation", prompt.includes("Don't inflate scope with unrelated sections"));
  ok("the prompt distinguishes sample data from connected production data", prompt.includes("connected production data"));
  ok("the prompt keeps visible controls tied to the requested workflow", prompt.includes("without adding controls or features the product doesn't need"));
}

// ── MARKUP THAT DOES NOT RENDER, 2026-12-02 ───────────────────────────────
// Rules 1-3 scan for structure, and their input kept string contents verbatim,
// so a <button> written inside a template literal was analysed as if it
// rendered. Measured before the fix: the identical markup produced one
// `dead-handler` finding in real JSX and one inside a template string. That
// kind is repairable, so the phantom did not merely misreport — it sent a
// repair dispatch to "fix" an onClick inside a prompt or a doc example.
{
  const markup = 'export const Bad = () => <button onClick={() => {}}>Go</button>;';
  const kinds = (files: Record<string, string>) => findWiringGaps(files).map((f) => f.kind);

  check("real markup with an empty handler is still reported",
    kinds({ "src/App.tsx": markup + "\n" }), ["dead-handler"]);

  check("the same markup inside a template literal is NOT reported",
    kinds({
      "src/App.tsx": "export const App = () => <div>ok</div>;\nconst DOC = `\n  " + markup + "\n`;\nexport const d = DOC;\n",
    }), []);

  // stripComments does not recognise regex literals, so a regex containing a
  // quote used to desynchronise its string tracking and leave the next line's
  // comment behind as code. Masking removes the stray quote first.
  check("markup in a comment after a quote-bearing regex is NOT reported",
    kinds({
      "src/App.tsx": [
        "export const App = () => <div>ok</div>;",
        "export const R = /@app\\s*\\(\\s*['\"`]([^'\"`]+)['\"`]/g;",
        "// " + markup,
      ].join("\n") + "\n",
    }), []);

  // The rules that legitimately read string CONTENTS must keep working: this
  // was the first over-reach, which blanked every rule's input and broke 14
  // cases at once.
  // A router is required: with no declared routes there is no set to compare
  // against and the rule correctly stays quiet. Checked, after a first version
  // of this case asserted ["dead-link"] on a single file and was simply wrong.
  check("a link to an undeclared route is still found inside its href string",
    kinds({
      "src/router.tsx": 'export const r = [<Route path="/" />, <Route path="/about" />];\n',
      "src/App.tsx": 'export const App = () => <a href="/nowhere">x</a>;\n',
    }),
    ["dead-link"]);

  // And the second over-reach: a JSX attribute's value is markup, not code
  // hidden in a string. Blanking it reported a submit button that HTML already
  // makes work.
  check("a type=submit button is still recognised through its attribute value",
    kinds({ "src/App.tsx": 'export const App = () => <button type="submit">Go</button>;\n' }),
    []);
}

// maskLiterals itself: indices downstream depend on these two properties.
{
  const src = 'const a = "hello";\nconst b = `x ${1} y`;\nconst c = <p>it\'s fine</p>;\n';
  const masked = maskLiterals(src, "src/X.tsx");
  check("masking preserves length, so every index stays valid", masked.length, src.length);
  check("masking preserves newlines, so line numbers stay valid",
    masked.split("\n").length, src.split("\n").length);
  ok("a string's contents are blanked", !masked.includes("hello"));
  ok("JSX text is NOT blanked — a quote in it is not a string opening",
     masked.includes("it's fine"),
     `got: ${JSON.stringify(masked)}`);
  // The `${` and `}` are part of the template's own tokens and are blanked with
  // them; what must survive is the EXPRESSION between them, which is real code.
  ok("a template's substitution expression survives as code",
     /const b =\s+1\s+;/.test(masked),
     `got: ${JSON.stringify(masked)}`);
}

// The property that makes the above matter: JSX written inside a substitution
// is real JSX and must still be analysed.
{
  const inSubstitution =
    'export const App = () => <div>{`${(<button onClick={() => {}} />)}`}</div>;\n';
  check("real JSX inside a ${} substitution is still analysed",
    findWiringGaps({ "src/App.tsx": inSubstitution }).map((f) => f.kind),
    ["dead-handler"]);
}

// A file mid-edit must degrade to the previous behaviour, not to nothing.
{
  const broken = "export const App = () => <div>\nconst oops = (";
  ok("unparseable text is returned unchanged rather than emptied",
     maskLiterals(broken, "src/App.tsx") === broken);
}

console.log(failures === 0 ? "\nAll wiring cases passed." : `\n${failures} case(s) failed.`);
if (failures > 0) process.exit(1);
