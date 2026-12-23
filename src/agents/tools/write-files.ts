import { currentProjectFiles, recordProjectFileWrite } from "../file-deletion.js";
import { autoCheckReason } from "../../verify/auto-check.js";
import { writeFilesToSandbox, isTemplateOwnedFile, isUserWorkspace, refusedWorkspaceChanges } from "../../preview/e2b-service.js";
import { USER_FOLDER_NO_PREVIEW, workspaceRefusalText } from "./shared.js";
import { persistFilesAsWritten } from "../../storage/project-files.js";
import type { ToolHandler } from "./registry.js";
import type { ToolExecutionContext } from "../tools.js";
import { noteChurn, noteWrite, pageGateApplies, runPageSweep } from "./shared.js";
export const writeFilesHandler: ToolHandler = async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
  const projectId = ctx.projectId!;

      noteWrite(ctx);
      const raw = Array.isArray(args["files"]) ? (args["files"] as unknown[]) : [];
      const files: Record<string, string> = {};
      for (const entry of raw) {
        if (typeof entry !== "object" || entry === null) continue;
        const e = entry as Record<string, unknown>;
        if (typeof e["path"] === "string" && typeof e["content"] === "string") {
          files[e["path"]] = e["content"];
        }
      }
      if (Object.keys(files).length === 0) {
        return "Error: no valid files provided. Each entry needs a string `path` and string `content`.";
      }

      // Merge into the running set first, then write the WHOLE set. The
      // sandbox's own writer skips template-owned files (package.json,
      // vite.config, etc.) on its own, so the model can't break the scaffold.
      // Recorded BEFORE the write deliberately: if the sandbox write fails,
      // the model still authored this content, and the caller writes the set
      // to disk and pushes it through the normal preview path afterwards.
      // Dropping it on a sandbox hiccup would throw away real work; the model
      // is told about the failure either way and can retry.
      // Refuse template-owned paths here, out loud, instead of accepting them
      // and letting them be dropped further down. A model asked for scroll
      // animations wrote them into src/styles.css, was told "Wrote 2 files",
      // and reported the animations as done — while the file was discarded on
      // the way in and the page never changed. Silent rejection is how an agent
      // ends up honestly describing work that does not exist.
      // Refuse fragments carrying unresolved edit markers. Those belong to the
      // pipeline, where file-parser.ts splices them into the existing file;
      // here the content IS the file, so writing it destroys the real one. The
      // prompt no longer offers markers on this path, but a model can still
      // reach for them, and the cost of being wrong is a working app replaced
      // by a syntax error. build.ts's validateAppTsx refuses the same thing on
      // the pipeline side.
      const marked = Object.keys(files).filter((p) =>
        /\/\/\s*(BEGIN_EDIT|END_EDIT)\b/.test(files[p] ?? ""),
      );
      if (marked.length > 0) {
        return (
          `Nothing was written. ${marked.join(", ")} contained // BEGIN_EDIT or // END_EDIT ` +
          `markers.\n` +
          `write_files replaces a file entirely — nothing splices those markers, so writing a ` +
          `fragment would destroy the rest of the file. Send the COMPLETE content of each file ` +
          `you are changing, every line, including the parts you are not changing.`
        );
      }

      // In the user's own folder there is no template, and their package.json
      // or tsconfig is theirs to change.
      const inUserFolder = isUserWorkspace(projectId);
      const refused = inUserFolder ? [] : Object.keys(files).filter((p) => isTemplateOwnedFile(p));
      for (const p of refused) delete files[p];
      if (Object.keys(files).length === 0) {
        return (
          `Nothing was written. ${refused.join(", ")} ${refused.length === 1 ? "is" : "are"} ` +
          `owned by the project template and cannot be changed.\n` +
          `For custom CSS, create your own stylesheet — e.g. src/app.css — and import it from ` +
          `src/App.tsx. It will be picked up normally. Do not put it in src/styles.css.`
        );
      }

      // Asked BEFORE anything is recorded, so a refused path never enters the
      // build's own record as though it had been written (phase 2, M1).
      if (inUserFolder) {
        const turnedDown = await refusedWorkspaceChanges(projectId, files);
        if (turnedDown.length > 0) return workspaceRefusalText(turnedDown);
      }

      // Measured before the merge, while the previous content is still
      // reachable. A path this build has not seen before counts as created
      // rather than replaced, so a new project does not read as churn.
      for (const [path, content] of Object.entries(files)) {
        const before = currentProjectFiles(ctx.projectFiles, ctx.generatedFiles, ctx.deletedFiles)[path];
        noteChurn(ctx, before ?? "", content, before === undefined ? "created" : "replaced");
      }

      for (const [path, content] of Object.entries(files)) {
        recordProjectFileWrite(path, content, ctx.generatedFiles, ctx.deletedFiles);
      }
      // The sandbox gets the WHOLE project, not just this turn's files. On an
      // edit the model writes only what it changed (correctly — that is what
      // preserves everything else), but the sandbox may be a fresh template,
      // and checking a template with three edited files dropped into it tells
      // the model nothing about the real app. Existing files first so this
      // turn's writes win on any path they both have.
      // In the user's folder, ONLY this turn's files: the rest of the project is
      // already on disk as the user left it, and rewriting it would replace
      // their files with whatever this build happens to hold in memory.
      const toWrite = inUserFolder
        ? files
        : currentProjectFiles(ctx.projectFiles, ctx.generatedFiles ?? files, ctx.deletedFiles);

      let url: string | undefined;
      let writeError: string | undefined;
      try {
        url = await writeFilesToSandbox(projectId, toWrite, ctx.onLog);
      } catch (err) {
        writeError = err instanceof Error ? err.message : String(err);
      }

      // Store them NOW, not at the end of the build. A build that dies partway
      // — the cost ceiling mid-dispatch, a provider error, a restart — used to
      // leave a sandbox full of working files and nothing recoverable. Done
      // even when the sandbox write failed: the model authored this content,
      // and the same reasoning that records it in generatedFiles above applies
      // to keeping it.
      // Not in the user's folder: the folder IS the stored copy.
      if (!inUserFolder) await persistFilesAsWritten(projectId, files);

      if (writeError !== undefined) return `Error writing files: ${writeError}`;

      const note = refused.length > 0
        ? `\nNOT written: ${refused.join(", ")} — owned by the project template. ` +
          `Put custom CSS in your own file (e.g. src/app.css) and import it from src/App.tsx.`
        : "";
      const head =
        `Wrote ${Object.keys(files).length} file(s): ${Object.keys(files).join(", ")}.${note}`;
      if (inUserFolder) return `${head}\n${USER_FOLDER_NO_PREVIEW}`;

      // The page check rides along rather than waiting to be asked.
      //
      // Telling the model to "call check_page" was the whole mechanism before
      // this, and a real build showed what that is worth: three writes and one
      // edit, a single check_page call, and a finishing verdict of "pass" about
      // code three writes older than what shipped. A weaker model is worse
      // still — one spent five rounds without calling the write tool at all.
      // Guidance in a sentence does not survive a long build; the environment
      // doing it does.
      //
      // Fires only when the verdict is missing or stale (see autoCheckReason),
      // so a model that checks after its own writes never pays for this twice.
      return sweepAfterWrite(ctx, projectId, url, head);
    
};

/**
 * What a write returns once the files are in the sandbox: the page sweep when
 * the verdict is missing or stale (autoCheckReason), else the URL alone.
 *
 * Shared by write_files AND edit_file since 2026-12-23. Only write_files ran
 * it before, so a model that repaired a failing page with edit_file — the
 * tool the prompt prefers for a small change — kept a stale FAIL on the
 * record: on a real build it spent two nudge rounds, then rewrote the whole
 * file with write_files just to have it looked at.
 */
export async function sweepAfterWrite(
  ctx: ToolExecutionContext,
  projectId: string,
  url: string | undefined,
  head: string,
): Promise<string> {
  const reason = autoCheckReason(ctx.gateResults);
  // The AUTOMATIC sweep obeys the same rule as the explicit one. Guarding
  // only `check_page` would have left this path running the sweep on a
  // task with no page to open — and this path is the one that actually
  // ran it on 2026-12-05, since the model never asked for it.
  //
  // Note this is checked AFTER the write: `pageGateApplies` reads the
  // files this build has produced, so the write that creates the first
  // page turns the gate on, in the same call.
  if (reason !== null && !pageGateApplies(ctx)) {
    if (ctx.gateResults) {
      ctx.gateResults.checkPage = "not-applicable";
      ctx.gateResults.writesAfterCheckPage = 0;
    }
  } else if (reason !== null) {
    const swept = await runPageSweep(ctx, projectId, reason);
    if ("text" in swept) {
      return `${head}\n\nThe app is running at ${url}. I opened it for you:\n\n${swept.text}`;
    }
    // The sweep could not run — and this branch now carries the CAUSE.
    //
    // It used to be one fixed sentence with nothing in it, which is what
    // `check_page`'s deleted `unavailable` branch existed to avoid: a model
    // told only that a check failed, with no cause, rewrites working files
    // to chase it (bite 32, and `gate-evidence.test.ts` pins this wording).
    // Nothing about the page is verified, and that is said outright rather
    // than left to be inferred from silence.
    return (
      `${head}\nThe app is running at ${url}, but I could not open it, so NOTHING about ` +
      `what it renders has been verified — do not treat this as working.\n` +
      `Why: ${swept.unavailable}\n` +
      `This is infrastructure, not your code: do not rewrite working files to chase it. ` +
      `Ask the server yourself — \`curl -s -o /dev/null -w '%{http_code}' ${url}\` tells ` +
      `you whether anything is listening, and read_logs gives you its own output. If it ` +
      `stays unavailable, say so in your report rather than claiming the page renders.`
    );
  }

  return `${head}\nThe app is running at ${url}.`;
}
