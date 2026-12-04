/**
 * What worked in the last build and does not work now.
 *
 * Every gate in this product already re-runs on every build — typecheck, the
 * test command, the page render, the journey, the wiring scan. What was
 * missing was the COMPARISON. A build could turn a passing journey into a
 * failing one and report it as nothing more than one red line among twenty,
 * indistinguishable from a journey that had never passed at all. The user had
 * to remember the last build to notice, and nobody remembers the last build.
 *
 * So this module adds no checking. It stores the previous build's verdict and
 * subtracts. The baseline is the checks card's own rows, because those are
 * already the canonical list of what this product claims about a build — a
 * second, parallel list of "things that worked" would drift from the card
 * within a month.
 *
 * Only the row id and its status are stored, never the label. Labels are
 * wording and get reworded; the id is the contract between two builds. A
 * regression's label is therefore taken from the CURRENT row, which is the
 * one the user is looking at.
 *
 * The one distinction this module exists to keep:
 *
 *   pass → fail/warn   the app itself stopped doing something it did
 *   pass → skip        nobody checked this time, so NOTHING is known
 *
 * Collapsing those two into one "regression" count would be the same lie as
 * a card that shows a tick for a check that never ran. A build that skipped
 * its journey has not broken the journey; it has stopped being able to say.
 *
 * What this does NOT catch, stated here so nobody reads silence as coverage:
 *
 *  - A row the card stops printing altogether. That almost always means the
 *    question stopped applying — the backend was deleted, the database was
 *    disconnected — which is the user's own change and not a fault, so it is
 *    omitted. The cost of that choice is the `tests` row: the card omits it
 *    when there are no tests to run, so a project that HAD passing tests and
 *    now reports none disappears from the comparison instead of being
 *    flagged. Telling those two cases apart needs the reason a row was
 *    dropped, which only the card knows, and an id allow-list here would rot
 *    the first time a row is added.
 *  - Anything the card does not measure. This module subtracts; it cannot see
 *    what was never checked in the first place.
 */

import type { CheckRow } from "./checks-card.js";

export type CheckStatus = "pass" | "fail" | "warn" | "skip";

/** The previous build's verdict, as stored in `build_outcome.checkRows`. */
export interface RowSnapshot {
  id: string;
  status: CheckStatus;
}

export type RegressionKind = "broke" | "unchecked";

export interface Regression {
  id: string;
  /** Taken from the current row — see the note on labels above. */
  label: string;
  kind: RegressionKind;
  was: CheckStatus;
  now: CheckStatus;
}

export interface Recovery {
  id: string;
  label: string;
  was: CheckStatus;
}

export interface RegressionReport {
  /** Worked before, does not now. */
  regressions: Regression[];
  /** Did not work before, works now. */
  recoveries: Recovery[];
  /** How many of this build's rows had a previous verdict to compare against. */
  compared: number;
  /**
   * Whether a previous build's rows existed at all. False on a project's
   * first build, and `regressions: []` then means "nothing to compare",
   * NOT "nothing regressed" — the two must never read the same.
   *
   * The baseline is the most recent build that got far enough to produce a
   * card, which is not always the immediately previous one: a build that
   * crashed early has no rows, and letting it erase the baseline would mean
   * one failed build hides every regression in the build after it. That is
   * why the wording says "before this build" and not "in your last build".
   */
  hadBaseline: boolean;
}

/** Keep the report readable; a build that breaks everything says so in prose. */
export const MAX_REPORTED = 6;

/** The shape stored for the NEXT build to compare against. */
export function snapshotRows(rows: readonly CheckRow[]): RowSnapshot[] {
  return rows.map((row) => ({ id: row.id, status: row.status }));
}

/**
 * Compare this build's rows against the previous build's.
 *
 * A row the baseline does not mention is new — it makes no claim about the
 * past, so it can never be a regression. A row the baseline HAS and this
 * build does not is omitted too: that means the question stopped applying
 * (the backend was removed, the database went away), which is the user's own
 * change and not a fault.
 */
export function findRegressions(
  baseline: readonly RowSnapshot[] | undefined,
  now: readonly CheckRow[],
): RegressionReport {
  if (baseline === undefined || baseline.length === 0) {
    return { regressions: [], recoveries: [], compared: 0, hadBaseline: false };
  }

  const before = new Map<string, CheckStatus>();
  for (const row of baseline) before.set(row.id, row.status);

  const regressions: Regression[] = [];
  const recoveries: Recovery[] = [];
  let compared = 0;

  for (const row of now) {
    const was = before.get(row.id);
    if (was === undefined) continue;
    compared += 1;

    if (was === "pass" && row.status !== "pass") {
      regressions.push({
        id: row.id,
        label: row.label,
        kind: row.status === "skip" ? "unchecked" : "broke",
        was,
        now: row.status,
      });
      continue;
    }

    if (row.status === "pass" && (was === "fail" || was === "warn")) {
      recoveries.push({ id: row.id, label: row.label, was });
    }
  }

  // Broken first: a user reading one line should read the worst one.
  const order: Record<RegressionKind, number> = { broke: 0, unchecked: 1 };
  regressions.sort((a, b) => order[a.kind] - order[b.kind]);

  return {
    regressions: regressions.slice(0, MAX_REPORTED),
    recoveries: recoveries.slice(0, MAX_REPORTED),
    compared,
    hadBaseline: true,
  };
}

function list(labels: readonly string[]): string {
  return labels.join("; ");
}

/**
 * Lines for the end of the build summary, in the user's words.
 *
 * Returns an empty array when there is nothing honest to say: a first build,
 * or a build where nothing changed. Silence is correct there — a line saying
 * "no regressions" on a project with no previous build would be a claim the
 * data does not support.
 */
export function formatRegressionLines(report: RegressionReport): string[] {
  if (!report.hadBaseline) return [];

  const lines: string[] = [];
  const broke = report.regressions.filter((r) => r.kind === "broke");
  const unchecked = report.regressions.filter((r) => r.kind === "unchecked");

  if (broke.length > 0) {
    lines.push(
      `• Worked before this build and does not now: ${list(broke.map((r) => r.label))}. This build changed something that used to work.`,
    );
  }
  if (unchecked.length > 0) {
    lines.push(
      `• Worked before this build and was not checked this time: ${list(unchecked.map((r) => r.label))}. That is not a report that it broke — it is a report that nothing here knows either way, so treat it as unverified.`,
    );
  }
  if (broke.length === 0 && unchecked.length === 0 && report.recoveries.length > 0) {
    lines.push(
      `• Fixed since the last build that was measured: ${list(report.recoveries.map((r) => r.label))}.`,
    );
  }
  return lines;
}
