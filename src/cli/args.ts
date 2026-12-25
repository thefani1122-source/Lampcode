/**
 * WHAT THE COMMAND LINE SAID.
 *
 * Parsing only — no file reading, no probing, no side effects — so the result
 * can be checked against the words a user typed without starting anything. A
 * parser that also acted would make "did it understand me?" and "did it work?"
 * one question.
 *
 * TWO RULES.
 *
 * 1. **An unrecognised flag is an ERROR, never ignored.** `--drivr local`
 *    silently ignored means a build runs on the default substrate while the
 *    person watches a command they believe asked for something else. Same
 *    doctrine as `driver-selection.ts`, one layer up: a typo is something the
 *    person must see.
 *
 * 2. **A flag that takes a value and was given none is an error too**, rather
 *    than swallowing the next flag as its value. `--dir --driver local` would
 *    otherwise set the directory to "--driver" and then complain about
 *    something unrelated.
 */

export type Command = "build" | "doctor" | "config" | "session" | "host" | "serve" | "undo" | "mcp" | "skills" | "memory" | "help" | "version";

export interface ParsedArgs {
  readonly command: Command;
  /** The build prompt, joined from every positional after the command. */
  readonly prompt: string;
  /** `--dir`, unresolved. Empty means "not given". */
  readonly dir: string;
  /** `--driver`, unvalidated here — `parseDriverName` owns that vocabulary. */
  readonly driver: string;
  /** `--store`, where the local build store keeps its records. */
  readonly store: string;
  readonly color: boolean;
  /** `--yes`: do not stop to confirm anything. */
  readonly assumeYes: boolean;
  /** `--port` for `serve`, unvalidated here. Empty means "any free port". */
  readonly port: string;
  /** `--ui` for `serve`: a built web UI to serve at "/". Empty means none. */
  readonly ui: string;
}

export class ArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgumentError";
  }
}

const VALUE_FLAGS = new Set(["--dir", "--driver", "--store", "--port", "--ui"]);
const BOOLEAN_FLAGS = new Set(["--color", "--no-color", "--yes", "--help", "-h", "--version", "-v"]);

export const USAGE = `lampcode — build an app from a prompt, on this machine or in a sandbox

  lampcode                         start an interactive session in this directory
  lampcode session                 the same thing, named
  lampcode doctor                  check whether this machine can build
  lampcode config                  show which settings are in force, and from where
  lampcode build "<prompt>"        build once from a prompt, then exit
  lampcode undo                    reverse the last turn's file changes in this
                                   folder; refused if you edited them since
  lampcode undo force              the same, restoring your later edits away too
  lampcode mcp                     list the MCP servers in .mcp.json and
                                   ~/.lampcode/mcp.json, and whether each connects
  lampcode mcp approve <name|all>  allow a server from THIS project's .mcp.json to
                                   run on this machine, exactly as it is written
  lampcode skills                  the skills a turn here can load: installed ones
                                   and this project's .agents/skills, .claude/skills
  lampcode memory                  what every turn here is told about this folder
  lampcode host                    serve one build at a time over stdin/stdout as
                                   JSON lines — the older desktop wire, not meant
                                   to be typed
  lampcode serve                   run the web product's own server for this
                                   folder on 127.0.0.1, behind a token printed
                                   once — what the desktop window talks to
  lampcode --help                  this text
  lampcode --version               the version

Options
  --dir <path>        the project directory (default: the current directory)
  --driver <name>     local (work in this folder, the default) or e2b (a remote
                      sandbox that builds a new app from Lampcode's template)
  --store <path>      where build records are kept (default: <dir>/.lampcode)
  --color             colour the output (off by default, including on a terminal)
  --yes               run commands that would otherwise ask first (installs,
                      deletes). Commands that are refused stay refused.
  --port <n>          serve: the loopback port (default: any free one)
  --ui <dir>          serve: a built web UI to serve at "/"
`;

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let command: Command | null = null;
  const positionals: string[] = [];
  let dir = "";
  let driver = "";
  let store = "";
  let color = false;
  let assumeYes = false;
  let port = "";
  let ui = "";
  let askedHelp = false;
  let askedVersion = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      // A missing value, or the next flag mistaken for one. Swallowing
      // `--driver` as the value of `--dir` produces a complaint about
      // something entirely unrelated two steps later.
      if (value === undefined || value.startsWith("-")) {
        throw new ArgumentError(
          `${arg} needs a value and none was given.${value === undefined ? "" : ` The next word is "${value}", which is a flag, not a value.`}\n\n${USAGE}`,
        );
      }
      if (arg === "--dir") dir = value;
      else if (arg === "--driver") driver = value;
      else if (arg === "--port") port = value;
      else if (arg === "--ui") ui = value;
      else store = value;
      i += 1;
      continue;
    }

    if (BOOLEAN_FLAGS.has(arg)) {
      if (arg === "--color") color = true;
      else if (arg === "--no-color") color = false;
      else if (arg === "--yes") assumeYes = true;
      else if (arg === "--help" || arg === "-h") askedHelp = true;
      else askedVersion = true;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new ArgumentError(
        `"${arg}" is not an option this understands. It has NOT been ignored: a flag that is ` +
          `quietly dropped means a command does something other than what you asked for.\n\n${USAGE}`,
      );
    }

    if (
      command === null &&
      (arg === "build" || arg === "doctor" || arg === "config" || arg === "session" || arg === "host" || arg === "serve" || arg === "undo" || arg === "mcp" || arg === "skills" || arg === "memory")
    ) {
      command = arg;
      continue;
    }
    positionals.push(arg);
  }

  // --help and --version win over a command, because that is what someone
  // typing them is asking for, whatever else is on the line.
  if (askedHelp) return blank("help");
  if (askedVersion) return blank("version");

  if (command === null) {
    // Bare `lampcode` opens a session, which is what someone typing the name of
    // a tool with no arguments is asking for. `--help` still wins above, so the
    // usage text is one flag away and nothing is hidden. The one risk — opening
    // a prompt loop where stdin is a pipe or a CI log — is refused by the
    // session itself, with `lampcode build` named as the thing to use instead.
    if (positionals.length === 0) return blank("session");
    throw new ArgumentError(
      `"${positionals[0]}" is not a command. Did you mean \`lampcode build "${positionals.join(" ")}"\`?\n\n${USAGE}`,
    );
  }

  const prompt = positionals.join(" ").trim();
  if (command === "build" && prompt === "") {
    throw new ArgumentError(
      `\`lampcode build\` needs something to build. Put the prompt in quotes:\n` +
        `  lampcode build "a recipe app with a shopping list"\n\n${USAGE}`,
    );
  }

  // `undo` takes one optional word. Anything else is refused by name: an
  // undo that guessed what an unknown word meant could restore files away.
  if (command === "undo" && prompt !== "" && prompt !== "force") {
    throw new ArgumentError(
      `\`lampcode undo\` takes nothing, or the word "force". "${prompt}" is neither.\n\n${USAGE}`,
    );
  }

  // `mcp` lists, or approves by name. Nothing else: a word it guessed at
  // could approve a program nobody read.
  if (command === "mcp" && prompt !== "" && !/^approve \S+$/.test(prompt)) {
    throw new ArgumentError(
      `\`lampcode mcp\` takes nothing, or \`approve <name>\` (or \`approve all\`). "${prompt}" is neither.\n\n${USAGE}`,
    );
  }

  // Both only read. A word after either would be ignored, so it is refused.
  if ((command === "skills" || command === "memory" || command === "serve") && prompt !== "") {
    throw new ArgumentError(`\`lampcode ${command}\` takes nothing. "${prompt}" was not used.\n\n${USAGE}`);
  }

  // Only `serve` listens, so only `serve` takes these; on any other command
  // they would be ignored, which this parser never does.
  if ((port !== "" || ui !== "") && command !== "serve") {
    throw new ArgumentError(`${port !== "" ? "--port" : "--ui"} is only for \`lampcode serve\`.\n\n${USAGE}`);
  }

  return { command, prompt, dir, driver, store, color, assumeYes, port, ui };

  function blank(c: Command): ParsedArgs {
    return { command: c, prompt: "", dir, driver, store, color, assumeYes, port, ui };
  }
}
