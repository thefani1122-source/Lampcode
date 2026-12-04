/**
 * The contract a self-authored tool is, as opposed to the script it contains.
 *
 * Nothing here runs anything, reaches a database or touches a sandbox. It is
 * the part that decides what a tool is ALLOWED to be, and it is deliberately
 * the first thing written: an agent that may write code before it has declared
 * what that code may touch is just arbitrary execution with extra steps.
 *
 * Three rules shaped every decision in this file.
 *
 * 1. A DESCRIPTION IS DATA, NOT TEXT. It goes into the system prompt — that is
 *    the whole point of a catalogue — so a crafted description is an injected
 *    instruction in every later build for the same user. It is therefore
 *    flattened to one line, stripped of the characters that let it pose as
 *    markup or a new prompt section, and capped. Sanitised rather than
 *    refused, because stripping is deterministic and refusing on "looks
 *    suspicious" would be a guess the model can walk around.
 *
 * 2. A SECRET'S NAME IS NOT ITS VALUE, and a manifest may only hold the name.
 *    The realistic failure is not an attack: it is a model helpfully pasting
 *    the token it was just given into `capabilities.secrets`. That would put a
 *    live credential into the model's context, the websocket, the chat and
 *    `build_messages` at once, and a manifest is stored, so it would stay
 *    there. So a value-shaped entry is REFUSED, not trimmed.
 *
 * 3. THE FILE SET IS CLOSED. Exactly a manifest, one entry point and one test,
 *    at fixed names. An author-chosen entry path is a traversal
 *    (`"entry": "../../app/src/main.tsx"`); an open file set is a place to put
 *    code that the approval card did not show anybody.
 */

import { createHash } from "node:crypto";

export const SELF_TOOL_SOURCE = "self-authored";

/** Where a materialised tool lives. Not the user's app, not the harness's own tooling. */
export const SELF_TOOL_ROOT = "/home/user/.lampcode-skills";

export type ToolRuntime = "node" | "python";

/** Fixed by the runtime, never by the author — see rule 3. */
export const ENTRY_FILE: Readonly<Record<ToolRuntime, string>> = {
  node: "run.ts",
  python: "run.py",
};
export const TEST_FILE: Readonly<Record<ToolRuntime, string>> = {
  node: "test.ts",
  python: "test.py",
};
export const MANIFEST_FILE = "manifest.json";

/** The only value types an input or output may declare, so a call is checkable. */
export const VALUE_TYPES = ["string", "number", "boolean", "path", "json"] as const;
export type ValueType = (typeof VALUE_TYPES)[number];

/** `scratch` is the tool's own directory plus a scratch dir. There is no "app". */
export const WRITE_SCOPES = ["none", "scratch"] as const;
export type WriteScope = (typeof WRITE_SCOPES)[number];

export interface ToolCapabilities {
  /** Exact hostnames. Empty means no outbound network at all, which is the default. */
  network: string[];
  /** Secret NAMES the runner will inject. Never values. Empty is the default. */
  secrets: string[];
  writes: WriteScope;
}

export interface ToolManifest {
  slug: string;
  name: string;
  /** One line, sanitised, capped. This is the catalogue entry. */
  description: string;
  runtime: ToolRuntime;
  inputs: Record<string, ValueType>;
  outputs: Record<string, ValueType>;
  capabilities: ToolCapabilities;
}

export const MAX_NAME_CHARS = 60;
export const MAX_DESCRIPTION_CHARS = 160;
export const MAX_HOSTS = 4;
export const MAX_SECRETS = 3;
export const MAX_FIELDS = 8;
/** Per file. A tool larger than this is a project, and a project belongs in the app. */
export const MAX_FILE_BYTES = 24 * 1024;

const SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const FIELD_RE = /^[a-z][a-zA-Z0-9_]{0,31}$/;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{2,47}$/;
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Slugs that would collide with something already meaningful, or with the
 * manifest's own vocabulary. `node_modules` is in here because the entry point
 * is resolved relative to the tool's directory (bite #7).
 */
const RESERVED_SLUGS = new Set([
  "app", "node-modules", "node_modules", "src", "dist", "test", "tests",
  "lampcode", "lampcode-tools", "lampcode-skills", "manifest", "run", "scratch",
]);

/**
 * Hosts that are never a third-party API, whatever a manifest says.
 *
 * The cloud metadata address is the one that matters: `169.254.169.254` hands
 * out instance credentials to anything that asks, and it is reachable from
 * inside a VM by design. The loopback and private ranges are here because
 * "allow this host" must not become a way to reach the sandbox's own services
 * — the backend on :3001 serves the generated app's API, not a tool's.
 */
const FORBIDDEN_HOST_SUBSTRINGS = [
  "localhost", "127.0.0.1", "0.0.0.0", "169.254.169.254",
  "metadata.google.internal", "::1", ".internal", ".local",
];

/**
 * Shapes that mean "this is a credential, not a credential's name".
 *
 * Narrower than `shell-policy.ts`'s `SECRET_SHAPES`, because that list runs
 * over free-form command output where a false positive costs a `[redacted]`.
 * Here a match REFUSES the manifest, so it only names things that cannot be a
 * name: the known key prefixes, a JWT, a PEM block, and a run of characters
 * that no human writes as an identifier.
 */
const VALUE_SHAPED = [
  /eyJ[A-Za-z0-9_-]{8,}\./,
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|shpat|shpca|xox[baprs])[-_][A-Za-z0-9_-]{12,}/i,
  /\bsb_(?:publishable|secret)_/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN /,
  /[A-Za-z0-9+/]{40,}={0,2}$/,
  /[a-z]/, // a name is upper-case by convention; a value usually is not
];

export type ManifestResult =
  | { ok: true; manifest: ToolManifest }
  | { ok: false; error: string };

function fail(error: string): ManifestResult {
  return { ok: false, error };
}

/**
 * The characters that let a one-line description stop looking like one.
 *
 * Zero-width and bidi marks are in here because they are invisible in the
 * approval card the user reads while still being present in the system prompt
 * the model reads — the two audiences would see different text, which is
 * exactly the shape of a catalogue injection. U+2028 and U+2029 are line
 * terminators to a JavaScript parser even though they render as nothing.
 */
const INVISIBLE_CODEPOINTS = new Set([
  0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x2060, 0xfeff,
]);

/** Markup characters a catalogue entry has no use for, and is safer without. */
const MARKUP_CHARS = new Set(["`", "<", ">"]);

/**
 * Flatten author-supplied text to something safe to interpolate into a prompt.
 *
 * Newlines go first and they are the real reason this exists: a description
 * carrying a blank line and a heading reads, in an assembled system prompt,
 * exactly like a new section. Control and invisible characters go for the same
 * reason one step down. Sanitised rather than refused, because stripping is
 * deterministic, while refusing on "looks suspicious" would be a guess the
 * model could walk around.
 */
function flattenAuthorText(raw: unknown, limit: number): string {
  if (typeof raw !== "string") return "";
  let out = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || INVISIBLE_CODEPOINTS.has(code)) {
      out += " ";
      continue;
    }
    if (MARKUP_CHARS.has(ch)) continue;
    out += ch;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, limit);
}

/** The catalogue entry. See `flattenAuthorText` for why it is flattened. */
export function sanitiseDescription(raw: unknown): string {
  return flattenAuthorText(raw, MAX_DESCRIPTION_CHARS);
}

/** Same treatment, shorter. What the user reads on the approval card. */
export function sanitiseName(raw: unknown): string {
  return flattenAuthorText(raw, MAX_NAME_CHARS);
}

/** True when this string is a credential rather than the name of one. */
export function looksLikeSecretValue(value: string): boolean {
  return VALUE_SHAPED.some((re) => re.test(value));
}

function parseFields(raw: unknown, which: string): { ok: true; fields: Record<string, ValueType> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, fields: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `\`${which}\` must be an object mapping a field name to one of: ${VALUE_TYPES.join(", ")}.` };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_FIELDS) {
    return { ok: false, error: `\`${which}\` declares ${entries.length} fields; at most ${MAX_FIELDS} are allowed. A tool that needs more than that is doing more than one job.` };
  }
  const fields: Record<string, ValueType> = {};
  for (const [key, value] of entries) {
    if (!FIELD_RE.test(key)) {
      return { ok: false, error: `\`${which}.${key}\` is not a usable field name. Use lowerCamelCase letters, digits and underscores, starting with a letter.` };
    }
    if (typeof value !== "string" || !(VALUE_TYPES as readonly string[]).includes(value)) {
      return { ok: false, error: `\`${which}.${key}\` has type ${JSON.stringify(value)}. It must be one of: ${VALUE_TYPES.join(", ")}.` };
    }
    fields[key] = value as ValueType;
  }
  return { ok: true, fields };
}

/**
 * Read a manifest the model wrote.
 *
 * Returns a SENTENCE on failure, not a code. The model is the caller and it has
 * to be able to fix the manifest from the message alone — a validation error
 * the model cannot act on costs a whole round.
 */
export function parseToolManifest(raw: string): ManifestResult {
  if (typeof raw !== "string" || raw.trim() === "") return fail("The manifest is empty. It must be a JSON object.");
  if (raw.length > MAX_FILE_BYTES) return fail("The manifest is too large to be a manifest.");

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail("The manifest is not valid JSON. Write it as a single JSON object with no comments and no trailing commas.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return fail("The manifest must be a JSON object.");
  }
  const m = parsed as Record<string, unknown>;

  const slug = typeof m["slug"] === "string" ? m["slug"].trim() : "";
  if (!SLUG_RE.test(slug) || slug.length > 40) {
    return fail("`slug` must be lowercase letters, digits and single hyphens, starting with a letter, at most 40 characters — it is used as a directory name, so nothing else is safe.");
  }
  if (RESERVED_SLUGS.has(slug)) {
    return fail(`\`slug\` "${slug}" is reserved. Choose a name that says what the tool does, such as "xlsx-to-json".`);
  }

  const name = sanitiseName(m["name"]);
  if (name.length < 3) return fail("`name` must be at least 3 characters of readable text. It is what the user sees on the approval card.");

  const description = sanitiseDescription(m["description"]);
  if (description.length < 10) {
    return fail("`description` must be at least 10 characters. It is the ONLY thing a later build sees before deciding whether to load this tool, so it has to say what the tool does on its own.");
  }

  const runtime = m["runtime"];
  if (runtime !== "node" && runtime !== "python") {
    return fail('`runtime` must be "node" or "python".');
  }

  const inputs = parseFields(m["inputs"], "inputs");
  if (!inputs.ok) return fail(inputs.error);
  const outputs = parseFields(m["outputs"], "outputs");
  if (!outputs.ok) return fail(outputs.error);
  if (Object.keys(outputs.fields).length === 0) {
    return fail("`outputs` must declare at least one field. A tool that returns nothing cannot be checked, and an unverifiable tool is the thing this is meant to replace.");
  }

  const capsRaw = m["capabilities"];
  if (typeof capsRaw !== "object" || capsRaw === null || Array.isArray(capsRaw)) {
    return fail('`capabilities` is required and must be an object: { "network": [], "secrets": [], "writes": "scratch" }. Declaring it is what makes this a tool rather than arbitrary code.');
  }
  const caps = capsRaw as Record<string, unknown>;

  const networkRaw = caps["network"] ?? [];
  if (!Array.isArray(networkRaw)) return fail("`capabilities.network` must be an array of exact hostnames, or [] for no network.");
  if (networkRaw.length > MAX_HOSTS) return fail(`\`capabilities.network\` names ${networkRaw.length} hosts; at most ${MAX_HOSTS} are allowed.`);
  const network: string[] = [];
  for (const entry of networkRaw) {
    if (typeof entry !== "string") return fail("Every entry in `capabilities.network` must be a string.");
    const host = entry.trim().toLowerCase();
    if (host.includes("*")) {
      return fail(`"${entry}" is a wildcard. Name the exact hosts the tool calls — how wide an allowance should be is the user's decision on the approval card, not a pattern in a manifest.`);
    }
    if (/^[a-z]+:\/\//.test(host) || host.includes("/") || host.includes("@") || host.includes(":")) {
      return fail(`"${entry}" is a URL, not a hostname. Write the host alone, with no scheme, port or path.`);
    }
    if (FORBIDDEN_HOST_SUBSTRINGS.some((bad) => host === bad || host.endsWith(bad))) {
      return fail(`"${entry}" is not a third-party API — it is this machine or its cloud metadata service. That address hands out instance credentials to anything that asks it.`);
    }
    if (!HOST_RE.test(host)) {
      return fail(`"${entry}" is not a hostname. Use a dotted name such as api.example.com; raw IP addresses are not accepted.`);
    }
    if (!network.includes(host)) network.push(host);
  }

  const secretsRaw = caps["secrets"] ?? [];
  if (!Array.isArray(secretsRaw)) return fail("`capabilities.secrets` must be an array of secret NAMES, or [] for none.");
  if (secretsRaw.length > MAX_SECRETS) return fail(`\`capabilities.secrets\` names ${secretsRaw.length} secrets; at most ${MAX_SECRETS} are allowed.`);
  const secrets: string[] = [];
  for (const entry of secretsRaw) {
    if (typeof entry !== "string") return fail("Every entry in `capabilities.secrets` must be a string.");
    const candidate = entry.trim();
    if (looksLikeSecretValue(candidate)) {
      // Deliberately does not echo the value back: the error is itself a tool
      // result, so quoting it would put the credential exactly where this
      // check exists to keep it out of.
      return fail("One entry in `capabilities.secrets` looks like a credential VALUE rather than a name. Put the NAME there (for example SHOPIFY_ADMIN_TOKEN); the user enters the value themselves and the runner injects it. Never write a secret into a manifest, a file or a tool argument.");
    }
    if (!SECRET_NAME_RE.test(candidate)) {
      return fail(`"${entry}" is not a secret name. Use UPPER_SNAKE_CASE, 3 to 48 characters, starting with a letter.`);
    }
    if (!secrets.includes(candidate)) secrets.push(candidate);
  }

  const writesRaw = caps["writes"] ?? "scratch";
  if (typeof writesRaw !== "string" || !(WRITE_SCOPES as readonly string[]).includes(writesRaw)) {
    return fail(`\`capabilities.writes\` must be one of: ${WRITE_SCOPES.join(", ")}. There is no scope that writes into the user's app — a tool is not part of their app.`);
  }

  return {
    ok: true,
    manifest: {
      slug,
      name,
      description,
      runtime,
      inputs: inputs.fields,
      outputs: outputs.fields,
      capabilities: { network, secrets, writes: writesRaw as WriteScope },
    },
  };
}

/** The exact file names this tool must ship, and nothing else may be present. */
export function requiredFiles(runtime: ToolRuntime): string[] {
  return [MANIFEST_FILE, ENTRY_FILE[runtime], TEST_FILE[runtime]];
}

export type FileSetResult = { ok: true } | { ok: false; error: string };

/**
 * The file set is closed, and this is where that is enforced.
 *
 * An extra file is not a convenience: the approval card shows the manifest and
 * the user reads the description, so a fourth file is code nobody agreed to.
 * Three named files also mean the hash covers everything that can run.
 */
export function checkFileSet(files: Record<string, string>, runtime: ToolRuntime): FileSetResult {
  const want = requiredFiles(runtime);
  const have = Object.keys(files);

  for (const path of want) {
    const body = files[path];
    if (typeof body !== "string" || body.trim() === "") {
      return { ok: false, error: `${path} is missing or empty. A tool is exactly these three files: ${want.join(", ")}.` };
    }
  }
  const extra = have.filter((path) => !want.includes(path));
  if (extra.length > 0) {
    return {
      ok: false,
      error: `${extra.join(", ")} ${extra.length === 1 ? "is not" : "are not"} part of a tool. v1 is exactly ${want.join(", ")} — put everything the tool needs in ${ENTRY_FILE[runtime]}, because the approval the user gives covers only what they were shown.`,
    };
  }
  for (const path of want) {
    const bytes = Buffer.byteLength(files[path] ?? "", "utf-8");
    if (bytes > MAX_FILE_BYTES) {
      return { ok: false, error: `${path} is ${bytes} bytes; the limit is ${MAX_FILE_BYTES}. A tool this large is a feature, and a feature belongs in the app where it can be reviewed and tested properly.` };
    }
  }
  return { ok: true };
}

/**
 * The hash that is pinned at approval, so that what runs later is what was
 * approved.
 *
 * Covers the length as well as the content of every file, keyed by sorted
 * path: concatenating bodies alone lets two different file sets collide by
 * moving a character across a boundary. Synchronous and dependency-free so a
 * test can call it without a sandbox or a database.
 */
export function toolContentHash(files: Record<string, string>): string {
  const parts: string[] = [];
  for (const path of Object.keys(files).sort()) {
    const body = files[path] ?? "";
    parts.push(`${path}\u0000${Buffer.byteLength(body, "utf-8")}\u0000${body}`);
  }
  return createHash("sha256").update(parts.join("\u0001")).digest("hex");
}
