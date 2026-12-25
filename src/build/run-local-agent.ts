/**
 * The terminal's agent: one turn of work in the user's own repository —
 * phase 2, M2 (2026-12-21).
 *
 * `runFastBuild` is an APP GENERATOR: it classifies the prompt, picks a
 * framework and a template, writes into a scratch directory, runs seven repair
 * loops shaped around that template, starts a preview and audits the result
 * against the template's contract. Every one of those stages is wrong inside a
 * repository the user already has — there is no template, no framework to
 * choose, and "repair the app" means rewriting someone's code on a guess.
 *
 * So this is a second ENTRY, not a second LOOP. CLAUDE.md's rule that the
 * browser and the terminal share one `runFastBuild` exists because a second
 * copy of the build loop is where prompt-versus-reality drift (bite 4) breeds.
 * What drifts is the tool loop, the tools, the gates and the gateway, and all
 * of those are still the one copy: this calls the SAME dispatcher with the
 * SAME tool handlers. What differs is only the orchestration around it, and
 * that is genuinely different work. `local-agent.test.ts` pins the import
 * edges: this module may not reach the classifier, the template, the planner
 * or `run-fast-build.ts`.
 *
 * What a turn is here:
 *   1. the user's folder is attached as the workspace (M1);
 *   2. the model is handed a map of the repository and the conversation so far;
 *   3. ONE dispatch, with the tools that work in a folder (local-agent-tools.ts),
 *      where the model reads, changes and verifies with the project's own
 *      commands;
 *   4. the turn is recorded — honestly: Lampcode itself verified nothing, so a
 *      turn that changed files is "completed", never "success".
 */

import { config } from "../server/config.js";
import { logger } from "../server/logger.js";
import { buildStore } from "../server/build-store.js";
import { buildReporter } from "../websocket/build-reporter.js";
import { loadProjectConversation } from "../websocket/message-recorder.js";
import { getDispatcher } from "../agents/dispatcher.js";
import { buildRepoMap } from "../agents/repo-map.js";
import { libraryIndexEntries, skillIndexBlock, skillLibrary, type IndexEntry } from "../agents/skill-library.js";
import { listPersonalSkills, listProjectSkills } from "../agents/project-skills.js";
import { BUNDLED_SKILLS, BUNDLED_SKILL_PREFIX } from "../agents/local-skills.js";
import { homedir } from "node:os";
import {
  damagedFindingsSentence,
  findingsBlock,
  readFindings,
  readProjectInstructions,
  saveFindings,
  type SaveFindingsResult,
} from "../agents/project-memory.js";
import {
  attachUserWorkspace,
  beginWorkspaceTurn,
  knowWorkspaceTurnStart,
  endWorkspaceTurn,
  peekWorkspaceTurn,
  runShellCommand,
  userWorkspaceDir,
} from "../preview/e2b-service.js";
import {
  checksNudge,
  checksVerdict,
  describeCheckResult,
  detectProjectChecks,
  gateFieldsFrom,
  runProjectChecks,
  type ProjectCheckPlan,
  type ProjectCheckResult,
} from "../agents/project-checks.js";
import { absentInSnapshot, changedSince, snapshotFolder } from "../agents/folder-snapshot.js";
import { localShell } from "../preview/local-shell.js";
import { describeServerStates, localMcpHub, type LocalMcpHub } from "../mcp/local-hub.js";
import type { ActiveMcpServer } from "../server/routes/integrations.js";

/** Hubs whose server states were already shown, so a session says them once. */
const mcpReported = new WeakSet<LocalMcpHub>();
import { statSync } from "node:fs";
import { join } from "node:path";
import { costCeiling } from "../server/cost-ceiling.js";
import { cancelledSessions, runningSessions } from "./cancel-registry.js";
import { currentPlan, forgetPlan, seedPlan } from "../agents/tools/plan.js";
import {
  applyUnfinished,
  decideUnfinished,
  readUnfinished,
  resumeHint,
  unfinishedBlock,
  type UnfinishedDecision,
  type UnfinishedRead,
} from "../agents/unfinished-work.js";
import type { BuildOutcome } from "../db/schema.js";
import { stateDirs } from "../preview/project-state.js";

/** Same variable and default as the build path: one ceiling, one meaning. */
const MAX_TURN_COST_USD = costCeiling("MAX_BUILD_COST_USD", 1.0);

/**
 * Rounds a local turn may take when AGENTIC_MAX_TURNS is not set.
 *
 * The config default is 12, chosen for the web, where production sets 40. A
 * terminal user sets nothing, so every local turn got 12: enough to fix a bug,
 * nowhere near enough to build a program from an empty folder, and the turn
 * ended "I ran out of rounds" with the work half done. The spending ceiling
 * stays the real budget; this cap only stops a model that never says it is
 * done. An explicit AGENTIC_MAX_TURNS always wins.
 */
export const LOCAL_DEFAULT_ROUNDS = 60;

export function localMaxRounds(
  env: Record<string, string | undefined> = process.env,
  configured: number = config.AGENTIC_MAX_TURNS,
): number {
  return (env["AGENTIC_MAX_TURNS"] ?? "").trim() !== "" ? configured : LOCAL_DEFAULT_ROUNDS;
}

function countToolCalls(calls: Array<{ name: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const c of calls) counts[c.name] = (counts[c.name] ?? 0) + 1;
  return counts;
}

/**
 * Which gateway serves the turn. `anthropic` only when the configuration says
 * so outright. The web path's `auto` asks the user's PLAN, which is a database
 * read a terminal does not have; a terminal user brings their own credential,
 * and `buildPreflight` has already checked the one this mode needs.
 */
/** Said wherever a turn that changed the folder ends. */
/** Said on every surface the turn may be running on: one hint, three doors. */
export const UNDO_HINT =
  "To reverse this turn's file changes: /undo in a session, `lampcode undo` from a shell, or Undo last turn in the window.";

export function localProvider(mode: string): "anthropic" | "modal" {
  return mode === "anthropic" ? "anthropic" : "modal";
}

/** The task the model is handed: the history, the map, and the message. */
/**
 * One line telling the model which machine its commands run on (2026-12-22).
 * Without it a model writes GNU-only flags on macOS (`sed -i` without its
 * suffix argument edits nothing and errors) and `python3` on Windows, where the
 * name is `python`.
 */
export function machineLine(platform: NodeJS.Platform, shellLabel: string): string {
  if (platform === "win32") {
    return (
      `MACHINE: Windows. Commands run in ${shellLabel}: write POSIX shell syntax with forward slashes in paths. ` +
      "Python is `python` (not `python3`), and a server is stopped with stop_process, not kill."
    );
  }
  if (platform === "darwin") {
    return `MACHINE: macOS. Commands run in ${shellLabel} with BSD tools: \`sed -i ''\` takes a suffix argument, and \`grep -P\` is not available.`;
  }
  return `MACHINE: ${platform === "linux" ? "Linux" : platform}. Commands run in ${shellLabel}.`;
}

/**
 * The skills a local turn is told about (2026-12-24): the person's library
 * (~/.lampcode/skills, and the skills inside their installed plugins) and the
 * repository's own .agents/skills and .claude/skills. Names and descriptions
 * only — skill-library.ts's skillIndexBlock — and the body is loaded with
 * load_skill / load_plugin_capability when the task needs it, the way Claude
 * Code does. A library that cannot be read is named, never silently empty.
 */
export async function localSkillIndex(dir: string, userId: string): Promise<{ text: string; entries: number }> {
  const entries: IndexEntry[] = [];
  const damaged: string[] = [];
  const library = skillLibrary();
  if (library) {
    const [skills, plugins] = await Promise.all([
      library.listSkills(userId).catch((err: unknown) => ({ items: [], damaged: [`${library.location.skills}: ${(err as Error).message}`] })),
      library.listPlugins(userId).catch((err: unknown) => ({ items: [], damaged: [`${library.location.plugins}: ${(err as Error).message}`] })),
    ]);
    entries.push(...libraryIndexEntries(skills.items, plugins.items));
    damaged.push(...skills.damaged, ...plugins.damaged);
  }
  const project = await listProjectSkills(undefined, undefined, dir).catch(() => []);
  for (const skill of project) entries.push({ handle: skill.id, description: skill.description });
  // The person's own (~/.agents/skills, ~/.claude/skills), then the ones
  // Lampcode ships for this surface — last, so a full index drops ours first.
  const personal = await listPersonalSkills(homedir()).catch(() => []);
  for (const skill of personal) entries.push({ handle: skill.id, description: skill.description });
  for (const skill of BUNDLED_SKILLS) entries.push({ handle: BUNDLED_SKILL_PREFIX + skill.name, description: skill.description });
  return { text: skillIndexBlock(entries, damaged), entries: entries.length };
}

export function localTaskDescription(args: {
  history: Array<{ role: "user" | "assistant"; content: string }>;
  repoMap: string;
  prompt: string;
  /** The project's own instruction files (project-memory.ts); "" for none. */
  instructions?: string;
  /** The model's findings from earlier turns (project-memory.ts); "" for none. */
  findings?: string;
  /** `machineLine(...)`; "" leaves it out. */
  machine?: string;
  /** The folder's scratch directory, OUTSIDE it (project-state.ts); "" leaves it out. */
  scratch?: string;
  /** `unfinishedBlock(...)` when an earlier turn left work open; "" for none. */
  unfinished?: string;
  /** `localSkillIndex(...)`: names and descriptions of skills the model can load; "" for none. */
  skills?: string;
}): string {
  const historyBlock =
    args.history.length === 0
      ? ""
      : `CONVERSATION SO FAR in this folder (oldest first). The user's new message may refer back to ` +
        `any of it — "try again", "that file", "continue" mean what this says they mean. Do NOT ask ` +
        `the user to repeat something written here. It describes earlier turns: the files may have ` +
        `changed since, so read them again before relying on them.\n` +
        args.history.map((t) => `${t.role === "user" ? "User" : "You"}: ${t.content}`).join("\n") +
        "\n\n";
  // Instructions first: they are the standing rules for everything below.
  const memory = [args.instructions ?? "", args.findings ?? "", args.skills ?? ""].filter((b) => b !== "").map((b) => `${b}\n\n`).join("");
  const machine =
    (args.machine ? `${args.machine}\n` : "") +
    (args.scratch
      ? `Your scratch folder, outside the project: ${args.scratch} — for screenshots and throwaway files. ` +
        `Undo does not track it and nothing in it is the person's. Never put such files in the project.\n`
      : "");
  // Last before the map, so it sits next to the message it may be continued by.
  const unfinished = args.unfinished ? `${args.unfinished}\n\n` : "";
  return `${memory}${historyBlock}${unfinished}${machine}${args.repoMap}\n\nUSER MESSAGE:\n${args.prompt}`;
}

/**
 * The closing line when the model wrote no answer. Never a bare "Done": an
 * empty reply is a turn the user cannot see the result of, and why it came out
 * empty is known in two of the three cases.
 */
export function emptyAnswerText(result: { budgetExhausted: boolean; turnsExhausted: boolean }): string {
  if (result.budgetExhausted) {
    return (
      "I reached this turn's spending ceiling (MAX_BUILD_COST_USD) before I could finish or write " +
      "a summary. Whatever I changed is in your folder; ask me to continue and I will pick up from it."
    );
  }
  if (result.turnsExhausted) {
    return (
      "I ran out of rounds (AGENTIC_MAX_TURNS) before I could finish or write a summary. Whatever I " +
      "changed is in your folder; ask me to continue and I will pick up from it."
    );
  }
  return "I finished without writing an answer. Ask me again and I will reply in full.";
}

/**
 * The record's status. "success" is kept for a turn that answered and changed
 * nothing — a question, answered. A turn that changed files is "completed":
 * the model may well have run the tests, but Lampcode did not, and the record
 * must not claim a verification only the model's own account vouches for.
 */
/** One sentence on what verified the change, for the closing line. */
export function verificationLine(verdict: "pass" | "fail" | "unverified" | "none" | null): string {
  switch (verdict) {
    case "pass":
      return "Verified: the project's own checks pass.";
    case "fail":
      return "NOT verified: a project check still fails (above).";
    case "unverified":
      return "NOT verified: a project check could not finish (above).";
    case "none":
      return "NOT verified: this project declares no check Lampcode can run.";
    default:
      return "NOT verified: Lampcode ran no check on this change.";
  }
}

/**
 * Tools whose call IS the thing asked for when a turn changes no files: an
 * install, a plugin change, a tool authored or run. If every call of one of
 * them failed, the turn did not do what it was asked, however well it then
 * explained why — measured 2026-12-24, an install refused by GitHub was
 * recorded `success` because the answer was honest and no file changed.
 */
export const LOCAL_ACTION_TOOLS: ReadonlySet<string> = new Set([
  "install_skill_from_github",
  "install_plugin_from_github",
  "manage_plugin",
  "author_tool",
  "run_tool",
]);

/** The action tools that were called and never once succeeded this turn. */
export function failedActions(outcomes: ReadonlyArray<{ name: string; ok: boolean }> | undefined): string[] {
  if (!outcomes) return [];
  const called = new Map<string, boolean>();
  for (const o of outcomes) {
    if (!LOCAL_ACTION_TOOLS.has(o.name)) continue;
    called.set(o.name, (called.get(o.name) ?? false) || o.ok);
  }
  return [...called].filter(([, everOk]) => !everOk).map(([name]) => name);
}

export function localTurnStatus(args: {
  answered: boolean;
  changed: number;
  cutShort: boolean;
  /** From failedActions: an action called this turn that never succeeded. */
  failedActions?: readonly string[] | undefined;
  /** The project's own checks, run by Lampcode after the last change (M4).
   *  Only `"pass"` lets a turn that changed files be a success; `"none"` — the
   *  project declares no check — is NOT a pass (unknown vs none). */
  checks?: "pass" | "fail" | "unverified" | "none" | null | undefined;
}): "success" | "completed" {
  if (!args.answered || args.cutShort) return "completed";
  if (args.changed === 0) return (args.failedActions?.length ?? 0) > 0 ? "completed" : "success";
  return args.checks === "pass" ? "success" : "completed";
}

/**
 * What the folder's changed files look like now, as a key. The checks are run
 * at most once per state: the in-loop run at the model's "done" and the record's
 * run after the dispatch would otherwise run the same suite twice on the same
 * code. A missing file is part of the state too.
 */
function workspaceStateKey(dir: string, files: readonly string[]): string {
  const parts = [...files, "package.json"].sort().map((f) => {
    try {
      const st = statSync(join(dir, f));
      return `${f}:${st.size}:${st.mtimeMs}`;
    } catch {
      return `${f}:gone`;
    }
  });
  return parts.join("|");
}

export async function runLocalAgent(
  sessionId: string,
  projectId: string,
  prompt: string,
  userId: string,
): Promise<void> {
  const server = buildReporter();
  runningSessions.add(sessionId);
  const startedMs = Date.now();
  let outcome: BuildOutcome | null = null;

  try {
    await buildStore().markBuildStarted(projectId, sessionId, prompt);

    // Without the user's folder there is nothing for this agent to work in.
    // Refused rather than degraded: falling back to a scratch directory is the
    // exact behaviour M1 removed.
    const attached = await attachUserWorkspace(projectId);
    const dir = attached ? userWorkspaceDir(projectId) : null;
    if (dir === null) {
      throw new Error(
        "The local agent works in your own folder, and the active sandbox driver does not provide one. " +
          "Run it with --driver local.",
      );
    }

    // Every change this turn makes to the folder is recorded before it is
    // made, so the turn can be undone (phase 2, M3 — turn-journal.ts).
    beginWorkspaceTurn(projectId, sessionId, prompt);

    // What the folder looked like before the model touched it, so a change a
    // COMMAND makes (`sed -i`, a generator, a formatter) is seen as well as one
    // made through the tools. Taken before the dispatch; null if it cannot be.
    const before = await snapshotFolder(dir).catch(() => null);
    // …and the undo record learns it too, so a file a command made mid-turn
    // is put back as ABSENT rather than as the command's bytes.
    if (before) knowWorkspaceTurnStart(projectId, absentInSnapshot(dir, before));
    let changedByCommands: string[] = [];

    // The project's own checks (M4). Run only once this turn has changed a
    // file — through the tools, or through a command that really changed one
    // (2026-12-22) — and at most once per state of those files. A turn that
    // only RAN commands, changing nothing, is not measured: checking after a
    // question that ran the tests would hand the model failures it never caused.
    let measured: { key: string; plan: ProjectCheckPlan; results: ProjectCheckResult[] } | null = null;
    const measure = async (): Promise<{ plan: ProjectCheckPlan; results: ProjectCheckResult[] } | null> => {
      const activity = peekWorkspaceTurn(projectId);
      if (activity === null) return null;
      if (activity.commands.length > 0 && before !== null) {
        changedByCommands = (await changedSince(dir, before)).filter((p) => !activity.files.includes(p));
      }
      const touched = [...activity.files, ...changedByCommands];
      if (touched.length === 0) return null;
      const key = workspaceStateKey(dir, touched);
      if (measured !== null && measured.key === key) return measured;
      const plan = detectProjectChecks(dir);
      server?.thinking(sessionId, {
        text:
          plan.checks.length > 0
            ? `Checking your project with its own checks: ${plan.checks.map((c) => c.command).join(", ")}`
            : `Not checked: ${plan.noneReason}`,
        sessionId,
        internal: true,
      });
      for (const skip of plan.skipped) {
        server?.thinking(sessionId, { text: `Skipped the "${skip.script}" script: ${skip.reason}`, sessionId, internal: true });
      }
      const results = await runProjectChecks(plan.checks, (command, timeoutMs) => runShellCommand(projectId, command, timeoutMs));
      for (const r of results) server?.thinking(sessionId, { text: describeCheckResult(r), sessionId, internal: true });
      measured = { key, plan, results };
      return measured;
    };

    // The user's own MCP servers (P2), connected once per process. Each one
    // that is not usable says why, once — a server that silently contributes
    // nothing reads as "the feature does not work" (dispatcher.ts, 2026-10-04).
    const hub = localMcpHub();
    let mcpServers: ActiveMcpServer[] = [];
    if (hub !== null) {
      const firstTime = !mcpReported.has(hub);
      const states = await hub.start();
      mcpServers = hub.activeServers();
      if (firstTime) {
        mcpReported.add(hub);
        // Shown either way: "why does the agent not have my tools" is answered
        // here or nowhere. A usable server is one dim status line; one that is
        // not is a warning with the remedy in it.
        const lines = describeServerStates(states);
        states.forEach((st, i) => {
          const text = `MCP ${lines[i]}`;
          // Pipeline status, so `internal` — without it the terminal marks the
          // line `┊`, which is how it shows the MODEL's reasoning.
          if (st.state === "connected") server?.thinking(sessionId, { text, sessionId, internal: true });
          else server?.emitToRoom(sessionId, "build:warning", { sessionId, message: text });
        });
      }
    }

    server?.thinking(sessionId, { text: "Reading your project…", sessionId, internal: true });
    const [repoMap, history, instructions, memory, unfinishedRead, skillIndex] = await Promise.all([
      buildRepoMap(dir),
      loadProjectConversation(projectId, { excludeSessionId: sessionId }),
      readProjectInstructions(dir),
      readFindings(dir),
      readUnfinished(dir).catch(
        (err: unknown): UnfinishedRead => ({ state: "damaged", reason: err instanceof Error ? err.message : String(err) }),
      ),
      localSkillIndex(dir, userId).catch(() => ({ text: "", entries: 0 })),
    ]);
    // The checklist an earlier turn left open becomes this turn's plan, so
    // update_plan continues it. Damaged is said, and never overwritten below.
    const unfinished = unfinishedRead.state === "ok" ? unfinishedRead.work : null;
    if (unfinished !== null) seedPlan(sessionId, unfinished.plan);
    const seededPlan = [...currentPlan(sessionId)];
    if (unfinishedRead.state === "damaged") {
      server?.thinking(sessionId, {
        text: `The record of unfinished work in this folder could not be read: ${unfinishedRead.reason}. It was not used and will not be overwritten; /forget deletes it.`,
        sessionId,
        internal: true,
      });
    }
    // Said where the person can see it, not only logged: a damaged memory is
    // a turn that starts without what earlier turns learnt (bite 25).
    if (memory.state === "damaged") {
      server?.thinking(sessionId, { text: damagedFindingsSentence(memory.reason), sessionId, internal: true });
    }
    logger.info(
      {
        sessionId,
        projectId,
        files: repoMap.fileCount,
        listed: repoMap.listed,
        source: repoMap.source,
        turns: history.length,
        instructionFiles: instructions.files.map((f) => f.name),
        findings: memory.findings.length,
        skills: skillIndex.entries,
        memoryState: memory.state,
        unfinished: unfinishedRead.state,
      },
      "[local-agent] turn starting",
    );

    const result = await getDispatcher().dispatch({
      agentType: "local_agent",
      usageCategory: "build",
      provider: localProvider(config.LLM_PROVIDER_MODE),
      task: {
        description: localTaskDescription({
          history,
          repoMap: repoMap.text,
          prompt,
          instructions: instructions.text,
          findings: findingsBlock(memory.findings),
          unfinished: unfinished !== null ? unfinishedBlock(unfinished) : "",
          skills: skillIndex.text,
          scratch: stateDirs.scratch(dir),
          machine: (() => {
            const shell = localShell();
            return machineLine(process.platform, shell.ok ? shell.label : "bash");
          })(),
        }),
        outputFormat: "markdown",
      },
      sessionId,
      userId,
      projectId,
      // load_skill finds the repository's own .agents/skills and .claude/skills here.
      projectSkillDir: dir,
      enableTools: true,
      agenticBuild: true,
      maxRounds: localMaxRounds(),
      // There is no preview in the user's folder (M1): the page gate starts
      // "unavailable", decided here from the surface, never by the model.
      noPreview: true,
      userPrompt: prompt,
      ...(mcpServers.length > 0 ? { mcpServers } : {}),
      costGuard: { cumulativeUsd: 0, maxUsd: MAX_TURN_COST_USD },
      finishObjection: async (attempt) => {
        const m = await measure();
        return m === null ? null : checksNudge(m.results, attempt);
      },
    });

    // The record's own measurement, after the model's last word. Free when the
    // files are as the in-loop run left them; re-run when the model wrote after.
    const checked = await measure().catch((err: unknown) => {
      logger.warn({ sessionId, projectId, err }, "[local-agent] the project's checks could not run");
      return null;
    });

    // Keep what the model wrote down, for the next turn (M6). A failure to
    // save is reported and never fails the turn: the work is on disk either way.
    if (result.notes.length > 0) {
      const saved = await saveFindings(dir, sessionId, result.notes).catch(
        (err: unknown): SaveFindingsResult => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }),
      );
      if (!saved.ok) {
        logger.warn({ sessionId, projectId, reason: saved.reason }, "[local-agent] findings were not saved");
        server?.thinking(sessionId, {
          text: `This turn's ${result.notes.length} finding(s) were not saved for later turns: ${saved.reason}`,
          sessionId,
          internal: true,
        });
      } else {
        server?.thinking(sessionId, {
          text: `Kept ${saved.saved} finding(s) for later turns${saved.evicted > 0 ? ` (the oldest ${saved.evicted} made room)` : ""}.`,
          sessionId,
          internal: true,
        });
      }
    }

    const changedByTools = [...new Set([...Object.keys(result.generatedFiles), ...result.deletedFiles])];
    const byCommandsOnly = changedByCommands.filter((p) => !changedByTools.includes(p));
    // Both count as a change: the turn is a success only if it was measured.
    const changed = [...changedByTools, ...byCommandsOnly];
    const answered = (result.finalContent || result.content || "").trim();
    const cutShort = result.budgetExhausted || result.turnsExhausted;
    const summary = answered || emptyAnswerText(result);

    outcome = {
      rounds: result.rounds,
      turnsExhausted: result.turnsExhausted,
      budgetExhausted: result.budgetExhausted,
      filesWritten: changed.length,
      toolCalls: countToolCalls(result.toolCalls),
      // Nothing here ran a gate. The page has no preview to look at; types
      // and tests are whatever the model ran through `shell`, which is its
      // own account, not a measurement this record can stand behind.
      checkPage: "unavailable",
      // Types and tests are the project's OWN checks when this turn changed a
      // file and the project declares them (M4); "never" otherwise. What the
      // model ran through `shell` is still its own account and is not read.
      ...(checked !== null
        ? {
            ...gateFieldsFrom(checked.results),
            projectChecks: checked.results.map((r) => ({
              kind: r.kind,
              command: r.command,
              verdict: r.verdict,
              exitCode: r.exitCode,
              ms: r.ms,
            })),
            ...(checked.plan.noneReason !== null ? { projectChecksNone: checked.plan.noneReason } : {}),
          }
        : { checkTypes: "never" as const, checkTests: "never" as const }),
      costUsd: result.costUsd,
      durationMs: Date.now() - startedMs,
    };

    // Work this turn leaves open is kept for the next (unfinished-work.ts).
    // A failure to save is said and never fails the turn.
    let leftOpen: UnfinishedDecision = { action: "keep" };
    if (unfinishedRead.state !== "damaged") {
      leftOpen = decideUnfinished(
        {
          turnId: sessionId,
          prompt,
          budgetExhausted: result.budgetExhausted,
          turnsExhausted: result.turnsExhausted,
          plan: currentPlan(sessionId),
          seededPlan,
          changed,
        },
        unfinished,
      );
      await applyUnfinished(dir, leftOpen).catch((err: unknown) => {
        logger.warn({ sessionId, projectId, err }, "[local-agent] unfinished work was not saved");
        server?.thinking(sessionId, {
          text: `What this turn left unfinished was not saved for the next turn: ${err instanceof Error ? err.message : String(err)}`,
          sessionId,
          internal: true,
        });
        leftOpen = { action: "keep" };
      });
    }

    const verdict = checked === null ? null : checksVerdict(checked.results);
    const status = localTurnStatus({
      answered: answered !== "",
      changed: changed.length,
      cutShort,
      checks: verdict,
      failedActions: failedActions(result.toolOutcomes),
    });
    await buildStore().finishBuild(projectId, sessionId, {
      status,
      phase: 1,
      outputDir: dir,
      // No credits on this surface (localStoreLimitations). The real spend is
      // recorded rather than a billed figure, so the number means something.
      creditsUsed: 0,
      usageUsd: result.costUsd,
      buildOutcome: outcome,
    });

    const recorded = await endWorkspaceTurn(projectId);
    const undoable = recorded !== null && (recorded.files.length > 0 || recorded.commands.length > 0);
    // A server the agent left running is something the person can open, and
    // something still using a port and memory: either way they are told.
    const { runningProcessesSentence } = await import("../agents/tools/processes.js");
    const stillRunning = await runningProcessesSentence(projectId);

    server?.buildComplete(sessionId, {
      sessionId,
      // Never the files' contents: they are on disk, and this event is
      // recorded. The paths are enough to say what changed.
      files: {},
      backendFiles: {},
      backendFileCount: 0,
      previewUrl: null,
      totalFiles: changed.length,
      kind: "turn",
      summary,
      ...(changed.length > 0 || undoable || stillRunning !== "" || leftOpen.action === "save"
        ? {
            hint: (
              (changedByTools.length > 0
                ? `Changed: ${changedByTools.slice(0, 12).join(", ")}${changedByTools.length > 12 ? `, …and ${changedByTools.length - 12} more` : ""}. `
                : "") +
              (byCommandsOnly.length > 0
                ? `Changed by commands, which undo cannot reverse: ${byCommandsOnly.slice(0, 12).join(", ")}${byCommandsOnly.length > 12 ? `, …and ${byCommandsOnly.length - 12} more` : ""}. `
                : "") +
              (changed.length > 0 ? `${verificationLine(verdict)} ` : "") +
              (stillRunning !== "" ? `${stillRunning} ` : "") +
              (leftOpen.action === "save"
                ? `${resumeHint(leftOpen.work, { rounds: localMaxRounds(), costUsd: MAX_TURN_COST_USD })} `
                : "") +
              (undoable ? UNDO_HINT : "")
            ).trim(),
          }
        : {}),
    });
    logger.info(
      { sessionId, projectId, status, changed: changed.length, rounds: result.rounds, costUsd: result.costUsd },
      "[local-agent] turn finished",
    );
  } catch (err) {
    if (cancelledSessions.has(sessionId)) {
      cancelledSessions.delete(sessionId);
      return;
    }
    const reason = err instanceof Error ? err.message : String(err);
    logger.error({ sessionId, projectId, err: reason }, "[local-agent] turn failed");
    // A turn that stopped partway may still have changed files, and that is
    // exactly when the person most needs to know they can be taken back.
    const recorded = await endWorkspaceTurn(projectId).catch(() => null);
    if (recorded !== null && recorded.files.length > 0) {
      server?.thinking(sessionId, {
        text: `This turn changed ${recorded.files.length} file(s) before it stopped. ${UNDO_HINT}`,
        sessionId,
      });
    }
    await buildStore()
      .failBuild(projectId, sessionId, {
        error: reason,
        // Only when there is one: an absence is not an empty outcome (bite 29).
        ...(outcome ? { buildOutcome: outcome } : {}),
      })
      .catch((storeErr: unknown) => logger.warn({ sessionId, storeErr }, "[local-agent] could not record the failure"));
    server?.buildFailed(sessionId, {
      sessionId,
      phase: "BUILD",
      reason,
      logs: "",
      timestamp: new Date().toISOString(),
    });
  } finally {
    // Idempotent: closes the record if neither path above did (a cancel).
    await endWorkspaceTurn(projectId).catch(() => null);
    forgetPlan(sessionId);
    runningSessions.delete(sessionId);
  }
}
