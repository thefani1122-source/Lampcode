# Lampcode

An agentic AI coding system that builds and runs full-stack web apps. It has two
surfaces and **one build loop** — the same `runFastBuild` serves both, so the
terminal is not a reimplementation of the product:

- **the browser** — a hosted workspace with a live preview, at `lampcode.dev`
- **the terminal** — the `lampcode` command, which builds in a directory on your
  own machine

This README documents the terminal surface. It is the one you install.

## Requirements

**Node ≥ 22.19.0.** This is a hard floor, not a recommendation. The E2B client
in the preview path declares it, and Node 20 is past end of life. Below 20.19.0
it cannot even start: that client is CommonJS and `require()`s an ESM-only
package, and `require()` of ESM was only unflagged in 20.19.0, so on 20.18.1 the
process exits before it can print anything useful. `lampcode doctor` checks it.

## Install

```bash
npm install -g lampcode
```

Then check the machine before you spend anything:

```bash
lampcode doctor
```

`doctor` reports your toolchain (node, npm, git, the project manifest), the
driver it would use, where records are kept, what configuration was resolved and
from where, and whether a model credential is present. It changes nothing and
creates nothing.

## Configuration

A build needs a model endpoint and a key. `lampcode` reads them from three
places, in this order:

1. the shell environment
2. `<project>/.env`
3. `~/.lampcode/config.json`

The first place a name appears wins; a name that is set but empty counts as not
set. Put values wherever suits you:

```jsonc
// ~/.lampcode/config.json
{
  "env": {
    "LLM_PROVIDER_MODE": "openai",
    "LLM_ENDPOINT_URL": "https://<resource>.openai.azure.com/openai",
    "LLM_API_KEY": "<your key>",
    "LLM_MODEL_NAME": "<your deployment name>"
  }
}
```

```bash
mkdir -p ~/.lampcode && touch ~/.lampcode/config.json && chmod 600 ~/.lampcode/config.json
```

`lampcode config` shows which names were resolved and which file each came from.
**It never prints a value**, and there is deliberately no `lampcode config set`
— a secret typed on a command line ends up in your shell history.

## Use

```bash
lampcode
```

Bare `lampcode` opens an interactive session: type a prompt, get a build, type
another. `/help`, `/config`, `/doctor`, `/where` and `/exit` are available
inside it. The session needs a terminal; piping into it is refused rather than
guessed at.

```bash
lampcode build "a task tracker with a Postgres-backed API"
```

One prompt, one build, then exit. Useful in a script.

An empty directory is a valid starting point — that is where a new app begins. A
directory that already holds a project is also valid; the build reads what is
there and edits it.

### Flags

| flag | meaning |
|---|---|
| `--dir <path>` | the project directory (default: the current one) |
| `--driver local\|e2b` | build on this machine, or in a remote sandbox |
| `--store <path>` | where build records are kept |
| `--yes` | do not ask for confirmation |
| `--color` / `--no-color` | force colour on or off |
| `--help`, `-h` / `--version`, `-v` | |

An unknown flag is refused by name. It is never ignored.

## What a build costs

**A prompt is a real build and spends real money** on whichever model you
configured. There is no free tier here and no local model path. The session says
so in its banner, every time.

## Ctrl-C

Pressing Ctrl-C during a build stops it and then **cleans up** — it records the
build as interrupted and stops the sandbox or the local dev servers. Each step
is bounded, and anything that could not be stopped is named along with what to
do by hand. Press Ctrl-C a second time to leave immediately; the same list is
printed, because a remote sandbox left running is still billing.

## Where your data lives with `--driver local`

Records are written to disk on this machine, as JSON, written atomically. That
means four things, stated rather than implied:

- records live on this machine only
- no credits are checked or deducted
- no history is shared across machines
- nothing serialises two builds in the same directory

`lampcode doctor` prints the same four sentences.

## Not yet

Named so you do not go looking:

- **There is no desktop app** — no installer, no window. "Runs on your desktop"
  means "runs in a terminal on your desktop".
- The `--driver e2b` path needs E2B credentials and a built template.
- This package is not published to npm yet.

## License

ISC
