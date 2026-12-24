import { currentProjectFile, currentProjectFiles, deletedFileEditMessage } from "../file-deletion.js";
import { writeFilesToSandbox, readProjectFile, isTemplateOwnedFile, isUserWorkspace, refusedWorkspaceChanges } from "../../preview/e2b-service.js";
import { USER_FOLDER_NO_PREVIEW, workspaceRefusalText } from "./shared.js";
import { persistFilesAsWritten } from "../../storage/project-files.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";
import { noteChurn, noteWrite, NOT_READY, isNoSandbox } from "./shared.js";
import { sweepAfterWrite } from "./write-files.js";
export const editFileHandler: ToolHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
  const projectId = ctx.projectId!;

      noteWrite(ctx);
      const path = typeof args["path"] === "string" ? args["path"].trim() : "";
      if (!path) return "Error: `path` is required.";
      if (ctx.deletedFiles?.has(path)) return deletedFileEditMessage(path);
      const edits = parseEdits(args);
      if (typeof edits === "string") return edits;
      const inUserFolder = isUserWorkspace(projectId);
      if (!inUserFolder && isTemplateOwnedFile(path)) {
        return (
          `${path} is owned by the project template and cannot be changed.\n` +
          `For custom CSS, create your own stylesheet — e.g. src/app.css — and import it from ` +
          `src/App.tsx.`
        );
      }

      // Same precedence as read_file: what this turn wrote, then the project as
      // it stood at build start, then the sandbox. Editing anything staler than
      // that would silently undo the model's own previous edit.
      const current =
        currentProjectFile(path, ctx.projectFiles, ctx.generatedFiles, ctx.deletedFiles) ??
        (await readProjectFile(projectId, path).catch((err: unknown) => {
          if (isNoSandbox(err)) return null;
          return undefined;
        }));

      if (current === null) return NOT_READY;
      if (current === undefined) {
        return (
          `Could not read ${path}. Call glob to see what the project actually contains, ` +
          `or use write_files if this file does not exist yet.`
        );
      }

      const applied = applyEdits(current, edits, path);
      if ("refused" in applied) return applied.refused;
      const updated = applied.text;
      // Before anything is recorded: a file that changed on disk since it was
      // read must be read again, not edited from the old copy (phase 2, M1).
      if (inUserFolder) {
        const turnedDown = await refusedWorkspaceChanges(projectId, { [path]: updated });
        if (turnedDown.length > 0) return workspaceRefusalText(turnedDown);
      }
      // Exact here, unlike write_files: only the replaced span changed, so this
      // is the one measurement that cleanly answers whether an edit removed
      // anything or only added.
      for (const e of edits) noteChurn(ctx, e.oldString, e.newString, "edited");
      if (ctx.generatedFiles) ctx.generatedFiles[path] = updated;

      // Write the WHOLE project, as write_files does: the sandbox may be a fresh
      // template, and checking one edited file dropped into it would tell the
      // model nothing about the real app.
      const toWrite = inUserFolder
        ? { [path]: updated }
        : currentProjectFiles(ctx.projectFiles, ctx.generatedFiles ?? { [path]: updated }, ctx.deletedFiles);
      let url: string | undefined;
      let writeError: string | undefined;
      try {
        url = await writeFilesToSandbox(projectId, toWrite, ctx.onLog);
      } catch (err) {
        writeError = err instanceof Error ? err.message : String(err);
      }

      // Same reason as write_files: store the edited file now, so a build that
      // dies later is still recoverable. Only this one file — uploads are
      // upserts keyed on path, so the stored project stays whole.
      if (!inUserFolder) await persistFilesAsWritten(projectId, { [path]: updated });

      if (writeError !== undefined) return `Error writing ${path}: ${writeError}`;
      const done = editedLine(path, edits);
      if (inUserFolder) return `${done}\n${USER_FOLDER_NO_PREVIEW}`;
      // The same page check write_files runs: a fix made with edit_file must
      // be looked at too, or the failing verdict it repaired stays on record.
      return sweepAfterWrite(ctx, projectId, url, done);
    
};


/** At most this many replacements in one call: past it the model is rewriting
 *  the file, which write_files does with less risk. */
export const MAX_EDITS_PER_CALL = 30;

export interface Edit {
  oldString: string;
  newString: string;
}

/**
 * The replacements a call asks for, or the sentence refusing it. One edit
 * (`old_string`/`new_string`) or a list (`edits`), never both — a call that
 * carries both is ambiguous about which the model meant (2026-12-24).
 */
export function parseEdits(args: Record<string, unknown>): Edit[] | string {
  // A model fills EVERY property it is shown (measured 2026-12-24, gpt-6-sol on
  // a real build: `edits: []` beside a real old_string, and `old_string: ""`
  // beside a real list — five rounds refused before it gave up on `edits`). So
  // an empty list and an empty pair are absent; only two forms that BOTH carry
  // content are ambiguous.
  const rawList = args["edits"];
  const list = Array.isArray(rawList) && rawList.length === 0 ? undefined : rawList ?? undefined;
  const filled = (v: unknown): boolean => typeof v === "string" && v !== "";
  const hasSingle = filled(args["old_string"]) || filled(args["new_string"]);
  if (list !== undefined) {
    if (hasSingle) return "Error: pass either `edits` or `old_string`/`new_string`, not both. Nothing was changed.";
    if (!Array.isArray(list) || list.length === 0) return "Error: `edits` must be a non-empty list of { old_string, new_string }. Nothing was changed.";
    if (list.length > MAX_EDITS_PER_CALL) {
      return `Error: ${list.length} edits in one call; at most ${MAX_EDITS_PER_CALL}. For a change that large, write the file whole with write_files. Nothing was changed.`;
    }
    const out: Edit[] = [];
    for (const [i, item] of list.entries()) {
      const o = (item ?? {}) as Record<string, unknown>;
      const e = { oldString: typeof o["old_string"] === "string" ? o["old_string"] : "", newString: typeof o["new_string"] === "string" ? o["new_string"] : "" };
      const bad = checkEdit(e, `edit ${i + 1}: `);
      if (bad !== null) return bad;
      out.push(e);
    }
    return out;
  }
  const e = { oldString: typeof args["old_string"] === "string" ? args["old_string"] : "", newString: typeof args["new_string"] === "string" ? args["new_string"] : "" };
  const bad = checkEdit(e, "");
  return bad ?? [e];
}

function checkEdit(e: Edit, where: string): string | null {
  if (e.oldString === "") {
    return `Error: ${where}\`old_string\` is required and cannot be empty. To create a new file, use write_files instead.`;
  }
  if (e.oldString === e.newString) {
    return `Nothing was changed: ${where}\`old_string\` and \`new_string\` are identical.`;
  }
  return null;
}

/**
 * Applies the edits in order to `text`, each against the text the earlier ones
 * left, and returns the result — or the sentence naming the FIRST edit that
 * could not be placed, in which case nothing at all has changed. All or
 * nothing: a file half-edited by a list whose third entry missed is the worst
 * outcome, because the model believes either all of it or none of it landed.
 */
export function applyEdits(text: string, edits: readonly Edit[], path: string): { text: string } | { refused: string } {
  let out = text;
  const many = edits.length > 1;
  for (const [i, e] of edits.entries()) {
    const which = many ? `edit ${i + 1} of ${edits.length}: ` : "";
    const nothing = many ? " None of the edits were applied." : "";
    const occurrences = out.split(e.oldString).length - 1;
    if (occurrences === 0) {
      return { refused:
        `No change made: ${which}that exact text does not appear in ${path}` +
        (many && i > 0 ? " as the earlier edits left it" : "") +
        `. It must match the file character for character, including indentation and line ` +
        `breaks. Call read_file on ${path} and copy the text from what it returns.${nothing}`,
      };
    }
    if (occurrences > 1) {
      return { refused:
        `No change made: ${which}that text appears ${occurrences} times in ${path}, so it is ` +
        `ambiguous. Include more of the surrounding lines until it identifies exactly one ` +
        `place.${nothing}`,
      };
    }
    // A FUNCTION replacement, not a string one: in String.replace a literal
    // replacement treats $&, $1, $` and $' as substitution patterns, so new
    // text containing them would be silently mangled — and generated code
    // contains them often. Verified: replacing with "[$&]" writes "[1]" the
    // naive way and "[$&]" this way.
    out = out.replace(e.oldString, () => e.newString);
  }
  return { text: out };
}

function editedLine(path: string, edits: readonly Edit[]): string {
  if (edits.length === 1) return `Edited ${path} — ${edits[0]!.newString === "" ? "removed" : "replaced"} 1 occurrence.`;
  return `Edited ${path} — applied ${edits.length} edits.`;
}
