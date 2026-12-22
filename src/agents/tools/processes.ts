/**
 * Long-running commands in the user's own folder: a dev server, a watcher, a
 * game, an API the model wants to `curl`. Added 2026-12-22.
 *
 * WHY. `shell` waits for a command to end, and a server never does — so a
 * model that wanted to see the app it built either hung the turn (the driver
 * waited for ever, measured: see local-driver.ts) or was told by its prompt
 * not to try. That left "it compiles" as the strongest evidence available for
 * an app nobody had ever seen run. Claude Code and Codex both run servers in
 * the background; this is that, with three rules of its own:
 *
 *  1. THE SAME POLICY AS `shell`. A command is classified by
 *     `classifyShellCommand`, a refused one is refused, an approval-tier one is
 *     asked through the same `askForCommandApproval`, and a command that may
 *     change the folder is written into the turn's undo record first. A second
 *     door into the shell with weaker rules would be the door everyone used.
 *  2. BOUNDED. At most MAX_PROCESSES at once; output kept as a tail of
 *     OUTPUT_KEEP_CHARS per process, redacted before the model sees it.
 *  3. NOTHING OUTLIVES LAMPCODE. The driver kills every process group it
 *     started when the Lampcode process exits. Between turns of one session
 *     they keep running, because that is how a person gets to open the game in
 *     their browser — and every turn ends by saying what is still running.
 */
import { classifyShellCommand, redactShellOutput } from "../../verify/shell-policy.js";
import {
  isUserWorkspace,
  noteWorkspaceCommand,
  startWorkspaceProcess,
  stopWorkspaceProcess,
  workspaceProcessRunning,
  workspaceSecrets,
} from "../../preview/e2b-service.js";
import { askForCommandApproval } from "./shell.js";
import type { ToolHandler } from "./registry.js";

export const MAX_PROCESSES = 4;
export const OUTPUT_KEEP_CHARS = 64_000;
/** How long start_process watches before answering: long enough for a dev server to print its URL. */
export const START_WATCH_MS = 10_000;
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

interface Proc {
  readonly name: string;
  readonly command: string;
  readonly marker: string;
  readonly startedAt: number;
  output: string;
  dropped: number;
}

/** projectId → name → process. Module state, because the processes are. */
const book = new Map<string, Map<string, Proc>>();
let counter = 0;

function procs(projectId: string): Map<string, Proc> {
  let m = book.get(projectId);
  if (!m) {
    m = new Map();
    book.set(projectId, m);
  }
  return m;
}

const URL_IN_OUTPUT = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s"'<>)\]]*)?/gi;

/** Loopback URLs the process has printed, in order, without repeats. */
export function urlsIn(output: string): string[] {
  const seen = new Set<string>();
  for (const m of output.replace(/\x1b\[[0-9;]*m/g, "").matchAll(URL_IN_OUTPUT)) {
    seen.add(m[0].replace("0.0.0.0", "localhost").replace(/[.,;]+$/, ""));
  }
  return [...seen];
}

const EXITED = /\[lampcode\] the process exited with code (\d+)/;

async function stateOf(projectId: string, p: Proc): Promise<"running" | { exited: number | null }> {
  const code = EXITED.exec(p.output);
  if (code) return { exited: Number(code[1]) };
  return (await workspaceProcessRunning(projectId, p.marker)) ? "running" : { exited: null };
}

function tail(projectId: string, p: Proc, lines: number): string {
  const all = p.output.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  const kept = all.slice(-lines).join("\n");
  const shown = redactShellOutput(kept, workspaceSecrets(projectId)).text.trim();
  const more = all.length > lines || p.dropped > 0 ? `(earlier output not shown)\n` : "";
  return shown === "" ? "(no output yet)" : more + shown;
}

async function describe(projectId: string, p: Proc, lines: number): Promise<string> {
  const state = await stateOf(projectId, p);
  const urls = urlsIn(p.output);
  const status =
    state === "running"
      ? `running (started ${Math.round((Date.now() - p.startedAt) / 1000)} s ago)`
      : state.exited === null
        ? "stopped"
        : `EXITED with code ${state.exited}`;
  return [
    `${p.name}: ${status}`,
    `$ ${p.command}`,
    urls.length > 0 ? `Listening on: ${urls.join(", ")}` : "",
    "",
    tail(projectId, p, lines),
  ].filter((l, i) => l !== "" || i === 3).join("\n");
}

function onlyUserFolder(projectId: string | undefined): string | null {
  if (!projectId || !isUserWorkspace(projectId)) {
    return "Error: background processes exist only when working in the user's own folder. In the web sandbox the dev server is already running; use read_logs and curl.";
  }
  return null;
}

export const startProcessHandler: ToolHandler = async (args, ctx) => {
  const wrong = onlyUserFolder(ctx.projectId);
  if (wrong) return wrong;
  const projectId = ctx.projectId!;
  const name = typeof args["name"] === "string" ? args["name"].trim() : "";
  const command = typeof args["command"] === "string" ? args["command"].trim() : "";
  if (!NAME.test(name)) return "Error: `name` must be a short label of letters, digits, - or _ (for example \"dev\" or \"api\").";
  if (command === "") return "Error: `command` is required.";

  const mine = procs(projectId);
  const existing = mine.get(name);
  if (existing && (await stateOf(projectId, existing)) === "running") {
    return `Error: "${name}" is already running (\`${existing.command}\`). Read it with process_output, or stop_process it first.`;
  }
  let running = 0;
  for (const p of mine.values()) if ((await stateOf(projectId, p)) === "running") running++;
  if (running >= MAX_PROCESSES) {
    return `Error: ${MAX_PROCESSES} processes are already running. Stop one with stop_process first.`;
  }

  const verdict = classifyShellCommand(command);
  if (verdict.tier === "refused") return `Refused: ${verdict.reason}`;
  if (verdict.tier === "approval") {
    const refusal = await askForCommandApproval(command, verdict.reason, ctx, "start_process");
    if (refusal !== null) return refusal;
  }
  if (verdict.tier !== "read") {
    try {
      await noteWorkspaceCommand(projectId, command);
    } catch (err) {
      return `Not started: ${err instanceof Error ? err.message : String(err)}.`;
    }
  }

  counter += 1;
  const proc: Proc = {
    name,
    command,
    marker: `lampcode-bg:${process.pid}:${counter}:${name}`,
    startedAt: Date.now(),
    output: "",
    dropped: 0,
  };
  const keep = (text: string): void => {
    proc.output += text;
    if (proc.output.length > OUTPUT_KEEP_CHARS) {
      proc.dropped += proc.output.length - OUTPUT_KEEP_CHARS;
      proc.output = proc.output.slice(-OUTPUT_KEEP_CHARS);
    }
  };
  if (!(await startWorkspaceProcess(projectId, command, proc.marker, keep))) {
    return "Error: the project folder is not registered for this turn, so nothing was started.";
  }
  mine.set(name, proc);

  // Watch briefly: a server prints its URL in a second or two, a broken one
  // exits. Either answer is worth more than "started".
  const until = Date.now() + START_WATCH_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 250));
    if (urlsIn(proc.output).length > 0) break;
    if ((await stateOf(projectId, proc)) !== "running") break;
  }
  return (
    (await describe(projectId, proc, 40)) +
    "\n\nIt keeps running in the background. Check it with process_output, test it with " +
    "`curl -s http://localhost:<port>/`, and stop it with stop_process when you no longer need it."
  );
};

export const processOutputHandler: ToolHandler = async (args, ctx) => {
  const wrong = onlyUserFolder(ctx.projectId);
  if (wrong) return wrong;
  const name = typeof args["name"] === "string" ? args["name"].trim() : "";
  const p = procs(ctx.projectId!).get(name);
  if (!p) {
    const known = [...procs(ctx.projectId!).keys()];
    return `Error: no process named "${name}". ${known.length > 0 ? `Known: ${known.join(", ")}.` : "None has been started."}`;
  }
  const raw = typeof args["lines"] === "number" ? args["lines"] : 80;
  const lines = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 400) : 80;
  return describe(ctx.projectId!, p, lines);
};

export const stopProcessHandler: ToolHandler = async (args, ctx) => {
  const wrong = onlyUserFolder(ctx.projectId);
  if (wrong) return wrong;
  const name = typeof args["name"] === "string" ? args["name"].trim() : "";
  const mine = procs(ctx.projectId!);
  const p = mine.get(name);
  if (!p) return `Error: no process named "${name}".`;
  await stopWorkspaceProcess(ctx.projectId!, p.marker);
  const last = tail(ctx.projectId!, p, 20);
  mine.delete(name);
  return `${name} stopped.\n\nIts last output:\n${last}`;
};

/** What is still running in this folder, for the end of a turn. Empty when nothing is. */
export async function runningProcessesSentence(projectId: string): Promise<string> {
  const mine = book.get(projectId);
  if (!mine) return "";
  const live: string[] = [];
  for (const p of mine.values()) {
    if ((await stateOf(projectId, p)) !== "running") continue;
    const urls = urlsIn(p.output);
    live.push(`${p.name} (\`${p.command}\`${urls.length > 0 ? ` at ${urls[0]}` : ""})`);
  }
  if (live.length === 0) return "";
  return `Still running: ${live.join("; ")}. It stops when you leave Lampcode.`;
}

/** Stops everything this folder started. For a one-shot run that is about to end. */
export async function stopAllProcesses(projectId: string): Promise<number> {
  const mine = book.get(projectId);
  if (!mine) return 0;
  let n = 0;
  for (const p of mine.values()) {
    if ((await stateOf(projectId, p)) === "running") n++;
    await stopWorkspaceProcess(projectId, p.marker);
  }
  book.delete(projectId);
  return n;
}
