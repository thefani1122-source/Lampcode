/**
 * One literal argument for a bash line.
 *
 * WHY THIS EXISTS. `runShellCommand` prefixed every command with
 * `cd ${projectDir} && …`, unquoted. In E2B that path is fixed and plain, so
 * it never mattered; on the user's own machine it is whatever their folder is
 * called. Found 2026-12-22 by a real Windows runner: `C:\Users\…\project`
 * lost its backslashes to bash, `cd` failed, and every command the agent or a
 * project check ran there exited 1 with nothing to read — and a folder with a
 * space in its name (`/Users/Ali Khan/my app`) breaks the same way on macOS
 * and Linux.
 *
 * Single quotes, with a quote inside written as `'\''`: bash expands nothing
 * between single quotes, so this is the one form with no escaping rules to get
 * wrong. Git Bash reads a quoted `C:\…` path as the Windows path it is.
 *
 * Import-safe (no imports at all), so the suites can drive it with a real bash.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
