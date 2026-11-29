/**
 * A gate that could not run must say WHY. Run by `npm test`.
 *
 * WHY THIS EXISTS — from a real build, 2026-11-29. check_page reported "the
 * sandbox did not respond" and nothing else. The model's own report: *"The
 * reported check_page failure still needs its actual error output to
 * diagnose."* It guessed, broke compilation, reverted, and three requirements
 * were left unconfirmed — all for a missing string.
 *
 * Two invariants, both regressions waiting to happen because the type allows
 * them:
 *
 *  1. Every `unavailable: true` carries a `reason`. GateResult makes `reason`
 *     optional, so nothing but this stops the next site omitting it.
 *  2. Every repair loop destructures `unavailable`. `ok` is TRUE when a gate
 *     could not run — deliberately, so infrastructure trouble never fails a
 *     delivered build — so a loop reading only `ok` exits as though the gate
 *     had passed. Both loops did exactly that until this was written.
 *
 * Read as TEXT, not imported: e2b-service.ts pulls config, Redis and the E2B
 * SDK and hangs outside the server process (CLAUDE.md #9). Same approach
 * review-units.ts takes for the same reason.
 */
import { readFileSync } from "node:fs";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const e2b = readFileSync("src/preview/e2b-service.ts", "utf8");
const build = readFileSync("src/server/routes/build.ts", "utf8");

// ── 1. unavailable implies a reason ────────────────────────────────────────
// Each `unavailable: true` is checked inside the object literal that holds
// it, so a site that sets the flag and omits the cause is named.
const literals = [...e2b.matchAll(/\{[^{}]*unavailable:\s*true[^{}]*\}/g)].map((m) => m[0]);
ok("the unavailable sites are still findable", literals.length > 0,
   "the regex found none — if the shape changed, update this test rather than deleting it");

const withoutReason = literals.filter((lit) => !/reason:/.test(lit));
ok(
  "every gate that reports unavailable also reports why",
  withoutReason.length === 0,
  withoutReason.map((l) => `  no reason: ${l.replace(/\s+/g, " ").slice(0, 110)}`).join("\n"),
);

// ── 2. the repair loops must not read `ok` alone ───────────────────────────
// `ok` is true for both "passed" and "could not run". A loop that breaks on
// `ok` alone silently treats an unchecked build as a clean one.
for (const gate of ["verifyPreview", "verifyBrowserRender"]) {
  const call = new RegExp(`const \\{([^}]*)\\} = await ${gate}\\(`);
  const m = build.match(call);
  ok(`${gate}'s repair loop still calls it`, m !== null);
  if (m) {
    ok(
      `${gate}'s repair loop reads unavailable, not just ok`,
      /unavailable/.test(m[1] ?? ""),
      `  destructured: {${(m[1] ?? "").trim()}} — "ok" is true when the gate could not run`,
    );
    ok(
      `${gate}'s repair loop takes the reason with it`,
      /reason/.test(m[1] ?? ""),
    );
  }
}

// ── 3. the shared fail-open helper carries its cause ───────────────────────
const failedOpen = build.match(/function gateFailedOpen\([\s\S]*?\n\}/);
ok("gateFailedOpen is still the shared fallback", failedOpen !== null);
if (failedOpen) {
  ok("and it returns a reason built from the thrown error",
     /reason:/.test(failedOpen[0]) && /err instanceof Error/.test(failedOpen[0]));
}

// ── 4. the model-facing tools pass the cause on ────────────────────────────
for (const [tool, file] of [
  ["check_page", "src/agents/tools/check-page.ts"],
  ["check_types", "src/agents/tools/check-types.ts"],
] as const) {
  const src = readFileSync(file, "utf8");
  ok(`${tool} destructures reason`, /reason/.test(src));
  ok(`${tool} puts it in what the model reads`, /Why: /.test(src));
  ok(
    `${tool} tells the model this is infrastructure, not its code`,
    /infrastructure, not your code/.test(src),
    "  without this the model rewrites working files to chase a gate outage",
  );
}

console.log(failures === 0 ? "\nAll gate-evidence cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
