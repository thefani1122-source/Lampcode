/**
 * WHICH SUBSTRATE A BUILD RUNS ON — decided once, explicitly, and fail-closed.
 *
 * WHY THIS EXISTS. There are two drivers now, and until this module the choice
 * was a module-level assignment: `let activeDriver = e2bDriver`. Nothing
 * selected the local one, so the second driver — 58 cases, a real temp
 * directory, a throwing `updateNetwork` — could not actually be reached by
 * anything but a test. A seam that nothing can switch is a seam in name only.
 *
 * WHY IT THROWS ON A VALUE IT DOES NOT RECOGNISE, rather than falling back to
 * the default. This is the one decision in the file and it goes against the
 * usual instinct, so the reasoning is written down rather than assumed. A
 * silent fallback is wrong in BOTH directions, and neither is a small mistake:
 *
 *   - `LAMPCODE_SANDBOX_DRIVER=loca` (a typo) falling back to `e2b` means
 *     somebody who asked to build on their own machine gets a remote sandbox
 *     instead: their code uploaded to a third-party container they did not
 *     choose, and an hourly bill they did not expect.
 *   - `=e2bb` falling back to `local` is worse. It would run a model's shell
 *     commands on the user's own filesystem when they asked for a container.
 *
 * Both are the shape this codebase keeps paying for: a configuration mistake
 * that produces a RUNNING system doing the wrong thing, rather than a stopped
 * one saying why. `selectTemplate` is already fail-closed for exactly this
 * reason (bite #10) and this is the same decision about the layer underneath
 * it. A wrong value is a typo the person has to see, and start-up is the only
 * place anything looks at it.
 *
 * WHAT ABSENT MEANS. Absent, empty or whitespace is **not** a wrong value — it
 * is no value, and no value means `e2b`, which is what every existing
 * deployment already runs. `definedEnv` in `config.ts` makes the same decision
 * for the same reason (bite #30: an empty variable killed a boot, and empty now
 * means absent everywhere).
 *
 * IMPORT SAFETY. `import type` only here; the driver modules are loaded with
 * `await import` inside `selectSandboxDriver`, so parsing a name costs nothing
 * and reaching a driver is what pulls one in (bite #9).
 */

import type { SandboxDriver } from "./sandbox-driver.js";

export const DRIVER_NAMES = ["e2b", "local"] as const;
export type DriverName = (typeof DRIVER_NAMES)[number];

/** What each driver is, for a refusal that has to explain itself. */
export const DRIVER_DESCRIPTIONS: Readonly<Record<DriverName, string>> = {
  e2b: "a remote E2B sandbox, built from the lampcode template (the default)",
  local: "a directory on this machine, run with the local driver",
};

/** The name used when nothing says otherwise. */
export const DEFAULT_DRIVER: DriverName = "e2b";

/**
 * Thrown for a value that is present and not a driver.
 *
 * Its own class so a CLI can print it as a configuration problem rather than
 * as a crash, and so a caller can tell it from a driver that failed to start.
 */
export class UnknownDriverError extends Error {
  constructor(
    public readonly value: string,
    public readonly source: string,
  ) {
    super(
      `${source} is set to "${value}", which is not a sandbox driver. ` +
        `Valid values are: ${DRIVER_NAMES.map((n) => `${n} (${DRIVER_DESCRIPTIONS[n]})`).join("; ")}. ` +
        `Nothing has been started: a wrong value here would otherwise run the build on a substrate ` +
        `you did not choose, which is a mistake you would only notice afterwards.`,
    );
    this.name = "UnknownDriverError";
  }
}

/**
 * Reads a driver name from a configured value.
 *
 * `source` names where the value came from (`LAMPCODE_SANDBOX_DRIVER`,
 * `--driver`), so the refusal tells the person which thing to go and fix
 * rather than making them search for it.
 */
export function parseDriverName(raw: string | undefined | null, source: string): DriverName {
  if (raw === undefined || raw === null || raw.trim() === "") return DEFAULT_DRIVER;
  const value = raw.trim().toLowerCase();
  const match = DRIVER_NAMES.find((n) => n === value);
  if (match === undefined) throw new UnknownDriverError(raw.trim(), source);
  return match;
}

export interface SelectDriverOptions {
  /**
   * The project directory the local driver works in. REQUIRED for `local`:
   * that driver's whole substrate is a path, and there is no sensible default
   * — `process.cwd()` would silently point a build at whatever directory the
   * command happened to be run from.
   */
  readonly projectDir?: string | undefined;
  /** Names the local driver keeps out of the model's commands, on top of its
   *  own defaults. Ignored by E2B, whose VM never had them. */
  readonly hiddenEnv?: Iterable<string> | undefined;
}

/**
 * Returns the driver for a name, loading only the module it needs.
 *
 * Deliberately NOT a lookup table of pre-built drivers: `createLocalDriver`
 * takes the project directory, so a table would have to be built before the
 * directory is known, and the only way to do that is to default it.
 */
export async function selectSandboxDriver(
  name: DriverName,
  options: SelectDriverOptions = {},
): Promise<SandboxDriver> {
  if (name === "e2b") {
    const { e2bDriver } = await import("./sandbox-driver.js");
    return e2bDriver;
  }
  const projectDir = options.projectDir;
  if (projectDir === undefined || projectDir.trim() === "") {
    throw new Error(
      `The "local" sandbox driver needs a project directory and none was given. ` +
        `It builds in a directory on this machine, so there is nothing to fall back to — ` +
        `defaulting to the current working directory would point the build at whatever folder ` +
        `the command happened to be run from.`,
    );
  }
  const { createLocalDriver } = await import("./local-driver.js");
  return createLocalDriver(projectDir, { hiddenEnv: options.hiddenEnv ?? [] });
}

/**
 * The whole decision in one call: read the name, install the driver, and say
 * which one is now in force.
 *
 * `setSandboxDriver` returns a restore function and this passes it on, because
 * the suites are `&&`-joined in one `npm test` and a leaked driver becomes a
 * failure attributed to the wrong file.
 */
export async function installSandboxDriver(
  raw: string | undefined | null,
  source: string,
  options: SelectDriverOptions = {},
): Promise<{ name: DriverName; driver: SandboxDriver; restore: () => void }> {
  const name = parseDriverName(raw, source);
  const driver = await selectSandboxDriver(name, options);
  const { setSandboxDriver } = await import("./sandbox-driver.js");
  return { name, driver, restore: setSandboxDriver(driver) };
}
