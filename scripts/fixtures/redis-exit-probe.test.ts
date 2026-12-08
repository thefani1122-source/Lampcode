/**
 * NOT a suite — a fixture for `scripts/redis-test-safety.test.ts`, which runs
 * it as a child process and checks that it EXITS.
 *
 * The `.test.ts` name is load-bearing: `src/lib/redis.ts` decides whether to
 * leave a reconnect timer behind by looking at `process.argv[1]`, so this file
 * must be named the way a real suite is or it would not exercise the clamp.
 * Its twin, `redis-exit-probe.fixture.ts`, is the same body under a name the
 * clamp must NOT match.
 *
 * Deliberately not chained into `npm test`: the chain is an explicit list.
 */
import { createRedis } from "../../src/lib/redis.js";
createRedis();
console.log("probe: client created");
