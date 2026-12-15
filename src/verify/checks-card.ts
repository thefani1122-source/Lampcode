import type { EmptyStateFinding, LayoutFinding, PageFailureSummary } from "./page-failure.js";
import { testFailureDetail, type TestFailureSummary } from "./test-failure.js";
import type { NoCriteriaReason } from "./completion-audit.js";
/**
 * The build's own verdict on itself, in the user's words.
 *
 * Everything here was already being measured — `build_outcome`, `wiring.ts`
 * and the completion audit have produced it for weeks. CLAUDE.md records the
 * gap this closes: "None of this is visible to a user today." The audit card
 * was pulled from the UI because it was written for a maintainer, so this
 * module is only a translation layer, and it adds no new measurement.
 *
 * Two rules it must not break:
 *
 *  1. A gate that did not run is `skip`, never `pass`. "unverified is NOT a
 *     soft pass" is the whole reason the audit exists, and a card that rounded
 *     a missing check up to a tick would be the exact lie the audit was built
 *     to catch.
 *  2. A row is omitted when the question does not apply. A frontend-only app
 *     has no database, and showing it a greyed-out database line invites the
 *     user to think something broke.
 */

import type { AcceptanceCriterion, CriterionVerdict } from "../db/schema.js";

type Gate = "pass" | "fail" | "unavailable" | "never" | "none" | "not-applicable";

export interface CheckRow {
  id: string;
  /** The claim, in the user's terms — never a gate or tool name. */
  label: string;
  status: "pass" | "fail" | "warn" | "skip";
  /** Evidence in a few words. Absent when there is nothing honest to add. */
  detail?: string;
}

export interface ChecksCard {
  rows: CheckRow[];
  /** What the user asked for that the build could not show it had done. */
  missing: Array<{ text: string; note: string }>;
  /** What the build found wrong with its own work and fixed before showing it. */
  repairs: string[];
}

export interface ChecksInput {
  checkPage: Gate;
  checkTypes: Gate;
  checkTests: Gate;
  /** The agent stopped at its work-turn ceiling while it still wanted to continue. */
  turnsExhausted?: boolean;
  /** The spend ceiling stopped the agent while it still requested more work. */
  budgetExhausted?: boolean;
  wiring?: {
    deadHandlers: number;
    bareButtons: number;
    formsNoSubmit: number;
    deadLinks: number;
    missingEndpoints: number;
  };
  wiringRepaired?: number;
  journey?: {
    required: boolean;
    ran: boolean;
    passed: boolean;
    stepsRun: number;
    stepsExpected: number;
    reason?: string;
  };
  schemaApply?: { ran: boolean; ok: boolean; error?: string } | null;
  /**
   * What the RUNTIME verification tools did. Absent on a build with no backend
   * to verify, in which case none of these rows appear.
   *
   * These are tools the model chooses to call, so `called: false` is a normal
   * outcome and becomes "nobody checked this" — never a tick. That is the
   * whole reason they are on the card: the product's strongest checks were
   * invisible here, and a check missing from a report is read as a check that
   * passed.
   */
  verification?: {
    api: { called: boolean; mismatches: number; endpointsMissed: number };
    authz: { called: boolean; openEndpoints: number; probed: number };
    inputs: { called: boolean; findings: number; probed: number };
    tenancy: { called: boolean; findings: number };
    /**
     * Optional, and it has to be: this input is also built from a
     * `build_outcome` read back out of jsonb, which an older build of this
     * product wrote before this member existed. Declaring it required made
     * the card throw on exactly those rows — the stored shape is whatever was
     * current when it was written, not whatever the type says today. Any
     * member added here later needs the same treatment.
     */
    persistence?: {
      called: boolean;
      findings: number;
      neverReadBack: number;
      confirmed: number;
      truncated: boolean;
    };
  } | undefined;
  /**
   * What the self-authored tool path did. Optional for the same reason
   * `verification.persistence` is: this input is also rebuilt from a
   * `build_outcome` read back out of jsonb, and every row written before this
   * member existed has no idea about it.
   */
  selfTools?: { authored: number; testFailed: number; ran: number; unverifiedRuns: number; refused?: number } | undefined;
  /** Static framework and payment rule findings, split by how certain each is.
   *  `exact` means the code cannot do what it looks like it does. */
  frameworkRules?: { exact: number; likely: number; total: number } | undefined;
  audit?: { criteria: AcceptanceCriterion[]; verdicts: CriterionVerdict[] } | null;
  auditRepaired?: number;
  /** WHY the page gate failed, when the sweep recorded it. Used to replace the
   *  generic "the page is blank, missing expected first-run content, or
   *  reports a browser error" with what actually happened — that sentence
   *  lists three different failures and never said which one, so the row told
   *  the owner nothing they could act on. Absent keeps the generic wording,
   *  because no reason recorded is not a reason to invent one. */
  pageFailure?: PageFailureSummary | null | undefined;
  /** WHICH tests failed, when the test gate did. Replaces the words "some
   *  tests fail" — which were the ENTIRE account of the failure on build
   *  9275a67b (2026-12-14), on a row whose other two gates passed, and which
   *  nobody can act on. Absent keeps that wording, because no detail recorded
   *  is not a reason to invent one. */
  testFailure?: TestFailureSummary | null | undefined;
  /** Layout notes from the same sweep. These get a `warn` row, never a `fail`:
   *  until 2026-12-07 they were ANDed into the page gate, and an ordinary
   *  5-column data table (73px of overflow at 390px) and an ordinary
   *  `max-width:420px` login card both failed it with nothing wrong in the
   *  markup. Same reasoning as the two wiring kinds left out below — the fix
   *  is a product decision. Absent means the sweep found none OR did not run;
   *  either way there is no row, because a row saying "no layout problems"
   *  would claim a sweep that may never have happened. */
  layoutFindings?: LayoutFinding[] | null | undefined;
  emptyStateFindings?: EmptyStateFinding[] | null | undefined;
  /** WHY there is no audit, when there is none. Without this the card went
   *  silent: `audit` null means `missing` is empty, and an empty "what you
   *  asked for that is not there" list reads as "everything you asked for is
   *  there". That is the strongest claim the card can make and it was being
   *  made by an audit that never ran. */
  auditUnavailable?: { reason: NoCriteriaReason; detail?: string; costUsd: number } | null | undefined;
}

/** One sentence per reason, in the owner's terms rather than the parser's.
 *  `none-stated` is the only one that is not a warning. */
function auditUnavailableRow(
  info: { reason: NoCriteriaReason; detail?: string },
): CheckRow {
  const detail = ((): string => {
    switch (info.reason) {
      case "none-stated":
        return "your message did not state anything specific to check, so there was nothing to audit";
      case "audit-disabled":
        return "the completeness audit is switched off for this deployment";
      case "empty-response":
        return "the pass that reads your requirements returned nothing, so none were checked";
      case "not-json":
      case "wrong-shape":
      case "all-entries-invalid":
        return "the pass that reads your requirements did not answer usably, so none were checked";
      case "malformed-json":
        return "the pass that reads your requirements was cut off, so none were checked";
      case "dispatch-failed":
        return `the pass that reads your requirements could not run${info.detail ? `: ${info.detail}` : ""}`;
    }
  })();
  return {
    id: "requirements",
    label: "What you asked for was checked against what was built",
    // `none-stated` is a skip: nothing to gather evidence about. Every other
    // reason is a warn — the check did not happen and the card must not let
    // that pass quietly, which is the whole point of this row.
    status: info.reason === "none-stated" ? "skip" : "warn",
    detail,
  };
}

function gateRow(id: string, label: string, gate: Gate, passDetail: string, failDetail: string): CheckRow {
  if (gate === "pass") return { id, label, status: "pass", detail: passDetail };
  if (gate === "fail") return { id, label, status: "fail", detail: failDetail };
  // Distinct from "not checked" on purpose. "not checked" is a gap in the
  // evidence and should make the reader uneasy; this is that there was nothing
  // to gather evidence about, and reading it as a gap is what stopped an
  // analysis task from ever being reported successful.
  if (gate === "not-applicable") {
    return {
      id,
      label,
      status: "skip",
      detail: "does not apply: this task produced no page to open",
    };
  }
  // "unavailable" means the check could not run; "never"/"none" mean it was
  // not run at all. The user does not need that distinction — only the fact
  // that nobody has confirmed this.
  return { id, label, status: "skip", detail: "not checked" };
}

/** The failing routes and their first reason each, or the generic sentence
 *  when the sweep recorded nothing. Named routes first: "/pricing is blank"
 *  is actionable where "the page is blank, missing expected first-run content,
 *  or reports a browser error" is three guesses. */
function pageFailureDetail(summary: PageFailureSummary | null): string {
  if (summary === null || summary.routes.length === 0) {
    // Three guesses, and since 2026-12-11 one of them is no longer even a
    // thing this gate can fail on: a first-run empty state is a warn row of
    // its own now. Every path that records a failure also records a reason
    // (`tools/shared.ts` and `revalidateStaleGates`, both of which write a
    // "no-reason-recorded" summary rather than nothing), so this is the
    // last-resort wording for a row written before those paths existed.
    return "the page did not open correctly, and this build recorded no reason for it";
  }
  const parts = summary.routes.map((r) => {
    const why = r.reasons[0] ?? "no reason was recorded";
    return `${r.route}: ${why}`;
  });
  const more = summary.routesOmitted > 0 ? ` (and ${summary.routesOmitted} more route(s))` : "";
  return parts.join("; ") + more;
}

export function buildChecksCard(input: ChecksInput): ChecksCard {
  const rows: CheckRow[] = [
    gateRow(
      "opens",
      "The app opens and shows its main content",
      input.checkPage,
      // No longer "…or initial empty-state placeholders": an app that opens on
      // an empty first run PASSES this gate as of 2026-12-11, and claiming
      // otherwise in the pass wording would describe a check we stopped making.
      "the page opens with no errors and shows its main content",
      pageFailureDetail(input.pageFailure ?? null),
    ),
    gateRow("compiles", "The code compiles", input.checkTypes, "no type errors", "there are type errors"),
  ];

  // Tests only earn a line when there are some. "No tests" is not a finding
  // worth a row on a build nobody asked to test.
  if (input.checkTests !== "none" && input.checkTests !== "never") {
    rows.push(
      gateRow(
        "tests",
        "The tests pass",
        input.checkTests,
        "all green",
        // Named tests and their messages, instead of the three words that were
        // the whole receipt for a failing suite until 2026-12-14.
        testFailureDetail(input.testFailure ?? null),
      ),
    );
  }

  // Advisory, and deliberately AFTER the gates: the owner reads the verdict
  // first, then the notes. A finding here never changes `opens`.
  const layout = input.layoutFindings;
  if (layout && layout.length > 0) {
    const routes = layout.length === 1 ? "route" : "routes";
    const first = layout[0];
    const detail =
      first === undefined
        ? `${layout.length} ${routes} have layout notes`
        : `${first.route}: ${first.issues[0] ?? "layout note recorded without a description"}` +
          (layout.length > 1 ? ` (and ${layout.length - 1} more ${layout.length - 1 === 1 ? "route" : "routes"})` : "");
    rows.push({
      id: "layout",
      label: "The layout fits the screens it was checked at",
      status: "warn",
      detail,
    });
  }

  // The second advisory row, and the one that used to be a FAILURE. Until
  // 2026-12-11 `emptyState` was a term in a route's `ok`, so a complete,
  // working habit tracker whose first run read "Add your first habit" was
  // reported as a page failure while its type check passed and every control
  // was wired (build fc514b16). Whether a first run should ship seeded sample
  // rows is a product decision, so it is a note — but it is still SHOWN,
  // because bite 22's second half is that making something advisory is one
  // sentence away from deleting it.
  const emptyStates = input.emptyStateFindings;
  if (emptyStates && emptyStates.length > 0) {
    const first = emptyStates[0];
    const rest = emptyStates.length - 1;
    const detail =
      first === undefined
        ? `${emptyStates.length} route(s) opened on an empty state`
        : `${first.route}: ${first.copy}` +
          (rest > 0 ? ` (and ${rest} more ${rest === 1 ? "route" : "routes"})` : "");
    rows.push({
      id: "empty-state",
      label: "The app opens with content, not an empty state",
      status: "warn",
      detail,
    });
  }

  // Only when there is no audit. When there is one, the unproven requirements
  // are already reported through `missing` below and a second row would double
  // up. Absent `auditUnavailable` on an old row keeps the previous silence
  // rather than inventing a reason for it.
  if (!input.audit && input.auditUnavailable) {
    rows.push(auditUnavailableRow(input.auditUnavailable));
  }

  if (input.turnsExhausted || input.budgetExhausted) {
    rows.push({
      id: "completion",
      label: "The build finished all requested work",
      status: "warn",
      detail: input.turnsExhausted
        ? "the agent reached its work-turn limit before it could finish"
        : "the build budget was reached while the agent still had work to do",
    });
  }

  // The five kinds that mean a control renders but does nothing. The other two
  // wiring findings — orphan endpoints and placeholder text — are deliberately
  // left out: their fix is a product decision, not a defect, and counting them
  // here would mark a sound build as broken.
  const w = input.wiring;
  if (w) {
    const hollow =
      w.deadHandlers + w.bareButtons + w.formsNoSubmit + w.deadLinks + w.missingEndpoints;
    rows.push(
      hollow === 0
        ? { id: "controls", label: "Every button and form does something", status: "pass", detail: "all wired up" }
        : {
            id: "controls",
            label: "Every button and form does something",
            status: "warn",
            detail: `${hollow} ${hollow === 1 ? "control does" : "controls do"} nothing yet`,
          },
    );
  }

  if (input.journey?.required) {
    const journey = input.journey;
    rows.push({
      id: "journey",
      label: "A main user workflow works end to end",
      status: journey.passed ? "pass" : journey.ran ? "fail" : "warn",
      detail: journey.passed
        ? `${journey.stepsRun} steps completed in the browser`
        : journey.reason || (journey.ran
          ? `journey failed: ${journey.stepsRun} of ${journey.stepsExpected} steps completed`
          : "the required browser journey was not run"),
    });
  }

  const schema = input.schemaApply;
  if (schema) {
    if (schema.ok) {
      rows.push({ id: "data", label: "Your data really saves", status: "pass", detail: "tables created in your Supabase" });
    } else if (!schema.ran && schema.error === "no Supabase connected") {
      rows.push({ id: "data", label: "Your data really saves", status: "skip", detail: "no database connected yet" });
    } else {
      rows.push({
        id: "data",
        label: "Your data really saves",
        status: "fail",
        detail: "the tables could not be created",
      });
    }
  }

  // ── what the app DID, not what it looks like ────────────────────────────
  // Everything above this point can pass on an app that is broken for its
  // user: the page renders, the types compile, the tests import their modules
  // directly and never go over HTTP. These rows are the ones built from real
  // requests the app itself made in a real browser.
  const v = input.verification;
  if (v) {
    rows.push(
      !v.api.called
        ? {
            id: "api",
            label: "The app's own API calls return what the code expects",
            status: "skip",
            detail: "not checked",
          }
        : v.api.mismatches === 0 && v.api.endpointsMissed === 0
          ? {
              id: "api",
              label: "The app's own API calls return what the code expects",
              status: "pass",
              detail: "every request matched what the code reads from it",
            }
          : {
              id: "api",
              label: "The app's own API calls return what the code expects",
              // A mismatch breaks the app for its user; an endpoint nothing
              // called is a gap in the checking, not a defect in the app, so
              // the two must not look the same.
              status: v.api.mismatches > 0 ? "fail" : "warn",
              detail: [
                v.api.mismatches > 0
                  ? `${v.api.mismatches} response${v.api.mismatches === 1 ? "" : "s"} did not match what the code reads`
                  : "",
                v.api.endpointsMissed > 0
                  ? `${v.api.endpointsMissed} endpoint${v.api.endpointsMissed === 1 ? " was" : "s were"} never called, so nothing was checked about ${v.api.endpointsMissed === 1 ? "it" : "them"}`
                  : "",
              ].filter(Boolean).join("; "),
            },
    );

    rows.push(
      !v.authz.called
        ? { id: "authz", label: "Private data needs a login", status: "skip", detail: "not checked" }
        : v.authz.openEndpoints > 0
          ? {
              id: "authz",
              label: "Private data needs a login",
              status: "fail",
              detail: `${v.authz.openEndpoints} endpoint${v.authz.openEndpoints === 1 ? " answers" : "s answer"} with data to anyone, with no login at all`,
            }
          : {
              id: "authz",
              label: "Private data needs a login",
              status: "pass",
              detail: `${v.authz.probed} call${v.authz.probed === 1 ? "" : "s"} replayed without credentials and refused`,
            },
    );

    if (v.tenancy.called) {
      rows.push(
        v.tenancy.findings > 0
          ? {
              id: "tenancy",
              label: "One person's data stays with that person",
              status: "fail",
              detail: `${v.tenancy.findings} place${v.tenancy.findings === 1 ? "" : "s"} where a logged-in user was shown rows belonging to more than one account`,
            }
          : {
              id: "tenancy",
              label: "One person's data stays with that person",
              status: "pass",
              // Deliberately not "isolation verified". A clean result here means
              // no listing leaked; it cannot prove a row is safe when asked for
              // BY ID, which needs a second real account.
              detail: "no list of records came back carrying another account's rows",
            },
      );
    }

    rows.push(
      !v.inputs.called
        ? { id: "inputs", label: "Bad input is refused, not crashed on", status: "skip", detail: "not checked" }
        : v.inputs.findings > 0
          ? {
              id: "inputs",
              label: "Bad input is refused, not crashed on",
              status: "warn",
              detail: `${v.inputs.findings} endpoint${v.inputs.findings === 1 ? "" : "s"} crashed, leaked an internal error, or accepted a value that cannot mean anything`,
            }
          : {
              id: "inputs",
              label: "Bad input is refused, not crashed on",
              status: "pass",
              detail: `${v.inputs.probed} endpoint${v.inputs.probed === 1 ? "" : "s"} refused every bad value sent to ${v.inputs.probed === 1 ? "it" : "them"}`,
            },
    );

    // The row for the complaint named most often about agentic coding: Save
    // says it worked and the data is not there.
    //
    // Four states, and three of them are NOT a pass. A write nothing read
    // back is the common case on a build that only loaded pages, and calling
    // that a tick would be the worst lie on this card — it is the exact
    // sentence the user was told by the last tool that got this wrong.
    const p = v.persistence;
    if (p !== undefined && p.called && !p.truncated && (p.findings > 0 || p.confirmed > 0 || p.neverReadBack > 0)) {
      const label = "What you save comes back";
      rows.push(
        p.findings > 0
          ? {
              id: "persistence",
              label,
              status: "fail",
              detail: `${p.findings} save${p.findings === 1 ? "" : "s"} reported success, and reading the same list again did not show ${p.findings === 1 ? "it" : "them"}`,
            }
          : p.confirmed > 0
            ? {
                id: "persistence",
                label,
                status: "pass",
                detail: `${p.confirmed} save${p.confirmed === 1 ? " was" : "s were"} found again when the app re-read the list` +
                  (p.neverReadBack > 0
                    ? `, though ${p.neverReadBack} other${p.neverReadBack === 1 ? "" : "s"} ${p.neverReadBack === 1 ? "was" : "were"} never re-read`
                    : ""),
              }
            : {
                id: "persistence",
                label,
                status: "skip",
                detail: `${p.neverReadBack} save${p.neverReadBack === 1 ? "" : "s"} went through, but nothing read the data back afterwards, so nothing here says it stuck`,
              },
      );
    }
  }

  // What the build wrote for itself, and whether it was used.
  //
  // The row is OMITTED when no tool was written and none was used, rather than
  // shown as "not checked": the question did not apply to this build, and a
  // skip row would read as something that went wrong. Same rule the tests row
  // follows.
  //
  // It is never `fail`. A tool that did not work does not mean the app is
  // broken for its user, and `fail` is reserved for that. An unverified run is
  // `warn` — a gap in the checking, not a broken app.
  const st = input.selfTools;
  const refused = st?.refused ?? 0;
  if (st !== undefined && (st.authored > 0 || st.ran > 0 || refused > 0)) {
    const label = "Tools it wrote for this job";
    rows.push(
      // A refused run is reported FIRST and as a warn, because it is the only
      // one of these states where the build asked for something and nothing
      // happened. Staying quiet about it would read as "no tool was needed".
      refused > 0
        ? {
            id: "self-tools",
            label,
            status: "warn",
            detail:
              `${refused} tool run(s) were stopped before they started: the limit you approved — the ` +
              "hosts it could reach — could not be applied to the sandbox, so it was not run at all. " +
              "Nothing ran with more access than you agreed to, and nothing it would have fetched is here.",
          }
        : st.unverifiedRuns > 0
        ? {
            id: "self-tools",
            label,
            status: "warn",
            detail:
              `${st.unverifiedRuns} tool run(s) went ahead without the limits the tool was approved ` +
              "under actually in force, so what they reported is unverified — not wrong, just not vouched for.",
          }
        : st.ran > 0
          ? {
              id: "self-tools",
              label,
              status: "pass",
              detail:
                (st.authored > 0
                  ? `${st.authored} tool(s) were written for this build and used. `
                  : "A tool written on an earlier build was used. ") +
                "Each one passed a test of its own before being kept, and ran with no access beyond what you approved.",
            }
          : {
              id: "self-tools",
              label,
              status: "skip",
              detail:
                `${st.authored} tool(s) were written but never used, so nothing here says they helped.`,
            },
    );
  }

  // Static rules — no request needed, so this row appears on every build that
  // has code. Only `exact` findings are counted as a failure: a `likely` is
  // evidence that something is MISSING, which is the one thing a parser can
  // misread, and a build marked broken on a maybe teaches the user to ignore
  // the card.
  const fr = input.frameworkRules;
  if (fr && fr.total > 0) {
    rows.push(
      fr.exact > 0
        ? {
            id: "known-mistakes",
            label: "No known framework or payment mistakes",
            status: "fail",
            detail: `${fr.exact} definite ${fr.exact === 1 ? "problem" : "problems"}` +
              (fr.likely > 0 ? `, and ${fr.likely} more worth a look` : ""),
          }
        : {
            id: "known-mistakes",
            label: "No known framework or payment mistakes",
            status: "warn",
            detail: `${fr.likely} thing${fr.likely === 1 ? "" : "s"} worth a look — each one may be fine`,
          },
    );
  }

  const missing = (input.audit?.verdicts ?? [])
    .filter((v) => v.status !== "proven")
    .map((v) => {
      const criterion = input.audit?.criteria.find((c) => c.id === v.id);
      return { text: criterion?.text ?? v.id, note: v.note };
    })
    .filter((m) => m.text.trim().length > 0)
    .slice(0, 8);

  const repairs: string[] = [];
  const repaired = input.wiringRepaired ?? 0;
  if (repaired > 0) {
    repairs.push(
      `Found ${repaired} ${repaired === 1 ? "control that did" : "controls that did"} nothing, and fixed ${repaired === 1 ? "it" : "them"}`,
    );
  }
  const auditRepaired = input.auditRepaired ?? 0;
  if (auditRepaired > 0) {
    repairs.push(
      `Noticed ${auditRepaired} ${auditRepaired === 1 ? "thing" : "things"} you asked for that ${auditRepaired === 1 ? "was" : "were"} missing, and built ${auditRepaired === 1 ? "it" : "them"}`,
    );
  }

  return { rows, missing, repairs };
}
