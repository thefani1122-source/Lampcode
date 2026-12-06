import type { Context } from "hono";
import { AppError } from "../middleware/error-handler.js";

/**
 * Read a JSON request body with a hard ceiling on its size.
 *
 * `c.req.json()` has no ceiling, so a route that uses it accepts whatever the
 * client sends. This reads into ONE fixed-size buffer and stops the stream the
 * moment it would overflow, which also covers a chunked request that declares
 * no `content-length` — the header check alone is advisory, since the client
 * writes it.
 *
 * Lifted out of `skills.ts`, where it was module-private, when the plugin and
 * tool routes needed the same guarantee. The wording of the 413 is a parameter
 * because the message belongs to the route, not to the reader.
 */
export async function readBoundedJson(
  c: Context,
  maxBytes: number,
  tooLargeMessage = "Request body is too large.",
  tooLargeCode = "REQUEST_TOO_LARGE",
): Promise<unknown> {
  const declaredLength = Number(c.req.header("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new AppError(413, tooLargeMessage, tooLargeCode);
  }

  const body = c.req.raw.body;
  if (!body) throw new AppError(400, "Invalid JSON body.", "VALIDATION_ERROR");

  const buffer = new Uint8Array(maxBytes);
  let totalBytes = 0;
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (totalBytes + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AppError(413, tooLargeMessage, tooLargeCode);
      }
      buffer.set(value, totalBytes);
      totalBytes += value.byteLength;
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(400, "Could not read the JSON request body.", "VALIDATION_ERROR");
  } finally {
    reader.releaseLock();
  }

  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, totalBytes));
    return JSON.parse(json) as unknown;
  } catch {
    throw new AppError(400, "Invalid JSON body.", "VALIDATION_ERROR");
  }
}
