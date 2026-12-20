/**
 * Which surface this PROCESS is serving: the web backend, or a terminal on the
 * user's own machine.
 *
 * Exists because two modules decide at load time what to say and what to
 * connect to, and both had only one audience in mind. `config.ts` printed a
 * "MISSING REQUIRED ENVIRONMENT VARIABLES — DATABASE_URL, SUPABASE_URL, REDIS_URL
 * … The server will start" banner in the middle of every `lampcode build`, about
 * a server that does not exist there; and `redis.ts`, given no URL, connected to
 * `redis://localhost:6379` — on a developer's machine that can be THEIR Redis,
 * which the CLI would then write `e2b:sandbox:*` keys into (measured
 * 2026-12-20).
 *
 * A module flag, not an environment variable: an env var is inherited by every
 * process the build spawns, including the user's own dev server.
 *
 * Imports nothing, so anything can read it without changing load order.
 */

export type Surface = "server" | "cli";

let current: Surface = "server";

/** The surface in force. `server` unless something said otherwise. */
export function surface(): Surface {
  return current;
}

/**
 * Declares the surface. Must run BEFORE `config.ts` or `redis.ts` is loaded,
 * since both read it at module load. Returns a restore, for tests.
 */
export function setSurface(next: Surface): () => void {
  const previous = current;
  current = next;
  return () => {
    current = previous;
  };
}
