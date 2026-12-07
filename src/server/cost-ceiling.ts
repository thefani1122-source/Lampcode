/**
 * Reading a spend ceiling out of the environment.
 *
 * Its own module so it can be tested for what actually goes wrong. Importing
 * `routes/build.ts` from a test pulls in the whole server; this is a pure
 * function over one string and deserves real cases rather than a regex over
 * the source.
 *
 * The failure it exists to stop: until 2026-12-07 both ceilings were read as
 * `process.env[X] ? parseFloat(process.env[X]) : fallback`. A value that is
 * not a number gives NaN, and the guard that consumes it is
 *
 *     cumulativeUsd + loopCostUsd >= maxUsd
 *
 * Every comparison against NaN is false. So `MAX_BUILD_COST_USD=three` does
 * not fail loudly and does not fall back — it removes the ceiling, and the
 * build spends until something else stops it. A ceiling that a typo can switch
 * off is not a ceiling, and this one is spending the owner's money.
 */

/** Where the warning goes. A parameter so a test can read it without capturing
 *  the process's console, and so a caller can route it at a logger instead. */
export type CeilingWarn = (message: string) => void;

/**
 * The ceiling named by `name`, or `fallback` when the environment does not
 * usably say.
 *
 * Accepts what a person would reasonably write: surrounding whitespace, a
 * leading `+`, an exponent. Rejects, with a warning, anything that is not a
 * finite number above zero — including zero and negatives, which are the
 * opposite failure and just as wrong: a ceiling of 0 stops every turn before
 * it starts, which reads to a user as the product being broken rather than as
 * a misconfiguration.
 *
 * `env` is injectable for the same reason `warn` is.
 */
export function costCeiling(
  name: string,
  fallback: number,
  warn: CeilingWarn = (m) => console.warn(m),
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[name];
  // Unset or blank is the normal case on a deployment that never set it, not a
  // mistake, so it takes the default without saying anything.
  if (raw === undefined || raw.trim() === "") return fallback;

  // `Number`, not `parseFloat`: parseFloat("3.0 dollars") is 3, which silently
  // accepts a value whose author meant something else. A ceiling should be a
  // number or a complaint, never a prefix of one.
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    warn(
      `[cost] ${name}=${JSON.stringify(raw)} is not a usable spend ceiling — ` +
      `using ${fallback} instead. Left as-is a non-numeric value would DISABLE ` +
      `the ceiling, because every comparison against NaN is false.`,
    );
    return fallback;
  }
  return parsed;
}
