/**
 * Exactly what happens when a self-authored tool runs: the files, the command,
 * the environment, and the sandbox's network while it runs.
 *
 * Pure. No sandbox, no database, no network — so every decision below is a
 * case in `scripts/self-tools.test.ts` rather than something only a paid build
 * could show. `e2b-service.ts` executes this plan and does nothing else with
 * it, the same split as `shell-policy.ts` and `shell.ts`: the policy is the
 * work, the executor is plumbing.
 *
 * FOUR DECISIONS, and each one is here because the obvious alternative is
 * worse.
 *
 * 1. ARGUMENTS GO IN A FILE, NEVER ON THE COMMAND LINE. The model supplies
 *    them, so interpolating them into a command is a shell injection with the
 *    model as the attacker's delivery mechanism — and it would be invisible to
 *    `shell-policy.ts`, which never sees this command. Writing them to
 *    `scratch/input.json` means no quoting rules to get wrong.
 *
 * 2. NETWORK IS ENFORCED, NOT ASSERTED. E2B can change a RUNNING sandbox's
 *    egress with `updateNetwork`, no restart and no second sandbox. So a tool
 *    declaring no hosts runs with outbound traffic actually denied, rather
 *    than with a card that merely claims it. This matters more than it looks:
 *    without it, "Internet: no" on the approval card would be a sentence this
 *    product cannot stand behind, which is the one thing its checks card
 *    doctrine refuses to do.
 *
 * 3. THE RESTORE IS PART OF THE PLAN, not an afterthought. E2B's update
 *    "replaces the current egress configuration atomically — fields that are
 *    omitted are cleared on the server", so the restore has to be written out
 *    in full. And it has to happen even when the tool throws: a sandbox left
 *    with egress denied breaks the next `npm install` in the same build, which
 *    would look like a flaky install and be nearly impossible to trace back
 *    here.
 *
 * 4. WHAT IS CLAIMED IS ONLY WHAT IS ENFORCED. `envs` ADDS to the sandbox's
 *    own environment; it does not replace it. So this plan does not claim the
 *    tool process has an empty environment — only that nothing is added to it
 *    beyond the secrets the manifest declared. The declared boundary is the
 *    working directory, the path rules in `tool-policy.ts`, the egress denial
 *    and the timeout. Saying more than that would be the same mistake as a
 *    tick for a check that never ran.
 */

import {
  ENTRY_FILE,
  MANIFEST_FILE,
  TEST_FILE,
  type ToolManifest,
  type ToolRuntime,
} from "../agents/tool-manifest.js";
import { toolDir, toolScratchDir } from "./tool-policy.js";

/** `test` runs the tool's own self-test; `run` runs the tool on real input. */
export type ToolRunMode = "test" | "run";

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
/**
 * The ceiling, and it is deliberately low. A tool holds the sandbox's egress
 * configuration while it runs, so a long run is a long window in which the
 * rest of the build cannot reach the network. Anything slower than this is not
 * a tool.
 */
export const MAX_TOOL_TIMEOUT_MS = 120_000;

/** Where the model's arguments are handed over. Never on a command line. */
export const INPUT_FILE = "input.json";
/** Where a tool is expected to leave anything larger than a summary. */
export const OUTPUT_FILE = "output.json";

export interface NetworkSetting {
  /** False denies all outbound traffic, which E2B documents as `denyOut: ['0.0.0.0/0']`. */
  allowInternetAccess: boolean;
  /** Only ever the manifest's exact hosts, and only when there are some. */
  allowOut?: string[];
  /**
   * The default-deny that makes an allowlist an allowlist.
   *
   * Measured against the live API on 2026-12-05, not read anywhere: sending
   * `allowOut` without this is refused outright —
   *   *"400: When specifying allowed domains in allow out, you must include
   *   'ALL_TRAFFIC' in deny out to block all other traffic."*
   * The installed types do not mention the sentinel, so the first build that
   * used a tool with a declared host had its limits rejected and ran with the
   * sandbox's full egress. The platform was right and we were wrong: a list of
   * permitted hosts with nothing denied permits everything.
   */
  denyOut?: string[];
}

/** E2B's sentinel for "everything else", required alongside any `allowOut`. */
export const DENY_ALL_TRAFFIC = "ALL_TRAFFIC";

export interface ToolRunPlan {
  dir: string;
  scratchDir: string;
  /** Absolute path → content. Written before the command runs. */
  write: Record<string, string>;
  command: string;
  timeoutMs: number;
  /** Added to the sandbox's environment. Only declared secrets ever appear here. */
  env: Record<string, string>;
  network: NetworkSetting;
  /**
   * Applied in a `finally`, written out in full because an omitted field is
   * cleared rather than kept.
   */
  restore: NetworkSetting;
  /** Named so a caller can say which secrets were missing without printing any. */
  missingSecrets: string[];
}

export type PlanResult = { ok: true; plan: ToolRunPlan } | { ok: false; error: string };

/**
 * The interpreter for each runtime.
 *
 * `tsx` and `python3` are both already in the template, which is the whole
 * reason v1 has no dependency installation: a tool that needs a package is a
 * tool that needs a supply chain, and that is a separate decision from this
 * one.
 */
const INTERPRETER: Readonly<Record<ToolRuntime, string>> = {
  node: "npx --no-install tsx",
  python: "python3",
};

/** Whether this value can be handed to a tool as an argument at all. */
function argIsSerialisable(value: unknown): boolean {
  if (value === null) return true;
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return true;
  if (Array.isArray(value)) return value.every(argIsSerialisable);
  if (t === "object") return Object.values(value as Record<string, unknown>).every(argIsSerialisable);
  return false;
}

export const MAX_INPUT_BYTES = 64 * 1024;

/**
 * Build the plan for one run.
 *
 * `secrets` is resolved by the CALLER, from the project's encrypted store, and
 * only the names the manifest declared are looked up. This function never
 * reaches for a value and never logs one: the only thing it will say about a
 * secret is that it was missing, by name.
 */
export function planToolRun(
  manifest: ToolManifest,
  mode: ToolRunMode,
  args: Record<string, unknown>,
  secrets: Record<string, string>,
  timeoutMs: number = DEFAULT_TOOL_TIMEOUT_MS,
): PlanResult {
  const dir = toolDir(manifest.slug);
  const scratchDir = toolScratchDir(manifest.slug);

  if (!argIsSerialisable(args)) {
    return { ok: false, error: "Tool arguments must be plain JSON — strings, numbers, booleans, null, arrays and objects. Functions and class instances cannot cross into a sandbox." };
  }
  let inputJson: string;
  try {
    inputJson = JSON.stringify(mode === "test" ? {} : args, null, 2);
  } catch {
    return { ok: false, error: "Tool arguments could not be serialised to JSON. A circular structure cannot be handed to a tool." };
  }
  if (Buffer.byteLength(inputJson, "utf-8") > MAX_INPUT_BYTES) {
    return { ok: false, error: `Tool arguments are larger than ${MAX_INPUT_BYTES} bytes. Write the data to a file and pass its path instead — that is what the \`path\` input type is for.` };
  }

  // A self-test takes NO arguments, by construction. If the test could read
  // the model's arguments it could be made to pass on a shape the tool will
  // never see again, and a test that depends on the caller's data cannot tell
  // a broken tool from bad data.
  const entry = mode === "test" ? TEST_FILE[manifest.runtime] : ENTRY_FILE[manifest.runtime];

  // A SELF-TEST GETS NEITHER THE NETWORK NOR THE SECRETS, whatever the manifest
  // declared. This is the rule that decides what a passing test is worth.
  //
  // If the test could reach the host, then "the self-test passed" on the
  // approval card would be a claim about a third party's live API — not about
  // the tool — and it would cost the user real requests, real rate limit and
  // possibly a real side effect, before they had approved anything. If the test
  // could read the credential, then the test would be the first thing to touch
  // it, which is the authoring step becoming the exfiltration step.
  //
  // So a network tool's self-test can prove exactly two things: the tool parses
  // a response it carries itself, and it fails cleanly with no credential.
  // That is less than it sounds like, which is why `author_tool` prints the
  // limit rather than reporting a bare pass.
  const isolated = mode === "test";
  const env: Record<string, string> = {};
  const missingSecrets: string[] = [];
  if (!isolated) {
    for (const name of manifest.capabilities.secrets) {
      const value = secrets[name];
      if (typeof value === "string" && value !== "") env[name] = value;
      else missingSecrets.push(name);
    }
  }

  const hosts = isolated ? [] : manifest.capabilities.network;
  const network: NetworkSetting =
    hosts.length === 0
      ? { allowInternetAccess: false }
      // The deny is not decoration and not belt-and-braces: without it the
      // whole update is refused, and a refused update is a run with no limits.
      : { allowInternetAccess: true, allowOut: [...hosts], denyOut: [DENY_ALL_TRAFFIC] };

  const bounded = Math.max(1_000, Math.min(MAX_TOOL_TIMEOUT_MS, Math.floor(timeoutMs) || DEFAULT_TOOL_TIMEOUT_MS));

  return {
    ok: true,
    plan: {
      dir,
      scratchDir,
      write: { [`${scratchDir}/${INPUT_FILE}`]: inputJson },
      // `cd` into the tool's own directory: a bare specifier resolves relative
      // to the importing FILE, so an interpreter started elsewhere cannot find
      // the template's modules (bite #7). Quoted even though every component
      // is validated, because that validation living in another file is not a
      // reason to depend on it here.
      command: `cd '${dir}' && ${INTERPRETER[manifest.runtime]} '${entry}'`,
      timeoutMs: bounded,
      env,
      network,
      // Written out in full. The sandbox is created with E2B's default, which
      // allows all outbound traffic, and the rest of a build needs that for
      // `npm install`.
      restore: { allowInternetAccess: true },
      missingSecrets,
    },
  };
}

export interface MaterialisePaths {
  manifest: string;
  entry: string;
  test: string;
}

/** Paths a materialise step may write, so a caller cannot be handed anything else. */
export function materialisePaths(manifest: ToolManifest): MaterialisePaths {
  const dir = toolDir(manifest.slug);
  return {
    manifest: `${dir}/${MANIFEST_FILE}`,
    entry: `${dir}/${ENTRY_FILE[manifest.runtime]}`,
    test: `${dir}/${TEST_FILE[manifest.runtime]}`,
  };
}

export interface ToolRunOutcome {
  ran: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Whether the egress setting was actually applied before the command ran. */
  networkEnforced: boolean;
  /** Whether the sandbox was left with the wrong egress configuration. */
  restoreFailed: boolean;
  timedOut: boolean;
  /** The bound actually used, so a timeout message can name a real number. */
  timeoutMsUsed?: number;
  /**
   * Declared secrets that had no value for this project. Carried as NAMES, so
   * the message can be specific without a value ever reaching a tool result.
   */
  missingSecretsReported?: string[];
  /**
   * Why a run never started. "The sandbox was not available" was the only
   * message until a run could also be refused for exceeding its approval, and
   * telling a person the wrong reason is worse than telling them none.
   */
  notRunReason?: NotRunReason;
  /** The specific cause behind `notRunReason`, in words, when there is one. */
  notRunDetail?: string;
  /**
   * The run was on the user's own machine (the terminal and the window), where
   * nothing limits a program's network. `networkEnforced` is then always
   * false, and that is the truth, not a fault — so it is worded as a fact of
   * the place rather than as a limit that failed to apply.
   */
  onMachine?: boolean;
}

export type NotRunReason =
  | "no-sandbox"
  | "materialise-failed"
  | "path-refused"
  | "network-refused"
  /** On a machine: the interpreter for the tool's runtime is not installed. */
  | "interpreter-missing";

/**
 * What the model is told after a run.
 *
 * Says which of the guarantees actually held, every time. A run whose egress
 * setting could not be applied is reported as such rather than quietly
 * treated as a normal run — that is the same rule as a gate that did not run
 * being `skip` and never `pass`.
 */
export function formatToolRun(
  manifest: ToolManifest,
  mode: ToolRunMode,
  outcome: ToolRunOutcome,
  body: string,
): string {
  if (!outcome.ran) {
    switch (outcome.notRunReason) {
      case "network-refused":
        return (
          `${manifest.slug} did NOT run: the outbound limit it was approved under could not be ` +
          "applied to the sandbox, and running it anyway would have given it more reach than the " +
          "user agreed to. Nothing was changed. This is a platform or configuration fault, not a " +
          "fault in the tool — report it plainly and do not retry in a loop."
        );
      case "path-refused":
        return `${manifest.slug} did NOT run: it asked to write outside its own folder. Nothing was written.`;
      case "materialise-failed":
        return outcome.onMachine
          ? `${manifest.slug} did NOT run: its files could not be put in a temporary folder on this machine${outcome.notRunDetail ? ` (${outcome.notRunDetail})` : ""}. Nothing was changed.`
          : `${manifest.slug} did NOT run: its files could not be written into the sandbox. Nothing was changed.`;
      case "interpreter-missing":
        return `${manifest.slug} did NOT run: ${outcome.notRunDetail ?? `its ${manifest.runtime} interpreter is not installed on this machine`}. Nothing was changed.`;
      case "no-sandbox":
      default:
        return "The sandbox was not available, so the tool did not run. Nothing was changed.";
    }
  }
  const what = mode === "test" ? `self-test for ${manifest.slug}` : manifest.slug;
  const lines: string[] = [];

  if (outcome.timedOut) {
    lines.push(`${what}: TIMED OUT after ${Math.round(outcome.timeoutMsUsed ?? 0) || "its"} ms. It was stopped, so whatever it had done so far is all that happened.`);
  } else {
    lines.push(`${what}: exit ${outcome.exitCode ?? "unknown"}`);
  }

  if (outcome.onMachine) {
    // Nothing on a user's machine limits a program's network, so nothing here
    // may read as though something did. What is true: what the code was
    // checked against, and that a self-test is given no credentials.
    const hosts = manifest.capabilities.network;
    lines.push(
      mode === "test"
        ? "Ran on the user's machine with no credentials. Lampcode cannot limit a program's internet here, so a pass shows the tool works on the input its test carries — not that any live call works. Say that when reporting it."
        : hosts.length === 0
          ? "Ran on the user's machine. Its code was checked and declares no internet use; Lampcode cannot enforce that here."
          : `Ran on the user's machine. Its code was checked to reach ${hosts.join(", ")}; Lampcode cannot limit its internet here, and the user was told so before approving.`,
    );
  } else if (!outcome.networkEnforced) {
    lines.push(
      "WARNING: the sandbox's outbound network could not be set for this run, so the limit this tool " +
      "was approved under was NOT in force. Treat the result as unverified and say so — do not report " +
      "it as a run under the declared restrictions.",
    );
  } else if (mode === "test" || manifest.capabilities.network.length === 0) {
    lines.push(
      mode === "test" && manifest.capabilities.network.length > 0
        ? "Outbound network was denied for this run. A self-test never gets the hosts or the credentials " +
          "this tool declared, so a pass here shows that it parses and that it fails cleanly without a " +
          "credential — NOT that the live call works. Say that when reporting it."
        : "Outbound network was denied for this run.",
    );
  } else {
    lines.push(`Outbound network was limited to: ${manifest.capabilities.network.join(", ")}.`);
  }

  if (outcome.restoreFailed) {
    lines.push(
      "WARNING: the sandbox's network configuration could not be restored afterwards. Later steps in " +
      "this build may fail to reach the internet — an `npm install` that fails after this is probably " +
      "this, not the registry.",
    );
  }

  if (outcome.missingSecretsReported && outcome.missingSecretsReported.length > 0) {
    lines.push(
      `Not run with: ${outcome.missingSecretsReported.join(", ")} — ${outcome.missingSecretsReported.length === 1 ? "that credential has" : "those credentials have"} ` +
      "not been supplied for this project. Ask the user to add it; never ask them to paste it into the chat.",
    );
  }

  lines.push("", body.trim() || "(no output)");
  return lines.join("\n");
}
