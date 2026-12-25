/**
 * view_image — look at an image file in the user's own folder (2026-12-24).
 *
 * On the terminal the person says "make it look like design.png" or "the
 * screenshot shows the bug", and read_file hands the model the bytes as
 * mojibake. This reads the file and attaches it the way look_at_page attaches
 * a screenshot: through `pendingImages`, as an image block in the next message.
 *
 * What it will not do, each for a reason:
 *  - leave the project folder — the path is resolved and its REAL path (after
 *    symlinks) must still be inside it, because this is the user's machine;
 *  - trust the extension — the first bytes must say PNG, JPEG, GIF or WebP, and
 *    the media type sent is the one the bytes say, so a renamed file is refused
 *    rather than sent under a type the provider then rejects;
 *  - send a file over IMAGE_MAX_BYTES, which is the smallest provider limit;
 *  - run at all when the model cannot take images (visionSupported): the
 *    dispatcher does not offer it then, and this refuses for the race.
 */
import { realpath, stat, open } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { userWorkspaceDir } from "../../preview/e2b-service.js";
import { stateDirs } from "../../preview/project-state.js";
import { visionSupported, visionUnavailableReason } from "../vision.js";
import type { ToolHandler } from "./registry.js";

/** Anthropic's per-image limit, the smaller of the two providers here. */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** The media type the first bytes declare, or null for anything else. */
export function sniffImageType(head: Uint8Array): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  const b = (i: number): number => head[i] ?? -1;
  if (b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47 && b(4) === 0x0d && b(5) === 0x0a && b(6) === 0x1a && b(7) === 0x0a) return "image/png";
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return "image/jpeg";
  if (b(0) === 0x47 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x38) return "image/gif";
  if (b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46 && b(8) === 0x57 && b(9) === 0x45 && b(10) === 0x42 && b(11) === 0x50) return "image/webp";
  return null;
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" ? false : !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..");
}

export const viewImageHandler: ToolHandler = async (args, ctx) => {
  const path = typeof args["path"] === "string" ? args["path"].trim() : "";
  if (path === "") return "Error: `path` is required — the image's path inside the project.";
  if (!visionSupported()) return `Error: cannot look at images here: ${visionUnavailableReason()}.`;
  const root = ctx.projectId ? userWorkspaceDir(ctx.projectId) : null;
  if (root === null) return "Error: view_image reads the project folder on this machine, and there is none in this turn.";
  if (!ctx.pendingImages) return "Error: images cannot be attached in this dispatch.";

  let realRoot: string;
  let real: string;
  try {
    realRoot = await realpath(root);
    real = await realpath(resolve(root, path));
  } catch {
    return `Error: ${path} does not exist. Call glob to see what the project contains.`;
  }
  // The project, or the folder's scratch directory outside it — where a
  // screenshot belongs, so the person's folder never collects them.
  const scratch = await realpath(stateDirs.scratch(root)).catch(() => null);
  if (!inside(realRoot, real) && !(scratch !== null && inside(scratch, real))) {
    return `Error: ${path} is outside the project folder and its scratch folder, so it was not read.`;
  }

  const info = await stat(real);
  if (!info.isFile()) return `Error: ${path} is not a file.`;
  if (info.size > IMAGE_MAX_BYTES) {
    return `Error: ${path} is ${(info.size / 1024 / 1024).toFixed(1)} MB; an image can be at most ${IMAGE_MAX_BYTES / 1024 / 1024} MB. Ask the person for a smaller copy.`;
  }
  const handle = await open(real, "r");
  let bytes: Buffer;
  try {
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const mediaType = sniffImageType(bytes.subarray(0, 12));
  if (mediaType === null) {
    return `Error: ${path} is not a PNG, JPEG, GIF or WebP image (judged by its contents, not its name), so it was not attached.`;
  }
  ctx.pendingImages.value.push({ mediaType, dataBase64: bytes.toString("base64"), label: `${path} from the project folder` });
  return `Attached ${path} (${mediaType}, ${Math.round(info.size / 1024)} KB) — it is in the next message.`;
};
