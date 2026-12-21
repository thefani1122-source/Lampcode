import pino from "pino";
import { lazyAppendStream } from "../lib/lazy-append.js";

/**
 * Where the log goes.
 *
 * The server: unchanged — pretty-printed to stdout in development, JSON in
 * production, which is what Railway reads.
 *
 * The terminal (phase 2, M5, 2026-12-21): `bin.ts` sets `LAMPCODE_LOG_FILE`
 * before anything imports this module, and every record goes to that file
 * instead. Measured on a real one-file turn the same morning: 379 lines in the
 * terminal, 25 of them pino records and 8 of those `DATABASE_URL is not set`
 * stacks — debris around the four lines the user needed. In the desktop host
 * the same records landed on stdout, which is the JSON-lines protocol. Debug
 * level, synchronous, appended: a log file is read after something went
 * wrong, and the line that says why is the last one written before exit.
 */
const logFile = process.env["LAMPCODE_LOG_FILE"]?.trim();

export const logger =
  logFile !== undefined && logFile !== ""
    ? pino({ level: "debug" }, lazyAppendStream(logFile))
    : pino({
        level: process.env["NODE_ENV"] === "production" ? "info" : "debug",
        ...(process.env["NODE_ENV"] !== "production"
          ? {
              transport: {
                target: "pino-pretty",
                options: { colorize: true, translateTime: "SYS:standard" },
              },
            }
          : {}),
      });
