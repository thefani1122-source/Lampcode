/**
 * The sandbox entry points ask the DRIVER whether they can start, not the E2B key.
 *
 * Measured 2026-12-20 against a mock model: `lampcode build --driver local` in a
 * folder on the user's own machine stopped with "E2B_API_KEY is not configured on
 * the server", because four entry points in e2b-service.ts tested that key before
 * the driver was ever consulted. With a dummy key it then stopped on
 * "NEXTJS_TEMPLATE_ID is not set", an E2B template refusal about a substrate that
 * was not in use. The local driver had 58 passing cases and had never run inside a
 * build.
 *
 * Both directions are pinned, because the cheap way to make the local driver work
 * is to stop checking the key at all — and then a production build with no key
 * fails late, inside the E2B SDK, instead of saying what is missing.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Set before the import: config.ts reads the environment once, at module load.
delete process.env["E2B_API_KEY"];
delete process.env["NEXTJS_TEMPLATE_ID"];

const { sandboxCanStart, templateForDriver } = await import("../src/preview/e2b-service.js");
const { e2bDriver, setSandboxDriver, sandboxDriver } = await import("../src/preview/sandbox-driver.js");
const { createLocalDriver } = await import("../src/preview/local-driver.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function throws(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// ── What each driver declares ────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "driver-guards-"));
const local = createLocalDriver(dir);
ok("the E2B driver declares that it needs a key", e2bDriver.requiresApiKey === true);
ok("the E2B driver declares that it uses templates", e2bDriver.usesTemplates === true);
ok("the local driver declares that it needs no key", local.requiresApiKey === false);
ok("the local driver declares that it uses no templates", local.usesTemplates === false);

// ── E2B, no key: refused, and the template check is still fail-closed ────────
ok("the default driver is E2B", sandboxDriver().name === "e2b");
ok("E2B with no key cannot start — the refusal is kept", sandboxCanStart() === false);
const e2bNext = throws(() => templateForDriver("nextjs"));
ok(
  "E2B with no NEXTJS_TEMPLATE_ID still refuses a Next.js build",
  e2bNext !== null && e2bNext.includes("NEXTJS_TEMPLATE_ID"),
  `got ${JSON.stringify(e2bNext)}`,
);
ok("E2B still refuses TanStack", throws(() => templateForDriver("tanstack")) !== null);

// ── Local: starts with no key, and no E2B template is demanded ───────────────
const restore = setSandboxDriver(local);
try {
  ok("the local driver can start with no E2B key", sandboxCanStart() === true);
  const label = throws(() => templateForDriver("nextjs"));
  ok("the local driver does not demand NEXTJS_TEMPLATE_ID", label === null, `threw ${JSON.stringify(label)}`);
  ok(
    "the local driver's template label names the driver, not an E2B id",
    templateForDriver("nextjs") === "local:nextjs",
    `got ${JSON.stringify(templateForDriver("nextjs"))}`,
  );
} finally {
  restore();
}
ok("the driver is restored after the case", sandboxDriver().name === "e2b");
rmSync(dir, { recursive: true, force: true });

// ── No entry point reads the key directly any more ───────────────────────────
// Comments are stripped LINE BY LINE (CLAUDE.md bite 27): this file carries prose
// that names the old check, and a block-comment regex eats source in files that
// hold glob patterns in strings.
function code(path: string): string {
  const src = readFileSync(path, "utf8");
  const kept = src
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  if (kept.length < src.length * 0.5) throw new Error(`comment stripping ate ${path}`);
  return kept;
}
const svc = code("src/preview/e2b-service.ts");
const loop = code("src/build/run-fast-build.ts");

function body(src: string, signature: string): string {
  const start = src.indexOf(signature);
  if (start < 0) return "";
  const next = src.indexOf("\nexport ", start + signature.length);
  return src.slice(start, next < 0 ? undefined : next);
}
for (const fn of [
  "export function prewarmSandbox(",
  "export async function createPreviewSandbox(",
  "export async function restorePreviewForProject(",
  "export async function ensurePreviewForProject(",
]) {
  const b = body(svc, fn);
  ok(`${fn.replace(/^export (async )?function /, "")} exists`, b.length > 0);
  ok(`${fn.replace(/^export (async )?function /, "")} asks the driver`, b.includes("sandboxCanStart()"));
  ok(
    `${fn.replace(/^export (async )?function /, "")} does not test the E2B key itself`,
    !/if \(!config\.E2B_API_KEY\)/.test(b),
  );
}
const selectCalls = svc.split("\n").filter((l) => l.includes("selectTemplate(") && !l.includes("export function selectTemplate("));
ok(
  "selectTemplate is called only through templateForDriver",
  selectCalls.length === 1 && selectCalls[0]!.includes("sandboxDriver().usesTemplates"),
  selectCalls.map((l) => l.trim()).join(" | "),
);
ok("the build loop does not read the E2B key to decide anything", !loop.includes("config.E2B_API_KEY"));

if (failures > 0) {
  console.log(`\n${failures} driver-guard case(s) failed`);
  process.exit(1);
}
console.log("\nDriver guard tests passed.");
process.exit(0);
