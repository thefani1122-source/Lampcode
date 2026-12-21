/**
 * The terminal's log file — phase 2, M5 (2026-12-21).
 *
 * Everything the build loop says that is not addressed to the user — pino
 * records, and the `[stream]`/`[parser]`/`[e2b]` `console` lines spread through
 * a hundred call sites that were written for a server's log — goes to ONE file
 * under `~/.lampcode/logs/`. The terminal keeps what `TerminalReporter`,
 * readline and the CLI's own `io` write, which all go to `process.stdout` /
 * `process.stderr` directly and never through `console`.
 *
 * Routing `console` here, rather than editing a hundred sites, is deliberate:
 * the sites are shared with the server, where the lines belong in its log, and
 * a hundred edits is a hundred chances to miss one. The file is where they all
 * still are, so nothing is lost — only moved off the screen.
 *
 * `LAMPCODE_DEBUG=1` keeps the old behaviour (everything on the terminal), and
 * an explicit `LAMPCODE_LOG_FILE` is honoured as given. Imports only `node:`
 * built-ins and the lazy stream, so `bin.ts` can load it before main (bite 13).
 */
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { lazyAppendStream } from "../lib/lazy-append.js";

/** How many log files are kept. One per invocation, oldest removed first. */
export const LOG_KEEP = 20;

/** Only names this module wrote are ever pruned. */
const OUR_LOG = /^\d{8}T\d{6}-\d+\.log$/;

export function logsDir(home: string): string {
  return join(home, ".lampcode", "logs");
}

export type LogChoice =
  | { readonly kind: "file"; readonly path: string; readonly how: "LAMPCODE_LOG_FILE" | "default" }
  | { readonly kind: "terminal"; readonly reason: string };

/** Where this invocation logs. Pure, so the rules are pinned without a disk. */
export function chooseLogFile(
  env: Readonly<Record<string, string | undefined>>,
  opts: { readonly home: string | null; readonly now: Date; readonly pid: number },
): LogChoice {
  const named = env["LAMPCODE_LOG_FILE"]?.trim();
  if (named) return { kind: "file", path: named, how: "LAMPCODE_LOG_FILE" };
  if (env["LAMPCODE_DEBUG"] === "1") return { kind: "terminal", reason: "LAMPCODE_DEBUG=1" };
  if (!opts.home) return { kind: "terminal", reason: "there is no home directory to keep a log in" };
  const stamp = opts.now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
  return { kind: "file", path: join(logsDir(opts.home), `${stamp}-${opts.pid}.log`), how: "default" };
}

/** Removes the oldest of OUR log files beyond `keep`. Anything else in the
 *  directory is left alone, whatever its name. Never throws. */
export function pruneLogs(dir: string, keep: number = LOG_KEEP): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => OUR_LOG.test(n));
  } catch {
    return [];
  }
  const dated = names
    .map((n) => {
      try {
        return { n, t: statSync(join(dir, n)).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { n: string; t: number } => x !== null)
    .sort((a, b) => b.t - a.t || b.n.localeCompare(a.n));
  const removed: string[] = [];
  for (const { n } of dated.slice(Math.max(keep, 0))) {
    try {
      unlinkSync(join(dir, n));
      removed.push(n);
    } catch {
      /* someone else's problem; the next run tries again */
    }
  }
  return removed;
}

const CONSOLE_METHODS = ["log", "info", "debug", "warn", "error", "trace"] as const;

/** Sends `console.*` to the file. Returns a restore, for tests. */
export function routeConsoleTo(path: string): () => void {
  const stream = lazyAppendStream(path);
  const saved = CONSOLE_METHODS.map((m) => [m, console[m]] as const);
  for (const m of CONSOLE_METHODS) {
    console[m] = (...args: unknown[]): void => {
      stream.write(`${format(...args)}\n`);
    };
  }
  return () => {
    for (const [m, fn] of saved) console[m] = fn;
    stream.close();
  };
}

/**
 * Called once by `bin.ts`, before `main` is imported. Sets
 * `LAMPCODE_LOG_FILE` so `src/server/logger.ts` writes there, routes
 * `console`, and prunes. Returns the path, or null when logs stay on the
 * terminal.
 */
export function setUpLogFile(
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): string | null {
  let home: string | null = null;
  try {
    home = homedir() || null;
  } catch {
    home = null;
  }
  const choice = chooseLogFile(env, { home, now, pid: process.pid });
  if (choice.kind === "terminal") return null;
  env["LAMPCODE_LOG_FILE"] = choice.path;
  routeConsoleTo(choice.path);
  if (choice.how === "default" && home) pruneLogs(logsDir(home), LOG_KEEP - 1);
  return choice.path;
}
