import { AgentDispatcher } from "../agents/dispatcher.js";
import { clipHeadAndTail } from "../agents/tool-result-limit.js";
import { config } from "../server/config.js";
import { citations, quoteIsInCitedFile, symbolIsAbsentFromCitedFile } from "./corroborate.js";
import { logger } from "../server/logger.js";
import type {
  AcceptanceCriterion,
  CompletionAudit,
  CriterionStatus,
  CriterionVerdict,
} from "../db/schema.js";

/**
 * An outside check on whether the build did what the user asked.
 *
 * Every gate the build has — does the page render, does it type-check, do its
 * tests pass — is a question asked about work the agent chose to do, against
 * tests the agent chose to write. That is the whole problem. (Until 2026-12-09
 * the agent also chose WHETHER to ask: they were three tools, `check_page`,
 * `check_types` and `run_tests`. The tools are gone and the gates run
 * server-side now, which fixes the asking and changes nothing about the rest.)
 * Finding 4: `editor-undo` rendered, type-checked, and its own tests passed,
 * and it shipped NO persistence at all, over a prompt that said "Notes
 * persist". Nothing failed, because the missing feature produced no code AND
 * no test. Finding 5 is the same shape in the visual domain: MERIDIAN's WebGL
 * scene was painted over by an opaque ancestor and all three gates said yes.
 *
 * The agent is simultaneously the author and the examiner, and the exam is
 * derived from the same understanding that produced the code. A blind spot
 * cannot audit itself. So the signal has to come from somewhere whose CONTENT
 * did not come from that understanding. Here that is two passes, neither of
 * which can write a file:
 *
 *  1. EXTRACT, from the RAW prompt only. Not the plan — a plan is already the
 *     builder's interpretation, so extracting from it would reproduce the
 *     builder's blind spot and then agree with it. Not the expanded prompt
 *     either, for the same reason.
 *  2. AUDIT, whose stated objective is to find what is missing rather than to
 *     finish. It must cite a file for every claim it makes.
 *
 * And the result keeps three states apart, which is the actual point:
 *   proven       — evidence exists, and names where
 *   contradicted — the code does the opposite
 *   unverified   — NOTHING covers this requirement
 *
 * "Done" means `unverified === 0`, not `failures === 0`. Those are different
 * claims and a user hears the second as the first.
 */

/** Maximum requirements checked in one independent audit dispatch. Thirty-six
 *  covers realistic multi-feature product prompts such as TaskFlow while
 *  keeping the audit payload/output bounded. Beyond this, the dropped count
 *  remains fail-closed and the build is reported incomplete. */
const MAX_CRITERIA = 36;

/** Budget for each of the two dispatches. The extractor writes a short JSON
 *  object; the auditor reads code and writes one. Generous, and present only so
 *  a pass that rambles cannot cost more than the build it is checking. */
const EXTRACT_COST_CEILING_USD = 0.15;
const AUDIT_COST_CEILING_USD = 0.35;

/** How much generated code the auditor is shown. Total across all files, and a
 *  FLOOR per file, so one 200 KB bundle cannot crowd out the other twenty
 *  files — breadth matters more than depth here, because the failure being
 *  hunted is a requirement with no implementation ANYWHERE.
 *
 *  `AUDIT_PER_FILE_BYTES` was a CEILING until 2026-12-14 and that was the bug.
 *  Build 9275a67b wrote eight files; eight files cannot exhaust 90,000 bytes at
 *  6,000 each, so the total budget was barely touched while the stylesheet was
 *  cut at 6,000 anyway — and the audit reported R3 `unverified` with the note
 *  *"The supplied CSS is truncated before any mobile layout rules can be
 *  checked"*. A cap that bites while the budget it is protecting sits unspent
 *  is not protecting anything. It is now the minimum each file is guaranteed;
 *  what is actually spent is an even share of the budget still unclaimed. */
const AUDIT_TOTAL_BYTES = 90_000;
const AUDIT_PER_FILE_BYTES = 6_000;

/**
 * The three gate verdicts the auditor is shown, under the names it may cite
 * them by. ONE source, because the prompt's label and the allow-list below have
 * to be the same string: the prompt is 700 lines from the check, and the day
 * they differ every criterion proven by a gate silently becomes `unverified`
 * with the note "which is not in this project" — a false claim about the
 * build, produced by a rename nobody connected to this.
 *
 * The names used to be `check_page`, `check_types` and `run_tests`, which were
 * the three TOOLS the model called. Those tools were deleted on 2026-12-09
 * (see the note in `tools.ts`): the gates still run, server-side, but no tool
 * by any of those names exists any more. Telling the model the build's facts
 * under the name of a tool it does not have is prompt-vs-reality drift, which
 * this project's own notes call the #1 bug class here (bite 4). So they are
 * named after the gate, which is what they were always reporting.
 */
export const GATE_CITATIONS = {
  page: "page-render-gate",
  types: "type-check-gate",
  tests: "test-gate",
} as const;

/** The gates whose verdicts may stand as evidence on their own. A citation
 *  outside this set and outside the generated file list is not checkable, and
 *  an uncheckable citation is treated as no citation. */
const GATE_EVIDENCE: ReadonlySet<string> = new Set(Object.values(GATE_CITATIONS));

const VALID_KINDS = new Set(["visual", "behaviour", "data", "logic"]);


/**
 * WHY no criteria came out — which is not one situation but eight, and until
 * 2026-12-07 every one of them was the same empty array.
 *
 * `none-stated` is the only member that means "there was nothing to check".
 * The other seven mean "we do not know what the user asked for", and the
 * difference decides whether a build with no audit is an unremarkable one or
 * one whose verification silently did not happen. Three production rows carry
 * `completionAudit: null` with no way to tell which they were.
 *
 * This is the same unknown-vs-none rule the gates follow: a check that did not
 * run is `skip`, never `pass`.
 */
export type NoCriteriaReason =
  /** A valid, deliberately empty criteria array: the extractor read the prompt
   *  and said it states nothing checkable. The ONLY "none" in this union. */
  | "none-stated"
  /** The extractor returned no text at all — an outage, or a cut-off reply. */
  | "empty-response"
  /** Text with no JSON object in it: prose, a refusal, or a question back. */
  | "not-json"
  /** Something JSON-shaped that would not parse — usually a truncated reply. */
  | "malformed-json"
  /** Parsed, but not an object, or no `criteria` array on it. */
  | "wrong-shape"
  /** A criteria array whose every entry was unusable — no `text`, or all of
   *  them duplicates of each other. The extractor answered in the right shape
   *  and still said nothing. */
  | "all-entries-invalid"
  /** The extraction dispatch itself threw: provider error, cost ceiling, or a
   *  timeout. `detail` carries the message. */
  | "dispatch-failed"
  /** COMPLETION_AUDIT_ENABLED is off. Deliberate, not a gap — but still worth
   *  a row, because "no audit" with no explanation is what we are fixing. */
  | "audit-disabled";

/** Record the reason on the caller's out-param and return the empty list. One
 *  helper rather than seven inline assignments so no early return can be added
 *  later that forgets to say why. */
function no(
  stats: { dropped: number; noCriteriaReason?: NoCriteriaReason } | undefined,
  reason: NoCriteriaReason,
): AcceptanceCriterion[] {
  if (stats) stats.noCriteriaReason = reason;
  return [];
}

/**
 * Pull the criteria out of whatever the extractor returned.
 *
 * Exported for its own cases. Same reality as parsePlan: models wrap JSON in
 * prose and in ```json fences however plainly the prompt says not to, and a
 * silent parse failure here would turn the audit off with nothing in the log
 * saying why.
 */
export function parseCriteria(
  raw: string,
  /** Optional out-param. `dropped` receives how many well-formed criteria the
   *  MAX_CRITERIA cap discarded. `noCriteriaReason` receives WHICH of the
   *  seven empty-result situations occurred, and is set if and only if the
   *  return value is empty — so a caller that reads it can tell a prompt with
   *  nothing to check from an extractor that broke. Optional so every existing
   *  caller and case keeps its signature; the extractor below passes one. */
  stats?: { dropped: number; noCriteriaReason?: NoCriteriaReason },
): AcceptanceCriterion[] {
  const text = raw.trim();
  if (text.length === 0) return no(stats, "empty-response");

  // Split on purpose: no `{` anywhere means the extractor answered in prose —
  // a refusal, a question back, a chat reply. A `{` with no `}` after it means
  // it DID start emitting JSON and the reply was cut off. Same empty result,
  // two different faults with two different fixes, and collapsing them into
  // one label was the thing this field was added to stop.
  const start = text.indexOf("{");
  if (start === -1) return no(stats, "not-json");
  const end = text.lastIndexOf("}");
  if (end <= start) return no(stats, "malformed-json");

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return no(stats, "malformed-json");
  }
  // Unreachable in practice — a slice from `{` to the last `}` that parses is
  // always an object — but kept, because it is the parse's own guarantee and
  // not something this function should assume on JSON.parse's behalf.
  if (typeof parsed !== "object" || parsed === null) return no(stats, "wrong-shape");

  const rawList = (parsed as Record<string, unknown>)["criteria"];
  if (!Array.isArray(rawList)) return no(stats, "wrong-shape");

  const out: AcceptanceCriterion[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const criterionText = typeof e["text"] === "string" ? e["text"].trim() : "";
    if (criterionText === "") continue;
    // Renumber rather than trusting the model's ids. A duplicated or skipped id
    // would make the verdict mapping below silently drop a criterion, and the
    // whole value of this module is that nothing goes missing quietly.
    const id = `R${out.length + 1}`;
    const key = criterionText.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const rawKind = typeof e["kind"] === "string" ? e["kind"].trim().toLowerCase() : "";
    const kind = VALID_KINDS.has(rawKind) ? (rawKind as AcceptanceCriterion["kind"]) : "behaviour";
    out.push({ id, text: criterionText, kind });
    if (out.length >= MAX_CRITERIA) {
      // Count what the cap throws away rather than returning quietly. A
      // criterion dropped here is never audited, so it can never be anything
      // but silently absent from the tallies — and `unverified === 0` then
      // reads as "everything the user asked for is covered" over a prompt
      // whose later requirements were never looked at. ROTA extracted exactly
      // 18, i.e. it sat on the cap, which is how this surfaced.
      if (stats) {
        for (const rest of rawList.slice(rawList.indexOf(entry) + 1)) {
          if (typeof rest !== "object" || rest === null) continue;
          const t = (rest as Record<string, unknown>)["text"];
          if (typeof t !== "string" || t.trim() === "") continue;
          if (seen.has(t.trim().toLowerCase())) continue;
          stats.dropped += 1;
        }
      }
      break;
    }
  }
  // An empty answer in the right shape still has two meanings: the extractor
  // said there is nothing to check (`criteria: []`), or it answered with
  // entries that were all unusable. Only the first is a "none".
  if (out.length === 0) {
    return no(stats, rawList.length === 0 ? "none-stated" : "all-entries-invalid");
  }
  return out;
}

/**
 * Turn the auditor's reply into one verdict per criterion — FAIL CLOSED.
 *
 * This function is the safety property of the whole module, so it is written to
 * be read: `unverified` is the default, and the auditor can only move a
 * criterion OFF it by naming evidence that can be checked. Specifically, a
 * criterion ends up `unverified` when
 *   - the auditor did not mention it at all,
 *   - it gave a status outside the three,
 *   - it claimed `proven` with no citation, or
 *   - it claimed `proven` citing a file that is not in the generated set, or a
 *     gate name that does not exist.
 *
 * The last case is the one worth having: a model that invents
 * `src/lib/persistence.ts` to justify a verdict cannot thereby mark a missing
 * requirement as done. `contradicted` needs no citation — it is a complaint,
 * and downgrading a complaint to "unverified" for want of a file path would
 * hide the strongest finding the pass can produce.
 */
export function parseVerdicts(
  raw: string,
  criteria: AcceptanceCriterion[],
  /** Either the paths alone, or path → content. Content is what lets a
   *  `contradicted` claim be corroborated; without it, every such claim is
   *  unquotable and therefore downgraded, which is the safe direction. */
  project: string[] | Record<string, string>,
): CriterionVerdict[] {
  const fileContents: Record<string, string> = Array.isArray(project)
    ? Object.fromEntries(project.map((p) => [p.replace(/^\.?\//, ""), ""]))
    : Object.fromEntries(Object.entries(project).map(([p, c]) => [p.replace(/^\.?\//, ""), c]));
  const known = new Set(Object.keys(fileContents));
  const byId = new Map<
    string,
    { status: string; evidence: string; note: string; quote: string; missing: string }
  >();

  const text = raw.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      const list = parsed["verdicts"];
      if (Array.isArray(list)) {
        for (const entry of list) {
          if (typeof entry !== "object" || entry === null) continue;
          const e = entry as Record<string, unknown>;
          const id = typeof e["id"] === "string" ? e["id"].trim().toUpperCase() : "";
          if (id === "") continue;
          byId.set(id, {
            status: typeof e["status"] === "string" ? e["status"].trim().toLowerCase() : "",
            evidence: typeof e["evidence"] === "string" ? e["evidence"].trim() : "",
            note: typeof e["note"] === "string" ? e["note"].trim() : "",
            quote: typeof e["quote"] === "string" ? e["quote"] : "",
            missing: typeof e["missing"] === "string" ? e["missing"] : "",
          });
        }
      }
    } catch {
      // Leave byId empty: every criterion then falls through to unverified
      // below, which is the correct reading of an unparseable audit.
    }
  }

  return criteria.map((c) => {
    const found = byId.get(c.id);
    if (!found) {
      return {
        id: c.id,
        status: "unverified" as CriterionStatus,
        evidence: "",
        note: "the audit did not cover this",
      };
    }

    if (found.status === "contradicted") {
      // A complaint has to be corroborated, or it is just an opinion with a
      // confident voice. Measured 2026-10-07 on the `editor-undo` build: the
      // auditor reported, in precise detail, that NotesView did a named import
      // of a component that "only has export default", that the prop names
      // disagreed, and that markdownToHtml was never called. All three were
      // false — the file has a named export, the prop matches, and the function
      // is called inside it. Nothing in the pipeline could tell that verdict
      // apart from a real one, and it would have been shown to the user as
      // "NOT DONE" over working code.
      //
      // So contradicted now needs a verbatim quote from a cited file, and the
      // quote is looked up in the real content. The auditor cannot invent an
      // `export default` that is not there. This is the same move that makes
      // `proven` trustworthy — the model's claim is checked against something
      // it does not control — applied to the other direction.
      // Either a line that IS there, or a symbol that is NOT. The second half
      // was added after the ROTA build, where every true finding was an absence
      // and the quote rule threw four of them away.
      if (
        quoteIsInCitedFile(found.quote, found.evidence, fileContents) ||
        symbolIsAbsentFromCitedFile(found.missing, found.evidence, fileContents)
      ) {
        return {
          id: c.id,
          status: "contradicted" as CriterionStatus,
          evidence: found.evidence,
          note: found.note || "the code does the opposite of what was asked",
        };
      }
      // Downgraded, not discarded: something still made the auditor stop here,
      // and the user should see that nobody has shown this works. Saying "not
      // done" on an unquotable claim is what must not happen.
      return {
        id: c.id,
        status: "unverified" as CriterionStatus,
        evidence: found.evidence,
        note: found.note
          ? `reported as broken, but the claim could not be confirmed against the code — ${found.note}`
          : "reported as broken, but the claim could not be confirmed against the code",
      };
    }

    if (found.status === "proven") {
      // A citation that cannot be checked is not a citation. One cited file
      // that really exists is enough; the auditor is allowed to list several.
      const cited = citations(found.evidence);
      const checkable = cited.some((s) => known.has(s) || GATE_EVIDENCE.has(s));
      if (checkable) {
        return {
          id: c.id,
          status: "proven" as CriterionStatus,
          evidence: found.evidence,
          note: found.note,
        };
      }
      return {
        id: c.id,
        status: "unverified" as CriterionStatus,
        evidence: "",
        note: found.evidence
          ? `claimed proven citing "${found.evidence}", which is not in this project`
          : "claimed proven without citing anything",
      };
    }

    return {
      id: c.id,
      status: "unverified" as CriterionStatus,
      evidence: "",
      note: found.note || "no evidence found for this",
    };
  });
}

/** Count the three states. Separate from parseVerdicts so a caller holding
 *  stored verdicts can recount them without re-parsing anything. */
export function tallyVerdicts(verdicts: CriterionVerdict[]): {
  proven: number;
  contradicted: number;
  unverified: number;
} {
  let proven = 0;
  let contradicted = 0;
  let unverified = 0;
  for (const v of verdicts) {
    if (v.status === "proven") proven += 1;
    else if (v.status === "contradicted") contradicted += 1;
    else unverified += 1;
  }
  return { proven, contradicted, unverified };
}

/**
 * A requirement is not proven by a file that fakes it.
 *
 * MEASURED 2026-10-18, build `bab33bcc`. The model had replaced the API layer
 * with a localStorage stand-in, and the audit marked a requirement **proven**,
 * citing as evidence: *"demo mode provides clear error messages like 'User
 * already exists' instead of network failures."*
 *
 * It was reading honestly. The file really does show that message, the message
 * really is clear, and nothing in the audit's view said the data went nowhere.
 * That is the shape of the whole problem: **a gate that asks whether the app
 * works will bless a good fake**, because a good fake works.
 *
 * So the verdict is downgraded wherever its evidence is a file `data-layer.ts`
 * found faking persistence — to `unverified` rather than `contradicted`,
 * deliberately. A requirement like "show clear errors" may well be met in a
 * file that also contains a stand-in; what is certain is only that THIS file
 * cannot prove it. `unverified` says exactly that, and is already the audit's
 * most valuable output.
 *
 * Pure, so the correction is covered by cases rather than happening at an emit
 * site nobody can check.
 */
export function discountFakedEvidence(
  audit: CompletionAudit,
  fakedPaths: Iterable<string>,
): CompletionAudit {
  const faked = new Set<string>();
  for (const p of fakedPaths) faked.add(p.replace(/^\.?\//, ""));
  if (faked.size === 0) return audit;

  let changed = 0;
  const verdicts = audit.verdicts.map((v) => {
    if (v.status !== "proven") return v;
    if (!faked.has(v.evidence.replace(/^\.?\//, ""))) return v;
    changed += 1;
    return {
      ...v,
      status: "unverified" as const,
      note:
        `${v.evidence} stores data in the browser instead of saving it, so it cannot prove this. ` +
        (v.note ? `Previously reported as proven: ${v.note}` : "Previously reported as proven."),
    };
  });
  if (changed === 0) return audit;

  return { ...audit, verdicts, ...tallyVerdicts(verdicts) };
}

/**
 * The lines the user actually reads. Deliberately shaped so that a build with
 * something unverified cannot be summarised as finished.
 *
 * Exported and pure, so what the user is told is covered by cases rather than
 * being assembled inline at an emit site where nobody can check it.
 */
export function formatAuditForUser(audit: CompletionAudit): string[] {
  const { proven, contradicted, unverified } = audit;
  const total = audit.criteria.length;
  if (total === 0) return [];

  const lines: string[] = [];
  if (contradicted === 0 && unverified === 0) {
    lines.push(
      total === 1
        ? "I checked the one thing you asked for, and it's there."
        : `I checked all ${total} things you asked for, and they're all there.`,
    );
    return lines;
  }

  const byId = new Map(audit.criteria.map((c) => [c.id, c.text]));
  const pick = (status: CriterionStatus) =>
    audit.verdicts
      .filter((v) => v.status === status)
      .map((v) => byId.get(v.id))
      .filter((t): t is string => typeof t === "string" && t.length > 0);

  const missing = pick("contradicted");
  const unsure = pick("unverified");

  lines.push(`I checked what you asked for: ${proven} of ${total} are there.`);

  // The criterion TEXT is the user's own words, pulled from their prompt by the
  // acceptance pass. That is the only part of a verdict written in their
  // language, so it is the only part shown. `note` and `evidence` are the
  // auditor talking to a maintainer — "the store has a deleteHabit action but no
  // UI component invokes it" is true, useful to us, and not what somebody who
  // asked for a habit tracker is here to read. They are kept in
  // build_outcome.completionAudit for the eval and for triage.
  if (missing.length > 0) {
    lines.push(missing.length === 1 ? "This one looks missing:" : "These look missing:");
    for (const t of missing) lines.push(`  • ${t}`);
  }
  if (unsure.length > 0) {
    lines.push(
      unsure.length === 1
        ? "And this one I couldn't confirm either way:"
        : "And these I couldn't confirm either way:",
    );
    for (const t of unsure) lines.push(`  • ${t}`);
  }

  // Said plainly because the two states are genuinely different and users hear
  // the second as the first. The hedging is also honest about the check itself:
  // it reads the delivered code, so it is good at "was this written" and weaker
  // at "does it actually run" — see HISTORY.md, Finding 24.
  lines.push(
    unsure.length > 0 && missing.length > 0
      ? "Couldn't confirm doesn't mean broken — just that I found no proof either way. Ask me to fix anything above."
      : unsure.length > 0
        ? "That doesn't mean it's broken — only that I found no proof either way. Ask me to check it properly."
        : "Just tell me and I'll add it.",
  );
  return lines;
}

/**
 * Independent acceptance criteria are useful before generation, not only after it.
 * These are extracted from the raw request and reused by the final audit.
 */
export function formatAcceptanceCriteriaForBuild(criteria: AcceptanceCriterion[]): string {
  if (criteria.length === 0) return "";
  return [
    "",
    "USER ACCEPTANCE CRITERIA — IMPLEMENT EVERY ITEM",
    "These requirements were extracted independently from the user's original request. Treat them as the implementation checklist alongside the original prompt.",
    ...criteria.map((criterion) => `- [${criterion.id}] (${criterion.kind}) ${criterion.text}`),
    "",
    "IMPLEMENTATION AND VERIFICATION RULES:",
    "- Implement each requested outcome end to end. A screen, button, placeholder, mock row or unconnected helper is not a completed feature.",
    "- Trace every primary journey from the user's action through validation, real business logic, persistence or external service, and the visible result.",
    "- Keep the source of truth consistent across views. Do not leave hardcoded dashboard metrics or mock records where the request requires live shared data.",
    "- For data and business-logic requirements, add focused unit or integration tests where applicable. Test important boundaries and failure cases, not only the happy path.",
    "- Before finishing, run relevant tests, type checks and browser checks. Repair failures and re-run the checks affected by each repair.",
    "- Never replace an unavailable integration, API or database with console.log, fabricated data or localStorage pretending to be server persistence. Show an honest, actionable error state instead.",
    "- Do not claim a criterion is complete unless the implementation exists and there is evidence for its behaviour.",
  ].join("\n");
}

/** The user's own words, shown as soon as extraction finishes so they can
 *  correct a misunderstanding while the build is still running. */
export function formatCriteriaForUser(result: ExtractResult): string[] {
  if (result.reason || result.criteria.length === 0) return [];

  const lines = [
    result.criteria.length === 1
      ? "Here's the one thing I understood:"
      : "Here's what I understood you want:",
    ...result.criteria.map((criterion) => `  • ${criterion.text}`),
  ];

  if (result.dropped && result.dropped > 0) {
    // Singular is a real case, not a hypothetical: `dropped` is whatever the
    // MAX_CRITERIA cap discarded, so nine requirements against a cap of eight
    // produces exactly 1. "1 more requirements" in the one line that admits the
    // list is incomplete is the wrong place to look careless.
    lines.push(
      result.dropped === 1
        ? "The list is partial: 1 more requirement was left out."
        : `The list is partial: ${result.dropped} more requirements were left out.`,
    );
  }
  lines.push("If I misunderstood anything, send a correction while the build is running.");
  return lines;
}

/** What the auditor could NOT see. Carried out of the packing rather than left
 *  as a word in the prompt, because "the CSS was truncated" was a sentence
 *  inside a model's prose and nothing could query it — bite 25, in the audit
 *  again. A verdict of `unverified` whose cause is OUR clip is a different
 *  finding from one whose cause is missing code, and the row has to be able to
 *  tell them apart. */
export interface AuditExcerpt {
  /** The prompt text. */
  text: string;
  /** Files shown in part, with how much of each. */
  clipped: Array<{ path: string; shown: number; total: number }>;
  /** Files the budget could not show at all. */
  omitted: string[];
}

/**
 * Assemble the code excerpt the auditor reads.
 *
 * Smaller files first, so a budget that runs out costs depth on the largest
 * file rather than dropping whole small ones — a missing requirement is usually
 * a missing small file.
 *
 * Two changes on 2026-12-14, both from one real `unverified` verdict:
 *
 * * **Each file gets an even share of what is LEFT**, floored at
 *   `AUDIT_PER_FILE_BYTES`. With the files sorted smallest-first, the small
 *   ones take their true size and hand the remainder on, so the few large files
 *   at the end are shown far more than 6,000 bytes whenever the budget allows.
 *   Breadth is still guaranteed: every file keeps at least the floor.
 * * **Head AND tail, not head alone.** A stylesheet's `@media` rules, a
 *   component's default export and a route file's handlers all sit at the END,
 *   so a head-only slice systematically hides exactly the thing a "works on
 *   mobile" requirement is about. `capToolResult` learned this on 2026-11-29;
 *   the audit was still taking `slice(0, n)`.
 */
export function formatFilesForAudit(files: Record<string, string>): AuditExcerpt {
  const entries = Object.entries(files).sort((a, b) => a[1].length - b[1].length);
  const parts: string[] = [];
  const clipped: AuditExcerpt["clipped"] = [];
  const omitted: string[] = [];
  let budget = AUDIT_TOTAL_BYTES;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const [path, content] = entry;
    if (budget <= 0) {
      parts.push(`--- ${path} (NOT SHOWN AT ALL — the excerpt budget ran out) ---`);
      omitted.push(path);
      continue;
    }

    // An even share of what is still unclaimed, never below the floor and never
    // above what is left. `entries.length - i` is the files still to come,
    // including this one.
    const share = Math.floor(budget / (entries.length - i));
    const allowance = Math.min(budget, Math.max(AUDIT_PER_FILE_BYTES, share));

    if (content.length <= allowance) {
      budget -= content.length;
      parts.push(`--- ${path} ---\n${content}`);
      continue;
    }

    const dropped = content.length - allowance;
    const marker =
      `\n\n[... ${dropped.toLocaleString()} of this file's ${content.length.toLocaleString()} ` +
      `characters are NOT shown. The head and tail around this marker are. You cannot conclude ` +
      `from this file that something is absent — if a requirement turns on code that could be ` +
      `in the part you were not shown, the honest verdict is "unverified", naming this file. ...]\n\n`;
    const shownText = clipHeadAndTail(content, allowance, marker);
    budget -= allowance;
    clipped.push({ path, shown: allowance, total: content.length });
    parts.push(`--- ${path} (PARTIAL) ---\n${shownText}`);
  }

  return { text: parts.join("\n\n"), clipped, omitted };
}

/**
 * The audit you get when the audit could not run: every criterion unverified,
 * with the reason attached.
 *
 * Exported because the honest answer to "the budget ran out" or "the dispatch
 * failed" is the same as the honest answer to "nothing covers this" — nobody
 * has shown it works. Returning a clean sheet in those cases would make a
 * broken audit indistinguishable from a verified build, which is the exact
 * confusion this module exists to remove.
 */
export function unverifiedAudit(
  criteria: AcceptanceCriterion[],
  note: string,
  costUsd = 0,
): CompletionAudit {
  const verdicts: CriterionVerdict[] = criteria.map((c) => ({
    id: c.id,
    status: "unverified" as CriterionStatus,
    evidence: "",
    note,
  }));
  return { criteria, verdicts, ...tallyVerdicts(verdicts), costUsd };
}

export type ExtractResult = {
  criteria: AcceptanceCriterion[];
  costUsd: number;
  reason?: string;
  /** WHICH empty-result situation occurred, set if and only if `criteria` is
   *  empty. Carried out of here so the build can PERSIST it: a row with no
   *  audit used to say nothing about why, and `reason` above only ever reached
   *  the log. `none-stated` is the sole value that means the prompt had nothing
   *  to check; every other value means the audit's absence is a gap. */
  noCriteria?: NoCriteriaReason;
  /** Well-formed criteria the MAX_CRITERIA cap discarded. Non-zero means the
   *  audit's coverage is partial and its tallies understate what was asked. */
  dropped?: number;
};

/**
 * Pass 1: the user's own words, turned into checkable claims by something that
 * cannot write code. Never throws — a build must not fail because its audit
 * did, so every failure path returns no criteria and the build proceeds.
 */
export async function extractCriteria(opts: {
  dispatcher: AgentDispatcher;
  /** The RAW prompt, before expansion. Passing the expanded one would audit the
   *  build against our own additions rather than against what the user said. */
  prompt: string;
  sessionId: string;
  userId: string;
  projectId: string;
  provider: "anthropic" | "modal";
}): Promise<ExtractResult> {
  try {
    const result = await opts.dispatcher.dispatch({
      agentType: "acceptance",
      usageCategory: "build",
      provider: opts.provider,
      task: { description: opts.prompt, outputFormat: "json" },
      sessionId: opts.sessionId,
      userId: opts.userId,
      projectId: opts.projectId,
      costGuard: { cumulativeUsd: 0, maxUsd: EXTRACT_COST_CEILING_USD },
    });

    const stats: { dropped: number; noCriteriaReason?: NoCriteriaReason } = { dropped: 0 };
    const criteria = parseCriteria(result.finalContent || result.content, stats);
    if (stats.dropped > 0) {
      logger.warn(
        { sessionId: opts.sessionId, kept: criteria.length, dropped: stats.dropped },
        "[audit] criteria cap hit — these requirements will NOT be audited, so unverified=0 does not mean full coverage",
      );
    }
    if (criteria.length === 0) {
      // `none-stated` is not a failure: the extractor read the prompt and said
      // it asks for nothing checkable. Logged at info so it stops showing up
      // in a warning scan as though something broke, while the other six stay
      // at warn — they mean we do not know what the user asked for.
      const why = stats.noCriteriaReason ?? "wrong-shape";
      const head = (result.finalContent || result.content).slice(0, 300);
      if (why === "none-stated") {
        logger.info(
          { sessionId: opts.sessionId },
          "[audit] extractor states the prompt has no checkable criteria — not audited, and that is not a gap",
        );
      } else {
        logger.warn(
          { sessionId: opts.sessionId, why, head },
          "[audit] no criteria extracted — this build will NOT be audited and we do not know what was asked",
        );
      }
      return { criteria: [], costUsd: result.costUsd, reason: `no criteria parsed (${why})`, noCriteria: why };
    }
    return { criteria, costUsd: result.costUsd, dropped: stats.dropped };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn({ sessionId: opts.sessionId, err: reason }, "[audit] extraction failed");
    return { criteria: [], costUsd: 0, reason, noCriteria: "dispatch-failed" };
  }
}

/**
 * Pass 2: compare the criteria against the code that was actually produced.
 *
 * Never throws. On any failure the criteria are returned with every verdict
 * `unverified`, which is the honest answer: the audit could not run, so nothing
 * is proven. Returning "all good" there would make a broken audit indistinguish-
 * able from a clean build, which is the precise mistake this module exists to
 * stop.
 */
export async function auditCompletion(opts: {
  dispatcher: AgentDispatcher;
  criteria: AcceptanceCriterion[];
  files: Record<string, string>;
  gates: { checkPage: string; checkTypes: string; checkTests: string };
  sessionId: string;
  userId: string;
  projectId: string;
  provider: "anthropic" | "modal";
}): Promise<CompletionAudit> {
  const { criteria } = opts;
  const paths = Object.keys(opts.files);

  if (criteria.length === 0) {
    return { criteria: [], verdicts: [], proven: 0, contradicted: 0, unverified: 0, costUsd: 0 };
  }

  const excerpt = formatFilesForAudit(opts.files);

  const description = [
    "REQUIREMENTS TO CHECK",
    ...criteria.map((c) => `${c.id} [${c.kind}] ${c.text}`),
    "",
    "WHAT THE BUILD'S OWN GATES REPORTED",
    `${GATE_CITATIONS.page}: ${opts.gates.checkPage}`,
    `${GATE_CITATIONS.types}: ${opts.gates.checkTypes}`,
    `${GATE_CITATIONS.tests}: ${opts.gates.checkTests}`,
    "",
    `FILES IN THIS PROJECT (${paths.length})`,
    paths.join("\n"),
    "",
    "THE CODE",
    excerpt.text,
    // Said explicitly, because the alternative is the auditor guessing. A
    // `contradicted` verdict means "this is not implemented anywhere", and a
    // file it was shown in part cannot support that claim — only the code it
    // actually read can. The marker inside each clipped file says the same
    // thing at the point it matters; this line is the one a reader of the
    // prompt sees first.
    ...(excerpt.clipped.length > 0 || excerpt.omitted.length > 0
      ? [
          "",
          "WHAT YOU WERE NOT SHOWN — READ THIS BEFORE WRITING ANY VERDICT",
          ...excerpt.clipped.map(
            (c) =>
              `- ${c.path}: shown in part only (${c.shown.toLocaleString()} of ` +
              `${c.total.toLocaleString()} characters, head and tail).`,
          ),
          ...excerpt.omitted.map((p) => `- ${p}: not shown at all.`),
          "A requirement that turns on code in one of these files is \"unverified\", never",
          "\"contradicted\". Name the file in your note so the gap is attributable to this",
          "excerpt rather than to the build.",
        ]
      : []),
  ].join("\n");

  try {
    const result = await opts.dispatcher.dispatch({
      agentType: "audit",
      usageCategory: "build",
      provider: opts.provider,
      task: { description, outputFormat: "json" },
      sessionId: opts.sessionId,
      userId: opts.userId,
      projectId: opts.projectId,
      costGuard: { cumulativeUsd: 0, maxUsd: AUDIT_COST_CEILING_USD },
    });

    // Contents, not just paths: a `contradicted` verdict is only accepted when
    // its quote is found in the file it cites, and that lookup needs the code.
    const verdicts = parseVerdicts(result.finalContent || result.content, criteria, opts.files);
    if (excerpt.clipped.length > 0 || excerpt.omitted.length > 0) {
      // At info, not warn: a clipped excerpt on a large project is the budget
      // doing its job. It becomes a finding only beside an `unverified` verdict,
      // which is why both are on the row rather than only in this line.
      logger.info(
        {
          sessionId: opts.sessionId,
          clipped: excerpt.clipped.map((c) => `${c.path} ${c.shown}/${c.total}`),
          omitted: excerpt.omitted,
          unverified: tallyVerdicts(verdicts).unverified,
        },
        "[audit] the auditor was not shown every file whole",
      );
    }
    return {
      criteria,
      verdicts,
      ...tallyVerdicts(verdicts),
      costUsd: result.costUsd,
      excerpt: { clipped: excerpt.clipped, omitted: excerpt.omitted },
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn({ sessionId: opts.sessionId, err: reason }, "[audit] audit dispatch failed");
    // The excerpt is carried here too. A dispatch that failed was still built
    // from a clipped excerpt, and the next reader of the row should not have to
    // guess which kind of blind spot they are looking at.
    return {
      ...unverifiedAudit(criteria, "the audit could not run"),
      excerpt: { clipped: excerpt.clipped, omitted: excerpt.omitted },
    };
  }
}

/** Whether this build gets audited at all. A kill switch, and nothing else:
 *  unlike planning there is no size threshold, because a small build can miss a
 *  requirement just as easily as a large one — `editor-undo` was six files. */
export function shouldAudit(): boolean {
  return config.COMPLETION_AUDIT_ENABLED;
}
