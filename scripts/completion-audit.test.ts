/**
 * Cases for the completion audit's pure parts. Run by `npm test`.
 *
 * What these protect is one property: the audit may only move a requirement OFF
 * `unverified` by naming evidence that can be checked against the real file
 * list. Everything else — a missing entry, an unknown status, a confident
 * "proven" citing a file that does not exist, an unparseable reply — must come
 * back `unverified`.
 *
 * That matters more than the usual parser case. The audit's whole reason for
 * existing is Finding 4: a build rendered, type-checked, passed its own tests
 * and shipped no persistence over a prompt that said "Notes persist". If this
 * parser can be talked into "proven" by a model that invents a filename, the
 * audit becomes a second voice agreeing with the builder, which is worse than
 * having no audit at all — it would carry the authority of an outside check.
 */

import {
  parseCriteria,
  parseVerdicts,
  tallyVerdicts,
  discountFakedEvidence,
  unverifiedAudit,
  formatAuditForUser,
  formatCriteriaForUser,
  formatAcceptanceCriteriaForBuild,
  formatFilesForAudit,
  auditCompletion,
  GATE_CITATIONS,
} from "../src/verify/completion-audit.js";
import type { AcceptanceCriterion } from "../src/db/schema.js";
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

// ── parseCriteria ────────────────────────────────────────────────────────────

check(
  "parseCriteria: plain object",
  parseCriteria('{"criteria":[{"text":"Notes persist","kind":"data"}]}'),
  [{ id: "R1", text: "Notes persist", kind: "data" }],
);

check(
  "parseCriteria: ```json fence and surrounding prose",
  parseCriteria('Here you go:\n```json\n{"criteria":[{"text":"Cmd+Z undoes","kind":"behaviour"}]}\n```\nHope that helps.'),
  [{ id: "R1", text: "Cmd+Z undoes", kind: "behaviour" }],
);

// Ids are renumbered, never trusted. A model that repeats "R1" would otherwise
// make two criteria collide in the verdict map and one would vanish silently —
// the one failure mode this module must not have.
check(
  "parseCriteria: duplicate model ids are renumbered, not collided",
  parseCriteria('{"criteria":[{"id":"R1","text":"A"},{"id":"R1","text":"B"},{"id":"R9","text":"C"}]}')
    .map((c) => c.id),
  ["R1", "R2", "R3"],
);

check(
  "parseCriteria: unknown kind falls back to behaviour",
  parseCriteria('{"criteria":[{"text":"X","kind":"vibes"}]}')[0]?.kind,
  "behaviour",
);

check(
  "parseCriteria: missing kind falls back to behaviour",
  parseCriteria('{"criteria":[{"text":"X"}]}')[0]?.kind,
  "behaviour",
);

check(
  "parseCriteria: blank and non-string text dropped",
  parseCriteria('{"criteria":[{"text":"  "},{"text":7},{"text":"real"}]}').length,
  1,
);

check(
  "parseCriteria: same text twice is one criterion",
  parseCriteria('{"criteria":[{"text":"Notes persist"},{"text":"notes PERSIST"}]}').length,
  1,
);

check("parseCriteria: empty string", parseCriteria(""), []);
check("parseCriteria: prose with no JSON", parseCriteria("I could not do that."), []);
check("parseCriteria: malformed JSON", parseCriteria('{"criteria":[{"text":'), []);
check("parseCriteria: criteria not an array", parseCriteria('{"criteria":"lots"}'), []);
check("parseCriteria: wrong top-level key", parseCriteria('{"requirements":[{"text":"X"}]}'), []);

check(
  "parseCriteria: capped at 36",
  parseCriteria(
    JSON.stringify({ criteria: Array.from({ length: 40 }, (_, i) => ({ text: `req ${i}` })) }),
  ).length,
  36,
);

// A realistic multi-feature prompt should not lose requirements at the old
// eighteen-criterion ceiling.
{
  const stats = { dropped: 0 };
  const criteria = parseCriteria(
    JSON.stringify({ criteria: Array.from({ length: 32 }, (_, i) => ({ text: `taskflow requirement ${i + 1}` })) }),
    stats,
  );
  check("parseCriteria: retains a TaskFlow-sized 32-requirement prompt", criteria.length, 32);
  check("parseCriteria: a 32-requirement prompt drops nothing", stats.dropped, 0);
}

// What the cap discards has to be countable, or `unverified === 0` reads as
// full coverage over a prompt whose later requirements were never audited.
{
  const stats = { dropped: 0 };
  parseCriteria(
    JSON.stringify({ criteria: Array.from({ length: 40 }, (_, i) => ({ text: `req ${i}` })) }),
    stats,
  );
  check("parseCriteria: the cap reports how many it dropped", stats.dropped, 4);
}

{
  const stats = { dropped: 0 };
  parseCriteria(
    JSON.stringify({ criteria: Array.from({ length: 36 }, (_, i) => ({ text: `req ${i}` })) }),
    stats,
  );
  check("parseCriteria: exactly at the cap drops nothing", stats.dropped, 0);
}

{
  const stats = { dropped: 0 };
  parseCriteria(JSON.stringify({ criteria: [{ text: "only one" }] }), stats);
  check("parseCriteria: under the cap drops nothing", stats.dropped, 0);
}

{
  // Blanks and duplicates past the cap are not lost requirements, so counting
  // them would overstate the gap as surely as ignoring real ones understates it.
  const stats = { dropped: 0 };
  parseCriteria(
    JSON.stringify({
      criteria: [
        ...Array.from({ length: 36 }, (_, i) => ({ text: `req ${i}` })),
        { text: "   " },
        { text: 7 },
        { text: "REQ 0" },
        { text: "a genuinely new one" },
      ],
    }),
    stats,
  );
  check("parseCriteria: past the cap, only real new criteria count as dropped", stats.dropped, 1);
}

// ── parseVerdicts: the fail-closed property ──────────────────────────────────

const CRITERIA: AcceptanceCriterion[] = [
  { id: "R1", text: "Notes persist across reloads", kind: "data" },
  { id: "R2", text: "Cmd+Z undoes the last edit", kind: "behaviour" },
];
const PATHS = ["src/App.tsx", "src/lib/storage.ts", "src/lib/storage.test.ts"];

check(
  "parseVerdicts: proven with a real file stands",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"proven","evidence":"src/lib/storage.ts","note":"writes on change"},{"id":"R2","status":"unverified","evidence":"","note":"no handler"}]}',
    CRITERIA,
    PATHS,
  ).map((v) => [v.id, v.status]),
  [["R1", "proven"], ["R2", "unverified"]],
);

// The case that matters most. A model justifying itself with a file it never
// saw must not thereby mark a missing requirement as done.
check(
  "parseVerdicts: proven citing a file that does not exist is downgraded",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"proven","evidence":"src/lib/persistence.ts","note":"handles it"}]}',
    CRITERIA,
    PATHS,
  )[0],
  {
    id: "R1",
    status: "unverified",
    evidence: "",
    note: 'claimed proven citing "src/lib/persistence.ts", which is not in this project',
  },
);

check(
  "parseVerdicts: proven with no evidence is downgraded",
  parseVerdicts('{"verdicts":[{"id":"R1","status":"proven","evidence":"","note":"it is there"}]}', CRITERIA, PATHS)[0]
    ?.status,
  "unverified",
);

// ── the gate names, which are the auditor's prompt and its allow-list ───────
// Driven from the exported constant, not from a literal: a literal here is a
// THIRD copy of the same string, and the thing being prevented is two copies
// drifting. The day a name changes, these cases follow it; the day the prompt
// stops using the constant, the source case below goes red.
for (const name of Object.values(GATE_CITATIONS)) {
  check(
    `parseVerdicts: the gate name "${name}" is acceptable evidence`,
    parseVerdicts(
      `{"verdicts":[{"id":"R1","status":"proven","evidence":"${name}"}]}`,
      CRITERIA,
      PATHS,
    )[0]?.status,
    "proven",
  );
}

check(
  "parseVerdicts: an invented gate name is not",
  parseVerdicts('{"verdicts":[{"id":"R1","status":"proven","evidence":"check_persistence"}]}', CRITERIA, PATHS)[0]
    ?.status,
  "unverified",
);

// The three tools were deleted on 2026-12-09. Nothing in the prompt invites
// these names any more, so a verdict citing one is citing something it was
// never shown — which is the same thing as an invented name.
for (const gone of ["check_page", "check_types", "run_tests"]) {
  check(
    `parseVerdicts: the deleted tool name "${gone}" is not evidence`,
    parseVerdicts(
      `{"verdicts":[{"id":"R1","status":"proven","evidence":"${gone}"}]}`,
      CRITERIA,
      PATHS,
    )[0]?.status,
    "unverified",
  );
}

check(
  "the gate names do not name a tool that no longer exists",
  Object.values(GATE_CITATIONS).some((n) => /^(check_page|check_types|run_tests)$/.test(n)),
  false,
);
check("there are three of them", Object.values(GATE_CITATIONS).length, 3);
check(
  "and they are distinct",
  new Set(Object.values(GATE_CITATIONS)).size,
  3,
);

check(
  "parseVerdicts: path:line and a leading ./ still resolve",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"proven","evidence":"./src/lib/storage.ts:42"}]}',
    CRITERIA,
    PATHS,
  )[0]?.status,
  "proven",
);

check(
  "parseVerdicts: several citations, one real, is enough",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"proven","evidence":"src/nope.ts, src/lib/storage.ts"}]}',
    CRITERIA,
    PATHS,
  )[0]?.status,
  "proven",
);

// ── contradicted has to be corroborated ─────────────────────────────────────
// Measured on a real build, 2026-10-07: the auditor reported in precise detail
// that NotesView named-imported a component which "only has export default",
// that the prop names disagreed, and that markdownToHtml was never called. All
// three were false. The file has a named export, the prop matches, and the
// function is called inside it — and check_page, check_types and run_tests had
// all passed. Nothing could tell that verdict apart from a real one, and the
// user would have been shown "NOT DONE" over working code.
//
// So a complaint must quote the line it is complaining about, and the quote is
// looked up in the real file. These cases are that false positive, kept as a
// regression.
const PROJECT = {
  "src/App.tsx": "export default function App() { return null }",
  "src/components/Preview.tsx":
    "import { markdownToHtml } from '../lib/markdown'\nexport function Preview({ note }: { note: Note }) {\n  const html = markdownToHtml(note.content)\n  return <div>{html}</div>\n}",
  "src/lib/storage.ts": "export const loadNotes = () => JSON.parse(localStorage.getItem('n') ?? '[]')",
};
const P_CRITERIA: AcceptanceCriterion[] = [
  { id: "R1", text: "Shows a markdown preview beside the editor", kind: "visual" },
];

check(
  "parseVerdicts: the real false positive is downgraded, not shown as NOT DONE",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/components/Preview.tsx","quote":"export default function Preview","note":"only has export default, so the named import fails"}]}',
    P_CRITERIA,
    PROJECT,
  )[0]?.status,
  "unverified",
);

check(
  "parseVerdicts: a contradicted claim whose quote IS in the file stands",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/components/Preview.tsx","quote":"export function Preview({ note }: { note: Note })","note":"renders the raw string, not parsed markdown"}]}',
    P_CRITERIA,
    PROJECT,
  )[0]?.status,
  "contradicted",
);

// The model retypes what it read; it will not reproduce indentation or line
// wrapping, so matching has to ignore whitespace or the check rejects honest
// complaints and the feature is useless.
check(
  "parseVerdicts: a quote matches across reflowed whitespace",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/components/Preview.tsx","quote":"const html  =   markdownToHtml(note.content)","note":"x"}]}',
    P_CRITERIA,
    PROJECT,
  )[0]?.status,
  "contradicted",
);

// ── an absence is as checkable as a presence ────────────────────────────────
// Measured on the ROTA build, 2026-10-07: every one of the audit's seven
// non-proven verdicts was the same TRUE finding — App.tsx imports none of the
// four views the user asked for — and the quote rule downgraded four of them.
// Correctly by its own logic: they assert an absence, and you cannot quote a
// line that is not there. So the rule was discarding exactly the class of
// finding that matters most, because "X is missing" is what a forgotten
// requirement looks like.
const ABSENCE_PROJECT = {
  "src/App.tsx": "import ShiftForm from './components/ShiftForm'\nexport default function App() { return <ShiftForm /> }",
  "src/views/ConflictsReport.tsx": "export default function ConflictsReport() { return <ul /> }",
};
const ABSENCE_CRITERIA: AcceptanceCriterion[] = [
  { id: "R1", text: "The conflicts report lists every violation", kind: "visual" },
];

check(
  "parseVerdicts: a verified absence corroborates a contradicted verdict",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/App.tsx","missing":"ConflictsReport","note":"written but never routed"}]}',
    ABSENCE_CRITERIA,
    ABSENCE_PROJECT,
  )[0]?.status,
  "contradicted",
);
// A model cannot fabricate an absence the file contradicts.
check(
  "parseVerdicts: claiming something is missing when it IS there is downgraded",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/App.tsx","missing":"ShiftForm","note":"never imported"}]}',
    ABSENCE_CRITERIA,
    ABSENCE_PROJECT,
  )[0]?.status,
  "unverified",
);
// A phrase is not checkable, and allowing one would let a model corroborate
// anything by describing it vaguely enough.
check(
  "parseVerdicts: a phrase rather than an identifier does not corroborate",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/App.tsx","missing":"any routing for the views","note":"x"}]}',
    ABSENCE_CRITERIA,
    ABSENCE_PROJECT,
  )[0]?.status,
  "unverified",
);
check(
  "parseVerdicts: an absence claim about a file that is not in the set proves nothing",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/Nope.tsx","missing":"ConflictsReport","note":"x"}]}',
    ABSENCE_CRITERIA,
    ABSENCE_PROJECT,
  )[0]?.status,
  "unverified",
);

check(
  "parseVerdicts: contradicted with no quote at all is downgraded",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/components/Preview.tsx","note":"feels wrong"}]}',
    P_CRITERIA,
    PROJECT,
  )[0]?.status,
  "unverified",
);

// A quote short enough to appear in any file proves nothing — "}" would pass.
check(
  "parseVerdicts: a too-short quote does not corroborate",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/components/Preview.tsx","quote":"return","note":"x"}]}',
    P_CRITERIA,
    PROJECT,
  )[0]?.status,
  "unverified",
);

check(
  "parseVerdicts: a quote found in a DIFFERENT file than the one cited does not count",
  parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/components/Preview.tsx","quote":"export const loadNotes = () => JSON.parse","note":"x"}]}',
    P_CRITERIA,
    PROJECT,
  )[0]?.status,
  "unverified",
);

// The downgrade keeps the complaint visible: something made the auditor stop,
// and the user should see that nobody has shown this works.
ok(
  "parseVerdicts: a downgraded complaint still carries what was reported",
  (parseVerdicts(
    '{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/components/Preview.tsx","note":"only has export default"}]}',
    P_CRITERIA,
    PROJECT,
  )[0]?.note ?? "").includes("only has export default"),
);

// Paths-only callers (every stored run from before contents were passed, and
// the cases above) cannot corroborate anything, and must fail safe.
check(
  "parseVerdicts: with paths only, a contradicted claim cannot be corroborated",
  parseVerdicts('{"verdicts":[{"id":"R1","status":"contradicted","evidence":"src/App.tsx","quote":"whatever it says here"}]}', CRITERIA, PATHS)[0]?.status,
  "unverified",
);

check(
  "parseVerdicts: a criterion the audit ignored is unverified",
  parseVerdicts('{"verdicts":[{"id":"R1","status":"proven","evidence":"src/App.tsx"}]}', CRITERIA, PATHS)[1],
  { id: "R2", status: "unverified", evidence: "", note: "the audit did not cover this" },
);

check(
  "parseVerdicts: an unknown status is unverified",
  parseVerdicts('{"verdicts":[{"id":"R1","status":"probably fine","note":"looks ok"}]}', CRITERIA, PATHS)[0]?.status,
  "unverified",
);

check(
  "parseVerdicts: unparseable reply leaves every criterion unverified",
  parseVerdicts("the model refused", CRITERIA, PATHS).map((v) => v.status),
  ["unverified", "unverified"],
);

check(
  "parseVerdicts: every criterion always gets exactly one verdict",
  parseVerdicts('{"verdicts":[{"id":"R1","status":"proven","evidence":"src/App.tsx"},{"id":"R7","status":"proven","evidence":"src/App.tsx"}]}', CRITERIA, PATHS)
    .map((v) => v.id),
  ["R1", "R2"],
);

check(
  "parseVerdicts: lowercase id from the model still matches",
  parseVerdicts('{"verdicts":[{"id":"r1","status":"proven","evidence":"src/App.tsx"}]}', CRITERIA, PATHS)[0]?.status,
  "proven",
);

// ── tally and the unverified-audit shape ─────────────────────────────────────

check(
  "tallyVerdicts counts the three states",
  tallyVerdicts([
    { id: "R1", status: "proven", evidence: "a", note: "" },
    { id: "R2", status: "unverified", evidence: "", note: "" },
    { id: "R3", status: "contradicted", evidence: "", note: "" },
    { id: "R4", status: "unverified", evidence: "", note: "" },
  ]),
  { proven: 1, contradicted: 1, unverified: 2 },
);

check(
  "unverifiedAudit: nothing is proven when the audit could not run",
  (() => {
    const a = unverifiedAudit(CRITERIA, "the audit could not run");
    return [a.proven, a.unverified, a.verdicts.length, a.verdicts[0]?.note];
  })(),
  [0, 2, 2, "the audit could not run"],
);

// ── formatAuditForUser ───────────────────────────────────────────────────────

check(
  "formatAuditForUser: a clean audit says so in one line",
  formatAuditForUser({
    criteria: CRITERIA,
    verdicts: [
      { id: "R1", status: "proven", evidence: "src/lib/storage.ts", note: "" },
      { id: "R2", status: "proven", evidence: "src/App.tsx", note: "" },
    ],
    proven: 2,
    contradicted: 0,
    unverified: 0,
    costUsd: 0.01,
  }),
  ["I checked all 2 things you asked for, and they're all there."],
);

const mixed = formatAuditForUser({
  criteria: CRITERIA,
  verdicts: [
    { id: "R1", status: "proven", evidence: "src/lib/storage.ts", note: "" },
    { id: "R2", status: "unverified", evidence: "", note: "no keyboard handler anywhere" },
  ],
  proven: 1,
  contradicted: 0,
  unverified: 1,
  costUsd: 0.01,
});

// The user must be able to read what is missing in their own words — the whole
// point is that "done" stops being said over an unproven requirement.
ok("formatAuditForUser: names the unverified requirement in the user's words",
  mixed.some((l) => l.includes("Cmd+Z undoes the last edit")));
// The auditor's NOTE is never shown. It is written for a maintainer — it names
// files, stores and exported functions — and showing it was the reason this
// output was pulled from the chat entirely on 2026-10-10. It stays in
// build_outcome.completionAudit, where the eval and triage read it.
ok("formatAuditForUser: the auditor's note is NOT shown to the user",
  !mixed.some((l) => l.includes("no keyboard handler")));
ok("formatAuditForUser: no jargon labels",
  !mixed.some((l) => l.includes("UNVERIFIED") || l.includes("NOT DONE")));
ok("formatAuditForUser: says how many of how many are there",
  mixed.some((l) => l.includes("1 of 2 are there")));
// A proven requirement is not listed: the list is what needs attention, and
// restating the passes would bury the one line that matters.
ok("formatAuditForUser: proven requirements are not listed",
  !mixed.some((l) => l.includes("Notes persist")));
// "couldn't confirm" and "missing" are genuinely different and users hear the
// second as the first, so the difference is spelled out in plain words.
ok("formatAuditForUser: explains that unconfirmed is not the same as broken",
  mixed.some((l) => l.includes("doesn't mean it's broken")));
ok("formatAuditForUser: tells the user what to do next",
  mixed.some((l) => /ask me/i.test(l)));

check(
  "formatAuditForUser: no criteria means no output at all",
  formatAuditForUser({ criteria: [], verdicts: [], proven: 0, contradicted: 0, unverified: 0, costUsd: 0 }),
  [],
);

// ── formatCriteriaForUser ──────────────────────────────────────────────────

check("generation checklist is empty when no requirements were extracted", formatAcceptanceCriteriaForBuild([]), "");

const generationChecklist = formatAcceptanceCriteriaForBuild(CRITERIA);
ok("generation checklist preserves ids and exact original wording",
  generationChecklist.includes("- [R1] (data) Notes persist across reloads") &&
  generationChecklist.includes("- [R2] (behaviour) Cmd+Z undoes the last edit"));
ok("generator is told UI placeholders are not end-to-end features",
  generationChecklist.includes("A screen, button, placeholder, mock row or unconnected helper"));
ok("business logic and persistence receive focused test guidance",
  generationChecklist.includes("focused unit or integration tests"));
ok("broken integrations cannot be hidden behind mock persistence",
  generationChecklist.includes("console.log, fabricated data or localStorage"));
{
  const build = readFileSync(new URL("../src/build/run-fast-build.ts", import.meta.url), "utf8");
  const awaited = build.indexOf("const extractedCriteria = await criteriaPromise");
  const generator = build.indexOf("const result = await dispatcher.dispatch({", awaited);
  ok("independent criteria are awaited before generation", awaited >= 0 && generator > awaited);
  ok("generation prompt includes the acceptance checklist",
    build.includes("formatAcceptanceCriteriaForBuild(extractedCriteria.criteria)"));
  ok("final audit reuses the same extraction result",
    build.includes("const extracted = extractedCriteria;"));
  // Asserted as a PROPERTY, not as an expression. It used to match the exact
  // string `result.costUsd + planCostUsd + result.review.costUsd +
  // extractedCriteria.costUsd` in both places, and went red on 2026-12-09 when
  // `planCostUsd` was deleted with the planning pass — a change that kept every
  // property this case exists to protect. CLAUDE.md records this as the fifth
  // time a case here pinned HOW instead of WHAT.
  //
  // What matters: the extraction is a real dispatch that spends real money, so
  // its cost must reach BOTH the recorded outcome and the running total the cost
  // guard reads. A build whose audit cost is missing from one of them is
  // underreported on the row or unbudgeted in the loop.
  // ── the prompt's gate labels and the allow-list are ONE string ───────────
  // The behavioural cases above prove the allow-list accepts GATE_CITATIONS.
  // This proves the PROMPT uses the same constant, which is the other half:
  // two literals 700 lines apart look correct for exactly as long as nobody
  // renames one, and the failure is silent — every criterion proven by a gate
  // becomes `unverified` with the note "which is not in this project", a false
  // claim about the build produced by a rename nobody connected to this.
  //
  // Line by line, never the block regex (bite 27).
  const auditSrc = readFileSync(new URL("../src/verify/completion-audit.ts", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  ok("the comment stripper left completion-audit.ts roughly whole",
    auditSrc.length > 0 && auditSrc.includes("GATE_CITATIONS"));
  ok("the allow-list is built from GATE_CITATIONS, not its own literals",
    /GATE_EVIDENCE[^=]*=\s*new Set\(Object\.values\(GATE_CITATIONS\)\)/.test(auditSrc));
  for (const key of ["page", "types", "tests"] as const) {
    ok(`the prompt's ${key} line interpolates the constant`,
      auditSrc.includes("${GATE_CITATIONS." + key + "}: ${opts.gates."));
  }
  ok("and no gate line is a hard-coded tool name",
    !/`(check_page|check_types|run_tests): \$\{/.test(auditSrc));

  const outcomeCost = build.match(/costUsd: result\.costUsd[^,\n]*/)?.[0] ?? "";
  const runningCost = build.match(/cumulativeCostUsd = result\.costUsd[^;\n]*/)?.[0] ?? "";
  ok("the recorded outcome cost includes the acceptance extraction",
    outcomeCost.includes("extractedCriteria.costUsd") && outcomeCost.includes("result.review.costUsd"));
  ok("the running total the cost guard reads includes it too",
    runningCost.includes("extractedCriteria.costUsd") && runningCost.includes("result.review.costUsd"));
}

const understood = (texts: string[], dropped = 0) => formatCriteriaForUser({
  criteria: texts.map((text, index) => ({ id: `R${index + 1}`, text, kind: "behaviour" as const })),
  costUsd: 0,
  ...(dropped > 0 ? { dropped } : {}),
});

check("formatCriteriaForUser: no requirements means no output", understood([]), []);
check(
  "formatCriteriaForUser: extraction reason means no output",
  formatCriteriaForUser({ criteria: [{ id: "R1", text: "Notes persist", kind: "data" }], costUsd: 0, reason: "disabled" }),
  [],
);
const oneUnderstood = understood(["Notes persist across reloads"]);
ok("formatCriteriaForUser: one requirement uses singular wording", oneUnderstood[0]?.includes("one thing") === true);
ok("formatCriteriaForUser: shows the user's words", oneUnderstood.some((line) => line.includes("Notes persist across reloads")));
const severalUnderstood = understood(["Notes persist", "Undo restores the last edit"]);
ok("formatCriteriaForUser: several requirements use plural wording", severalUnderstood[0]?.includes("what I understood you want") === true);
check(
  "formatCriteriaForUser: dropped requirements make the partial list explicit",
  understood(["Notes persist"], 2).find((line) => line.toLowerCase().includes("partial")),
  "The list is partial: 2 more requirements were left out.",
);
// Singular is a real case: `dropped` is whatever the MAX_CRITERIA cap
// discarded, so nine requirements against a cap of eight gives exactly 1. The
// one line that admits the list is incomplete is the worst place to read as
// careless, and the first version of it said "1 more requirements".
check(
  "formatCriteriaForUser: one dropped requirement reads as singular",
  understood(["Notes persist"], 1).find((line) => line.toLowerCase().includes("partial")),
  "The list is partial: 1 more requirement was left out.",
);
ok("formatCriteriaForUser: invites a correction", severalUnderstood.some((line) => line.includes("send a correction")));
ok("formatCriteriaForUser: no jargon or code identifiers in fixed wording", [...oneUnderstood, ...severalUnderstood].every((line) =>
  !/\bcriterion\b|\bR\d+\b|\bsrc\/|\b[A-Za-z_$][\w$]*\(\)/i.test(line)));

const contradicted = formatAuditForUser({
  criteria: [CRITERIA[0] as AcceptanceCriterion],
  verdicts: [{ id: "R1", status: "contradicted", evidence: "src/App.tsx", note: "plain useState" }],
  proven: 0,
  contradicted: 1,
  unverified: 0,
  costUsd: 0,
});
ok("formatAuditForUser: a contradicted requirement reads as missing, in plain words",
  contradicted.some((l) => l.includes("looks missing")));
ok("formatAuditForUser: and names it in the user's own words",
  contradicted.some((l) => l.includes("Notes persist across reloads")));
ok("formatAuditForUser: a contradicted verdict does not carry its note either",
  !contradicted.some((l) => l.includes("plain useState")));

// ── formatFilesForAudit ──────────────────────────────────────────────────────

const excerpt = formatFilesForAudit({
  "src/App.tsx": "const App = () => null;",
  "src/lib/storage.ts": "localStorage.setItem('k','v');",
});
ok("formatFilesForAudit: every path is labelled", excerpt.text.includes("--- src/App.tsx ---") && excerpt.text.includes("--- src/lib/storage.ts ---"));
ok("formatFilesForAudit: content is included", excerpt.text.includes("localStorage.setItem"));
ok("formatFilesForAudit: nothing is reported clipped when everything fitted",
  excerpt.clipped.length === 0 && excerpt.omitted.length === 0);

// Breadth over depth: the failure being hunted is a requirement with no
// implementation ANYWHERE, so a single huge file must not push the small ones
// out of the excerpt entirely.
const withHuge = formatFilesForAudit({
  "src/huge.ts": "x".repeat(400_000),
  "src/small.ts": "export const KEEP = 1;",
});
ok("formatFilesForAudit: a small file survives next to a 400 KB one",
  withHuge.text.includes("export const KEEP = 1;"));
ok("formatFilesForAudit: the huge file is shown in part, not dropped",
  withHuge.text.includes("--- src/huge.ts (PARTIAL) ---"));
ok("formatFilesForAudit: total stays within budget", withHuge.text.length < 120_000);

// The clip is REPORTED, not only marked in the prose. Until 2026-12-14 the only
// trace of a truncated file was the word "(truncated)" in the prompt and,
// sometimes, a sentence inside the model's own note — neither of which a later
// reader can query. An `unverified` verdict caused by OUR clip is a different
// finding from one caused by missing code (bite 25).
ok("formatFilesForAudit: a clipped file is reported with its real size",
  withHuge.clipped.some((c) => c.path === "src/huge.ts" && c.total === 400_000 && c.shown < 400_000));

// A head-only slice hides a stylesheet's @media rules, a component's default
// export and a route file's handlers — all of which sit at the END. That is
// exactly what build 9275a67b's R3 verdict was about. `capToolResult` learned
// this on 2026-11-29; this function was still taking slice(0, n).
const headAndTail = formatFilesForAudit({
  "app/storefront.css": `.top{color:red}\n${"/* filler */\n".repeat(20_000)}@media (max-width:640px){.grid{display:block}}`,
});
ok("formatFilesForAudit: the head of a clipped file is shown",
  headAndTail.text.includes(".top{color:red}"));
ok("formatFilesForAudit: and so is the TAIL, where the media queries live",
  headAndTail.text.includes("@media (max-width:640px)"));
ok("formatFilesForAudit: the marker names the exact number of dropped characters",
  /[\d,]+ of this file's [\d,]+ characters are NOT shown/.test(headAndTail.text));
ok("formatFilesForAudit: and tells the auditor it may not conclude absence from it",
  headAndTail.text.includes('the honest verdict is "unverified"'));

// The per-file number is a FLOOR, not a ceiling. Eight files cannot exhaust
// 90,000 bytes at 6,000 each, yet build 9275a67b's stylesheet was cut at 6,000
// anyway while the budget it was protecting sat unspent.
const eightFiles: Record<string, string> = { "app/storefront.css": "y".repeat(20_000) };
for (let i = 0; i < 7; i++) eightFiles[`src/f${i}.ts`] = "z".repeat(1_000);
const spread = formatFilesForAudit(eightFiles);
ok("formatFilesForAudit: a 20 KB file among eight is shown WHOLE, not cut at 6 KB",
  spread.clipped.length === 0 && spread.text.includes("y".repeat(20_000)));

// And the budget is still a budget.
const many: Record<string, string> = {};
for (let i = 0; i < 40; i++) many[`src/big${i}.ts`] = "q".repeat(10_000);
const packed = formatFilesForAudit(many);
ok("formatFilesForAudit: forty 10 KB files still fit inside the total budget",
  packed.text.length < 120_000);
ok("formatFilesForAudit: and every one of them is still represented",
  Object.keys(many).every((p) => packed.text.includes(`--- ${p}`)));

// ── a fake is not proof ──────────────────────────────────────────────────────
// MEASURED 2026-10-18, build bab33bcc. The model had replaced the API layer
// with a localStorage stand-in and the audit marked a requirement PROVEN,
// citing "demo mode provides clear error messages like 'User already exists'".
//
// It was reading honestly — the file does show that message. The problem is
// structural: a gate that asks whether the app works will bless a good fake,
// because a good fake works.
{
  const base = {
    criteria: [],
    verdicts: [
      { id: "R1", status: "proven" as const, evidence: "src/lib/api.ts", note: "demo mode shows clear errors" },
      { id: "R2", status: "proven" as const, evidence: "src/pages/Login.tsx", note: "renders a form" },
      { id: "R3", status: "unverified" as const, evidence: "", note: "never checked" },
    ],
    proven: 2,
    contradicted: 0,
    unverified: 1,
    costUsd: 0,
  };

  const out = discountFakedEvidence(base, ["src/lib/api.ts"]);
  check("a verdict citing a faked file is no longer proven", out.verdicts[0]?.status, "unverified");
  check("a verdict citing a clean file is untouched", out.verdicts[1]?.status, "proven");
  check("the tallies are recomputed, not left stale", [out.proven, out.unverified], [1, 2]);
  ok(
    "the note says why, and keeps what was claimed",
    (out.verdicts[0]?.note ?? "").includes("cannot prove this") &&
      (out.verdicts[0]?.note ?? "").includes("Previously reported as proven"),
  );

  // Downgraded to unverified and NOT contradicted on purpose: "show clear
  // errors" may genuinely be met in a file that also holds a stand-in. What is
  // certain is only that this file cannot prove it.
  ok("it is never upgraded to contradicted", out.verdicts.every((v) => v.status !== "contradicted"));

  check("nothing faked leaves the audit identical", discountFakedEvidence(base, []), base);
  check(
    "a faked file nothing cites changes nothing",
    discountFakedEvidence(base, ["src/other.ts"]).proven,
    2,
  );
  check(
    "a leading ./ on either side still matches",
    discountFakedEvidence(base, ["./src/lib/api.ts"]).proven,
    1,
  );
  // Only `proven` is downgraded: an already-unverified verdict has nothing to
  // lose and rewriting its note would bury the real reason it was unverified.
  check("an already-unverified verdict keeps its own note", discountFakedEvidence(base, ["src/lib/api.ts"]).verdicts[2]?.note, "never checked");
}

// ── parseCriteria: WHY it came back empty ────────────────────────────────────
//
// Seven of the eight NoCriteriaReason values are produced here (the eighth,
// `audit-disabled`, is set by the build before this function is reached).
// These cases exist because the eight were one empty array until 2026-12-07,
// so a row with no audit could not be told from a row whose prompt genuinely
// asked for nothing checkable. The distinction decides whether a build with no
// audit is unremarkable or has a hole in its evidence.

function why(raw: string): string | undefined {
  const stats: { dropped: number; noCriteriaReason?: string } = { dropped: 0 };
  parseCriteria(raw, stats as { dropped: number });
  return stats.noCriteriaReason;
}

check("why: nothing at all is empty-response", why(""), "empty-response");
check("why: whitespace only is empty-response", why("   \n\t "), "empty-response");
check("why: prose with no object is not-json", why("I cannot help with that."), "not-json");
check(
  "why: a question back is not-json",
  why("Could you clarify what the app should do?"),
  "not-json",
);
// A bare array reads as wrong-shape, not not-json: the parser slices from the
// first `{` to the last `}`, so the entry INSIDE the array parses fine and is
// then found to have no `criteria` key. Pinned because it is not obvious.
check("why: a bare array is wrong-shape, via the entry inside it", why('[{"text":"a"}]'), "wrong-shape");
check("why: a cut-off object is malformed-json, not prose", why('{"criteria":[{"text":"Not'), "malformed-json");
// Anything that parses after the slice is necessarily an object, so the "not an
// object" path is unreachable; a trailing-junk slice fails the parse instead.
check("why: trailing junk inside the braces is malformed-json", why("{} and then}"), "malformed-json");
check("why: an object with no criteria key is wrong-shape", why('{"items":[]}'), "wrong-shape");
check("why: criteria that is not an array is wrong-shape", why('{"criteria":"none"}'), "wrong-shape");

// The pair this whole type exists for.
check("why: an empty criteria array is none-stated", why('{"criteria":[]}'), "none-stated");
check(
  "why: entries with no text are all-entries-invalid, NOT none-stated",
  why('{"criteria":[{"kind":"data"},{"text":"   "}]}'),
  "all-entries-invalid",
);
// Duplicates alone cannot empty the list — the first copy is always kept — so
// this records no reason at all. Pinned so a future dedupe change that starts
// dropping both copies is caught here rather than silently reading as a prompt
// that asked for nothing.
check(
  "why: duplicate entries keep the first copy and record no reason",
  why('{"criteria":[{"text":"Notes persist"},{"text":"notes PERSIST"}]}'),
  undefined,
);
check(
  "why: several textless entries are all-entries-invalid",
  why('{"criteria":[{"kind":"data"},{"kind":"logic"},{"text":""}]}'),
  "all-entries-invalid",
);
ok(
  "none-stated and all-entries-invalid are different values",
  why('{"criteria":[]}') !== why('{"criteria":[{"kind":"data"}]}'),
);
// Truncation and prose must not share a label: one means retry, the other means
// the extractor misunderstood the request.
ok(
  "a cut-off reply and a prose reply get different reasons",
  why('{"criteria":[{"text":"Not') !== why("I cannot help with that."),
);

// The reason is set if and only if nothing came back. A caller that reads it on
// a successful extraction would otherwise act on a stale value.
check(
  "why: a successful parse records no reason",
  why('{"criteria":[{"text":"Notes persist","kind":"data"}]}'),
  undefined,
);
check(
  "why: one good entry beside unusable ones records no reason",
  why('{"criteria":[{"kind":"data"},{"text":"Notes persist"}]}'),
  undefined,
);

// Prose wrapping and fences are the normal case, not the exception — these must
// not be mistaken for a broken extractor.
check(
  "why: a fenced empty array is still none-stated",
  why('Here you go:\n```json\n{"criteria":[]}\n```'),
  "none-stated",
);
check(
  "why: a fenced good answer records no reason",
  why('```json\n{"criteria":[{"text":"It persists","kind":"data"}]}\n```'),
  undefined,
);

// The out-param is optional, and every existing caller omits it.
ok("parseCriteria still works with no stats argument", parseCriteria('{"criteria":[]}').length === 0);
// The cap counter and the reason do not interfere: a capped result is not empty,
// so it carries dropped > 0 and no reason.
{
  const stats: { dropped: number; noCriteriaReason?: string } = { dropped: 0 };
  const many = JSON.stringify({ criteria: Array.from({ length: 40 }, (_, i) => ({ text: `R${i} must work` })) });
  const out = parseCriteria(many, stats as { dropped: number });
  ok("a capped result is non-empty", out.length > 0);
  ok("a capped result counts what it dropped", stats.dropped > 0);
  check("a capped result records no empty-reason", stats.noCriteriaReason, undefined);
}


// ── the auditor is TOLD what it was not shown, and the row records it ────────
// Build 9275a67b's R3: "The supplied CSS is truncated before any mobile layout
// rules can be checked." A correct, useful sentence that existed only inside a
// model's prose. Two things had to change — the auditor must be told what a
// clip means for a verdict, and the clip must land on the row (bite 25).
{
  const stub = (reply: string, throws = false) => {
    const seen: { description?: string } = {};
    const dispatcher = {
      dispatch: async (o: { task: { description: string } }) => {
        seen.description = o.task.description;
        if (throws) throw new Error("provider is down");
        return { content: reply, finalContent: reply, costUsd: 0.01 };
      },
    } as unknown as Parameters<typeof auditCompletion>[0]["dispatcher"];
    return { dispatcher, seen };
  };
  const criteria: AcceptanceCriterion[] = [
    { id: "R1", text: "the storefront works on a phone", kind: "visual" },
  ];
  const clean = '{"verdicts":[{"id":"R1","status":"unverified","evidence":"","note":"n"}]}';
  const gates = { checkPage: "pass", checkTypes: "pass", checkTests: "pass" };
  const common = { criteria, gates, sessionId: "s", userId: "u", projectId: "p", provider: "modal" as const };

  const big = stub(clean);
  const bigAudit = await auditCompletion({
    ...common, dispatcher: big.dispatcher,
    files: { "app/storefront.css": "a".repeat(200_000) },
  });
  ok("a clipped excerpt warns the auditor before it writes any verdict",
    (big.seen.description ?? "").includes("WHAT YOU WERE NOT SHOWN"));
  ok("…naming the file and how much of it was shown",
    /app\/storefront\.css: shown in part only \([\d,]+ of [\d,]+ characters/.test(big.seen.description ?? ""));
  ok("…and saying which verdict that forces",
    (big.seen.description ?? "").includes('is "unverified", never'));
  ok("and the clip is recorded on the audit, not only in the prompt",
    bigAudit.excerpt?.clipped.some((c) => c.path === "app/storefront.css") === true);

  const small = stub(clean);
  const smallAudit = await auditCompletion({
    ...common, dispatcher: small.dispatcher,
    files: { "app/page.tsx": "export default function P() { return null }" },
  });
  ok("a complete excerpt carries no such warning",
    !(small.seen.description ?? "").includes("WHAT YOU WERE NOT SHOWN"));
  ok("and records an empty clip rather than nothing at all",
    smallAudit.excerpt !== undefined
    && smallAudit.excerpt.clipped.length === 0
    && smallAudit.excerpt.omitted.length === 0);

  const dead = stub(clean, true);
  const deadAudit = await auditCompletion({
    ...common, dispatcher: dead.dispatcher,
    files: { "app/storefront.css": "a".repeat(200_000) },
  });
  ok("a failed dispatch is still every verdict unverified",
    deadAudit.unverified === 1 && deadAudit.proven === 0);
  ok("and still says which files it would have been blind to",
    deadAudit.excerpt?.clipped.length === 1);
}


console.log(failures === 0 ? "\nAll completion-audit cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
