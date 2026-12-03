import type { Exchange } from "../verify/http-shape.js";
import type { ToolExecutionContext } from "./tools.js";

/**
 * How many exchanges are kept across a whole build.
 *
 * Each browser run records at most 60, and a long build checks pages several
 * times, so without a cap this grows with the number of checks rather than
 * with the size of the app. 400 is several full runs — enough that a contract
 * is complete, bounded enough that it cannot become the thing that fills
 * memory.
 */
const MAX_TRAFFIC = 400;

/**
 * Add a run's traffic to the build's record of it.
 *
 * The OLDEST are dropped when the cap is reached, not the newest: later runs
 * are the journey and the interaction probe, which carry the mutations, and a
 * page-load GET that has already been seen fifty times is the least useful
 * record in the set.
 */
export function recordApiTraffic(ctx: ToolExecutionContext, exchanges: Exchange[]): void {
  if (exchanges.length === 0) return;
  const store = ctx.apiTraffic;
  if (!store) return;
  store.value.push(...exchanges);
  if (store.value.length > MAX_TRAFFIC) {
    store.value.splice(0, store.value.length - MAX_TRAFFIC);
  }
}
