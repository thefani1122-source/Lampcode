import { NOTE_MAX_CHARS, NOTE_MAX_COUNT } from "../build-notes.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";

/**
 * Write down a conclusion so compaction cannot take it away.
 *
 * The handler only records. Getting the note INTO the conversation is the
 * dispatcher's job, because only it can place a text block in the round's user
 * message — see the `buildNotes` drain beside `resultBlocks.push`. Keeping the
 * two apart is deliberate: a handler returns a string, and a string is a tool
 * result, and a tool result is exactly the thing that gets truncated.
 */
export const noteFindingHandler: ToolHandler = async (
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<string> => {
  if (!ctx.buildNotes) {
    // Not a lie about having stored it. A dispatch without the store is one
    // outside the agentic build loop, and saying "recorded" there would be
    // promising a memory that does not exist.
    return (
      "Notes are not available on this kind of run, so nothing was recorded. Keep the finding " +
      "in your written answer instead."
    );
  }

  const finding = typeof args["finding"] === "string" ? args["finding"] : "";
  const tag = typeof args["tag"] === "string" ? args["tag"] : "note";
  const result = ctx.buildNotes.notes.record(ctx.buildNotes.round, tag, finding);

  if (!result.ok) return result.reason;

  ctx.buildNotes.pending.push({ note: result.note, index: result.index });

  const clipNote =
    result.note.clipped > 0
      ? ` It was longer than ${NOTE_MAX_CHARS} characters, so ${result.note.clipped} were clipped off the end — the rest is kept.`
      : "";
  return (
    `Recorded as note #${result.index} (tag "${result.note.tag}"). It will stay readable for the ` +
    `rest of this build even after older tool output is shortened, so you do not need to look ` +
    `this up again.${clipNote} ${NOTE_MAX_COUNT - result.index} note(s) left.`
  );
};
