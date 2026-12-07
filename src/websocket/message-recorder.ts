import { randomUUID } from "node:crypto";
import { desc, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { buildMessages, buildSessions } from "../db/schema.js";
import { logger } from "../server/logger.js";
import { STORED_RESULT_ROWS } from "../agents/tool-result-limit.js";

/**
 * Durable chat history for a build session.
 *
 * Until now the conversation lived in React state, a sessionStorage snapshot
 * and a Redis event buffer with a one-hour TTL. Closing the tab lost it, and
 * reopening a project showed an empty chat for work that had really happened.
 *
 * What is stored here is the MESSAGES a person would read back, not the socket
 * events that produced them. An event archive would weld the schema to today's
 * wire protocol, and replaying it would also replay things that stop being
 * true — a preview URL, for one, pointing at a sandbox that has long since
 * been reclaimed. The live preview is resolved from the sandbox on open and
 * never from here.
 *
 * Nothing in this module is allowed to disturb a build. Every write is
 * fire-and-forget and every failure is swallowed after a warning: losing a
 * line of history is a far smaller problem than failing the build that
 * produced it.
 */

type Role = "user" | "thinking" | "tool" | "assistant" | "error";

interface SessionState {
  projectId: string | null;
  /** Resolves once per session, so a chatty build does not re-query. */
  resolving: Promise<string | null> | null;
  seq: number;
  /** Model output arrives in chunks; it becomes one message when something
   *  else happens, exactly as the chat renders it. */
  openThinking: string | null;
  /** The checks card, held until build:complete so it rides on the same row
   *  the summary does. Emitted as its own event, but stored with the message
   *  it belongs to — a card that is only emitted is gone on the next reload,
   *  which is the same mistake the preview URL made. */
  checks: unknown;
  /** How many rows in this session already carry a stored tool result.
   *  Bounded so one long build cannot fill build_messages on its own. */
  resultRows: number;
}

const sessions = new Map<string, SessionState>();

// A build that never reaches a terminal event (process killed mid-flight)
// would otherwise keep its entry forever.
const MAX_TRACKED_SESSIONS = 500;

function stateFor(sessionId: string): SessionState {
  let s = sessions.get(sessionId);
  if (!s) {
    if (sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    s = { projectId: null, resolving: null, seq: 0, openThinking: null, checks: null, resultRows: 0 };
    sessions.set(sessionId, s);
  }
  return s;
}

async function projectIdFor(sessionId: string, state: SessionState): Promise<string | null> {
  if (state.projectId) return state.projectId;
  if (!state.resolving) {
    state.resolving = db
      .select({ projectId: buildSessions.projectId })
      .from(buildSessions)
      .where(eq(buildSessions.id, sessionId))
      .limit(1)
      .then((rows) => rows[0]?.projectId ?? null)
      .catch((err) => {
        logger.warn({ sessionId, err }, "[history] could not resolve projectId");
        return null;
      })
      .finally(() => {
        state.resolving = null;
      });
  }
  const id = await state.resolving;
  if (id) state.projectId = id;
  return id;
}

function write(
  sessionId: string,
  role: Role,
  content: string,
  metadata: Record<string, unknown> = {},
): void {
  const trimmed = content.trim();
  if (!trimmed) return;
  const state = stateFor(sessionId);
  const seq = state.seq++;

  void (async () => {
    const projectId = await projectIdFor(sessionId, state);
    // No project means no session row — the build was deleted, or this id was
    // never real. Either way there is nothing to attach history to.
    if (!projectId) return;
    await db.insert(buildMessages).values({
      id: randomUUID(),
      sessionId,
      projectId,
      seq,
      role,
      content: trimmed,
      metadata,
    });
  })().catch((err) => {
    logger.warn({ sessionId, role, err }, "[history] could not store a message");
  });
}

/** Close the streaming model output, if any, as a single message. */
function closeThinking(sessionId: string): void {
  const state = stateFor(sessionId);
  const text = state.openThinking;
  state.openThinking = null;
  if (text) write(sessionId, "thinking", text);
}

/** The prompt the person typed. Called when a build starts. */
export function recordUserPrompt(sessionId: string, prompt: string): void {
  write(sessionId, "user", prompt);
}

/**
 * Observe one outgoing build event and store whatever part of it belongs in
 * the history. Called from the socket server, so every emitter is covered
 * without each one having to remember.
 */
export function recordEvent(sessionId: string, event: string, data: Record<string, unknown>): void {
  try {
    const str = (k: string): string => (typeof data[k] === "string" ? (data[k] as string) : "");

    switch (event) {
      // Status lines and streamed model output share one bubble in the chat,
      // and share one row here.
      case "build:thinking":
      case "build:token": {
        // Pipeline status lines ("Building: …", "Calling AI model…") carry
        // `internal: true`. They belong to the live activity line only —
        // recording them here wove status text into the stored reasoning, and
        // the replay showed it back as though the model had thought it.
        if (data["internal"] === true) return;
        const text = str("text") || str("token");
        if (!text) return;
        const state = stateFor(sessionId);
        state.openThinking = (state.openThinking ?? "") + text;
        return;
      }

      // A tool call ends the reasoning that led to it — the same boundary the
      // live transcript closes its thinking row at. Without this, status text
      // emitted while the tool ran was recorded into the same row as the
      // reasoning that came BEFORE the call.
      case "build:tool_call": {
        closeThinking(sessionId);
        return;
      }

      // Recorded when the tool finishes rather than when it is requested: the
      // completed line is what is worth reading back, and it avoids updating a
      // row that a dead process would leave unfinished.
      case "build:tool_result": {
        const tool = str("tool") || str("name") || "tool";
        closeThinking(sessionId);

        // Diffs are stored, not re-derived: the sandbox the files came from is
        // gone by the time anyone reloads, so whatever is not written here is
        // lost. The budget is why it is not simply all of them — a long build
        // would otherwise carry a megabyte of hunks through every read of its
        // history. When it does not fit, the counts survive and the flag says
        // the lines did not, which is better than a view that looks empty.
        const diffs = Array.isArray(data["diffs"]) ? data["diffs"] : undefined;
        const keepDiffs = diffs && JSON.stringify(diffs).length <= 6_000;

        // WHAT the tool found. Until 2026-12-07 this row held the tool's NAME
        // and nothing else, so a repo review's six successful github_query
        // calls and its ingest_repo left no trace — nothing could resume from
        // them, and a retry could only pay for them again. Already redacted
        // and clipped at the emit site; the budget here is the second bound,
        // on how many rows one session may carry, with `resultDropped` making
        // the gap visible exactly as `diffsDropped` already does.
        const resultText = str("resultText");
        const state = stateFor(sessionId);
        const keepResult = resultText !== "" && state.resultRows < STORED_RESULT_ROWS;
        if (keepResult) state.resultRows += 1;

        // A call the loop deliberately never ran — the budget ceiling or the
        // round limit stopped it first. Recorded as its own state because the
        // two alternatives are both false: `ok: true` claims a lookup that
        // never happened (and `ok` DEFAULTS to true below, so that is exactly
        // what these rows used to say), and `ok: false` reads as a tool that
        // was tried and failed. Same unknown-vs-none rule as the gates.
        const cancelled = str("result") === "cancelled";

        write(sessionId, "tool", tool, {
          tool,
          ...(keepResult ? { resultText } : {}),
          ...(resultText !== "" && !keepResult ? { resultDropped: true } : {}),
          ...(str("id") ? { toolCallId: str("id") } : {}),
          ...(cancelled ? { cancelled: true } : {}),
          ...(cancelled && str("reason") ? { cancelReason: str("reason") } : {}),
          ok: !cancelled && data["success"] !== false && data["ok"] !== false,
          ...(str("label") ? { label: str("label") } : {}),
          ...(Array.isArray(data["paths"]) ? { paths: data["paths"] } : {}),
          ...(Array.isArray(data["deleted"]) ? { deleted: data["deleted"] } : {}),
          ...(str("delta") ? { delta: str("delta") } : {}),
          ...(keepDiffs ? { diffs } : {}),
          ...(diffs && !keepDiffs ? { diffsDropped: true } : {}),
        });
        return;
      }

      case "build:checks": {
        // Not a message of its own: it has no place in a transcript read back
        // as prose, and it belongs to the reply it accompanies.
        stateFor(sessionId).checks = {
          rows: data["rows"],
          missing: data["missing"],
          repairs: data["repairs"],
        };
        return;
      }

      // An MCP call is a tool call the agent made against somebody else's
      // service, and it was the one kind that left no trace at all: 0 of 1,482
      // recorded build events mention MCP, and nothing reached build_messages
      // either. So it never appeared in the transcript, never survived a
      // reload, and there was no way to answer "has an MCP ever actually run"
      // from the data. Measured 2026-10-23.
      case "build:mcp_tool_call": {
        const tool = str("tool") || "tool";
        const server = str("server");
        closeThinking(sessionId);
        write(sessionId, "tool", server ? `${server}.${tool}` : tool, {
          tool,
          mcp: true,
          ...(server ? { server } : {}),
          label: server ? `Used ${server} — ${tool}` : `Used ${tool}`,
          ok: str("result") !== "error",
        });
        return;
      }

      case "build:complete": {
        closeThinking(sessionId);
        const summary = str("summary");
        const checks = stateFor(sessionId).checks;
        if (summary) {
          write(sessionId, "assistant", summary, {
            hint: str("hint") || undefined,
            ...(checks ? { checks } : {}),
          });
        }
        sessions.delete(sessionId);
        return;
      }

      case "build:failed":
      case "build:error": {
        closeThinking(sessionId);
        write(sessionId, "error", str("error") || str("message") || "This build failed.");
        sessions.delete(sessionId);
        return;
      }

      case "build:cancelled": {
        closeThinking(sessionId);
        write(sessionId, "error", "This build was cancelled.");
        sessions.delete(sessionId);
        return;
      }

      default:
        return;
    }
  } catch (err) {
    // Recording history must never be the reason an event fails to send.
    logger.warn({ sessionId, event, err }, "[history] recorder threw");
  }
}

/** A session's messages, oldest first. */
export async function loadMessages(
  sessionId: string,
): Promise<{ role: Role; content: string; metadata: Record<string, unknown>; createdAt: Date }[]> {
  const rows = await db
    .select({
      role: buildMessages.role,
      content: buildMessages.content,
      metadata: buildMessages.metadata,
      createdAt: buildMessages.createdAt,
    })
    .from(buildMessages)
    .where(eq(buildMessages.sessionId, sessionId))
    .orderBy(buildMessages.seq);
  return rows as { role: Role; content: string; metadata: Record<string, unknown>; createdAt: Date }[];
}

/**
 * The conversation so far for a PROJECT, newest turns last, for a follow-up to
 * read.
 *
 * Per project, not per session, because every prompt opens its own
 * `build_sessions` row while the user sees one continuous thread. A
 * session-scoped history would make every turn the first turn — which is
 * exactly what happened on 2026-12-06: "github pe jao casualloom repo analyz
 * karo" ran seven GitHub calls, and the follow-up "ok again try kare" answered
 * "kis cheez ko retry karna hai — preview, koi button, ya deployment?",
 * because its prompt contained nothing but those five words.
 *
 * The user's own text comes from `build_sessions.prompt`, not from
 * `build_messages`: the prompt is never written as a message row, so a history
 * assembled from messages alone would hold the replies and not the questions.
 *
 * Tool rows are deliberately left out. They store the tool's NAME and nothing
 * else — `github_query`, twelve characters — so including them would spend
 * context on "github_query" seven times and still not say what was found. That
 * is a real gap, recorded in HISTORY.md, not something to paper over here by
 * listing names as though they were evidence.
 */
export async function loadProjectConversation(
  projectId: string,
  opts?: { excludeSessionId?: string; maxTurns?: number; maxChars?: number },
): Promise<ConversationTurn[]> {
  const maxTurns = opts?.maxTurns ?? 6;
  try {
    const sessions = await db
      .select({ id: buildSessions.id, prompt: buildSessions.prompt })
      .from(buildSessions)
      .where(eq(buildSessions.projectId, projectId))
      .orderBy(desc(buildSessions.createdAt))
      .limit(maxTurns + 1);

    const ids = sessions.map((x) => x.id);
    if (ids.length === 0) return [];
    // One query, not one per session: this runs on the hot path of every
    // query turn, and a loop here would add a round trip per turn of history.
    const replies = await db
      .select({
        sessionId: buildMessages.sessionId,
        role: buildMessages.role,
        content: buildMessages.content,
        metadata: buildMessages.metadata,
      })
      .from(buildMessages)
      .where(inArray(buildMessages.sessionId, ids))
      .orderBy(buildMessages.seq);

    const bySession = new Map<string, string[]>();
    const findingsBySession = new Map<string, { tool: string; text: string }[]>();
    for (const r of replies) {
      if (r.role === "assistant") {
        const list = bySession.get(r.sessionId) ?? [];
        list.push(r.content);
        bySession.set(r.sessionId, list);
        continue;
      }
      if (r.role !== "tool") continue;
      // Only rows that carry what the tool FOUND. A row with just the name is
      // skipped rather than listed: "github_query" in a prompt is not
      // evidence, it is noise that reads like evidence.
      const meta = (r.metadata ?? {}) as Record<string, unknown>;
      const text = typeof meta["resultText"] === "string" ? meta["resultText"] : "";
      if (text.trim() === "") continue;
      const list = findingsBySession.get(r.sessionId) ?? [];
      list.push({ tool: r.content, text });
      findingsBySession.set(r.sessionId, list);
    }
    return assembleConversation(
      sessions.map((x) => ({
        id: x.id,
        prompt: x.prompt ?? "",
        assistant: (bySession.get(x.id) ?? []).join("\n"),
        toolFindings: findingsBySession.get(x.id) ?? [],
      })),
      opts,
    );
  } catch (err) {
    // History is an improvement to a reply, never a precondition for one. A
    // database hiccup must not turn a working query turn into a failed one.
    logger.warn({ err, projectId }, "[history] could not load the project conversation; answering without it");
    return [];
  }
}

export interface ConversationTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ConversationSource {
  id: string;
  /** The user's own text for this turn, from `build_sessions.prompt`. */
  prompt: string;
  /** This turn's assistant replies, already joined. May be empty: a turn that
   *  produced no answer still had a question worth remembering. */
  assistant: string;
  /** What this turn's tools actually found, newest-relevant first. Only the
   *  most recent prior turn's are carried into a prompt — see
   *  `assembleConversation`. */
  toolFindings?: { tool: string; text: string }[];
}

/**
 * The pure half: newest-first rows in, oldest-first turns out.
 *
 * Separated from the query so it can be tested without a database, and so the
 * ordering is checked by something other than reading it. Getting the order
 * backwards would not throw, would not fail a type check, and would quietly
 * hand the model the conversation in reverse.
 */
/** At most this many findings travel, and at most this much of each. A prompt
 *  that carries a whole repository scan is a prompt nobody can afford. */
const MAX_CARRIED_FINDINGS = 4;
const FINDING_CHARS = 400;

export function assembleConversation(
  sessions: ConversationSource[],
  opts?: { excludeSessionId?: string; maxTurns?: number; maxChars?: number },
): ConversationTurn[] {
  const maxTurns = opts?.maxTurns ?? 6;
  const maxChars = opts?.maxChars ?? 1200;
  const turns: ConversationTurn[] = [];
  let carriedFindings = false;
  for (const s of sessions) {
    if (opts?.excludeSessionId && s.id === opts.excludeSessionId) continue;
    if (turns.length >= maxTurns * 2) break;
    const pair: ConversationTurn[] = [];
    const prompt = s.prompt.trim();
    if (prompt) pair.push({ role: "user", content: clipTurn(prompt, maxChars) });
    if (s.assistant.trim()) pair.push({ role: "assistant", content: clipTurn(s.assistant, maxChars) });

    // Findings travel for the MOST RECENT prior turn only, and once.
    //
    // This is the half that makes "ok again try kare" able to resume instead
    // of paying for the same seven GitHub calls again. It is capped hard and
    // not carried further back on purpose: older findings describe a
    // repository or a file as it was several turns ago, and presenting stale
    // readings as current is worse than having none. `carriedFindings` is set
    // even when the newest turn HAS none, so an empty newest turn does not
    // silently promote an older turn's findings into the present.
    if (!carriedFindings) {
      carriedFindings = true;
      const found = (s.toolFindings ?? []).filter((x) => x.text.trim() !== "").slice(0, MAX_CARRIED_FINDINGS);
      if (found.length > 0) {
        pair.push({
          role: "assistant",
          content:
            "What my tools found on that turn, so you do not need to run them again:\n" +
            found.map((x) => `- ${x.tool}: ${clipTurn(x.text, FINDING_CHARS)}`).join("\n"),
        });
      }
    }
    // Input is newest-first; the model reads oldest-first.
    if (pair.length > 0) turns.unshift(...pair);
  }
  return turns;
}

function clipTurn(text: string, maxChars: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= maxChars ? t : `${t.slice(0, maxChars)}… [truncated]`;
}
