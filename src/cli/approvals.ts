/**
 * ANSWERING AN APPROVAL FROM A TERMINAL (phase 2, M3 — 2026-12-21).
 *
 * The shell tool sorts every command into read / sandbox / approval / refused
 * (`src/verify/shell-policy.ts`). An approval-tier command — an install, a
 * delete, anything the policy does not recognise — waits for a person, and
 * until today a terminal could not answer it: the CLI printed "? approval
 * needed" and the command sat for its full two-minute timeout before being
 * read as a denial. Every `npm install` the agent asked for cost two minutes
 * and was then refused.
 *
 * THREE POLICIES, DECIDED ONCE PER RUN, NEVER BY THE MODEL:
 *
 *  - `ask`   — a terminal is attached: the question is put to the person, and
 *              only "y" or "yes" approves. Enter alone is NO. An unanswered
 *              question times out as NO.
 *  - `allow` — `--yes`: approval-tier commands run without asking, and each
 *              one is still PRINTED, so trusting the agent is never the same
 *              as not seeing what it did.
 *  - `deny`  — no terminal and no `--yes`: there is nobody to ask, so the
 *              answer is no AT ONCE, with the flag named — not after two
 *              minutes of a script hanging for a reason it cannot see.
 *
 * WHAT `--yes` DOES NOT DO. A refused command is refused in `shell.ts` before
 * any approval is requested, so it never reaches this file, and `--yes`
 * cannot reach it either. Pushing to a remote, `sudo`, `curl | sh` and the
 * rest stay refused however much the person trusts the agent.
 *
 * ONE QUESTION AT A TIME. Two approvals can be pending at once (tools run in
 * parallel). Two prompts on one line are unreadable and an answer typed into
 * them belongs to neither, so requests are QUEUED, and each keeps the deadline
 * it arrived with: a request that waited out its time in the queue is reported
 * as expired, not asked late.
 *
 * IMPORT SAFETY. Nothing at all is imported (bite #9).
 */

export type ApprovalPolicy = "ask" | "allow" | "deny";

/** `--yes` wins; otherwise a terminal asks and anything else denies. */
export function approvalPolicy(opts: { readonly assumeYes: boolean; readonly interactive: boolean }): ApprovalPolicy {
  if (opts.assumeYes) return "allow";
  return opts.interactive ? "ask" : "deny";
}

/** Only an explicit yes approves. Enter, "", "n", anything unclear: no. */
export function isYes(answer: string | null): boolean {
  if (answer === null) return false;
  const a = answer.trim().toLowerCase();
  return a === "y" || a === "yes";
}

export interface ApprovalRequest {
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly timeoutMs: number;
  /** What the person is being asked to allow, in one line. */
  readonly what: string;
  /** Why it needs asking, if the pipeline said. */
  readonly why: string;
  /** The pipeline marked it POSSIBLY IRREVERSIBLE (a connector's delete,
   *  rollback, merge). `--yes` does not answer these — see `handle`. */
  readonly irreversible: boolean;
}

/**
 * Reads the event the pipeline emits. Null when it cannot be answered — no id
 * or session to answer it by — in which case nothing is approved by guessing.
 * A tool's arbitrary input is never printed: for a connector it can carry a
 * credential. A shell command is the one input that IS the question.
 */
export function readApprovalRequest(data: Record<string, unknown>): ApprovalRequest | null {
  const toolCallId = typeof data["toolCallId"] === "string" ? data["toolCallId"] : "";
  const sessionId = typeof data["sessionId"] === "string" ? data["sessionId"] : "";
  if (toolCallId === "" || sessionId === "") return null;
  const raw = Number(data["timeoutMs"]);
  const timeoutMs = Number.isFinite(raw) && raw > 0 ? raw : 120_000;
  const input = data["toolInput"];
  const command =
    input && typeof input === "object" && typeof (input as Record<string, unknown>)["command"] === "string"
      ? ((input as Record<string, unknown>)["command"] as string)
      : "";
  const toolName = typeof data["toolName"] === "string" ? data["toolName"] : "a tool";
  const server = typeof data["serverSlug"] === "string" ? data["serverSlug"] : "";
  const what = command !== "" ? `run \`${command}\`` : `use ${toolName}${server !== "" && server !== "sandbox" ? ` on ${server}` : ""}`;
  const why = typeof data["tierNote"] === "string" ? data["tierNote"] : "";
  return { toolCallId, sessionId, timeoutMs, what, why, irreversible: data["tier"] === "strong-approval" };
}

/** A question the agent asked with `ask_user`, read off `build:question_asked`. */
export interface QuestionRequest {
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly timeoutMs: number;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string; readonly recommended: boolean }>;
}

export function readQuestionRequest(data: Record<string, unknown>): QuestionRequest | null {
  const toolCallId = typeof data["toolCallId"] === "string" ? data["toolCallId"] : "";
  const sessionId = typeof data["sessionId"] === "string" ? data["sessionId"] : "";
  const question = typeof data["question"] === "string" ? data["question"].trim() : "";
  if (toolCallId === "" || sessionId === "" || question === "") return null;
  const raw = Number(data["timeoutMs"]);
  const timeoutMs = Number.isFinite(raw) && raw > 0 ? raw : 600_000;
  const options = (Array.isArray(data["options"]) ? data["options"] : [])
    .filter((o): o is Record<string, unknown> => typeof o === "object" && o !== null)
    .map((o) => ({
      label: typeof o["label"] === "string" ? o["label"].trim() : "",
      description: typeof o["description"] === "string" ? o["description"].trim() : "",
      recommended: o["recommended"] === true,
    }))
    .filter((o) => o.label !== "");
  return { toolCallId, sessionId, timeoutMs, question, options };
}

/**
 * What a typed reply means. A number naming an option is that option's label —
 * the agent is handed the words, not a digit it would have to map back. Empty
 * is NO answer, which `ask_user` tells the model to settle itself and say so;
 * anything else is the person's own words.
 */
export function readAnswer(typed: string | null, req: QuestionRequest): string {
  const t = (typed ?? "").trim();
  if (t === "") return "";
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    if (n >= 1 && n <= req.options.length) return req.options[n - 1]!.label;
  }
  return t;
}

export interface ApproverDeps {
  readonly policy: ApprovalPolicy;
  /**
   * Puts a question to the person. Resolves with the line typed, or null when
   * there was no answer (aborted at the deadline, input closed).
   */
  readonly ask: (question: string, signal: AbortSignal) => Promise<string | null>;
  /** `resolveApproval`. False when nothing was waiting under that id any more. */
  readonly resolve: (toolCallId: string, sessionId: string, approved: boolean) => boolean | Promise<boolean>;
  readonly out: (line: string) => void;
  readonly now?: () => number;
  /** Whether `ask` can reach a person. Consulted for an irreversible request
   *  under `--yes`, and for every question; absent means no. */
  readonly interactive?: boolean;
  /** `resolveAnswer`. False when nothing was waiting under that id any more.
   *  Absent: questions are answered with nothing, at once. */
  readonly answer?: (toolCallId: string, sessionId: string, text: string) => boolean | Promise<boolean>;
}

/**
 * Returns the handler the reporter calls for every approval request. It never
 * throws back into the build: a failure to ask is a NO, said out loud.
 */
export function createApprover(deps: ApproverDeps): {
  readonly onApprovalRequired: (data: Record<string, unknown>) => void;
  /** `build:question_asked`, answered in the SAME queue as approvals, so two
   *  prompts never share the terminal. */
  readonly onQuestionAsked: (data: Record<string, unknown>) => void;
  /** Settles when every queued request has been answered. For tests and shutdown. */
  readonly idle: () => Promise<void>;
} {
  const now = deps.now ?? (() => Date.now());
  let chain: Promise<void> = Promise.resolve();

  const settle = async (req: ApprovalRequest, approved: boolean, said: string): Promise<void> => {
    let taken = false;
    try {
      taken = await deps.resolve(req.toolCallId, req.sessionId, approved);
    } catch {
      taken = false;
    }
    if (!taken) deps.out(`  ✗ too late: that request had already expired, so the agent did not ${req.what}.`);
    else deps.out(said);
  };

  const handle = async (req: ApprovalRequest, deadline: number): Promise<void> => {
    // `--yes` is the person saying "do not stop for the commands you would
    // ask about". It is not a yes to something the pipeline marked as possibly
    // impossible to undo — a delete on a connected service, a rollback, a
    // merge — because nobody can have weighed that one in advance (P2,
    // 2026-12-22). A terminal still gets asked; anything else is a no.
    if (deps.policy === "allow" && !req.irreversible) {
      await settle(req, true, `  ✓ allowed by --yes: ${req.what}`);
      return;
    }
    if (deps.policy === "allow" && req.irreversible && !deps.interactive) {
      await settle(
        req,
        false,
        `  ✗ not allowed: ${req.what} may not be undoable, and --yes does not approve that kind of action. ` +
          `Run in a terminal to answer it yourself.`,
      );
      return;
    }
    if (deps.policy === "deny") {
      await settle(
        req,
        false,
        `  ✗ not allowed: there is no terminal to ask, so the agent did not ${req.what}. ` +
          `Run with --yes to allow commands like this one.`,
      );
      return;
    }
    const left = deadline - now();
    if (left <= 0) {
      await settle(req, false, `  ✗ no answer in time, so the agent did not ${req.what}.`);
      return;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), left);
    let answer: string | null = null;
    try {
      answer = await deps.ask(
        `  Allow the agent to ${req.what}?${req.why !== "" ? ` (${req.why})` : ""} [y/N] `,
        ac.signal,
      );
    } catch {
      answer = null;
    } finally {
      clearTimeout(timer);
    }
    if (ac.signal.aborted && answer === null) {
      await settle(req, false, `  ✗ no answer in ${Math.round(req.timeoutMs / 1000)}s, so the agent did not ${req.what}.`);
      return;
    }
    const approved = isYes(answer);
    await settle(req, approved, approved ? `  ✓ allowed: ${req.what}` : `  ✗ declined, so the agent did not ${req.what}.`);
  };

  const giveAnswer = async (req: QuestionRequest, text: string, said: string): Promise<void> => {
    let taken = false;
    try {
      taken = deps.answer ? await deps.answer(req.toolCallId, req.sessionId, text) : false;
    } catch {
      taken = false;
    }
    deps.out(taken ? said : "  ✗ too late: that question had already expired, so the agent decided for itself.");
  };

  const handleQuestion = async (req: QuestionRequest, deadline: number): Promise<void> => {
    // `--yes` allows COMMANDS; it is not an answer to a question, so a
    // terminal that can ask still asks. With no terminal the answer is
    // "nothing" at once rather than ten minutes of waiting, and ask_user
    // tells the model to decide and say which assumption it made.
    if (!deps.interactive) {
      await giveAnswer(req, "", "  · no terminal to ask, so the agent will decide this itself and say what it assumed.");
      return;
    }
    const left = deadline - now();
    if (left <= 0) {
      await giveAnswer(req, "", "  · no answer in time, so the agent will decide this itself.");
      return;
    }
    const lines = req.options.map(
      (o, i) => `    ${i + 1}. ${o.label}${o.recommended ? " (recommended)" : ""}${o.description !== "" ? ` — ${o.description}` : ""}`,
    );
    for (const l of lines) deps.out(l);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), left);
    let typed: string | null = null;
    try {
      typed = await deps.ask(
        req.options.length > 0
          ? `  Your answer (a number, or type your own; Enter to let it decide): `
          : `  Your answer (Enter to let it decide): `,
        ac.signal,
      );
    } catch {
      typed = null;
    } finally {
      clearTimeout(timer);
    }
    const text = readAnswer(typed, req);
    await giveAnswer(
      req,
      text,
      text === "" ? "  · no answer, so the agent will decide this itself and say what it assumed." : `  ✓ answered: ${text}`,
    );
  };

  return {
    onQuestionAsked: (data) => {
      const req = readQuestionRequest(data);
      if (req === null) {
        deps.out("  ✗ the agent asked something that cannot be answered (it named no question), so nothing was sent back.");
        return;
      }
      const deadline = now() + req.timeoutMs;
      chain = chain.then(() => handleQuestion(req, deadline)).catch(() => {});
    },
    onApprovalRequired: (data) => {
      const req = readApprovalRequest(data);
      if (req === null) {
        deps.out("  ✗ an approval was requested that cannot be answered (it named no request), so nothing was allowed.");
        return;
      }
      const deadline = now() + req.timeoutMs;
      chain = chain.then(() => handle(req, deadline)).catch(() => {});
    },
    idle: () => chain,
  };
}
