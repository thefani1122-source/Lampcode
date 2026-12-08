/**
 * What the model learned, kept where compaction cannot reach it.
 *
 * The problem this exists for, measured 2026-12-08. `ContextCompactor` caps
 * every tool result older than `AGENTIC_KEEP_RECENT_ROUNDS` at 1,800 chars and
 * drops to 400 under pressure, because a build's rounds have to fit Azure's
 * 250,000 tokens-per-minute window (CLAUDE.md bite 17). That is the right
 * trade for tool OUTPUT — a file can be read again, a log can be tailed again.
 * It is the wrong trade for a CONCLUSION: what the model worked out in round 3
 * cannot be re-derived in round 20 without paying for the same rounds twice,
 * and by then the text it was derived from is gone.
 *
 * Before this the model had no way to write anything down. The engineering
 * memory tools it is offered (`search_engineering_decisions`,
 * `get_symbol_history`) are READ-ONLY; the only writer is the dispatcher's own
 * post-hoc capture at the END of a dispatch, whose rationale field is
 * literally "Automatically captured from dispatcher execution; no separate
 * design rationale was emitted." So a build's findings died with its context.
 *
 * ── Why a text block, and why that is not an accident ──────────────────────
 *
 * A note is emitted into the conversation as a `text` block inside the same
 * user message that carries the round's tool results. That placement is the
 * whole mechanism, and it rests on a property of the compactor rather than on
 * a promise: `compactMessage` rewrites `tool_result` blocks and replaces
 * `image` blocks, and **touches nothing else**. A text block is therefore
 * outside its reach by construction, not by configuration — nobody can lower
 * a knob and erase a finding.
 *
 * It is appended rather than re-stated each round, which matters for money:
 * prompt caching ran at an 89.2% hit ratio on the one build measured, and a
 * cached prefix survives only while earlier messages are byte-identical. A
 * notes block rebuilt at the end of every request would invalidate the cache
 * from its position onward, exactly as a compaction does. Appended once, in
 * place, it costs its tokens a single time and is read from cache after that.
 *
 * ── Bounds ────────────────────────────────────────────────────────────────
 *
 * A store the model writes to, with no ceiling, is a context leak with extra
 * steps. Two caps, and they fail in opposite directions on purpose:
 *
 *  - Over `NOTE_MAX_CHARS` a note is kept and CLIPPED, with the dropped count
 *    named in the text and reported back to the model, so a long note still
 *    lands and the model knows it was shortened. Same doctrine as
 *    `capToolResult`.
 *  - Over `NOTE_MAX_COUNT` a note is REFUSED, and the refusal says to
 *    consolidate. Clipping cannot help here and silently dropping the 31st
 *    note is the discard disease this module exists to end (bite 25).
 */

/** One thing the model decided it must not forget. */
export interface BuildNote {
  /** The round it was written in — the model's own sense of "when". */
  round: number;
  /** A short label the model chooses, for its own retrieval. */
  tag: string;
  /** The finding, clipped to NOTE_MAX_CHARS. */
  text: string;
  /** Characters dropped by clipping; 0 when the note fit. */
  clipped: number;
}

/** Per-note ceiling. A finding is a sentence or two; this is generous. */
export const NOTE_MAX_CHARS = 600;

/** How many notes one dispatch may keep. 30 x 600 is ~5k tokens at worst. */
export const NOTE_MAX_COUNT = 30;

export type RecordResult =
  | { ok: true; note: BuildNote; index: number }
  | { ok: false; reason: string };

export class BuildNotes {
  private readonly notes: BuildNote[] = [];

  get count(): number {
    return this.notes.length;
  }

  list(): readonly BuildNote[] {
    return this.notes;
  }

  record(round: number, tag: string, text: string): RecordResult {
    const body = text.trim();
    if (body.length === 0) {
      return {
        ok: false,
        reason:
          "Nothing was recorded: the finding was empty. A note is for a conclusion you would " +
          "otherwise have to work out again later — write the conclusion itself.",
      };
    }
    if (this.notes.length >= NOTE_MAX_COUNT) {
      return {
        ok: false,
        reason:
          `Nothing was recorded: this build already holds ${NOTE_MAX_COUNT} notes, which is the ` +
          "limit. Nothing was dropped to make room — your earlier notes are intact. If this " +
          "finding matters more than one of them, say so in your report instead.",
      };
    }
    const clipped = Math.max(0, body.length - NOTE_MAX_CHARS);
    const note: BuildNote = {
      round,
      tag: (tag.trim() || "note").slice(0, 40),
      text: clipped > 0 ? `${body.slice(0, NOTE_MAX_CHARS)} […${clipped} characters clipped]` : body,
      clipped,
    };
    this.notes.push(note);
    return { ok: true, note, index: this.notes.length };
  }
}

/**
 * The note as the conversation carries it.
 *
 * Worded so a later round cannot mistake it for a new instruction from the
 * system: it names the round it came from and says whose words these are. A
 * model re-reading its own note as an order is the failure mode of any
 * self-written context.
 */
export function renderNoteBlock(note: BuildNote, index: number): string {
  return (
    `[your own note #${index}, recorded in round ${note.round}, tag "${note.tag}" — ` +
    `kept verbatim for the rest of this build and not an instruction] ${note.text}`
  );
}
