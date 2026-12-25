import { Server, type Namespace } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { type ServerType } from "@hono/node-server";
import { config, ALLOWED_ORIGINS } from "../server/config.js";
import { logger } from "../server/logger.js";
import { createRedis } from "../lib/redis.js";
import { eventBuffer } from "./event-buffer.js";
import { recordEvent } from "./message-recorder.js";
import { type StreamChunk } from "../agents/model-gateway.js";
import { setBuildReporter, type BuildReporter } from "./build-reporter.js";

interface StreamBroadcaster {
  broadcast(sessionId: string, taskId: string, chunk: StreamChunk): void | Promise<void>;
}
import { type AgentTaskType } from "../agents/model-gateway.js";
import { wsAuthMiddleware, wsBuildAuthMiddleware } from "./middleware/auth.js";
import { wsRateLimitMiddleware } from "./middleware/rate-limit.js";
import { registerBuildHandlers } from "./handlers/build-handler.js";
import { registerProjectHandlers } from "./handlers/project-handler.js";
import { registerUserHandlers } from "./handlers/user-handler.js";
import {
  registerInterviewHandlers,
  emitInterviewQuestion,
  emitInterviewContract,
  emitInterviewApproved,
} from "./handlers/interview-handler.js";
import {
  emitBuildStart,
  emitPhaseStart,
  emitCreditBurn,
  emitAgentProgress,
  emitAgentStart,
  emitAgentComplete,
  emitAgentError,
  emitFileUpdate,
  emitProgress,
  emitPhaseComplete,
  emitBuildFailed,
  emitPlanPhaseStart,
  emitVerifyResult,
  emitFixRequired,
  emitDeployStart,
  emitDeployComplete,
} from "./handlers/build-handler.js";
import { emitNotification, emitCreditLow, emitBuildComplete } from "./handlers/user-handler.js";
import { emitMemberJoined, emitSettingsChanged, emitIntegrationConnected } from "./handlers/project-handler.js";
import {
  type SocketData,
  type BuildServerEvents,
  type BuildClientEvents,
  type BuildStartEvent,
  type PhaseStartEvent,
  type CreditBurnEvent,
  type ProjectServerEvents,
  type ProjectClientEvents,
  type UserServerEvents,
  type UserClientEvents,
  type AgentStartEvent,
  type AgentCompleteEvent,
  type AgentErrorEvent,
  type ProgressEvent,
  type PhaseCompleteEvent,
  type BuildFailedEvent,
  type FileUpdateEvent,
  type PlanPhaseStartEvent,
  type VerifyResultEvent,
  type FixRequiredEvent,
  type DeployStartEvent,
  type DeployCompleteEvent,
  type MemberJoinedEvent,
  type SettingsChangedEvent,
  type IntegrationConnectedEvent,
  type NotificationEvent,
  type CreditLowEvent,
  type BuildCompleteEvent,
  type InterviewServerEvents,
  type InterviewClientEvents,
  type InterviewQuestionEvent,
  type InterviewContractEvent,
  type InterviewApprovedEvent,
} from "./types.js";

// ── Namespace type aliases ────────────────────────────────────────────────────

type BuildNsp = Namespace<BuildClientEvents, BuildServerEvents, object, SocketData>;
type ProjectNsp = Namespace<ProjectClientEvents, ProjectServerEvents, object, SocketData>;
type UserNsp = Namespace<UserClientEvents, UserServerEvents, object, SocketData>;
type InterviewNsp = Namespace<InterviewClientEvents, InterviewServerEvents, object, SocketData>;

// ── WebSocketServer ───────────────────────────────────────────────────────────

// How long buffered build events live so late-joining clients can replay them.
const BUFFER_TTL_SECONDS = 3600; // 1 hour

/**
 * `implements BuildReporter` is not decoration. The build pipeline talks to
 * this class through that interface (`src/websocket/build-reporter.ts`), and a
 * second implementation renders the same events to a terminal. Declaring it
 * here means the compiler fails the day one of those 14 signatures drifts,
 * instead of the terminal surface silently losing an event.
 */
export class WebSocketServer implements BuildReporter {
  private readonly io: Server;
  private readonly buildNsp: BuildNsp;
  private readonly projectNsp: ProjectNsp;
  private readonly userNsp: UserNsp;
  private readonly interviewNsp: InterviewNsp;
  // Dedicated connection for buffering build events (separate from the adapter pub/sub).

  /** `origins` defaults to ALLOWED_ORIGINS — the same array the HTTP CORS
   *  middleware matches. The desktop engine passes its own loopback origin. */
  constructor(
    httpServer: ServerType,
    opts: {
      readonly origins?: readonly string[];
      /** False for one process with no Redis: the desktop engine. */
      readonly redisAdapter?: boolean;
    } = {},
  ) {
    const origins = [...(opts.origins ?? ALLOWED_ORIGINS)];
    this.io = new Server(httpServer, {
      cors: {
        origin: origins,
        credentials: true,
      },
      // Ping every 25s, disconnect if no pong within 20s
      pingInterval: 25_000,
      pingTimeout: 20_000,
      // Allow 1MB payloads (for file content chunks)
      maxHttpBufferSize: 1e6,
    });

    // ── Redis adapter — required for multi-instance deployments ──────────────
    // Each call creates a dedicated connection; ioredis handles reconnection.
    // These two MUST keep ioredis's offline queue, unlike every other client in
    // the app. RedisAdapter's constructor calls subClient.psubscribe() straight
    // away, before the socket has finished opening, and does not handle the
    // resulting promise — with the queue disabled that rejection is unhandled
    // and takes the process down on boot, in a restart loop. Queueing that one
    // subscribe until the connection is up is exactly what the queue is for.
    //
    // Switched off by SOCKETIO_REDIS_ADAPTER=false on a single-instance
    // deployment, where it buys nothing and costs one Redis PUBLISH per emit —
    // and this server streams model output over the socket, so one build is
    // thousands of publishes. Against a Redis billed per command that is the
    // difference between a free tier lasting a month and lasting a week.
    if (opts.redisAdapter === false) {
      logger.info("Socket.IO in-memory adapter — one process on this machine, no Redis.");
    } else if (config.SOCKETIO_REDIS_ADAPTER) {
      try {
        const pubClient = createRedis({ enableOfflineQueue: true });
        const subClient = createRedis({ enableOfflineQueue: true });
        this.io.adapter(createAdapter(pubClient, subClient));
        logger.info("Socket.IO Redis adapter attached");
      } catch (err) {
        logger.warn({ err }, "Socket.IO Redis adapter failed to attach — falling back to in-memory adapter");
      }
    } else {
      // Said out loud rather than inferred from silence: this is correct for
      // one instance and WRONG for two, and the log is the only place anyone
      // would find out which one is running.
      logger.info(
        "Socket.IO Redis adapter disabled (SOCKETIO_REDIS_ADAPTER=false) — in-memory adapter. " +
        "Correct for a single instance; a second replica would not receive these broadcasts.",
      );
    }

    // ── Namespaces ────────────────────────────────────────────────────────────
    // Build uses root namespace (/) so frontend can connect without a path prefix.
    this.buildNsp = this.io.of("/") as BuildNsp;
    this.projectNsp = this.io.of("/project") as ProjectNsp;
    this.userNsp = this.io.of("/user") as UserNsp;
    this.interviewNsp = this.io.of("/interview") as InterviewNsp;

    // ── Auth + rate-limit middleware per namespace ─────────────────────────────
    // All namespaces require a valid JWT — the build namespace uses its own
    // auth middleware so it can embed a 401 code that the client can distinguish
    // from the 403 emitted when a user tries to join a session they don't own.
    // Socket.io middleware types use `any` internally; cast is unavoidable
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.buildNsp.use(wsBuildAuthMiddleware as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.buildNsp.use(wsRateLimitMiddleware as any);
    for (const nsp of [this.projectNsp, this.userNsp, this.interviewNsp]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      nsp.use(wsAuthMiddleware as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      nsp.use(wsRateLimitMiddleware as any);
    }

    registerBuildHandlers(this.buildNsp);
    registerProjectHandlers(this.projectNsp);
    registerUserHandlers(this.userNsp);
    registerInterviewHandlers(this.interviewNsp);

    logger.info("WebSocket server initialised (namespaces: / /project /user /interview)");
  }

  // ── Direct session emit ───────────────────────────────────────────────────────

  emitToSession(sessionId: string, event: string, data: Record<string, unknown>): void {
    this.io.to(sessionId).emit(event, data);
  }

  // Emit to a literal room name — used for bare sessionId rooms joined via 'join' event
  emitToRoom(room: string, event: string, data: Record<string, unknown>): void {
    this.io.to(room).emit(event, data);

    // Durable chat history. The room IS the sessionId for build events, and
    // every emitter funnels through here, so this is the one place that sees
    // the whole conversation. Guarded because a build must not fail over its
    // own transcript.
    try {
      recordEvent(room, event, data);
    } catch (err) {
      logger.warn({ room, event, err }, "Failed to record build message");
    }

    // Buffer the event so a client that connects/refreshes AFTER it fired can
    // replay the build via build-handler.ts replayBuffer().
    // Format MUST match replayBuffer: { type, payload }. It reads with
    // lrange(key, 0, -1), so we rpush to keep chronological (oldest→newest) order
    // — lpush would replay events in reverse and break file_write→complete ordering.
    void eventBuffer()
      .append(room, JSON.stringify({ type: event, payload: data, timestamp: Date.now() }), BUFFER_TTL_SECONDS)
      .catch((err) => logger.warn({ err, room, event }, "Failed to buffer build event"));
  }

  emitToUser(userId: string, event: string, data: Record<string, unknown>): void {
    this.io.to(`user:${userId}`).emit(event, data);
  }

  emitToProject(projectId: string, event: string, data: Record<string, unknown>): void {
    this.io.to(`project:${projectId}`).emit(event, data);
  }

  // ── E2B preview events (fullstack builds) ───────────────────────────────────

  /**
   * `timeoutMs` is the server's own budget for getting the preview up, so the
   * client can show a deadline that matches reality instead of guessing. The
   * client falls back to 120 s when it is absent, which was every emit until
   * 2026-12-08 — so on Next.js the client gave up before the server had.
   * Optional because the field is advisory: a client that ignores it still works.
   */
  emitPreviewLoading(sessionId: string, data: { sessionId: string; timeoutMs?: number }): void {
    this.emitToRoom(sessionId, "build:preview_loading", data);
  }

  emitPreviewUrl(sessionId: string, data: { sessionId: string; url: string }): void {
    this.emitToRoom(sessionId, "build:preview_url", data);
  }

  emitPreviewError(sessionId: string, data: { sessionId: string; message: string }): void {
    this.emitToRoom(sessionId, "build:preview_error", data);
  }

  // ── Fast-build progress events (fullstack + frontend builds) ────────────────

  thinking(
    sessionId: string,
    data: { text: string; sessionId: string; internal?: boolean },
  ): void {
    this.emitToRoom(sessionId, "build:thinking", data);
  }

  fileWrite(sessionId: string, data: { path: string; isBackend: boolean; sessionId: string }): void {
    this.emitToRoom(sessionId, "build:file_write", data);
  }

  backendReady(
    sessionId: string,
    data: {
      sessionId: string;
      files: Record<string, string>;
      backendFileCount: number;
      note: string;
    },
  ): void {
    this.emitToRoom(sessionId, "build:backend_ready", data);
  }

  buildComplete(
    sessionId: string,
    data: {
      sessionId: string;
      files: Record<string, string>;
      backendFiles: Record<string, string>;
      backendFileCount: number;
      previewUrl: string | null;
      totalFiles: number;
      summary?: string;
      hint?: string;
    },
  ): void {
    this.emitToRoom(sessionId, "build:complete", data);
  }

  // ── StreamBroadcaster implementation ────────────────────────────────────────

  /**
   * Returns a StreamBroadcaster that can be passed into AgentDispatcher so
   * each SSE chunk is forwarded to all sockets watching the session.
   */
  makeStreamBroadcaster(agentType: AgentTaskType = "backend"): StreamBroadcaster {
    const nsp = this.buildNsp;
    const resolvedAgentType = agentType;
    return {
      broadcast(sessionId: string, taskId: string, chunk: StreamChunk): void {
        emitAgentProgress(nsp, sessionId, {
          taskId,
          sessionId,
          agentType: resolvedAgentType,
          chunk,
          tokensUsed: 0,
          timestamp: new Date().toISOString(),
        });
      },
    };
  }

  // ── Build events ─────────────────────────────────────────────────────────────

  buildStart(sessionId: string, event: BuildStartEvent): void {
    emitBuildStart(this.buildNsp, sessionId, event);
  }

  phaseStart(sessionId: string, event: PhaseStartEvent): void {
    emitPhaseStart(this.buildNsp, sessionId, event);
  }

  creditBurn(sessionId: string, event: CreditBurnEvent): void {
    emitCreditBurn(this.buildNsp, sessionId, event);
  }

  agentStart(sessionId: string, event: AgentStartEvent): void {
    emitAgentStart(this.buildNsp, sessionId, event);
  }

  agentProgress(sessionId: string, taskId: string, agentType: AgentTaskType, chunk: StreamChunk, tokensUsed: number): void {
    emitAgentProgress(this.buildNsp, sessionId, {
      taskId,
      sessionId,
      agentType,
      chunk,
      tokensUsed,
      timestamp: new Date().toISOString(),
    });
  }

  agentComplete(sessionId: string, event: AgentCompleteEvent): void {
    emitAgentComplete(this.buildNsp, sessionId, event);
  }

  agentError(sessionId: string, event: AgentErrorEvent): void {
    emitAgentError(this.buildNsp, sessionId, event);
  }

  fileUpdate(sessionId: string, event: FileUpdateEvent): void {
    emitFileUpdate(this.buildNsp, sessionId, event);
  }

  progress(sessionId: string, event: ProgressEvent): void {
    emitProgress(this.buildNsp, sessionId, event);
  }

  phaseComplete(sessionId: string, event: PhaseCompleteEvent): void {
    emitPhaseComplete(this.buildNsp, sessionId, event);
  }

  buildFailed(sessionId: string, event: BuildFailedEvent): void {
    emitBuildFailed(this.buildNsp, sessionId, event);
    // The typed "build_failed" event above is for internal/replay consumers,
    // but the frontend workspace only listens for the colon-namespaced
    // "build:error". Emit both so a failed build actually surfaces to the user
    // instead of leaving the UI hung in the "building" state.
    this.emitToRoom(sessionId, "build:error", { sessionId, message: event.reason });
  }

  buildCancelled(sessionId: string): void {
    this.emitToRoom(sessionId, "build:cancelled", { sessionId });
  }

  planPhaseStart(sessionId: string, event: PlanPhaseStartEvent): void {
    emitPlanPhaseStart(this.buildNsp, sessionId, event);
  }

  verifyResult(sessionId: string, event: VerifyResultEvent): void {
    emitVerifyResult(this.buildNsp, sessionId, event);
  }

  fixRequired(sessionId: string, event: FixRequiredEvent): void {
    emitFixRequired(this.buildNsp, sessionId, event);
  }

  deployStart(sessionId: string, event: DeployStartEvent): void {
    emitDeployStart(this.buildNsp, sessionId, event);
  }

  deployComplete(sessionId: string, event: DeployCompleteEvent): void {
    emitDeployComplete(this.buildNsp, sessionId, event);
  }

  // ── Project events ────────────────────────────────────────────────────────

  memberJoined(projectId: string, event: MemberJoinedEvent): void {
    emitMemberJoined(this.projectNsp, projectId, event);
  }

  settingsChanged(projectId: string, event: SettingsChangedEvent): void {
    emitSettingsChanged(this.projectNsp, projectId, event);
  }

  integrationConnected(projectId: string, event: IntegrationConnectedEvent): void {
    emitIntegrationConnected(this.projectNsp, projectId, event);
  }

  // ── User events ───────────────────────────────────────────────────────────

  notify(userId: string, event: NotificationEvent): void {
    emitNotification(this.userNsp, userId, event);
  }

  creditLow(userId: string, event: CreditLowEvent): void {
    emitCreditLow(this.userNsp, userId, event);
  }

  notifyBuildComplete(userId: string, event: BuildCompleteEvent): void {
    emitBuildComplete(this.userNsp, userId, event);
  }

  // ── Interview events ──────────────────────────────────────────────────────

  emitInterviewQuestion(sessionId: string, event: InterviewQuestionEvent): void {
    emitInterviewQuestion(this.interviewNsp, sessionId, event);
  }

  emitInterviewContract(sessionId: string, event: InterviewContractEvent): void {
    emitInterviewContract(this.interviewNsp, sessionId, event);
  }

  emitInterviewApproved(sessionId: string, event: InterviewApprovedEvent): void {
    emitInterviewApproved(this.interviewNsp, sessionId, event);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /** Gracefully close all connections. */
  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.io.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    logger.info("WebSocket server closed");
  }

  /** Number of connected sockets across all namespaces. */
  async connectedCount(): Promise<number> {
    const sockets = await this.io.fetchSockets();
    return sockets.length;
  }
}

// ── Singleton ─────────────────────────────────────────────────────────────────

let _wsServer: WebSocketServer | null = null;

export function createWebSocketServer(
  httpServer: ServerType,
  opts: { readonly origins?: readonly string[]; readonly redisAdapter?: boolean } = {},
): WebSocketServer {
  if (_wsServer !== null) {
    logger.warn("WebSocketServer already initialised — returning existing instance");
    return _wsServer;
  }
  _wsServer = new WebSocketServer(httpServer, opts);
  // Registered HERE, beside the assignment, and deliberately not in index.ts or
  // in a boot step that someone has to remember. A build pipeline whose events
  // go nowhere still builds and says nothing, which is the quietest failure
  // this product can have, so the registration must not be a separate thing to
  // forget. `scripts/build-reporter.test.ts` fails if these two are ever split.
  setBuildReporter(_wsServer);
  return _wsServer;
}

// `getWebSocketServer()` lived here until 2026-12-17 and is DELETED, not kept as
// a convenience. It THREW when no server existed, and twelve call sites in the
// tool layer used it without a try/catch — so on any surface that is not the HTTP
// server (the CLI, a test, a headless run) an attempt to report progress killed
// the build it was reporting on. Reach for `buildReporter()` in
// `./build-reporter.js` instead: it returns null, which every caller already
// handles, because "nobody is listening" is a normal state and not an error.
// Keeping a throwing accessor around would mean the next caller reintroduces the
// bug by picking the obvious-looking name (bite 23: guard every caller).

export type { AgentTaskType };
