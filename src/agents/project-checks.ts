/**
 * The project's OWN checks, run by Lampcode after the terminal agent changes
 * the user's folder — phase 2, M4 (2026-12-21).
 *
 * Until this, a local turn that changed files was recorded "completed" and
 * never "success": the model may have run the tests, but that is its own
 * account, and the record must not claim a verification nobody measured
 * (run-local-agent.ts, `localTurnStatus`). The first real-model run showed the
 * model running `npm test` itself on every change — so the measurement was
 * being taken and thrown away. This module takes it on Lampcode's side.
 *
 * Three rules decide what runs, and each one is a way this could go wrong:
 *
 *  - **Only what the project declares.** A script in `package.json`, or `tsc`
 *    when the project has a tsconfig AND its own TypeScript installed; since
 *    2026-12-22 also pytest when the project configures or declares it,
 *    `cargo test` for a Cargo.toml, `go test ./...` for a go.mod, and
 *    `make test` for a Makefile test target. Never a
 *    guess at a test runner the project does not use: a check that fails
 *    because WE picked the wrong command is a nudge the model cannot act on,
 *    paid for with real money.
 *  - **Nothing that changes files.** These run after the turn's last change and
 *    outside the turn journal, so a `lint --fix` or `jest -u` would edit the
 *    user's code with no record and no undo. Such scripts are SKIPPED, and the
 *    skip is reported with its reason — never dropped (bite 25).
 *  - **Nothing that waits for ever.** A watch-mode script never exits; it is
 *    skipped, and every run has a deadline. `CI=true` is set so test runners
 *    that would otherwise prompt or watch run once.
 *
 * This file imports nothing that touches a database, a network or a sandbox:
 * the runner is handed in, so every case runs against a real temp folder or a
 * fake without the server graph (bite 9).
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { redactShellOutput } from "../verify/shell-policy.js";

export type ProjectCheckKind = "typecheck" | "lint" | "test";

/**
 * What a folder says about the projects in it besides package.json — the
 * other half of "only what the project declares" (2026-12-22). Every field is
 * evidence the project itself put there, never a guess from the language.
 */
export interface OtherEcosystemFacts {
  /** pytest is configured (pytest.ini, conftest.py, [tool.pytest…] in
   *  pyproject.toml, [tool:pytest] in setup.cfg, [pytest] in tox.ini), or it is
   *  a declared dependency AND test files exist. */
  readonly pytest: boolean;
  /** The interpreter name this machine answers to. */
  readonly python: "python3" | "python";
  readonly cargo: boolean;
  readonly goMod: boolean;
  /** A Makefile with a `test:` target. */
  readonly makeTest: boolean;
}

export const NO_OTHER_ECOSYSTEMS: OtherEcosystemFacts = { pytest: false, python: "python3", cargo: false, goMod: false, makeTest: false };

export interface ProjectCheck {
  readonly kind: ProjectCheckKind;
  /** Exactly what is run, from the project directory. */
  readonly command: string;
  /** Where it came from, in words: `package.json "test" script`. */
  readonly source: string;
  /** Environment assignments put in front of `command` when it RUNS, kept
   *  out of `command` so what the user is shown stays the command itself. */
  readonly runPrefix?: string;
}

export interface SkippedCheck {
  readonly kind: ProjectCheckKind;
  readonly script: string;
  readonly reason: string;
}

export interface ProjectCheckPlan {
  readonly checks: readonly ProjectCheck[];
  readonly skipped: readonly SkippedCheck[];
  /** Why there is nothing to run, when there is nothing. Null otherwise. */
  readonly noneReason: string | null;
}

export type ProjectCheckVerdict = "pass" | "fail" | "unavailable";

export interface ProjectCheckResult {
  readonly kind: ProjectCheckKind;
  readonly command: string;
  readonly verdict: ProjectCheckVerdict;
  /** Null when it never produced an exit code (could not start, timed out). */
  readonly exitCode: number | null;
  readonly ms: number;
  /** The end of its output, secrets removed. The end is where a failing
   *  suite or compiler puts what matters. */
  readonly tail: string;
  /** Why an `unavailable` check could not give a verdict, when that is known. */
  readonly reason?: string;
}

/** Script names read as a type check, first match wins. */
const TYPECHECK_SCRIPTS = ["typecheck", "type-check", "check-types", "types", "tsc"] as const;

/** Per check. A real suite can be slow; one that takes longer than this on a
 *  single turn is reported `unavailable`, never `pass`. */
export const CHECK_TIMEOUT_MS = 180_000;

/** The characters of output kept per check, for the record and the nudge. */
export const CHECK_TAIL_CHARS = 1_500;

/** The script npm writes into a new package.json. Running it is a failure that
 *  says nothing about the code. */
const NPM_PLACEHOLDER_TEST = /no test specified/i;

/** A script that edits files. Matched on the script BODY, not its name. */
const MUTATING = /(?:^|\s)--fix\b|(?:^|\s)--write\b|(?:^|\s)-w(?:\s|$)|(?:^|\s)-u(?:\s|$)|--update(?:Snapshot)?\b/;

/** A script that does not exit on its own. */
const WATCHING = /(?:^|\s)--watch(?:All)?\b|(?:^|\s)watch(?:\s|$)|(?:^|\s)serve(?:\s|$)|(?:^|\s)dev(?:\s|$)/;

function scriptCommand(name: string): string {
  return name === "test" ? "npm test" : `npm run ${name}`;
}

/**
 * Decides what to run from the manifest and two facts about the folder. Pure,
 * so the rules can be pinned without a disk.
 */
export function planProjectChecks(
  manifest: unknown,
  facts: { readonly hasTsconfig: boolean; readonly hasLocalTsc: boolean; readonly other?: OtherEcosystemFacts },
): ProjectCheckPlan {
  const scripts: Record<string, string> = {};
  if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
    const raw = (manifest as Record<string, unknown>)["scripts"];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim() !== "") scripts[k] = v;
      }
    }
  }

  const checks: ProjectCheck[] = [];
  const skipped: SkippedCheck[] = [];

  const consider = (kind: ProjectCheckKind, name: string): boolean => {
    const body = scripts[name];
    if (body === undefined) return false;
    if (kind === "test" && NPM_PLACEHOLDER_TEST.test(body)) {
      skipped.push({ kind, script: name, reason: "it is npm's placeholder, not a test suite" });
      return true;
    }
    if (MUTATING.test(body)) {
      skipped.push({ kind, script: name, reason: "it changes files, and a check run after the turn has no undo record" });
      return true;
    }
    if (WATCHING.test(body)) {
      skipped.push({ kind, script: name, reason: "it watches for changes and never exits on its own" });
      return true;
    }
    checks.push({ kind, command: scriptCommand(name), source: `package.json "${name}" script` });
    return true;
  };

  // Cheapest first: a type error is usually the cause of a test failure, and
  // the nudge should lead with the cause.
  const typecheckScript = TYPECHECK_SCRIPTS.find((n) => scripts[n] !== undefined);
  if (typecheckScript !== undefined) consider("typecheck", typecheckScript);
  else if (facts.hasTsconfig && facts.hasLocalTsc) {
    checks.push({ kind: "typecheck", command: "npx --no tsc --noEmit", source: "tsconfig.json and the project's own TypeScript" });
  }
  consider("lint", "lint");
  consider("test", "test");

  // The other toolchains, each only on its own manifest's say-so. A project
  // that is both (a Node front end over a Python API) gets both.
  const other = facts.other ?? NO_OTHER_ECOSYSTEMS;
  if (other.pytest) {
    // A fresh bytecode cache on every run. Python reuses a .pyc when the
    // source's mtime (whole seconds) and size match what it recorded, so a
    // same-size edit inside one second — `a + b` → `a - b` — is tested as the
    // OLD code and passes. Measured 2026-12-22: this suite's own pytest case
    // went green on a broken file that way. The prefix redirects both the read
    // and the write of __pycache__, so the user's folder is not touched either.
    checks.push({
      kind: "test",
      command: `${other.python} -m pytest -q`,
      source: "the project's pytest configuration",
      runPrefix: 'PYTHONPYCACHEPREFIX="${TMPDIR:-/tmp}/lampcode-pyc-$$"',
    });
  }
  if (other.cargo) checks.push({ kind: "test", command: "cargo test", source: "Cargo.toml" });
  if (other.goMod) checks.push({ kind: "test", command: "go test ./...", source: "go.mod" });
  if (other.makeTest && !checks.some((c) => c.kind === "test")) {
    checks.push({ kind: "test", command: "make test", source: "the Makefile's test target" });
  }

  const noneReason =
    checks.length > 0
      ? null
      : manifest === null
        ? "there is no package.json here, and no pytest setup, Cargo.toml, go.mod or Makefile test target, so the project declares no checks"
        : skipped.length > 0
          ? "every check script this project declares was skipped"
          : "package.json declares no test, lint or typecheck script";

  return { checks, skipped, noneReason };
}

/** Reads the folder and plans. A manifest that cannot be parsed plans nothing
 *  and says why, rather than throwing into the turn. */
export function detectProjectChecks(dir: string): ProjectCheckPlan {
  const path = join(dir, "package.json");
  let manifest: unknown = null;
  if (existsSync(path)) {
    try {
      manifest = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return { checks: [], skipped: [], noneReason: "package.json could not be parsed, so no check could be read from it" };
    }
  }
  return planProjectChecks(manifest, {
    hasTsconfig: existsSync(join(dir, "tsconfig.json")),
    hasLocalTsc: existsSync(join(dir, "node_modules", ".bin", "tsc")),
    other: detectOtherEcosystems(dir),
  });
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** Reads the evidence for OtherEcosystemFacts off the folder. Never throws. */
export function detectOtherEcosystems(dir: string, platform: NodeJS.Platform = process.platform): OtherEcosystemFacts {
  const pyproject = readText(join(dir, "pyproject.toml"));
  const configured =
    existsSync(join(dir, "pytest.ini")) ||
    existsSync(join(dir, "conftest.py")) ||
    /^\[tool\.pytest/m.test(pyproject) ||
    /^\[tool:pytest\]/m.test(readText(join(dir, "setup.cfg"))) ||
    /^\[pytest\]/m.test(readText(join(dir, "tox.ini")));
  const declared =
    /\bpytest\b/.test(pyproject) ||
    ["requirements.txt", "requirements-dev.txt", "requirements_dev.txt", "dev-requirements.txt"].some((f) =>
      /^\s*pytest\b/im.test(readText(join(dir, f))),
    );
  let hasTestFiles = existsSync(join(dir, "tests")) || existsSync(join(dir, "test"));
  if (!hasTestFiles) {
    try {
      hasTestFiles = readdirSync(dir).some((n) => /^test_.*\.py$|_test\.py$/.test(n));
    } catch {
      hasTestFiles = false;
    }
  }
  return {
    pytest: configured || (declared && hasTestFiles),
    python: platform === "win32" ? "python" : "python3",
    cargo: existsSync(join(dir, "Cargo.toml")),
    goMod: existsSync(join(dir, "go.mod")),
    makeTest: /^test\s*:/m.test(readText(join(dir, "Makefile"))),
  };
}

/**
 * A check that could not RUN must not read as one that failed: the model
 * cannot fix a toolchain that is not installed, and a nudge saying "pytest
 * failed" when pytest is absent buys a wasted round. Exit 127 is the shell's
 * "command not found"; pytest has two codes of its own.
 */
export function unavailableReason(command: string, exitCode: number, output: string): string | null {
  if (exitCode === 127 || /is not recognized as an internal or external command/i.test(output)) {
    return `\`${command.split(" ")[0]}\` is not installed or not on PATH`;
  }
  if (/-m pytest\b/.test(command)) {
    if (exitCode === 1 && /No module named pytest/.test(output)) return "pytest is not installed for this Python";
    if (exitCode === 5) return "pytest collected no tests";
  }
  return null;
}

/** What runs one command in the project folder — `runShellCommand`'s shape. */
export type CheckRunner = (
  command: string,
  timeoutMs: number,
) => Promise<{ ran: boolean; exitCode: number | null; stdout: string; stderr: string; secrets?: readonly string[] }>;

function tailOf(text: string, secrets: readonly string[]): string {
  const clean = redactShellOutput(text, secrets).text.trimEnd();
  return clean.length <= CHECK_TAIL_CHARS ? clean : `…${clean.slice(clean.length - CHECK_TAIL_CHARS)}`;
}

/**
 * Runs every planned check, in order, each under its own deadline. One that
 * could not run or did not finish is `unavailable` — never `pass`, and never
 * `fail` either, because the model cannot fix our timeout.
 */
export async function runProjectChecks(
  checks: readonly ProjectCheck[],
  run: CheckRunner,
  options: { readonly timeoutMs?: number; readonly now?: () => number } = {},
): Promise<ProjectCheckResult[]> {
  const timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const out: ProjectCheckResult[] = [];
  for (const check of checks) {
    const t0 = now();
    const r = await run(`CI=true ${check.runPrefix ? `${check.runPrefix} ` : ""}${check.command}`, timeoutMs).catch(() => null);
    const ms = now() - t0;
    if (r === null || !r.ran || r.exitCode === null) {
      out.push({
        kind: check.kind,
        command: check.command,
        verdict: "unavailable",
        exitCode: null,
        ms,
        tail: r ? tailOf(`${r.stdout}\n${r.stderr}`, r.secrets ?? []) : "",
      });
      continue;
    }
    const why = r.exitCode === 0 ? null : unavailableReason(check.command, r.exitCode, `${r.stdout}\n${r.stderr}`);
    out.push({
      kind: check.kind,
      command: check.command,
      verdict: r.exitCode === 0 ? "pass" : why !== null ? "unavailable" : "fail",
      exitCode: r.exitCode,
      ms,
      tail: tailOf(`${r.stdout}\n${r.stderr}`, r.secrets ?? []),
      ...(why !== null ? { reason: why } : {}),
    });
  }
  return out;
}

/** One line per result, for the terminal and the record. */
export function describeCheckResult(r: ProjectCheckResult): string {
  const secs = `${(r.ms / 1000).toFixed(1)} s`;
  if (r.verdict === "pass") return `✓ ${r.command} passed (${secs})`;
  if (r.verdict === "fail") return `✗ ${r.command} failed (exit ${r.exitCode}, ${secs})`;
  return `· ${r.command} could not be checked: ${r.reason ?? "it did not finish or could not start"} (${secs})`;
}

/**
 * The turn's verdict from its checks. `none` when nothing ran — which is NOT
 * a pass: a change nobody measured is unverified (unknown vs none).
 */
export function checksVerdict(results: readonly ProjectCheckResult[]): "pass" | "fail" | "unverified" | "none" {
  if (results.length === 0) return "none";
  if (results.some((r) => r.verdict === "fail")) return "fail";
  if (results.every((r) => r.verdict === "pass")) return "pass";
  return "unverified";
}

/** Mapped onto the record's existing gate fields, so a reader of
 *  `build_outcome` needs no new vocabulary for the common case. */
export function gateFieldsFrom(results: readonly ProjectCheckResult[]): {
  checkTypes: "pass" | "fail" | "unavailable" | "never";
  checkTests: "pass" | "fail" | "unavailable" | "never";
} {
  const fold = (kind: ProjectCheckKind): "pass" | "fail" | "unavailable" | "never" => {
    const of = results.filter((r) => r.kind === kind);
    if (of.length === 0) return "never";
    if (of.some((r) => r.verdict === "fail")) return "fail";
    if (of.some((r) => r.verdict === "unavailable")) return "unavailable";
    return "pass";
  };
  return { checkTypes: fold("typecheck"), checkTests: fold("test") };
}

/** How many times one turn may be handed a failing check back. Same number,
 *  and the same reasons, as MAX_GATE_NUDGES in unfinished-gates.ts. */
export const MAX_CHECK_NUDGES = 2;

/**
 * What the model is told when it ends a turn while a check it can fix fails —
 * or null when nothing failed. The failing command and the end of its output
 * are quoted: "a check failed" is a scold, the compiler's own line is
 * something to act on.
 */
export function checksNudge(results: readonly ProjectCheckResult[], attempt: number): string | null {
  const failed = results.filter((r) => r.verdict === "fail");
  if (failed.length === 0) return null;
  const lines: string[] = [
    "You ended your turn, but this project's own checks — which Lampcode ran in the folder after your last change — do not agree:",
    "",
  ];
  for (const r of failed) {
    lines.push(`- \`${r.command}\` FAILED (exit ${r.exitCode}). The end of its output:`, "```", r.tail.slice(-900) || "(no output)", "```");
  }
  lines.push(
    "",
    "Run the same command yourself before concluding it passes. If this failure was already there before your change " +
      "and has nothing to do with it, say so in your answer — that is an acceptable answer, and Lampcode cannot tell " +
      "the difference on its own.",
  );
  if (attempt >= MAX_CHECK_NUDGES) {
    lines.push(
      "",
      "This is the last time you will be asked. Either fix the cause, or say in your answer which check fails, what it " +
        "says, and why it cannot be cleared here (for example: a dependency is not installed). Do not simply repeat " +
        "that the work is complete: the user is shown the check's verdict, not your claim.",
    );
  }
  return lines.join("\n");
}
