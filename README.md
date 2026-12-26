# Lampcode

An agentic coding system. You describe what you want; it writes the code, runs
it, checks it, and tells you plainly what it could and could not confirm.

It runs in three places, on one engine — the same tool loop, tools, checks and
model gateway:

- **the browser** — a hosted workspace that builds a full-stack web app from a
  prompt, in a sandbox, with a live preview
- **the terminal** — the `lampcode` command, which works in a folder on your
  own machine: an existing repository or an empty directory, any toolchain the
  machine has
- **a desktop window** — an Electron app that runs the same engine as the
  terminal and shows the same lines

This README covers the terminal and the window. The backend server is the same
repository (`npm run dev`, `npm start`); its configuration is in
`.env.example`, and how it is hosted is in `deploy/`.

## What is different about it

Most coding agents stop when the model says it is done. Lampcode treats that as
a claim to check:

- **The project's own checks run when the model says it has finished** — its
  tests, type check and lint as the project declares them (`npm test`, pytest,
  `cargo test`, `go test`, `make test`). A turn is reported as verified only when
  they ran and passed; when nothing could be checked it says so, with the reason.
- **Every change is undoable.** Each file the agent writes, edits or deletes is
  recorded before it changes. `lampcode undo` puts the last turn back, refuses if
  you edited one of those files since, and names any command whose effects it
  cannot reverse.
- **Commands are classified before they run.** Reading and testing run; installs,
  deletes and generators ask you first; pushing, `sudo` and the like are refused.
- **In the browser**, a build is audited against your own words: each thing you
  asked for is marked confirmed, needs work, or not confirmed — and a deploy goes
  to your own Vercel and is checked to actually answer before it is called done.

## Requirements

**Node ≥ 22.19.0.** A hard floor: the E2B client declares it, and below 20.19.0
the process cannot even start (an ESM/CommonJS mismatch). `lampcode doctor`
checks it.

On Windows the terminal needs **Git for Windows** (Git Bash). WSL's `bash.exe`
is not used, and there is deliberately no `cmd.exe` fallback: the tools are
written for bash, and in the wrong shell they would return nothing instead of
failing.

## Install

**The terminal app** — it brings its own Node, so nothing needs installing first:

```bash
curl -fsSL https://github.com/thefani1122-source/Lampcode/releases/latest/download/install.sh | sh
```

```powershell
irm https://github.com/thefani1122-source/Lampcode/releases/latest/download/install.ps1 | iex
```

The first is for macOS and Linux: it puts the program in `~/.lampcode/cli` and
the `lampcode` command in `~/.local/bin`. The second is Windows PowerShell: it
uses `%LOCALAPPDATA%\Lampcode\cli` and adds that folder's `bin` to your user
PATH. Both check the download against its published SHA-256 and install
nothing if it does not match. (`install/install.sh` and `install/install.ps1`
in this repository are those two scripts.)

**Do not run `npm install -g lampcode`.** That name on npm belongs to an
unrelated package, so it installs **someone else's CLI**. The installers above
do not use npm at all, and say so if another `lampcode` comes first on your
PATH.

**The desktop app** — `.exe` (Windows), `.dmg` (macOS, Apple silicon and
Intel), `.AppImage`/`.deb` (Linux) — is on the same release page. Both are built
and tested on each operating system by `.github/workflows/desktop-release.yml`.
Neither is code-signed yet, so macOS asks you to choose Open Anyway and Windows
shows a SmartScreen warning. See `desktop/README.md`.

**From a checkout**, for working on Lampcode itself:

```bash
git clone https://github.com/thefani1122-source/Lampcode.git
cd Lampcode
npm ci
npm run build
npm link        # puts `lampcode` on your PATH from this checkout
```

Then check the machine before you spend anything:

```bash
lampcode doctor
```

## Configuration

A turn needs a model. Settings are read from the shell environment, then
`<project>/.env`, then `~/.lampcode/config.json`; the first place a name appears
wins, and a name that is set but empty counts as not set.

```jsonc
// ~/.lampcode/config.json   (chmod 600 it)
{
  "env": {
    "LLM_PROVIDER_MODE": "openai",
    "LLM_ENDPOINT_URL": "https://<resource>.openai.azure.com/openai",
    "LLM_API_KEY": "<your key>",
    "LLM_MODEL_NAME": "<your deployment name>"
  }
}
```

Any OpenAI-compatible endpoint works: `LLM_ENDPOINT_URL` stops one level short
of `/v1/...`. For Anthropic set `LLM_PROVIDER_MODE=anthropic` and
`ANTHROPIC_API_KEY`.

**Spending.** A turn stops at `MAX_BUILD_COST_USD` (default 1.0). That limit is
only as good as the price it is computed with: Lampcode knows the prices of the
models in its own list, and for any other model it uses a guess and says so.
Declare your model's real price and the limit means what it says:

```bash
LLM_PRICE_INPUT_PER_M=3 LLM_PRICE_OUTPUT_PER_M=15   # dollars per million tokens
```

`lampcode doctor` says whether the price in use is listed, declared or guessed.
`lampcode config` shows which settings were found and where. **Neither ever
prints a value**, and there is no `config set`: a secret typed on a command line
ends up in your shell history.

## Use

```bash
lampcode                                   # an interactive session in this folder
lampcode build "add a dark mode toggle"    # one turn, then exit
```

**Every prompt is a real model call and spends real money.** The session says so
in its banner.

In a session: `/undo`, `/memory`, `/forget`, `/skills`, `/mcp`, `/config`,
`/doctor`, `/where`, `/help`, `/exit`. An unknown `/command` is refused — it is
never sent to the model as a prompt.

| command | what it does |
|---|---|
| `lampcode doctor` | toolchain, shell, driver, records, settings and pricing; changes nothing |
| `lampcode undo [force]` | reverse the last turn's file changes |
| `lampcode memory` | what every turn here is told about this folder |
| `lampcode skills` | the skills a turn can load |
| `lampcode mcp` / `lampcode mcp approve <name\|all>` | your MCP servers, and allowing a project's |
| `lampcode config` | which settings are in force, and from where |

| flag | meaning |
|---|---|
| `--dir <path>` | the project folder (default: the current one) |
| `--driver local\|e2b` | work in this folder (default), or build a new app in a remote sandbox |
| `--store <path>` | where records are kept (default: `<dir>/.lampcode`) |
| `--yes` | allow commands that would ask first; still prints each one, and never approves an action marked irreversible |
| `--color` / `--no-color` | colour on or off |

An unknown flag is refused by name, never ignored.

## What it knows between turns

- **Your instructions:** `LAMPCODE.md` works like Claude Code's `CLAUDE.md` —
  your own `~/.lampcode/LAMPCODE.md` for every folder, the repository's (and
  each parent folder's inside the same repository), `.lampcode/LAMPCODE.md`,
  and `AGENTS.md`, with `@path/to/file.md` imports. Every turn is handed them.
  `CLAUDE.md` is not read: it is another tool's file.
- **Findings:** what earlier turns wrote down with `note_finding` (redacted,
  bounded, marked as possibly stale).
- **Unfinished work:** a turn cut short leaves its plan behind, so "continue"
  picks it up.
- **Skills:** names and one-line descriptions only, loaded in full when a task
  needs one — skills you install from GitHub (saved only after you approve),
  the repository's `.lampcode/skills` and `.agents/skills`, your own
  `~/.lampcode/skills` and `~/.agents/skills`, and a few Lampcode ships for this
  surface (checking your work, browser games, 3D scenes, LLM apps, CLI tools).
- **MCP servers:** from `.mcp.json` and `~/.lampcode/mcp.json`, in Claude Code's
  format. A project's server runs only after you approve that exact definition.

Lampcode writes nothing of its own into your folder. A folder's records — the
conversation, undo copies, findings, unfinished work — live in
`~/.lampcode/projects/<folder>-<id>/`, and the terminal and the desktop window
read the same ones. `.lampcode/` in your folder is only for what YOU put there
(skills, a `LAMPCODE.md`). An older Lampcode's `.lampcode/` records are moved
out the first time you run a command there.

## Ctrl-C

Stops the turn and cleans up: the turn is recorded as interrupted, and
background processes or a remote sandbox are stopped. Anything that could not be
stopped is named with what to do by hand. A second Ctrl-C leaves at once.

## Limits, stated

- Records live on this machine only; no credits are checked or deducted; history
  is not shared across machines; nothing stops two turns running in one folder
  at once.
- There is no browser look at a page on this machine; the agent can take a
  screenshot with a headless browser if one is installed, and says when it
  could not.
- Self-authored tools here run with only the keys they name, but **not** in a
  network or file sandbox, and the approval card says so.
- Remote MCP servers take a token in `headers`; there is no browser sign-in yet.

## License

ISC
