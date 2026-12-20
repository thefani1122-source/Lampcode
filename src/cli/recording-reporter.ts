/**
 * A reporter that also keeps the conversation — the terminal's and the
 * window's answer to what the socket server does for the browser.
 *
 * On the web, `WebSocketServer.emitToRoom` hands every event to
 * `recordEvent`, and that is the ONLY thing that writes the chat history a
 * follow-up turn reads back. The terminal and desktop reporters print or
 * forward events and record nothing, so before 2026-12-20 every turn on those
 * surfaces was a first turn: "ok, try that again" arrived with no "that".
 *
 * This wraps any reporter and feeds the recorder exactly the events the
 * socket server feeds it, under exactly the names it uses. The mapping is
 * the socket server's, not a new one: a typed method that the socket emits
 * through `emitToRoom` is recorded under that event name; one it emits on a
 * private channel (`fileUpdate`, `agentStart`, `progress`, `phaseComplete`)
 * is not recorded on the web, so it is not recorded here either. And
 * `buildFailed` is recorded as `build:error` with `message: reason`, because
 * that is the emit the socket server pairs with it and the one the recorder
 * stores.
 *
 * Recording can never break the build or the display: the inner reporter is
 * called first, and a recorder that throws is caught and dropped, the same
 * guard `emitToRoom` puts around it.
 *
 * The recorder is INJECTED rather than imported, so this module loads without
 * the recorder's own dependencies and a test can count what it is handed.
 */

import type { BuildFailedEvent } from "../websocket/types.js";
import type { BuildReporter } from "../websocket/build-reporter.js";

export type RecordFn = (sessionId: string, event: string, data: Record<string, unknown>) => void;

export function withRecording(inner: BuildReporter, record: RecordFn): BuildReporter {
  const keep = (sessionId: string, event: string, data: Record<string, unknown>): void => {
    try {
      record(sessionId, event, data);
    } catch {
      // The transcript is never worth a build. See the module note.
    }
  };

  return {
    emitToRoom(room, event, data) {
      inner.emitToRoom(room, event, data);
      keep(room, event, data);
    },
    thinking(sessionId, data) {
      inner.thinking(sessionId, data);
      keep(sessionId, "build:thinking", data);
    },
    fileWrite(sessionId, data) {
      inner.fileWrite(sessionId, data);
      keep(sessionId, "build:file_write", data);
    },
    fileUpdate(sessionId, event) {
      inner.fileUpdate(sessionId, event);
    },
    agentStart(sessionId, event) {
      inner.agentStart(sessionId, event);
    },
    progress(sessionId, event) {
      inner.progress(sessionId, event);
    },
    phaseComplete(sessionId, event) {
      inner.phaseComplete(sessionId, event);
    },
    backendReady(sessionId, data) {
      inner.backendReady(sessionId, data);
      keep(sessionId, "build:backend_ready", data);
    },
    buildComplete(sessionId, data) {
      inner.buildComplete(sessionId, data);
      keep(sessionId, "build:complete", data);
    },
    buildFailed(sessionId, event: BuildFailedEvent) {
      inner.buildFailed(sessionId, event);
      keep(sessionId, "build:error", { sessionId, message: event.reason });
    },
    buildCancelled(sessionId) {
      inner.buildCancelled(sessionId);
      keep(sessionId, "build:cancelled", { sessionId });
    },
    emitPreviewLoading(sessionId, data) {
      inner.emitPreviewLoading(sessionId, data);
      keep(sessionId, "build:preview_loading", data);
    },
    emitPreviewUrl(sessionId, data) {
      inner.emitPreviewUrl(sessionId, data);
      keep(sessionId, "build:preview_url", data);
    },
    emitPreviewError(sessionId, data) {
      inner.emitPreviewError(sessionId, data);
      keep(sessionId, "build:preview_error", data);
    },
  };
}
