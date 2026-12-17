/**
 * WHAT A BUILD NEEDS BEFORE IT IS ALLOWED TO START.
 *
 * A build that starts without a model credential does not fail at the start —
 * it fails inside the gateway, several seconds and several log lines later,
 * with a provider's error rather than a sentence about configuration. This
 * module turns that into a refusal at the door, naming the exact variables.
 *
 * WHY THE NAMES ARE WRITTEN HERE AND NOT IMPORTED. Reading them off
 * `server/config.ts` would mean importing it, which validates the WHOLE
 * environment, prints a banner about variables a local build does not need,
 * and throws on a value that is present and wrong anywhere in the schema
 * (bite #30). A CLI that cannot even print `--help` without a complete server
 * environment is not a CLI. So the names are duplicated, and
 * `scripts/cli.test.ts` asserts every one of them appears in that schema — the
 * only form of duplication this codebase allows (bite #4).
 *
 * PURE ON PURPOSE: it takes the environment as an argument instead of reading
 * `process.env`, so every branch is reachable in a test without mutating the
 * process the suite is running in.
 */

/** Every variable this module looks at. Asserted against config.ts's schema. */
export const PREFLIGHT_VARS = [
  "LLM_PROVIDER_MODE",
  "LLM_ENDPOINT_URL",
  "LLM_API_KEY",
  "LLM_MODEL_NAME",
  "ANTHROPIC_API_KEY",
  "E2B_API_KEY",
] as const;

export interface MissingRequirement {
  /** The variable, or a short name for a non-variable requirement. */
  readonly name: string;
  /** What cannot happen without it. */
  readonly matters: string;
}

export interface PreflightResult {
  readonly ok: boolean;
  readonly missing: readonly MissingRequirement[];
  /** Which model route the environment asks for. */
  readonly providerMode: "auto" | "openai" | "anthropic";
}

/** Empty and whitespace count as absent, as they do everywhere else (bite #30). */
function set(env: Record<string, string | undefined>, name: string): boolean {
  const v = env[name];
  return v !== undefined && v.trim() !== "";
}

export function buildPreflight(
  env: Record<string, string | undefined>,
  driver: "e2b" | "local",
): PreflightResult {
  const raw = (env["LLM_PROVIDER_MODE"] ?? "").trim().toLowerCase();
  const providerMode = raw === "openai" || raw === "anthropic" ? raw : "auto";
  const missing: MissingRequirement[] = [];

  if (providerMode === "anthropic") {
    if (!set(env, "ANTHROPIC_API_KEY")) {
      missing.push({
        name: "ANTHROPIC_API_KEY",
        matters: "LLM_PROVIDER_MODE is anthropic, so every build goes to Anthropic and needs this key.",
      });
    }
  } else {
    // `auto` is included deliberately: on auto a free plan routes to the
    // OpenAI-compatible gateway, and a local build has no plan at all, so the
    // gateway is what it will use. Treating auto as "maybe fine" would let the
    // build start and fail at the first dispatch.
    for (const [name, matters] of [
      ["LLM_ENDPOINT_URL", "where to send the model request. It ends at /openai with no trailing slash."],
      ["LLM_API_KEY", "the credential for that endpoint, sent as a bearer token."],
      ["LLM_MODEL_NAME", "which deployment to call. On Azure this is the DEPLOYMENT name, not the catalogue name."],
    ] as const) {
      if (!set(env, name)) missing.push({ name, matters });
    }
  }

  if (driver === "e2b" && !set(env, "E2B_API_KEY")) {
    missing.push({
      name: "E2B_API_KEY",
      matters:
        "the e2b driver builds in a remote sandbox and cannot create one without this. " +
        "Use --driver local to build in this directory instead.",
    });
  }

  return { ok: missing.length === 0, missing, providerMode };
}

/** The refusal, as lines. Never produced when `ok`. */
export function describePreflight(result: PreflightResult): string[] {
  if (result.ok) return [];
  return [
    "This build cannot start. What is missing:",
    ...result.missing.map((m) => `  ✗ ${m.name} — ${m.matters}`),
    "",
    "Nothing has been started and nothing has been spent. Set these and run the command again.",
  ];
}
