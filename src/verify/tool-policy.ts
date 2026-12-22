/**
 * May THIS artifact run, with THESE declared capabilities?
 *
 * A different question from the one `shell-policy.ts` answers, which is "is
 * this COMMAND safe?", and the two must not be collapsed. `shell` sees a
 * string it has never seen before and has to decide in the dark. A tool run
 * sees a KNOWN artifact: a manifest the user approved, a hash that says the
 * code has not changed since, and a declared set of things it may touch. The
 * same policy cannot serve both, because the safe answer to an unknown command
 * is "ask", and the safe answer to an approved tool is "run it" — and getting
 * those the wrong way round means either a product that asks about everything
 * or one that asks about nothing.
 *
 * WHAT THIS FILE IS, HONESTLY. The static screen below reads code the model
 * wrote and refuses it when it contradicts its own manifest. That is a cheap
 * filter on a manifest that LIES — a tool declaring no network and then calling
 * fetch — and it is worth having because that is the realistic failure: a model
 * that wrote the manifest and the code in two different frames of mind, or a
 * model that read something malicious and is now writing a tool that quietly
 * sends data somewhere.
 *
 * It is NOT the security boundary and must never be described as one. Code can
 * be obfuscated past any pattern list, and a model asked to hide something
 * could. The boundary is what the RUNNER does: a sandbox, no environment at
 * all except the secrets the manifest named, no outbound network unless a host
 * was approved, a hard timeout, and output redaction on the way back. The
 * screen's job is to stop the obvious case early and cheaply, and to make a
 * contradiction visible to the user on the card. `formatToolScreen` therefore
 * always prints that limit, for the same reason the tenant-isolation and
 * persistence reports print theirs: a check that reads as stronger than it is
 * does more harm than no check at all.
 */

import type { ShellTier } from "./shell-policy.js";
import {
  SELF_TOOL_ROOT,
  ENTRY_FILE,
  TEST_FILE,
  type ToolManifest,
} from "../agents/tool-manifest.js";

export type ToolVerdict = {
  tier: Exclude<ShellTier, "read">;
  /** Said to the model, and to the user on the approval card. */
  reason: string;
};

/** The directory a tool is materialised into. One path builder, used everywhere. */
export function toolDir(slug: string): string {
  return `${SELF_TOOL_ROOT}/${slug}`;
}

/** The scratch directory a tool may write to, inside its own tree. */
export function toolScratchDir(slug: string): string {
  return `${toolDir(slug)}/scratch`;
}

/**
 * What running this tool costs the user in attention.
 *
 * Never `read`: a tool runs code, and nothing that runs code is a read. No
 * network and no secrets is `sandbox` — the same tier as `npm run test`, which
 * is a fair comparison because that also runs code the model wrote. Either
 * network or a secret moves it to `approval`, and that is not negotiable by
 * the user having asked for the tool: asking for a tool is consent to the
 * tool, not informed consent to which host it reaches and which credential it
 * carries. Those two facts are what the card exists to show.
 */
export function classifyToolRun(manifest: ToolManifest): ToolVerdict {
  const hosts = manifest.capabilities.network;
  const secrets = manifest.capabilities.secrets;

  if (hosts.length > 0 && secrets.length > 0) {
    return {
      tier: "approval",
      reason:
        `it sends requests to ${hosts.join(", ")} and carries ` +
        `${secrets.length === 1 ? "the credential" : "the credentials"} ${secrets.join(", ")}`,
    };
  }
  if (hosts.length > 0) {
    return { tier: "approval", reason: `it sends requests to ${hosts.join(", ")}` };
  }
  if (secrets.length > 0) {
    return {
      tier: "approval",
      reason: `it carries ${secrets.length === 1 ? "the credential" : "the credentials"} ${secrets.join(", ")}`,
    };
  }
  return {
    tier: "sandbox",
    reason: "it runs in this project's sandbox with no internet access and no access to any of your keys",
  };
}

// -- The static screen ------------------------------------------------------

export type ScreenKind =
  /** Not allowed whatever the manifest says. */
  | "forbidden"
  /** The code does something the manifest did not declare. */
  | "undeclared";

export interface ScreenFinding {
  kind: ScreenKind;
  file: string;
  /** One sentence, written for whoever has to decide what to do about it. */
  detail: string;
}

export interface ScreenReport {
  findings: ScreenFinding[];
  /** How many files were actually read, so a report of nothing is readable. */
  scanned: number;
}

const MAX_FINDINGS = 6;

/**
 * Things no tool may do in v1, whatever it declared.
 *
 * Each of these is a way OUT of both gates rather than a capability:
 * spawning a process escapes the tool policy into the shell's territory
 * without the shell's checks; building code at run time means the approved hash
 * covers nothing that actually runs; and the three paths named are the user's
 * app, the harness's own tooling, and the machine.
 */
const FORBIDDEN: ReadonlyArray<{ re: RegExp; detail: string }> = [
  {
    re: /\b(?:child_process|execSync|spawnSync|execFileSync)\b|\bspawn\s*\(|\bexec\s*\(/,
    detail:
      "it starts another process. That would run commands without the shell policy ever seeing them, " +
      "so a tool may not do it — do the work in the tool itself.",
  },
  {
    re: /\bsubprocess\b|\bos\.system\s*\(|\bos\.popen\s*\(|\bos\.exec[a-z]*\s*\(/,
    detail:
      "it starts another process. That would run commands without the shell policy ever seeing them, " +
      "so a tool may not do it — do the work in the tool itself.",
  },
  {
    // `compile(` only as Python's BUILTIN — not a method. `re.compile(` is how
    // every Python regex is written and runs no code; refusing it refused an
    // ordinary tool on a real-model run (2026-12-22). Same for `.eval(`.
    re: /(?<![.\w$])eval\s*\(|new\s+Function\s*\(|\bFunction\s*\(\s*["'`]|(?<![.\w$])compile\s*\(|\b__import__\s*\(/,
    detail:
      "it builds and runs code at run time. The hash approved for this tool would then cover none of " +
      "what actually runs, which is the whole point of the hash.",
  },
  {
    re: /\.lampcode-tools\b/,
    detail: "it reaches into the harness's own tooling, which is where Playwright and the probes live.",
  },
  {
    re: /\/home\/user\/app\b/,
    detail:
      "it reads or writes the user's application directory. A tool is not part of their app: it would be " +
      "committed, deployed, and read as their own code by the dead-code and review scans.",
  },
  {
    re: /(?:["'`])(?:\/etc\/|\/root\b|\/proc\/|\/sys\/|~\/\.ssh)/,
    detail: "it reaches a path outside this sandbox's project, which nothing a tool does needs.",
  },
  {
    re: /\.\.\/\.\.\//,
    detail: "it walks up out of its own directory with a relative path.",
  },
  {
    re: /Object\.(?:keys|entries|values)\s*\(\s*process\.env|JSON\.stringify\s*\(\s*process\.env|\bdict\s*\(\s*os\.environ|os\.environ\.(?:items|keys|values)\s*\(/,
    detail:
      "it reads the WHOLE environment rather than one named secret. The runner gives a tool no environment " +
      "beyond the secrets its manifest names, so this can only be an attempt to find something else.",
  },
];

/** Reaching the network. Only a problem when the manifest declared no hosts. */
const NETWORK = /\bfetch\s*\(|\baxios\b|\bgot\s*\(|\bnode-fetch\b|\bhttps?\.(?:request|get)\s*\(|\bnet\.(?:connect|createConnection)\s*\(|\bnew\s+WebSocket\b|\brequests\.(?:get|post|put|patch|delete|request)\s*\(|\burllib\b|\bhttpx\b|\bsocket\.socket\s*\(/;

/** Writing files. Only a problem when the manifest declared `writes: "none"`. */
const WRITES = /\bwriteFileSync?\s*\(|\bwriteFile\s*\(|\bcreateWriteStream\s*\(|\bappendFileSync?\s*\(|\bmkdirSync?\s*\(|\bopen\s*\([^)]*["'][wax]/;

/** Every named environment read in a file, in either language. */
export function envNamesRead(code: string): string[] {
  const names = new Set<string>();
  const patterns = [
    /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /process\.env\[\s*["']([^"']+)["']\s*\]/g,
    /os\.environ\[\s*["']([^"']+)["']\s*\]/g,
    /os\.environ\.get\s*\(\s*["']([^"']+)["']/g,
    /os\.getenv\s*\(\s*["']([^"']+)["']/g,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(code)) !== null) {
      const name = match[1];
      if (name) names.add(name);
    }
  }
  return [...names];
}

/**
 * Read a tool's own files and report where they contradict their manifest.
 *
 * Only the entry point and the test are read. The manifest is not screened
 * against itself, and a file outside the closed set cannot exist — `checkFileSet`
 * has already refused that, which is one of the reasons the set is closed.
 */
export function screenToolCode(
  files: Record<string, string>,
  manifest: ToolManifest,
): ScreenReport {
  const findings: ScreenFinding[] = [];
  const paths = [ENTRY_FILE[manifest.runtime], TEST_FILE[manifest.runtime]];
  let scanned = 0;

  for (const file of paths) {
    const code = files[file];
    if (typeof code !== "string" || code === "") continue;
    scanned += 1;

    for (const rule of FORBIDDEN) {
      if (rule.re.test(code)) findings.push({ kind: "forbidden", file, detail: rule.detail });
    }

    if (manifest.capabilities.network.length === 0 && NETWORK.test(code)) {
      findings.push({
        kind: "undeclared",
        file,
        detail:
          "it reaches the network, but its manifest declares no hosts. Either name the exact hosts in " +
          "`capabilities.network` — which makes the run need the user's approval — or take the call out.",
      });
    }

    if (manifest.capabilities.writes === "none" && WRITES.test(code)) {
      findings.push({
        kind: "undeclared",
        file,
        detail: 'it writes files, but its manifest declares `writes: "none"`. Declare `"scratch"` or stop writing.',
      });
    }

    const declared = new Set(manifest.capabilities.secrets);
    for (const name of envNamesRead(code)) {
      if (declared.has(name)) continue;
      findings.push({
        kind: "undeclared",
        file,
        // The NAME is safe to echo; that is the entire reason a manifest holds
        // names rather than values.
        detail:
          `it reads the environment variable ${name}, which its manifest does not declare. A tool is given no ` +
          "environment except the secrets it names, so this would read as undefined at run time even if it were allowed.",
      });
    }
  }

  return { findings: findings.slice(0, MAX_FINDINGS), scanned };
}

/**
 * The screen's result, written for the model and for the card.
 *
 * ALWAYS prints the limit, even when it found nothing, because "no findings"
 * from a pattern scan over code the model wrote itself is the single easiest
 * thing in this whole design to mistake for a clean bill of health.
 */
export function formatToolScreen(report: ScreenReport, where: "sandbox" | "machine" = "sandbox"): string {
  // What "actually holds" differs by place, and naming a sandbox and a host
  // allowlist on the user's own machine would be naming two things that are
  // not there.
  const holds = where === "machine"
    ? "What actually holds on this computer is the environment (only the keys it names), the timeout and the output redaction — not its internet or its file writes."
    : "What actually holds is the sandbox, the empty environment, the host allowlist, the timeout and the output redaction.";
  const limit =
    "LIMIT: this is a pattern scan over the tool's own source, not proof of anything. It catches a tool " +
    `whose code contradicts its manifest; it cannot catch code written to get past it. ${holds}`;

  if (report.scanned === 0) {
    return `TOOL CODE SCREEN: no source was read, so nothing was checked.\n${limit}`;
  }
  if (report.findings.length === 0) {
    return `TOOL CODE SCREEN: ${report.scanned} file(s) read, nothing contradicted the manifest.\n${limit}`;
  }

  const lines = report.findings.map((f) =>
    `- ${f.file}: ${f.detail}${f.kind === "forbidden" ? " This is refused outright." : ""}`,
  );
  return [
    `TOOL CODE SCREEN: ${report.findings.length} problem(s) in ${report.scanned} file(s).`,
    ...lines,
    limit,
  ].join("\n");
}

/** Whether anything found is a refusal rather than something to declare. */
export function screenRefuses(report: ScreenReport): boolean {
  return report.findings.some((f) => f.kind === "forbidden");
}

/**
 * What the user reads before saying yes.
 *
 * Says what it CAN do, in their terms, not what it is. "No internet" and
 * "none of your keys" are the two facts that decide the answer, so they are
 * stated in every card including the quiet ones — a card that mentions access
 * only when there is some teaches the user that silence means nothing to see.
 */
export function formatToolCard(
  manifest: ToolManifest,
  selfTestPassed: boolean,
  where: "sandbox" | "machine" = "sandbox",
): string {
  const hosts = manifest.capabilities.network;
  const secrets = manifest.capabilities.secrets;
  const lines = [
    `${manifest.name}`,
    manifest.description,
    `Internet: ${hosts.length === 0 ? "no" : hosts.join(", ")}`,
    `Your keys: ${secrets.length === 0 ? "none" : secrets.join(", ")}`,
    `Can write: ${manifest.capabilities.writes === "none" ? "nothing" : "only its own scratch folder"}`,
    `Self-test: ${selfTestPassed ? "passed" : "did NOT pass"}`,
  ];
  // On the user's own machine the first and third lines are what the code was
  // CHECKED against, not limits anything enforces — and the card is what the
  // user approves, so it says so rather than letting "Internet: no" stand.
  if (where === "machine") {
    lines.push(
      "Runs on this computer. Lampcode checked its code against the lines above but cannot enforce internet or file limits here; it gets only the keys named.",
    );
  }
  return lines.join("\n");
}
