/**
 * THE INTERACTIVE SESSION — what makes this a tool you talk to rather than a
 * command you re-run.
 *
 * `lampcode build "<prompt>"` is one shot. A second prompt is a second process,
 * and while the PROJECT identity is stable (it is derived from the directory's
 * path, so the build loop's own history and memory do carry), everything the
 * person has in their head between the two turns is theirs to retype. That is
 * the single biggest difference between this and the tool it is modelled on.
 *
 * WHAT A TURN IS. One prompt is one build, so each turn mints a fresh
 * `sessionId` while keeping the project's — which is exactly the shape
 * `localIdentity` was written for and needs no new concept. A session row is
 * one run; a project is a directory.
 *
 * THE CORE IS INJECTED, NOT HARD-WIRED to a terminal. `runSession` takes its
 * reader and its build as functions, so every branch — an unknown slash
 * command, a blank line, a failed build, end of input — is reachable in a test
 * without a pseudo-terminal. The readline wiring lives in `main.ts`, where it
 * can be swapped without touching any of the decisions here.
 *
 * TWO REFUSALS, AND THE FIRST ONE IS ABOUT MONEY.
 *
 * 1. **An unrecognised slash command is refused, never sent to the model.**
 *    `/exti` quietly becoming a build prompt would dispatch a real build and
 *    spend real money on a typo. Same doctrine as `args.ts` one layer up, with
 *    a larger bill attached.
 *
 * 2. **A session refuses to start when stdin is not a terminal.** Piping into a
 *    prompt loop reads the pipe as answers and then hits EOF, which looks like
 *    the tool ignoring the input. The refusal names `lampcode build` instead.
 *
 * AND ONE LIMITATION, STATED RATHER THAN PAPERED OVER. Ctrl-C **during a build**
 * ends the whole session, after the usual cleanup. It does not cancel the build
 * and hand the prompt back, because `runFastBuild` has no cancellation path
 * through it — the gates, the repair loops and the sandbox calls would all keep
 * running. Returning the prompt while the build carried on in the background is
 * the worst of the three options available, so the banner says what actually
 * happens (bite #37: the no-op is a lie when something was promised).
 */

export type SessionInput =
  | { readonly kind: "blank" }
  | { readonly kind: "command"; readonly name: string; readonly rest: string }
  | { readonly kind: "prompt"; readonly text: string };

/** The commands a session understands. An allow-list, deliberately (bite #34). */
export const SESSION_COMMANDS = ["help", "exit", "quit", "config", "doctor", "where", "undo", "memory", "forget", "mcp", "skills"] as const;
export type SessionCommand = (typeof SESSION_COMMANDS)[number];

export const SESSION_HELP = `In a session:
  <anything else>   build it — this is a REAL build and spends real money
  /help             this text
  /where            the project, the directory, the driver and where records go
  /config           which settings are in force, and from where
  /doctor           check whether this machine can build
  /undo             reverse the last turn's file changes; refused if you have
                    edited those files since. /undo force restores them anyway.
  /memory           what every turn is told about this folder: its instruction
                    files (LAMPCODE.md, ~/.lampcode/LAMPCODE.md, AGENTS.md) and the findings
                    kept from earlier turns
  /forget           delete the kept findings (instruction files are untouched)
  /mcp              the MCP servers this session uses, and why any is not
  /skills           the skills a turn can load: installed, and this project's own
  /exit             leave (Ctrl-D does the same)

Ctrl-C during a build ends the session. It cannot cancel one build and keep the
session: the build loop has no cancellation path through it, and handing the
prompt back while the build carried on would be worse than either.`;

/**
 * Reads one line of input as either a command, a prompt, or nothing.
 *
 * A line is a command only when it is a slash followed by a bare word. That
 * keeps a prompt which happens to begin with a path (`/home/me/... look at
 * this`) from being read as a command — it is refused by name further on
 * rather than silently dispatched, which is the point.
 */
export function parseSessionInput(line: string): SessionInput {
  const trimmed = line.trim();
  if (trimmed === "") return { kind: "blank" };
  const match = /^\/([A-Za-z][A-Za-z-]*)\s*(.*)$/.exec(trimmed);
  if (match !== null) {
    return { kind: "command", name: match[1]!.toLowerCase(), rest: match[2]!.trim() };
  }
  return { kind: "prompt", text: trimmed };
}

export function isSessionCommand(name: string): name is SessionCommand {
  return (SESSION_COMMANDS as readonly string[]).includes(name);
}

export interface SessionIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export interface SessionDeps {
  readonly io: SessionIo;
  /** One line from the person. `null` means end of input — Ctrl-D, or a closed pipe. */
  readonly readLine: () => Promise<string | null>;
  /** Runs one build. Returns its exit code; must not throw for an ordinary failure. */
  readonly runBuild: (prompt: string) => Promise<number>;
  /** `/config`. */
  readonly showConfig: () => void;
  /** `/doctor`. Returns its exit code, which is reported but does not end the session. */
  readonly runDoctor: () => Promise<number>;
  /** `/where`. */
  readonly describeWhere: () => readonly string[];
  /** `/undo` and `/undo force`. Returns the lines to print. */
  readonly undo: (force: boolean) => Promise<readonly string[]>;
  /** `/memory`. Returns the lines to print. Reads only; spends nothing. */
  readonly memory: () => Promise<readonly string[]>;
  /** `/forget`. Returns the lines to print. */
  readonly forget: () => Promise<readonly string[]>;
  /** `/mcp`. Connects the session's servers if no turn has yet, and says
   *  what each one is doing. */
  readonly mcp: () => Promise<readonly string[]>;
  /** `/skills`. Reads only; spends nothing. */
  readonly skills: () => Promise<readonly string[]>;
  /** The opening lines, including what a build costs. */
  readonly banner: readonly string[];
}

export interface SessionResult {
  readonly exitCode: number;
  /** How many builds this session ran. Reported on the way out. */
  readonly builds: number;
  /** How many of them failed. */
  readonly failed: number;
}

/**
 * The prompt loop.
 *
 * A failed build does NOT end the session: a person who mistyped a prompt, or
 * whose build hit a provider error, wants to try again, and throwing them back
 * to the shell to retype everything is the behaviour this whole command exists
 * to remove. Only end of input, `/exit`, or something that makes further turns
 * impossible ends it.
 */
export async function runSession(deps: SessionDeps): Promise<SessionResult> {
  const { io } = deps;
  for (const line of deps.banner) io.out(line);

  let builds = 0;
  let failed = 0;

  for (;;) {
    const line = await deps.readLine();
    if (line === null) {
      // End of input. Not an error: Ctrl-D is how a person leaves.
      io.out("");
      break;
    }

    const input = parseSessionInput(line);

    if (input.kind === "blank") continue;

    if (input.kind === "command") {
      if (!isSessionCommand(input.name)) {
        // Refused, not built. A typo must never reach a dispatch.
        io.err(
          `"/${input.name}" is not a session command. It has NOT been sent as a build prompt: ` +
            `a mistyped command that silently becomes a build spends real money.`,
        );
        io.err(`Known commands: ${SESSION_COMMANDS.map((c) => `/${c}`).join(", ")}`);
        continue;
      }
      if (input.name === "exit" || input.name === "quit") break;
      if (input.name === "help") {
        io.out(SESSION_HELP);
        continue;
      }
      if (input.name === "where") {
        for (const l of deps.describeWhere()) io.out(l);
        continue;
      }
      if (input.name === "config") {
        deps.showConfig();
        continue;
      }
      if (input.name === "undo") {
        if (input.rest !== "" && input.rest !== "force") {
          io.err(`/undo takes nothing, or the word "force". "${input.rest}" is neither, so nothing was undone.`);
          continue;
        }
        try {
          for (const l of await deps.undo(input.rest === "force")) io.out(l);
        } catch (err) {
          io.err(`Undo failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (input.name === "mcp") {
        if (input.rest !== "") {
          io.err(`/mcp takes nothing. To approve a project server, run \`lampcode mcp approve <name>\` in another terminal and start a new session.`);
          continue;
        }
        try {
          for (const l of await deps.mcp()) io.out(l);
        } catch (err) {
          io.err(`/mcp failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (input.name === "skills") {
        if (input.rest !== "") {
          io.err(`/skills takes nothing. "${input.rest}" was not used, and nothing was done.`);
          continue;
        }
        try {
          for (const l of await deps.skills()) io.out(l);
        } catch (err) {
          io.err(`/skills failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (input.name === "memory" || input.name === "forget") {
        if (input.rest !== "") {
          io.err(`/${input.name} takes nothing. "${input.rest}" was not used, and nothing was done.`);
          continue;
        }
        try {
          for (const l of await (input.name === "memory" ? deps.memory() : deps.forget())) io.out(l);
        } catch (err) {
          io.err(`/${input.name} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      // doctor
      const code = await deps.runDoctor();
      io.out(code === 0 ? "This machine can build." : "Something above needs fixing before a build will work.");
      continue;
    }

    builds += 1;
    io.out("");
    let code: number;
    try {
      code = await deps.runBuild(input.text);
    } catch (err) {
      // `runBuild` is not supposed to throw for an ordinary failure, so this is
      // a defect rather than a build problem — and it still must not take the
      // session down, because the person's next prompt may well work.
      io.err(`The build stopped unexpectedly: ${err instanceof Error ? err.message : String(err)}`);
      code = 1;
    }
    if (code !== 0) {
      failed += 1;
      io.err("");
      io.err("That build did not finish. The session is still open — try again, or /exit.");
    }
    io.out("");
  }

  io.out(
    builds === 0
      ? "Left without building anything."
      : `Left after ${builds} build(s)${failed > 0 ? `, ${failed} of which did not finish` : ""}.`,
  );
  // The exit code reports the SESSION, not the last build: a session in which
  // something failed and was then fixed ended well, and a shell wrapper that
  // read the last build's code would say otherwise.
  return { exitCode: 0, builds, failed };
}
