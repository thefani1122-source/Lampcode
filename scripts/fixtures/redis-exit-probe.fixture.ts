/**
 * NOT a suite, and deliberately NOT named `*.test.ts`.
 *
 * Its twin `redis-exit-probe.test.ts` has the same body under a test name.
 * This one stands for the SERVER: `src/lib/redis.ts` must still leave a
 * reconnect timer behind here, so this process must NOT exit on its own.
 * `scripts/redis-test-safety.test.ts` asserts exactly that — otherwise the
 * test clamp could have quietly disabled Redis reconnection everywhere.
 */
import { createRedis } from "../../src/lib/redis.js";
createRedis();
console.log("probe: client created");
