/**
 * DRIVER SELECTION IS EXPLICIT AND FAIL-CLOSED. Run by `npm test`.
 *
 * WHY THIS EXISTS. Until `driver-selection.ts` the choice of substrate was a
 * module-level assignment that nothing could change, so the second driver was
 * unreachable outside a test — a seam nothing can switch is a seam in name
 * only. The cases here are about the one decision in that module: an
 * unrecognised value THROWS rather than quietly becoming the default.
 *
 * THE DIRECTION THAT MATTERS MOST is the second one. The cheap way to pass
 * "a wrong value is refused" is to refuse everything, which would take every
 * existing deployment down — they all set nothing and expect `e2b`. So absent,
 * empty and whitespace must each still give `e2b`, and those cases are as load
 * bearing as the refusal.
 */
import { readFile } from "node:fs/promises";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_DRIVER,
  DRIVER_DESCRIPTIONS,
  DRIVER_NAMES,
  installSandboxDriver,
  parseDriverName,
  selectSandboxDriver,
  UnknownDriverError,
} from "../src/preview/driver-selection.js";
import { sandboxDriver } from "../src/preview/sandbox-driver.js";

/**
 * `parseDriverName`, but a throw becomes a value a case can compare against.
 *
 * The cases below that assert absence gives the default are the ones a
 * fail-closed bug breaks, and calling the real function bare meant such a bug
 * CRASHED the run at case three and hid the other forty-eight. A crash gets a
 * suite looked at; a crash that eats the cases after it does not. (Third time
 * this is the lesson in one session — terminal-reporter, build-store-local,
 * here.)
 */
function parsed(raw: string | undefined | null, source: string): string {
  try {
    return parseDriverName(raw, source);
  } catch (err) {
    return `threw: ${err instanceof Error ? err.message : String(err)}`;
  }
}

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

async function main(): Promise<void> {
  // ── 1. absent means the default, in every form absence takes ────────────
  ok("undefined gives the default driver",
    parsed(undefined, "LAMPCODE_SANDBOX_DRIVER") === "e2b",
    parsed(undefined, "LAMPCODE_SANDBOX_DRIVER"));
  ok("null gives the default driver",
    parsed(null, "LAMPCODE_SANDBOX_DRIVER") === "e2b",
    parsed(null, "LAMPCODE_SANDBOX_DRIVER"));
  ok("an empty string gives the default, it is not a wrong value",
    parsed("", "LAMPCODE_SANDBOX_DRIVER") === "e2b",
    `${parsed("", "LAMPCODE_SANDBOX_DRIVER")} — an empty variable killed a boot once (bite 30); empty means absent everywhere now`);
  ok("whitespace gives the default too",
    parsed("   ", "LAMPCODE_SANDBOX_DRIVER") === "e2b",
    parsed("   ", "LAMPCODE_SANDBOX_DRIVER"));
  ok("and the default is e2b, which is what every deployment already runs",
    DEFAULT_DRIVER === "e2b");

  // ── 2. a known value is taken, however it was typed ─────────────────────
  ok("`e2b` is taken", parsed("e2b", "x") === "e2b");
  ok("`local` is taken", parsed("local", "x") === "local");
  ok("surrounding whitespace is tolerated", parsed("  local \n", "x") === "local");
  ok("case is tolerated", parsed("LOCAL", "x") === "local");
  ok("every declared name parses to itself",
    DRIVER_NAMES.every((n) => parsed(n, "x") === n), DRIVER_NAMES.join(","));

  // ── 3. THE DECISION: an unrecognised value throws ───────────────────────
  for (const bad of ["loca", "e2bb", "E2B_LOCAL", "docker", "true", "1", "off", "none"]) {
    let err: unknown = null;
    try {
      parseDriverName(bad, "LAMPCODE_SANDBOX_DRIVER");
    } catch (e) {
      err = e;
    }
    ok(`"${bad}" is refused rather than falling back`, err instanceof UnknownDriverError,
      String(err));
  }
  {
    let err: unknown = null;
    try {
      parseDriverName("loca", "LAMPCODE_SANDBOX_DRIVER");
    } catch (e) { err = e; }
    const msg = err instanceof Error ? err.message : "";
    ok("the refusal quotes the value it was given", msg.includes('"loca"'), msg);
    ok("and names where the value came from",
      msg.includes("LAMPCODE_SANDBOX_DRIVER"), msg);
    ok("and lists every valid value with what it means",
      DRIVER_NAMES.every((n) => msg.includes(n) && msg.includes(DRIVER_DESCRIPTIONS[n])), msg);
    ok("and says nothing has been started",
      /Nothing has been started/.test(msg), msg);
    ok("and says why a fallback would be worse than a stop",
      /substrate\s+you did not choose|only notice afterwards/.test(msg), msg);
    ok("the error carries the value and the source as fields, not only in prose",
      err instanceof UnknownDriverError && err.value === "loca"
        && err.source === "LAMPCODE_SANDBOX_DRIVER");
  }
  {
    // The source is whatever the caller names, so a flag reads as a flag.
    let msg = "";
    try { parseDriverName("docker", "--driver"); } catch (e) { msg = (e as Error).message; }
    ok("a flag's refusal names the flag, not an environment variable",
      msg.includes("--driver") && !msg.includes("LAMPCODE_SANDBOX_DRIVER"), msg);
  }

  // ── 4. selecting actually returns a usable driver ──────────────────────
  {
    const d = await selectSandboxDriver("e2b");
    ok("selecting e2b returns the e2b driver", d.name === "e2b", d.name);
    ok("and it has both construction methods",
      typeof d.create === "function" && typeof d.connect === "function");
  }

  const root = await mkdtemp(join(tmpdir(), "lampcode-driver-select-"));
  try {
    const projectDir = join(root, "app");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "package.json"), "{}", "utf8");

    const d = await selectSandboxDriver("local", { projectDir });
    ok("selecting local returns the local driver", d.name === "local", d.name);
    ok("and it is built over the directory it was given",
      (await d.create("lampcode-vite", { timeoutMs: 1_000 })).projectDir === projectDir);

    // ── 5. local with no directory is refused, not defaulted to cwd ───────
    for (const [label, opts] of [
      ["no options at all", undefined],
      ["an undefined projectDir", { projectDir: undefined }],
      ["an empty projectDir", { projectDir: "" }],
      ["a whitespace projectDir", { projectDir: "  " }],
    ] as const) {
      let msg = "";
      try {
        await selectSandboxDriver("local", opts);
      } catch (e) { msg = (e as Error).message; }
      ok(`local with ${label} is refused`, msg !== "", msg);
      ok(`and the refusal for ${label} says why cwd is not a default`,
        /whatever folder\s*the command happened to be run from/.test(msg.replace(/\s+/g, " ")),
        msg);
    }

    // ── 6. installing puts it in force, and restoring takes it back out ───
    ok("before installing, the process is on e2b", sandboxDriver().name === "e2b",
      `got ${sandboxDriver().name} — production must not boot on anything else`);
    {
      const installed = await installSandboxDriver("local", "--driver", { projectDir });
      ok("installing reports the name it chose", installed.name === "local");
      ok("and the driver it returned is the one now in force",
        sandboxDriver() === installed.driver && sandboxDriver().name === "local");
      installed.restore();
      ok("and restoring puts e2b back", sandboxDriver().name === "e2b",
        "the suites are &&-joined; a leaked driver fails the wrong file");
    }
    {
      const installed = await installSandboxDriver(undefined, "LAMPCODE_SANDBOX_DRIVER");
      ok("installing with nothing configured installs e2b", installed.name === "e2b");
      installed.restore();
    }
    {
      // A refusal must not leave a half-installed driver behind.
      let threw = false;
      try {
        await installSandboxDriver("loca", "LAMPCODE_SANDBOX_DRIVER", { projectDir });
      } catch { threw = true; }
      ok("installing a bad name throws", threw);
      ok("and leaves the previous driver untouched", sandboxDriver().name === "e2b",
        `got ${sandboxDriver().name}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // ── 7. source properties ────────────────────────────────────────────────
  const src = await readFile("src/preview/driver-selection.ts", "utf8");
  const code = src
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  ok("the comment stripper works and keeps the file roughly intact",
    !code.includes("WHY IT THROWS ON A VALUE IT DOES NOT RECOGNISE")
      && code.includes("export function parseDriverName")
      && code.length > src.length * 0.2,
    `${src.length} → ${code.length}`);

  const statics = [...code.matchAll(/^import\s+(?:type\s+)?.*?from\s+"([^"]+)";/gm)]
    .map((m) => ({ line: m[0]!, from: m[1]! }));
  ok("the only static import is a type import",
    statics.every((i) => i.line.startsWith("import type")),
    statics.map((i) => i.line).join("\n"));
  ok("the drivers are reached with await import, so parsing a name costs nothing",
    /await import\("\.\/sandbox-driver\.js"\)/.test(code)
      && /await import\("\.\/local-driver\.js"\)/.test(code));
  ok("there is no fallback branch after the name lookup",
    !/\?\?\s*DEFAULT_DRIVER/.test(code) && /throw new UnknownDriverError/.test(code),
    "a `?? DEFAULT_DRIVER` here is exactly the silent fallback this module exists to refuse");
  ok("the local branch refuses rather than reading process.cwd()",
    !code.includes("process.cwd()"),
    "defaulting the directory is the same mistake as defaulting the driver");

  // The registry's own default must stay e2b: this module changes who can
  // switch it, not what production boots on.
  const registry = await readFile("src/preview/sandbox-driver.ts", "utf8");
  ok("the registry still defaults to the e2b driver",
    /let activeDriver: SandboxDriver = e2bDriver;/.test(registry));
}

main().then(() => {
  console.log(failures === 0
    ? "\nAll driver-selection cases passed."
    : `\n${failures} driver-selection case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("driver-selection test crashed:", err);
  process.exit(1);
});
