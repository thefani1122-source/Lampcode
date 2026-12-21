/**
 * A write-only stream that appends to one file and does not touch the disk
 * until something is written — phase 2, M5 (2026-12-21).
 *
 * Shared by the terminal's two routes into its log file: the pino logger
 * (`src/server/logger.ts`, when `LAMPCODE_LOG_FILE` is set) and the `console`
 * calls scattered through the build loop (`src/cli/log-file.ts`). Lazy so that
 * `lampcode --version` leaves no empty file behind; synchronous so that the
 * `process.exit` at the end of `bin.ts` cannot drop the last lines — which are
 * the ones that say why something failed.
 *
 * The file is created mode 600 in a directory made mode 700: it holds the
 * user's prompts and the model's replies, which are nobody else's business on
 * a shared machine. A write that fails is dropped rather than thrown — a full
 * disk must not turn a log line into a failed build — and the first failure
 * is remembered so the stream stops trying.
 *
 * Imports only `node:` built-ins, so it is safe to load from `bin.ts` before
 * anything else (bite 13).
 */
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export interface LazyAppendStream {
  write(chunk: string): boolean;
  /** True once the file has been opened, i.e. something was written. */
  readonly opened: boolean;
  close(): void;
}

export function lazyAppendStream(path: string): LazyAppendStream {
  let fd: number | null = null;
  let broken = false;
  return {
    write(chunk: string): boolean {
      if (broken) return false;
      try {
        if (fd === null) {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          fd = openSync(path, "a", 0o600);
        }
        writeSync(fd, chunk);
        return true;
      } catch {
        broken = true;
        return false;
      }
    },
    get opened(): boolean {
      return fd !== null;
    },
    close(): void {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
        fd = null;
      }
    },
  };
}
