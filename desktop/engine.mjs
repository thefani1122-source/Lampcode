/**
 * THE HALF OF THE DESKTOP APP THAT IS NOT ELECTRON.
 *
 * Finding the engine, starting it, and turning its stdout into frames. None of
 * it imports `electron`, which is the whole point: `npm test` in the backend
 * repo drives this file directly, with no display, no Chromium and no 290 MB
 * download, and what is left in `main.mjs` is window plumbing that a browser
 * test could not check anyway.
 *
 * WHY THE ENGINE IS A SEPARATE PROCESS. Electron pins its own Node and V8 ABI,
 * so a native module the build needs may not load inside it; a build that
 * crashes must not take down the window that is supposed to explain the crash;
 * and `lampcode host` can be driven by a test with neither Electron nor a
 * display. `src/desktop/event-protocol.ts` holds the same three reasons.
 *
 * WHY `ELECTRON_RUN_AS_NODE`. The user installs ONE thing. Electron ships its
 * own Node — 24.24.0, comfortably over the 22.19.0 floor (bite #13) — and with
 * that variable set `process.execPath` behaves as `node`, so the engine runs on
 * a runtime we already shipped rather than on whatever the machine happens to
 * have. A desktop app that says "please install Node 22 first" is a terminal
 * with extra steps.
 */

/**
 * The protocol version this window speaks. Deliberately a literal rather than
 * an import: `desktop/` is its own package and must not reach into the backend's
 * `src/`. The mismatch message is the thing that matters, and both sides say
 * "installed separately" because that is what a mismatch means here.
 */
export const WINDOW_PROTOCOL_VERSION = 1;

/**
 * The largest line the window will assemble before giving up on it.
 *
 * Without a bound a single frame with no newline after it grows the buffer
 * until the window dies, and a window that dies while reporting a build is the
 * one place the user can read what happened. 4 MB is far above anything the
 * reporter can emit — `DesktopReporter` summarises the two file maps precisely
 * so no frame carries file contents — so hitting it means something is wrong,
 * and it is reported rather than endured.
 */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

/**
 * Assembles frames out of whatever sized chunks the pipe delivers.
 *
 * A chunk is NOT a line. `child.stdout` hands over whatever arrived, which
 * splits frames in the middle and joins several into one chunk, so anything
 * that calls `JSON.parse` on a chunk works until the first build big enough to
 * fill a pipe buffer and then fails constantly. Every unparseable line is
 * REPORTED rather than dropped: a window that silently discards what it cannot
 * read is a window that shows a build as still running for ever.
 */
export class FrameReader {
  #buffer = "";
  #overlong = false;

  /**
   * @param {string} chunk
   * @returns {{ frames: object[], problems: string[] }}
   */
  push(chunk) {
    /** @type {object[]} */
    const frames = [];
    /** @type {string[]} */
    const problems = [];

    this.#buffer += chunk;

    for (;;) {
      const cut = this.#buffer.indexOf("\n");
      if (cut === -1) break;
      // `\r\n` happens when the engine's stdout went through a Windows shell.
      const line = this.#buffer.slice(0, cut).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(cut + 1);

      if (this.#overlong) {
        // This line's tail — the head was already refused. Dropping it without
        // a second complaint is deliberate: one problem per bad line.
        this.#overlong = false;
        continue;
      }
      if (line.trim() === "") continue;

      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        problems.push(
          `the engine sent a line the window could not read as JSON: ${excerpt(line)}`,
        );
        continue;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        problems.push(`the engine sent ${typeof parsed} where a frame was expected: ${excerpt(line)}`);
        continue;
      }
      if (parsed.v !== WINDOW_PROTOCOL_VERSION) {
        problems.push(
          `the engine speaks protocol version ${JSON.stringify(parsed.v)} and this window speaks ` +
            `${WINDOW_PROTOCOL_VERSION}. They were installed separately and are not the same version.`,
        );
        continue;
      }
      frames.push(parsed);
    }

    if (this.#buffer.length > MAX_LINE_BYTES) {
      problems.push(
        `the engine sent more than ${MAX_LINE_BYTES} characters with no line break. The window has ` +
          `stopped assembling it rather than growing until it dies; the rest of that line is ignored.`,
      );
      this.#buffer = "";
      this.#overlong = true;
    }
    return { frames, problems };
  }

  /**
   * What is left when the pipe closes.
   *
   * A frame with no trailing newline is still a frame — the engine was killed
   * mid-write, or the last `write` did not flush — so the remainder is parsed
   * rather than discarded, and reported when it cannot be.
   */
  flush() {
    if (this.#buffer.trim() === "") {
      this.#buffer = "";
      return { frames: [], problems: [] };
    }
    const out = this.push("\n");
    this.#buffer = "";
    return out;
  }
}

/** @param {string} line */
function excerpt(line) {
  const trimmed = line.trim();
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}… (${trimmed.length} characters)` : trimmed;
}

/**
 * Where the engine is, or why it is nowhere — with the states kept apart.
 *
 * `LAMPCODE_ENGINE` set to a path that does not exist is NOT the same as it
 * being unset: the first is somebody's typo and has to be said out loud, while
 * the second is the ordinary case. Falling through from the first to the next
 * candidate would run a DIFFERENT engine than the one the user named, which is
 * worse than refusing (bite #30's rule, in the other direction: a value that is
 * present and wrong must be visible).
 *
 * @param {{ env: Record<string, string | undefined>, exists: (p: string) => boolean, appDir: string, resourcesDir?: string }} opts
 * @returns {{ kind: "found", path: string, how: string } | { kind: "problem", message: string, tried: string[] }}
 */
export function resolveEnginePath(opts) {
  const named = opts.env["LAMPCODE_ENGINE"];
  if (named !== undefined && named.trim() !== "") {
    const path = named.trim();
    if (opts.exists(path)) return { kind: "found", path, how: "LAMPCODE_ENGINE" };
    return {
      kind: "problem",
      message:
        `LAMPCODE_ENGINE is set to ${path}, and there is no file there. Nothing else was tried, ` +
        `because running a different engine than the one you named would be worse than stopping.`,
      tried: [path],
    };
  }

  /** @type {Array<[string, string]>} */
  const candidates = [];
  if (opts.resourcesDir !== undefined) {
    candidates.push([join(opts.resourcesDir, "engine", "bin.js"), "the engine bundled with this app"]);
  }
  // A development checkout: desktop/ sits beside the backend's dist/.
  candidates.push([join(opts.appDir, "..", "dist", "bin.js"), "the dist/ beside this checkout"]);

  for (const [path, how] of candidates) {
    if (opts.exists(path)) return { kind: "found", path, how };
  }
  return {
    kind: "problem",
    message:
      `the engine was not found. In a checkout, run \`npm run build\` in the directory above this ` +
      `one; otherwise set LAMPCODE_ENGINE to the path of lampcode's bin.js.`,
    tried: candidates.map(([p]) => p),
  };
}

/** Minimal path join: this file runs in Electron's main process and in tests, so it stays dependency-free. */
function join(...parts) {
  return parts
    .join("/")
    .replace(/\/{2,}/g, "/")
    .replace(/\/\.\//g, "/");
}

/**
 * Starts the engine and reads its stdout as frames.
 *
 * Every collaborator is injected — `spawn`, `execPath`, the clock — because the
 * alternative is a module that can only be exercised by launching Electron, and
 * what this file does wrong is exactly what a launch would not show: framing
 * across chunk boundaries, a command sent after the engine has gone, a path
 * that resolved to the wrong thing.
 *
 * @param {{
 *   enginePath: string,
 *   projectDir: string,
 *   execPath: string,
 *   env: Record<string, string | undefined>,
 *   spawn: Function,
 *   onFrame: (frame: object) => void,
 *   onProblem: (message: string) => void,
 *   onStderr: (text: string) => void,
 *   onExit: (code: number | null, signal: string | null) => void,
 *   driver?: string,
 * }} opts
 */
export function startEngine(opts) {
  const args = [opts.enginePath, "host", "--dir", opts.projectDir];
  if (opts.driver !== undefined && opts.driver !== "") args.push("--driver", opts.driver);

  const child = opts.spawn(opts.execPath, args, {
    // Electron's own binary, told to behave as node. Without this it tries to
    // open a window for the engine.
    env: { ...opts.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const reader = new FrameReader();
  let alive = true;

  const consume = (chunk) => {
    const { frames, problems } = reader.push(String(chunk));
    for (const problem of problems) opts.onProblem(problem);
    for (const frame of frames) opts.onFrame(frame);
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", consume);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => opts.onStderr(String(chunk)));

  // A write to a pipe whose far end is gone raises EPIPE on the stream, not at
  // the call site, so it has to be handled here or it reaches the main process
  // as an uncaught exception and closes the window.
  child.stdin.on("error", (err) => {
    opts.onProblem(`the window could not write to the engine: ${err && err.message ? err.message : String(err)}`);
  });
  child.on("error", (err) => {
    alive = false;
    opts.onProblem(
      `the engine could not be started: ${err && err.message ? err.message : String(err)}. ` +
        `It was looked for at ${opts.enginePath}.`,
    );
  });
  child.on("exit", (code, signal) => {
    alive = false;
    const { frames, problems } = reader.flush();
    for (const problem of problems) opts.onProblem(problem);
    for (const frame of frames) opts.onFrame(frame);
    opts.onExit(code ?? null, signal ?? null);
  });

  return {
    /**
     * Sends one command. Returns false — and reports — rather than throwing,
     * because every caller is a button click and a thrown error there is a
     * window that stops responding with no explanation.
     *
     * @param {object} command
     */
    send(command) {
      if (!alive) {
        opts.onProblem("the engine is not running, so that could not be sent. Start a build to restart it.");
        return false;
      }
      let line;
      try {
        line = JSON.stringify({ ...command, v: WINDOW_PROTOCOL_VERSION, kind: "command" });
      } catch (err) {
        opts.onProblem(`that command could not be serialised: ${err && err.message ? err.message : String(err)}`);
        return false;
      }
      if (line.includes("\n")) {
        // JSON.stringify escapes newlines inside strings, so this is
        // unreachable today. It is checked anyway because the cost of being
        // wrong is one command silently read as two.
        opts.onProblem("that command contained a line break and was not sent.");
        return false;
      }
      child.stdin.write(`${line}\n`);
      return true;
    },
    /** True while the child is running. */
    alive: () => alive,
    /** Closes stdin, which is how `lampcode host` is asked to stop. */
    close() {
      if (!alive) return;
      try {
        child.stdin.end();
      } catch {
        /* the pipe was already gone; `exit` will follow */
      }
    },
    /**
     * Signals the engine. SIGTERM by default, which `src/cli/interrupt.ts`
     * HANDLES — it runs the cleanup steps, and the first of those stops the
     * sandbox. That matters more than it looks: an E2B sandbox left running
     * bills until its own 30-minute idle timeout, so closing the window with
     * SIGKILL would quietly cost the user money.
     *
     * @param {string} [signal]
     */
    kill(signal) {
      if (alive) child.kill(signal ?? "SIGTERM");
    },
    child,
  };
}

/**
 * The two events that need an ANSWER, and the field each one is keyed by.
 *
 * Named here rather than in the renderer because the main process is what
 * decides whether a command may be sent, and these are the only two events a
 * command can be an answer TO. A build does not stop for anything else.
 */
export const APPROVAL_EVENT = "build:write_action_approval_required";
export const QUESTION_EVENT = "build:question_asked";

/** A prompt longer than this is refused rather than sent. See `sanitiseCommand`. */
export const PROMPT_MAX_CHARS = 20_000;

/**
 * Turns whatever the renderer sent into a command, or says why it did not.
 *
 * The renderer is the LESS trusted side here: it displays text written by a
 * language model, so it is the part of this app that could one day be made to
 * ask for something nobody clicked. So the main process forwards a WHITELIST of
 * fields rather than the object it was handed — an extra field cannot reach the
 * engine, whatever the renderer puts on it.
 *
 * `approved` is checked as a boolean and not read off truthiness, for the same
 * reason `parseShellCommand` does: an absent decision must never read as a
 * grant. `answer` may be EMPTY, because `ask-user.ts` reads "" as "no answer
 * came" and that is a real thing a person can mean. A build `prompt` may not:
 * an empty prompt would start a build that spends real money on nothing.
 *
 * @param {unknown} raw
 * @returns {{ command: Record<string, unknown> } | { problem: string }}
 */
export function sanitiseCommand(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { problem: `a command must be an object, and this was ${Array.isArray(raw) ? "an array" : typeof raw}` };
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const name = obj["command"];

  if (name === "build") {
    const prompt = obj["prompt"];
    if (typeof prompt !== "string" || prompt.trim() === "") {
      return { problem: "a build needs a prompt — an empty one would spend real money on nothing" };
    }
    if (prompt.length > PROMPT_MAX_CHARS) {
      return {
        problem:
          `that prompt is ${prompt.length} characters and the limit is ${PROMPT_MAX_CHARS}. ` +
          `Shorten it, or put the detail in files the build can read.`,
      };
    }
    return { command: { command: "build", prompt } };
  }

  if (name === "approve") {
    const toolCallId = obj["toolCallId"];
    const sessionId = obj["sessionId"];
    const approved = obj["approved"];
    if (typeof toolCallId !== "string" || toolCallId === "") return { problem: "approve needs the toolCallId it answers" };
    if (typeof sessionId !== "string" || sessionId === "") return { problem: "approve needs the session it belongs to" };
    if (typeof approved !== "boolean") {
      return { problem: "approve needs approved: true or false — an absent decision is not a grant" };
    }
    return { command: { command: "approve", toolCallId, sessionId, approved } };
  }

  if (name === "answer") {
    const toolCallId = obj["toolCallId"];
    const sessionId = obj["sessionId"];
    const answer = obj["answer"];
    if (typeof toolCallId !== "string" || toolCallId === "") return { problem: "answer needs the toolCallId it answers" };
    if (typeof sessionId !== "string" || sessionId === "") return { problem: "answer needs the session it belongs to" };
    if (typeof answer !== "string") return { problem: "answer needs an answer, as text" };
    return { command: { command: "answer", toolCallId, sessionId, answer } };
  }

  if (name === "cancel") return { command: { command: "cancel" } };

  if (name === "undo") {
    // Required both ways, as in the host: restoring over the user's own later
    // edits is a decision, and an absent field is not one.
    const force = obj["force"];
    if (typeof force !== "boolean") {
      return { problem: "undo needs force: true or false — an absent decision does not overwrite anyone's edits" };
    }
    return { command: { command: "undo", force } };
  }

  if (name === "memory") return { command: { command: "memory" } };
  if (name === "forget") return { command: { command: "forget" } };
  if (name === "history") return { command: { command: "history" } };
  if (name === "mcp") return { command: { command: "mcp" } };

  if (name === "mcp_approve") {
    // Both, as strings, as in the host: an approval names the definition the
    // person was shown, and the engine refuses one that has changed since.
    const server = obj["name"];
    const fingerprint = obj["fingerprint"];
    if (typeof server !== "string" || server === "") return { problem: "mcp_approve needs the server's name" };
    if (typeof fingerprint !== "string" || fingerprint === "") {
      return { problem: "mcp_approve needs the fingerprint the window showed — approving without it approves whatever the file says now" };
    }
    return { command: { command: "mcp_approve", name: server, fingerprint } };
  }

  return {
    problem:
      `there is no ${JSON.stringify(name)} command. Known commands: ` +
      "build, approve, answer, cancel, undo, memory, forget, history, mcp, mcp_approve.",
  };
}
