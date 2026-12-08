/**
 * NOT a suite — a fixture. `env-empty.test.ts` spawns this as a child process
 * with a doctored environment and reads its exit code, because "the server
 * still boots" is only demonstrable by a process that actually boots.
 *
 * Importing `config.js` runs `parseEnv()` at module load, which is the thing
 * under test: it either returns or throws. Nothing else here may throw, or the
 * exit code stops meaning what the suite reads it as.
 */
import { config } from "../../src/server/config.js";

console.log(`probe: config loaded, port=${config.PORT}`);
