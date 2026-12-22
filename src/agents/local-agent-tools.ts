/**
 * The tools the terminal's local agent is offered — phase 2, M2 (2026-12-21).
 *
 * An ALLOW-LIST, for bite 34's reason: with a deny-list, the next tool added to
 * `AGENTIC_BUILD_TOOLS` is offered on the user's own machine until somebody
 * notices it does not work there. Most of the harness's tools assume the web
 * product's sandbox — a preview to drive (`look_at_page`, `browser_interact`,
 * `check_*`), Lampcode's own Vercel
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
  // Public documentation. web_fetch reads over HTTPS from this machine since
  // 2026-12-22 (it needed the sandbox's browser before, and the shell policy's
  // refusal of `curl https://…` told the model to use it).
  "web_search",
  "web_fetch",
  // Long-running commands and a checklist — LOCAL_ONLY_TOOLS, 2026-12-22.
  "start_process",
  "process_output",
  "stop_process",
  "update_plan",
]);

/**
 * Descriptions that replace the web sandbox's wording for a tool that exists
 * in both places. `shell`'s own description is written for the E2B preview —
 * "the same machine the preview is served from", ports 3000/5173/3001,
 * `read_logs` — and every one of those is false in the user's folder.
 */
export const LOCAL_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  shell:
    "Run a command in the user's own project folder, on their machine, and get its own unsummarised output and exit code. " +
    "This is how you find out what is true: run the project's tests, type check, linter and build (read package.json scripts, pyproject.toml, Makefile, Cargo.toml or go.mod first), run a script, inspect the toolchain (`node -v`, `python3 --version`). " +
    "It waits for the command to END, up to timeout_seconds (default 120, at most 600), and stops it there — so a dev server, watcher or game loop goes in start_process instead. " +
    "To check a server started that way: `curl -s -o /dev/null -w '%{http_code}' http://localhost:<port>/`. Reaching localhost is allowed; sending data anywhere else is refused (use web_fetch or web_search). " +
    "Also refused: reading the environment or .env, anything outside the project folder, sudo, and acting as the user elsewhere (git push, npm publish). " +
    "Installs and project generators (`npm install`, `npm create vite@latest`, `pip install`) and deletions ask the user first; a declined command is an answer, not an error to work around. Write files with write_files and edit_file rather than shell redirects.",
};

/** The refusal for a tool the local agent was not offered. */
export function notOfferedLocally(name: string): string {
  return (
    `"${name}" is not available when working in the user's own folder. ` +
    `Use only the tools offered: ${[...LOCAL_AGENT_TOOLS].join(", ")}.`
  );
}
