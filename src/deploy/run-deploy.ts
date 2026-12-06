/**
 * The ONE deploy sequence, so the agent tool and the HTTP route cannot drift.
 *
 * Deploy already existed before this module: `vercel.ts` does the real work and
 * `src/agents/tools/deploy-app.ts` wired it with a fail-closed security gate.
 * But the tool was the only door — a user could reach deploy solely by asking
 * the model in chat, and a second door (a button, a route) would have meant a
 * second copy of the gate. A copied security gate is the kind that rots: one
 * side gets a fix, the other keeps shipping.
 *
 * So the gates, their ORDER, and the words each refusal uses live here, and
 * both callers are thin. The order is deliberate and pinned by a case:
 *
 *   1. nothing to deploy   — "build the app first" beats "connect Vercel"
 *   2. no credential       — not an error; the remedy is the user's
 *   3. security unknown    — FAIL CLOSED. Unknown is not safe.
 *   4. security blocked    — high/critical findings stop the upload
 *
 * Gate 3 is the one worth guarding. `runSecurityChecks` can throw (an
 * unreadable workspace, a bad pattern), and a `catch` that shrugged would send
 * the app to Vercel with its security status unknown. `runSecurityChecksSafely`
 * reports that as `ok: false`, and this module treats it as a refusal — never
 * as a pass. Same doctrine as the checks card: a gate that did not run is not
 * a gate that said yes.
 *
 * Imports only `vercel.ts` (already proven importable by `deploy.test.ts`) and
 * `verify/security.ts` (node builtins only), so this module's own cases run in
 * `npm test` with no server graph and no network — see bite #9.
 */

import {
  deployToVercel,
  type DeployInput,
  type DeployOutcome,
} from "./vercel.js";
import {
  blockingSecurityFindings,
  runSecurityChecksSafely,
  type SecurityCheck,
} from "../verify/security.js";

/** Why a deploy did not happen. Never "it failed" — each one has a remedy. */
export type DeployRefusal =
  | { kind: "no-files" }
  | { kind: "no-token" }
  | { kind: "security-unknown" }
  | { kind: "security-blocked"; blockers: readonly SecurityCheck[] };

/**
 * `ran: false` means nothing was sent to Vercel. `ran: true` means the upload
 * was attempted, and `outcome.ok` says whether it is actually serving — those
 * are different facts and are never collapsed into one boolean.
 */
export type DeployRun =
  | { ran: false; refusal: DeployRefusal }
  | { ran: true; outcome: DeployOutcome };

export interface DeployRequest {
  /** The exact snapshot that is about to leave LampCode. */
  files: Record<string, string>;
  /** Used to label the security scan only. */
  projectId: string;
  /** Null/empty means the user has not connected a REST-capable Vercel token. */
  vercelToken: string | null | undefined;
  teamId?: string | undefined;
  /** What the user called their project; becomes the Vercel project slug. */
  projectName: string;
  /** Injected in tests. */
  deploy?: (input: DeployInput) => Promise<DeployOutcome>;
  security?: typeof runSecurityChecksSafely;
}

export async function runProjectDeploy(req: DeployRequest): Promise<DeployRun> {
  if (Object.keys(req.files).length === 0) {
    return { ran: false, refusal: { kind: "no-files" } };
  }
  const token = (req.vercelToken ?? "").trim();
  if (token === "") {
    return { ran: false, refusal: { kind: "no-token" } };
  }

  // Re-scanned HERE rather than trusted from build time: after follow-up edits
  // the build's verdict describes files that are no longer the ones shipping.
  const scan = await (req.security ?? runSecurityChecksSafely)(
    req.projectId,
    async () => new Map(Object.entries(req.files)),
  );
  if (!scan.ok) {
    return { ran: false, refusal: { kind: "security-unknown" } };
  }
  const blockers = blockingSecurityFindings(scan.report.checks);
  if (blockers.length > 0) {
    return { ran: false, refusal: { kind: "security-blocked", blockers } };
  }

  const outcome = await (req.deploy ?? deployToVercel)({
    auth: {
      accessToken: token,
      ...(req.teamId === undefined ? {} : { teamId: req.teamId }),
    },
    files: req.files,
    projectName: req.projectName,
  });
  return { ran: true, outcome };
}

/**
 * The user-facing lines for a refusal — one wording, whichever door they came
 * through. Each one names what to do next, because every refusal here is
 * actionable; none of them is "something went wrong".
 */
export function refusalSentences(refusal: DeployRefusal): string[] {
  switch (refusal.kind) {
    case "no-files":
      return ["There is nothing to deploy yet — build the app first."];
    case "no-token":
      return [
        "This app is ready to deploy, but no Vercel account token for the REST deploy path is connected yet.",
        "Connect Vercel in your integrations settings. If your Vercel connection is the MCP (OAuth) one, use the Vercel MCP deploy tools instead.",
      ];
    case "security-unknown":
      return [
        "Deployment blocked: security verification could not complete, so this app's security status is unknown.",
        "Nothing was sent to Vercel.",
      ];
    case "security-blocked":
      return [
        "Deployment blocked by unresolved high/critical security findings:",
        ...refusal.blockers.map((f) => `- [${f.severity}] ${f.message}`),
        "Fix these findings and deploy again. Nothing was sent to Vercel.",
      ];
  }
}

/** Stable machine code, so the UI can offer the right button per refusal. */
export function refusalCode(refusal: DeployRefusal): string {
  switch (refusal.kind) {
    case "no-files":
      return "NOTHING_TO_DEPLOY";
    case "no-token":
      return "VERCEL_NOT_CONNECTED";
    case "security-unknown":
      return "SECURITY_UNKNOWN";
    case "security-blocked":
      return "SECURITY_BLOCKED";
  }
}

/**
 * Every refusal is 409: the request was valid and understood, the project is
 * simply not in a deployable state. Deliberately NOT 500 — nothing broke — and
 * deliberately not 200, which would let a UI treat "blocked" as "deployed".
 * A deploy that RAN answers 200 even when `ok` is false, because a deploy that
 * reached Vercel and failed there is an outcome to read, not an HTTP error.
 */
export const DEPLOY_REFUSED_STATUS = 409;
