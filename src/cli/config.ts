/**
 * WHERE THE CLI'S CONFIGURATION COMES FROM.
 *
 * Until this module existed the terminal surface read `process.env` and
 * nothing else, which meant every single run needed three variables exported
 * into the shell by hand. `npm run dev` never had that problem because it runs
 * `tsx --env-file=.env`; the built CLI has no such wrapper, so a person who had
 * a working `.env` sitting in the project directory was still told the model
 * was not configured. That is the gap this closes.
 *
 * THREE SOURCES, IN THIS ORDER, AND THE ORDER IS THE WHOLE DESIGN:
 *
 *   1. the real environment      — what the shell exported for THIS command
 *   2. `<project>/.env`          — this project, on this machine
 *   3. `~/.lampcode/config.json` — this user, every project
 *
 * The shell wins because it is the most immediate statement of intent: someone
 * typing `LLM_MODEL_NAME=gpt-6-luna lampcode build …` is overriding on purpose
 * and a file must not quietly win that argument. The project file beats the
 * user file for the same reason one directory down.
 *
 * NOTHING IS EVER OVERWRITTEN. A value already in `process.env` is left exactly
 * as it is, byte for byte. Only an ABSENT name is filled in — and absent means
 * empty or whitespace too, which is the rule the rest of this codebase already
 * runs on (bite #30: `definedEnv` drops empty values before validation, so an
 * empty variable is treated as unset everywhere else and must be here too).
 *
 * WHAT IT DELIBERATELY DOES NOT DO:
 *
 *   - **No interpolation.** `$HOME` and `${OTHER}` stay literal. A value that
 *     silently expands is a credential that silently becomes something else.
 *   - **No inline comment stripping.** Everything after the first `=` is the
 *     value, trimmed. The alternative truncates a secret containing `#` into a
 *     credential that is present and does not authenticate — which is bite #36's
 *     `anonKey: ""` in another costume, and far worse than an unread comment.
 *   - **No writing.** There is no `config set`, because a secret passed on a
 *     command line lands in the shell history of the machine it was typed on.
 *     `describeConfig` tells the person where to put the file instead.
 *
 * A LINE IT CANNOT PARSE IS REPORTED, NOT DROPPED. An unreadable or malformed
 * file is reported as damaged rather than treated as absent, for the reason
 * `LocalStoreCorruptError` exists: those two states have opposite remedies and
 * a reader that cannot tell them apart sends the person looking in the wrong
 * place (bite #25).
 *
 * PURE CORE. `resolveConfig` takes the file CONTENTS as arguments and touches
 * no disk, so every branch is reachable in a test without a fixture tree or a
 * mutated process environment.
 */

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where a resolved value came from. */
export type ConfigSource = "environment" | "project-env" | "user-config";

export interface ConfigProblem {
  /** The file the problem is in. */
  readonly path: string;
  /** What is wrong, in a sentence a person can act on. */
  readonly detail: string;
}

export interface ConfigFileState {
  readonly path: string;
  readonly source: Exclude<ConfigSource, "environment">;
  /** `read` — parsed. `absent` — not there, which is fine. `damaged` — there and unusable. */
  readonly state: "read" | "absent" | "damaged";
  /** How many names it contributed. Zero on anything but `read`. */
  readonly provided: number;
}

export interface ResolvedConfig {
  /** Name → value, for names that were absent from the environment. */
  readonly apply: ReadonlyMap<string, string>;
  /** Name → where the value in force came from, including ones already set. */
  readonly sources: ReadonlyMap<string, ConfigSource>;
  /** Every file looked at and what became of it. */
  readonly files: readonly ConfigFileState[];
  /** Malformed lines, unreadable files, wrong types. Never silently dropped. */
  readonly problems: readonly ConfigProblem[];
}

/** A name that may appear in a config file. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Empty and whitespace count as absent, as they do everywhere else (bite #30). */
function present(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}

/**
 * Parses one `.env` file's text.
 *
 * Returns the pairs it understood AND the lines it did not, because a parser
 * that returns only what worked makes a typo'd line indistinguishable from a
 * line that was never written.
 */
export function parseEnvFile(text: string): {
  readonly values: ReadonlyMap<string, string>;
  readonly badLines: readonly { readonly line: number; readonly detail: string }[];
} {
  const values = new Map<string, string>();
  const badLines: { line: number; detail: string }[] = [];

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    // `export KEY=value` is what a shell-sourced file looks like and is common
    // enough in a hand-written .env that refusing it would be pedantry.
    const body = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;

    const eq = body.indexOf("=");
    if (eq <= 0) {
      badLines.push({
        line: i + 1,
        detail: `"${body.slice(0, 40)}" has no NAME=value in it, so nothing was taken from this line.`,
      });
      continue;
    }

    const name = body.slice(0, eq).trim();
    if (!NAME.test(name)) {
      badLines.push({
        line: i + 1,
        detail: `"${name.slice(0, 40)}" is not a usable variable name, so this line was not used.`,
      });
      continue;
    }

    // Everything after the first `=`. No comment stripping, no interpolation —
    // see this file's header for why both would be worse than the alternative.
    let value = body.slice(eq + 1).trim();
    const quoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")));
    if (quoted) value = value.slice(1, -1);

    values.set(name, value);
  }

  return { values, badLines };
}

/**
 * Reads a user config file's JSON into name/value pairs.
 *
 * The shape is `{ "env": { "NAME": "value" } }`. A non-string value is refused
 * with the key named rather than coerced: `{"LLM_TOKENS_PER_MINUTE": 250000}`
 * coerced to `"250000"` would work, and `{"WAITLIST_MODE": false}` coerced to
 * `"false"` would too, but `{"X": null}` becoming `"null"` is a value nobody
 * wrote, and guessing which of those the author meant is not this layer's job.
 */
export function parseUserConfig(text: string): {
  readonly values: ReadonlyMap<string, string>;
  readonly badKeys: readonly string[];
  /** Set when the file is not usable at all. */
  readonly fatal?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      values: new Map(),
      badKeys: [],
      fatal: `it is not valid JSON (${err instanceof Error ? err.message : String(err)}). It has been left alone — nothing was read from it and nothing was written to it.`,
    };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      values: new Map(),
      badKeys: [],
      fatal: `the top level is not a JSON object. The shape is { "env": { "LLM_API_KEY": "…" } }.`,
    };
  }
  const env = (parsed as { env?: unknown }).env;
  if (env === undefined) {
    return { values: new Map(), badKeys: [], fatal: `it has no "env" key, so it sets nothing.` };
  }
  if (env === null || typeof env !== "object" || Array.isArray(env)) {
    return { values: new Map(), badKeys: [], fatal: `its "env" is not a JSON object.` };
  }

  const values = new Map<string, string>();
  const badKeys: string[] = [];
  for (const [name, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value !== "string" || !NAME.test(name)) {
      badKeys.push(name);
      continue;
    }
    values.set(name, value);
  }
  return { values, badKeys };
}

export interface ResolveInput {
  readonly env: Record<string, string | undefined>;
  readonly projectEnvPath: string;
  /** `null` when the file is not there; a string is its contents. */
  readonly projectEnvText: string | null;
  readonly userConfigPath: string;
  readonly userConfigText: string | null;
  /** Read errors other than "not there", which are damage, not absence. */
  readonly readErrors?: readonly ConfigProblem[];
}

/** Decides what the environment should become. Touches no disk. */
export function resolveConfig(input: ResolveInput): ResolvedConfig {
  const apply = new Map<string, string>();
  const sources = new Map<string, ConfigSource>();
  const files: ConfigFileState[] = [];
  const problems: ConfigProblem[] = [...(input.readErrors ?? [])];

  // Anything the shell actually exported is already in force and is never
  // touched again. Recorded first so the lower sources can see it is taken.
  for (const [name, value] of Object.entries(input.env)) {
    if (present(value)) sources.set(name, "environment");
  }

  const consider = (
    text: string | null,
    path: string,
    source: Exclude<ConfigSource, "environment">,
    parse: (t: string) => { values: ReadonlyMap<string, string>; problems: ConfigProblem[]; fatal?: string },
  ): void => {
    if (text === null) {
      files.push({ path, source, state: "absent", provided: 0 });
      return;
    }
    const { values, problems: own, fatal } = parse(text);
    problems.push(...own);
    if (fatal !== undefined) {
      problems.push({ path, detail: fatal });
      files.push({ path, source, state: "damaged", provided: 0 });
      return;
    }
    let provided = 0;
    for (const [name, value] of values) {
      // Already decided by the shell or by a higher-precedence file.
      if (sources.has(name)) continue;
      // An empty value in a file is absent too, and must not shadow the next
      // source down: `LLM_API_KEY=` in a project .env would otherwise hide a
      // working key in the user config.
      if (!present(value)) continue;
      apply.set(name, value);
      sources.set(name, source);
      provided += 1;
    }
    files.push({ path, source, state: "read", provided });
  };

  consider(input.projectEnvText, input.projectEnvPath, "project-env", (t) => {
    const { values, badLines } = parseEnvFile(t);
    return {
      values,
      problems: badLines.map((b) => ({
        path: `${input.projectEnvPath}:${b.line}`,
        detail: b.detail,
      })),
    };
  });

  consider(input.userConfigText, input.userConfigPath, "user-config", (t) => {
    const { values, badKeys, fatal } = parseUserConfig(t);
    return {
      values,
      problems: badKeys.map((k) => ({
        path: input.userConfigPath,
        detail: `"${k}" was skipped: a config value must be a JSON string, and a name must look like a variable.`,
      })),
      ...(fatal === undefined ? {} : { fatal }),
    };
  });

  return { apply, sources, files, problems };
}

/** Where the per-user config lives. Exported so the CLI can name it. */
export function userConfigPath(home: string = homedir()): string {
  return join(home, ".lampcode", "config.json");
}

async function readOrNull(
  path: string,
  problems: ConfigProblem[],
): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    // EACCES, EISDIR, anything else: present and unusable. Reported, because
    // "I could not read your config" and "you have no config" are different
    // problems with different fixes.
    problems.push({
      path,
      detail: `could not be read (${code ?? "unknown error"}). It exists, so this is not the same as having no config — nothing from it has been used.`,
    });
    return null;
  }
}

/**
 * Warns when a file holding secrets is readable by anyone but its owner.
 *
 * Not enforced — refusing to start because of a permission bit would be a
 * worse trade than a build that runs with a warning — but said out loud,
 * because the person who created the file by hand is the only one who can fix
 * it and will otherwise never hear about it.
 */
export async function looseFilePermissions(path: string): Promise<string | null> {
  try {
    const s = await stat(path);
    // Windows does not model these bits meaningfully; checking there produces a
    // warning nobody can act on.
    if (process.platform === "win32") return null;
    const mode = s.mode & 0o077;
    if (mode === 0) return null;
    return `${path} is readable by other accounts on this machine (mode ${(s.mode & 0o777).toString(8)}). It holds credentials. Run: chmod 600 ${path}`;
  } catch {
    return null;
  }
}

export interface LoadedConfig extends ResolvedConfig {
  /** Permission warnings, if any. */
  readonly warnings: readonly string[];
}

/**
 * Reads the files, works out the environment, and APPLIES it to `process.env`.
 *
 * Applying here rather than returning a merged object is deliberate: every
 * consumer downstream — `buildPreflight`, `src/server/config.ts`, the gateway —
 * reads `process.env`, and threading an override object through all of them
 * would be a second way to configure the product that only the CLI used.
 */
export async function loadCliConfig(opts: {
  readonly projectDir: string;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<LoadedConfig> {
  const env = opts.env ?? process.env;
  const projectEnvPath = join(opts.projectDir, ".env");
  const configPath = userConfigPath(opts.home);

  const readErrors: ConfigProblem[] = [];
  const [projectEnvText, userConfigText] = await Promise.all([
    readOrNull(projectEnvPath, readErrors),
    readOrNull(configPath, readErrors),
  ]);

  const resolved = resolveConfig({
    env,
    projectEnvPath,
    projectEnvText,
    userConfigPath: configPath,
    userConfigText,
    readErrors,
  });

  for (const [name, value] of resolved.apply) env[name] = value;

  const warnings: string[] = [];
  for (const path of [projectEnvPath, configPath]) {
    const warning = await looseFilePermissions(path);
    if (warning !== null) warnings.push(warning);
  }

  return { ...resolved, warnings };
}

/**
 * What to show for `lampcode config`.
 *
 * **Names and sources only — never a value.** The whole point of the command is
 * to answer "is my key being picked up, and from where", and printing the key
 * to answer that would put a live credential into a terminal scrollback, a
 * screenshot and any CI log the command ever runs in.
 */
export function describeConfig(
  loaded: ResolvedConfig & { readonly warnings?: readonly string[] },
  interesting: readonly string[],
): string[] {
  const lines: string[] = [];

  for (const file of loaded.files) {
    const where = file.source === "project-env" ? "project .env" : "user config";
    if (file.state === "absent") lines.push(`  · ${where}: none at ${file.path}`);
    else if (file.state === "damaged") lines.push(`  ✗ ${where}: ${file.path} is damaged — see below`);
    else lines.push(`  · ${where}: ${file.path} — ${file.provided} value(s) used`);
  }

  lines.push("");
  lines.push("Values in force (names and sources only — values are never printed):");
  for (const name of interesting) {
    const source = loaded.sources.get(name);
    lines.push(source === undefined ? `  ✗ ${name} — not set anywhere` : `  ✓ ${name} — from ${source}`);
  }

  if (loaded.problems.length > 0) {
    lines.push("");
    lines.push("Problems found in those files:");
    for (const p of loaded.problems) lines.push(`  ✗ ${p.path}: ${p.detail}`);
  }

  for (const w of loaded.warnings ?? []) {
    lines.push("");
    lines.push(`  ! ${w}`);
  }

  if (!loaded.sources.has("LLM_API_KEY") && !loaded.sources.has("ANTHROPIC_API_KEY")) {
    lines.push("");
    lines.push(`No model credential is set. Put one in ${userConfigPath()} so it applies to every`);
    lines.push(`project, or in a .env beside the project. The shape of the user config is:`);
    lines.push(`  { "env": { "LLM_PROVIDER_MODE": "openai", "LLM_ENDPOINT_URL": "…", "LLM_API_KEY": "…", "LLM_MODEL_NAME": "…" } }`);
    lines.push(`Create it with: mkdir -p ~/.lampcode && touch ${userConfigPath()} && chmod 600 ${userConfigPath()}`);
  }

  return lines;
}
