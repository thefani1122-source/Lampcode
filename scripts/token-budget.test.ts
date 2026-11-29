/**
 * Cases for the tokens-per-minute pacer. Run by `npm test`.
 *
 * Measured 2026-11-29: with Azure's TPM slider at its maximum of 250,000, a
 * build still failed. The logs showed bursts of six dispatches in twenty-five
 * seconds at roughly 73,000 tokens each — about 2.3x the budget. Reacting to
 * the 429 cannot fix that; by the time one arrives the window is spent.
 *
 * Time is injected, so these run in milliseconds and assert the arithmetic
 * rather than a sleep.
 */
import { TokenBudget, WINDOW_MS, DEFAULT_HEADROOM } from "../src/agents/token-budget.js";

let failures = 0;
function check(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) === JSON.stringify(want)) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
}
const ok = (name: string, cond: boolean) => check(name, cond, true);

const T0 = 1_000_000;

// ── disabled by default, so no other provider is slowed down ────────────────
const off = new TokenBudget(0);
ok("a limit of 0 disables pacing", !off.enabled);
check("and never delays", off.delayFor(999_999, T0), 0);

// ── headroom ────────────────────────────────────────────────────────────────
const b = () => new TokenBudget(250_000);
check("budget is the limit minus headroom", b().budget, Math.floor(250_000 * DEFAULT_HEADROOM));
ok("which leaves real room under the stated limit", b().budget < 250_000);

// ── the ordinary case: it fits, go now ──────────────────────────────────────
{
  const t = b();
  check("the first request never waits", t.reserve(73_000, T0), 0);
  check("nor the second", t.reserve(73_000, T0 + 1_000), 0);
  // 2 x 73,000 = 146,000 against a 212,500 budget.
  check("used is what was reserved", t.usedAt(T0 + 2_000), 146_000);
}

// ── the burst that actually happened ────────────────────────────────────────
// Six 73k dispatches inside 25 s. The budget holds two; the rest must wait,
// and the wait must be until the FIRST one ages out, not a fixed guess.
{
  const t = b();
  const delays: number[] = [];
  for (let i = 0; i < 6; i++) delays.push(t.reserve(73_000, T0 + i * 5_000));
  check("the first two go straight out", delays.slice(0, 2), [0, 0]);
  ok("the third is held", (delays[2] ?? 0) > 0);
  ok("and every later one is held too", delays.slice(2).every((d) => d > 0));
  // The third waits for the first (sent at T0) to leave the window.
  check("the hold is exactly until the oldest expires", delays[2], WINDOW_MS - 2 * 5_000);
}

// ── the window really is rolling ────────────────────────────────────────────
{
  const t = b();
  t.reserve(200_000, T0);
  ok("a near-full window delays the next request", t.delayFor(73_000, T0 + 1_000) > 0);
  check("but once it has aged out, nothing is owed", t.delayFor(73_000, T0 + WINDOW_MS + 1), 0);
  check("and the window is empty again", t.usedAt(T0 + WINDOW_MS + 1), 0);
}

// ── a request bigger than the whole budget ──────────────────────────────────
// It can never fit, so waiting would hang the build forever and hide the real
// problem. Let it go and let the provider's 429 be the backstop.
{
  const t = b();
  check("an oversized request is not held", t.delayFor(300_000, T0), 0);
  const t2 = b();
  t2.reserve(200_000, T0);
  check("even with the window nearly full", t2.delayFor(300_000, T0 + 1), 0);
}

// ── booking up front ────────────────────────────────────────────────────────
// Two dispatches asking at the same instant must not both see the same free
// room. reserve() books the request for when it will actually go.
{
  const t = new TokenBudget(100_000); // budget 85,000
  check("the first fits", t.reserve(50_000, T0), 0);
  ok("the second sees the first already booked", t.reserve(50_000, T0) > 0);
}

// ── a held request still occupies the window at the time it goes ────────────
{
  const t = b();
  t.reserve(73_000, T0);
  t.reserve(73_000, T0);
  const held = t.reserve(73_000, T0);
  ok("the third was held", held > 0);
  // It is booked at T0 + held, so immediately after that it counts as used.
  ok("and counts from the moment it is sent", t.usedAt(T0 + held) >= 73_000);
}

console.log(failures === 0 ? "\nAll token-budget cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
