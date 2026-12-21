/**
 * The tools the terminal's local agent is offered — phase 2, M2 (2026-12-21).
 *
 * An ALLOW-LIST, for bite 34's reason: with a deny-list, the next tool added to
 * `AGENTIC_BUILD_TOOLS` is offered on the user's own machine until somebody
 * notices it does not work there. Most of the harness's tools assume the web
 * product's sandbox — a preview to drive (`look_at_page`, `browser_interact`,
 * `check_*`), a Chromium inside the VM (`web_fetch`), Lampcode's own Vercel
 * deploy (`deploy_app`), in-memory checkpoints that M3 replaces with git
 * (`checkpoint`, `revert`, `diff_since`). Offered here, each one would answer
 * "no live sandbox" and cost a round to learn it.
 *
 * Every tool below reaches the project through the service functions that
 * resolve to the user's folder on this driver (`runShellCommand`,
 * `readProjectFile`, `writeFilesToSandbox`, `deleteProjectFileFromSandbox`),
 * or touches no project at all. `ask_user` is deliberately absent until the
 * terminal can answer it (M3) — offered now, every question would wait out its
 * timeout and read as the user declining.
 *
 * Imports nothing, so the prompt test and the dispatcher read the same list.
 */
export const LOCAL_AGENT_TOOLS: ReadonlySet<string> = new Set([
  // Find and read.
  "glob",
  "grep",
  "read_file",
  // Change.
  "write_files",
  "edit_file",
  "delete_file",
  // Run the project's own commands — its tests, type check, build, linter.
  "shell",
  // Keep a conclusion that compaction would otherwise erase.
  "note_finding",
  // Free deterministic analysis over the project on disk.
  "find_dead_code",
  "find_wiring_gaps",
  "review_code",
  // Public documentation.
  "web_search",
]);

/** The refusal for a tool the local agent was not offered. */
export function notOfferedLocally(name: string): string {
  return (
    `"${name}" is not available when working in the user's own folder. ` +
    `Use only the tools offered: ${[...LOCAL_AGENT_TOOLS].join(", ")}.`
  );
}
