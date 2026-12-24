import { writeFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
// Narrowed 2026-12-17 from `WebSocketServer` to `BuildReporter`. This module
// uses exactly one member of it (`emitToRoom`, below), so asking for the whole
// socket server was asking for 38 methods it never calls — and, worse, tying a
// stream handler that is pure output to socket.io. Nullable because a terminal
// surface or a headless run has no reporter at all and must still stream.
import type { BuildReporter } from "../websocket/build-reporter.js"
import type { StreamChunk } from "./model-gateway.js"
import type { UsageCategory } from "../db/schema.js"
import { parseFilesFromContent } from "./file-parser.js"
import { narrateTool } from "./tool-narration.js"
import { PseudoToolFilter } from "./pseudo-tools.js"
import { ReasoningRouter } from "./reasoning-router.js"

// Re-export so dispatcher.ts can still do:
//   import { type StreamChunk as HandlerStreamChunk } from "./stream-handler.js"
export type { StreamChunk }

export interface StreamResult {
  content: string
  inputTokens: number
  /** Part of inputTokens the provider served from its own cache. */
  cachedInputTokens: number
  /** Whether the provider reported a cached-token figure at all. A zero with
   *  this false means "unknown", not "nothing was cached". */
  cacheFigureReported: boolean
  /** Prompt tokens written INTO the provider's cache, billed above the normal
   *  input rate. Zero on providers that do not charge for a cache write. */
  cacheWriteTokens: number
  outputTokens: number
  stopReason?: string | undefined
  toolCalls: Array<{ id: string; name: string; arguments: string }>
  /** The provider's own reasoning objects from THIS round, in order, to be
   *  replayed in the next request. Opaque and never read here. Always empty on
   *  the Chat Completions and Anthropic paths, which produce no such items —
   *  so the tool loop needs no knowledge of which transport ran. */
  reasoningItems: unknown[]
  mcpToolCalls: Array<{ id: string; name: string; serverName: string; isError: boolean }>
  /** The model's turn as it originally wrote it — reasoning tags included —
   *  for the tool loop's conversation history. MiniMax's M-series requires the
   *  interleaved thinking to be preserved across rounds; sending the split
   *  content back quietly degraded every round after the first. */
  historyText: string
  /** Tool names the model TYPED as text instead of calling. Empty is the normal
   *  case; non-empty means a round produced pseudo-tool markup, which was kept
   *  out of the user's chat and is a lost round. See pseudo-tools.ts. */
  pseudoToolNames: string[]
}

/** True for prose that is really structured data for the system: an object or
 *  array opening the piece, or a JSON object literal embedded in it. The
 *  caller of build:message is a person; a machine-shaped plan is not speech. */
function looksStructured(s: string): boolean {
  const trimmed = s.trimStart()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return true
  return /\{"|\[\{/.test(s)
}

export async function handleAgentStream(
  generator: AsyncGenerator<StreamChunk>,
  opts: {
    sessionId: string
    agentType: string
    taskId: string
    outputPath: string
    wsServer: BuildReporter | null
    /** Which dispatch this is, billing's own label for it. Deliberately
     *  REQUIRED rather than optional: narration is decided from it (see
     *  NARRATING_USAGE_CATEGORIES below), and an absent value would be a
     *  third state nobody chose — a new caller would silently inherit
     *  whatever the default happened to be. Typecheck makes every caller
     *  say which kind of dispatch it is running. */
    usageCategory: UsageCategory
    /** A research sub-dispatch (tools/research.ts): its prose is a report to
     *  the agent that asked, never the user's chat. */
    silent?: boolean
  }
): Promise<StreamResult> {
  const { sessionId, agentType, taskId, outputPath, wsServer, usageCategory } = opts
  const silent = opts.silent === true
  let fullContent = ""
  let inputTokens = 0
  let cachedInputTokens = 0
  let cacheFigureReported = false
  let cacheWriteTokens = 0
  let outputTokens = 0
  let stopReason: string | undefined

  // Accumulates every file emitted via build:file_write so build:complete
  // can hand the full Record<string, string> to the frontend in one shot.
  const filesMap = new Map<string, string>()

  // Accumulates every tool_use block the model requested this turn, so the
  // caller (dispatcher.ts's tool loop) can execute them and continue the
  // conversation. Empty when tools weren't offered or none were called.
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = []
  const reasoningItems: unknown[] = []

  // MCP tool calls are already fully resolved (request + result) by the time
  // they reach us — nothing for the caller to execute, just observe.
  const mcpToolCalls: Array<{ id: string; name: string; serverName: string; isError: boolean }> = []

  // All build: events go to the BARE sessionId room so the frontend receives
  // them after: socket.emit('join', sessionId)  →  socket.join(sessionId)
  const emit = (event: string, data: Record<string, unknown>): void =>
    wsServer?.emitToRoom(sessionId, event, data)

  /**
   * Passes that produce structured data for the system, not reasoning a person
   * should watch.
   *
   * These dispatch on the USER'S sessionId — they have to, for cost attribution
   * and logging — so every token they stream landed in the user's chat as
   * "thinking". Observed in production 2026-10-14: a notes-app build opened with
   *
   *     { "criteria": [ { "text": "User can create new notes", "kind": …
   *
   * sitting in the THOUGHTS panel. That is the acceptance pass talking to the
   * audit, rendered as though the builder were thinking out loud in JSON.
   *
   * Narration exists to show what the BUILD agent is doing. `frontend`,
   * `backend` and `fix` are that agent; the rest are plumbing, and their
   * results already reach the user through their own formatters —
   * `formatCriteriaForUser` and `formatAuditForUser` — written in the user's
   * words rather than the model's raw output.
   *
   * `planning` was listed as a build agent here and left out of the set below,
   * and that was wrong for the same reason the other three are in it: the
   * planning prompt says "Output ONLY this JSON object", so narrating it puts
   *
   *     { "summary": "A minimal B2B SaaS starter...", "approach": [ ...
   *
   * in the chat, which is the identical failure this comment was written about.
   * It stayed hidden while planning ran on perhaps one build in five; making
   * every build plan (2026-10-23) put it in front of every user at once. The
   * user already gets a written line for this pass — "Planning the file
   * layout…", then the plan's own summary — so nothing is lost by silencing it.
   */
  const SILENT_AGENT_TYPES = new Set(["acceptance", "audit", "review", "planning"])

  /**
   * And the agentType is not enough on its own, because the REPAIR LOOPS wear
   * the build agent's own type.
   *
   * Every deterministic repair dispatch in build.ts — the missing-files retry,
   * the syntax-and-orphan pass, the security fix, the backend-crash fix, the
   * typecheck fix, the browser-render fix, and the dispatcher's own
   * empty-output retry — runs as `agentType: "frontend"`, identical to the
   * build itself. The only thing that tells them apart is `usageCategory`.
   * So the set above could not see them, and their raw prose went into the
   * user's chat as though the builder were talking to the user:
   *
   *     "These files require the project's Supabase SSR dependency"
   *     "The three named imports are unused in the file contents you supplied"
   *     "No files need changing, so there are no corrected files to return"
   *
   * That is the model answering an internal prompt the user never saw, and the
   * last line reads to a user as "I did nothing" at the end of a build that
   * in fact succeeded. Reported from the product on 2026-12-08.
   *
   * This is an ALLOW-LIST, not another entry on the deny-list above, and that
   * direction is the whole point. `SILENT_AGENT_TYPES` has been patched one
   * entry at a time — read the comment above: `planning` was only added after
   * it put `{ "summary": ...` in front of every user — because a deny-list
   * makes "narrate this to the customer" the default for anything new. With an
   * allow-list a repair loop added next year is silent until someone decides
   * otherwise, and the failure mode flips from "internal chatter leaked into
   * the product" to "some prose was not shown", which is the one to prefer.
   *
   * `UsageCategory` is a closed pg enum, so the eight members are all there
   * are: `build` and the seven repair loops. A dispatch that sets nothing
   * lands on `"build"` in the dispatcher (the query path, the classifier, the
   * planner, the audit) and keeps narrating — the plumbing among those is
   * already silenced by agentType above, so the two gates compose rather than
   * overlap.
   */
  const NARRATING_USAGE_CATEGORIES = new Set<UsageCategory>(["build"])

  const narrate = (event: string, data: Record<string, unknown>): void => {
    if (silent) return
    if (SILENT_AGENT_TYPES.has(agentType)) return
    if (!NARRATING_USAGE_CATEGORIES.has(usageCategory)) return
    emit(event, data)
  }

  let codeStarted = false
  let chunkCount = 0
  let contentChunkCount = 0
  let lastEmittedWritingFile = ""
  let lastFenceCount = 0

  // Lovable-style interleaving: prose the model writes OUTSIDE its code fences
  // is speech for the user, not file content. It streams to the chat as
  // build:message deltas, in between the tool rows — the channel that used to
  // carry only the closing summary. Fence parity over the round decides the
  // mode (odd total = inside a fence, even = prose), recomputed from
  // fullContent on every chunk so a fence split across chunk boundaries still
  // lands in the right mode. Three characters are held back on every prose
  // chunk: a fence boundary can straddle chunks, and the held tail is dropped
  // the moment code mode begins, so fence syntax never leaks into the chat as
  // a message.
  //
  // Prose is NOT streamed word-by-word. It is buffered to the nearest sentence
  // or line and checked before it goes out, because `content` has a second
  // face: pre-code planning prose that is really structured data for the
  // system (seen in production 2026-10-14 — `{ "criteria": [...]` in the
  // thoughts panel). A prose piece that opens with `{` / `[` or contains a
  // JSON object start is suppressed, and the rest of that prose run goes
  // quiet with it: the user reads sentences, never a half-parsed plan.
  let proseHeld: string | null = null
  let proseBuf = ""
  let proseEmitting = false
  let proseSuppressed = false

  // Tool-call syntax the model types instead of calling. Filtered on the way
  // to the chat, never on the way into fullContent: the raw output is still
  // written to disk for replay, and the parser must see exactly what arrived.
  const pseudoFilter = new PseudoToolFilter()
  const pseudoReasoning = new PseudoToolFilter()

  // Every chunk passes through the router: it is the single place that
  // decides reasoning vs content, whatever shape the provider delivered.
  const reasoningRouter = new ReasoningRouter()

  // ── Kick off with an immediate progress message so the chat panel isn't blank
  narrate("build:thinking", {
    text: "Understanding your request",
    sessionId,
    internal: true,
  })

  // The content pipeline, applied to every CONTENT piece the router returns
  // (a chunk may carry several: tagged reasoning split out of the middle).
  const handleContentText = (text: string): void => {
    if (!text) return
    fullContent += text
    contentChunkCount++
    console.log(`[stream] content chunk #${contentChunkCount}, len=${text.length}, total=${fullContent.length}`)

    if (!codeStarted && (/```/.test(fullContent) || /^#{1,4}\s+\S+\.\w{1,10}\s*$/m.test(fullContent))) {
      codeStarted = true
    }

    // Keep parsing typed tool syntax for diagnostics, but do not expose
    // model planning prose as if it were a progress report.
    pseudoFilter.push(text)

    if (codeStarted) {
      // Detect file transitions — scan only when fence count may have changed.
      const fenceMatches = [...fullContent.matchAll(/```filename:([^\n]+)/g)]
      if (fenceMatches.length > lastFenceCount) {
        lastFenceCount = fenceMatches.length
        const capturedFile = fenceMatches[fenceMatches.length - 1]?.[1]?.trim()
        if (capturedFile && capturedFile !== lastEmittedWritingFile) {
          if (lastEmittedWritingFile) {
            emit("build:file_done", { filename: lastEmittedWritingFile, sessionId })
          }
          emit("build:file_writing", { filename: capturedFile, sessionId })
          lastEmittedWritingFile = capturedFile
        }
      }
    }

    // Prose-vs-code interleaving (see the state vars above). Runs on every
    // content chunk: outside a fence the text is the model talking to the
    // user and streams as build:message; inside a fence it is file content
    // and stays silent here — build:file_writing already names it.
    const fenceTotal = (fullContent.match(/```/g) ?? []).length
    const inCodeNow = fenceTotal % 2 === 1
    if (!inCodeNow) {
      let prose = text
      if (proseHeld !== null) {
        prose = proseHeld + prose
        proseHeld = null
      }
      if (prose.length > 3) {
        proseHeld = prose.slice(-3)
        prose = prose.slice(0, -3)
      }
      proseBuf += prose
      // A prose run that already proved structured stays silent — the JSON
      // usually continues over the next lines too.
      while (!proseSuppressed) {
        const m = proseBuf.match(/[\s\S]*?(?:[.!?](?:\s|$)|\n)/)
        if (!m || !m[0]) break
        const piece = m[0]
        if (looksStructured(piece)) {
          proseSuppressed = true
          proseBuf = ""
          break
        }
        proseBuf = proseBuf.slice(piece.length)
        proseEmitting = true
        narrate("build:message", { text: piece, sessionId })
      }
      // The remainder after the last boundary can be structured on its own —
      // a plan object with no sentence punctuation in it. Check it here too,
      // or it would sit unemitted in the buffer only to leak at the flush.
      if (!proseSuppressed && looksStructured(proseBuf)) {
        proseSuppressed = true
        proseBuf = ""
      }
      if (proseSuppressed) proseBuf = ""
    } else {
      // Entering a fence: the buffer holds the sentence that led into the
      // file block ("Writing the schema now:") — still speech, so it goes
      // out before the fence opens, unless this run was suppressed. The
      // held fence tail, on the other hand, is fence syntax and dies here.
      proseHeld = null
      if (!proseSuppressed && proseBuf.trim()) {
        proseEmitting = true
        narrate("build:message", { text: proseBuf, sessionId })
      }
      proseBuf = ""
      if (proseEmitting) {
        proseEmitting = false
        proseSuppressed = false
        narrate("build:message", { text: "", done: true, sessionId })
      }
    }
  }

  /** Drains whatever prose is still buffered: the tail after the last
   *  sentence boundary, or the held fence fragment at the very end. */
  const flushProse = (): void => {
    if (proseSuppressed) {
      proseBuf = ""
      proseHeld = null
      return
    }
    if (proseBuf.trim() && !looksStructured(proseBuf)) {
      proseEmitting = true
      narrate("build:message", { text: proseBuf, sessionId })
    }
    proseBuf = ""
    if (proseHeld) {
      narrate("build:message", { text: proseHeld, sessionId })
      proseHeld = null
    }
    if (proseEmitting) {
      proseEmitting = false
      narrate("build:message", { text: "", done: true, sessionId })
    }
  }

  // The reasoning pipeline, applied to every REASONING piece
  // (provider field
  // or split out of content tags — the chat cannot tell and should not).
  const handleReasoningText = (text: string): void => {
    if (!text) return
    // Still feed the pseudo-tool filter so typed tool syntax is detected
    // and kept out of the chat.
    pseudoReasoning.push(text)
    // Stream the model's actual reasoning to the chat, delta by delta.
    // The client appends every chunk to the thinking row it already has
    // open, so the user watches ONE paragraph grow live — the way Claude
    // Code shows it. `internal: false` is what separates this from pipeline
    // narration: the client routes internal events to its live activity
    // line, and only `internal: false` lands in the transcript. Silent
    // agent types (planning, audit, review, acceptance) never reach the
    // chat — narrate() drops them, since their "thinking" is structured
    // JSON for the system, not prose a person should watch.
    narrate("build:thinking", { text, internal: false, sessionId })
  }

  const processPieces = (pieces: ReturnType<ReasoningRouter["feed"]>): void => {
    for (const piece of pieces) {
      if (piece.kind === "reasoning") handleReasoningText(piece.text)
      else handleContentText(piece.text)
    }
  }

  // ── Stream loop ─────────────────────────────────────────────────────────────
  try {
    for await (const chunk of generator) {
      chunkCount++

      if (chunk.type === "content" || chunk.type === "reasoning") {
        // Text-like chunks go through the router first: it splits tagged
        // reasoning out of content and records what arrived, so a blank
        // thinking row can always be explained from the round's log.
        processPieces(reasoningRouter.feed(chunk))
        continue
      }

      switch (chunk.type) {
        // The model's own reasoning object, for the next request. Deliberately
        // NOT routed through the reasoning router above: that one splits
        // readable thinking out of content for the user's panel, and this is
        // an opaque (usually encrypted) blob with nothing to show. The
        // READABLE half of the same item arrives separately as a "reasoning"
        // chunk, so nothing is lost by keeping this silent.
        case "reasoning_item":
          if (chunk.reasoningItem !== undefined) reasoningItems.push(chunk.reasoningItem)
          continue

        // Tool-call announced by the model (before execution)
        case "tool_call":
          if (chunk.toolCall) {
            toolCalls.push(chunk.toolCall)
            // `label`/`active` ride along so the chat can name the action
            // without owning a verb table for tools it does not define, and so
            // the live status line and the finished row always agree.
            const narration = narrateTool(chunk.toolCall.name, chunk.toolCall.arguments)
            emit("build:tool_call", {
              // The model's own id for this call. Without it the client had to
              // guess which row a result belonged to by matching the tool NAME
              // against the last row still running, so two calls to the same
              // tool could settle the wrong one.
              id: chunk.toolCall.id,
              tool: chunk.toolCall.name,
              args: chunk.toolCall.arguments,
              label: narration.label,
              active: narration.active,
              sessionId,
            })
          }
          break

        // MCP tool call — unlike tool_call above, this already ran server-side
        // (Anthropic's MCP connector has no interception point) — request and
        // result both arrive together, nothing left for us to execute.
        case "mcp_tool_call":
          if (chunk.mcpToolCall) {
            mcpToolCalls.push({
              id: chunk.mcpToolCall.id,
              name: chunk.mcpToolCall.name,
              serverName: chunk.mcpToolCall.serverName,
              isError: chunk.mcpToolCall.isError,
            })
            emit("build:mcp_tool_call", {
              tool: chunk.mcpToolCall.name,
              server: chunk.mcpToolCall.serverName,
              result: chunk.mcpToolCall.isError ? "error" : "success",
              sessionId,
            })
          }
          break

        case "usage":
          if (chunk.usage) {
            inputTokens = chunk.usage.promptTokens ?? 0
            cachedInputTokens = chunk.usage.cachedPromptTokens ?? 0
            cacheFigureReported = cacheFigureReported || chunk.usage.cachedPromptTokensReported === true
            cacheWriteTokens = chunk.usage.cacheWriteTokens ?? 0
            outputTokens = chunk.usage.completionTokens ?? 0
          }
          break

        case "done":
          if (chunk.stopReason) stopReason = chunk.stopReason
          break
      }
    }
    // The splitter may still hold a partial tag or an unclosed block — flush
    // it so the tail of the reasoning is not dropped.
    processPieces(reasoningRouter.flush())

    // Whatever prose is still buffered — the tail after the last sentence
    // boundary, or the held fence fragment — goes out now, then the message
    // closes the way a paragraph ends.
    flushProse()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    emit("build:error", { message, sessionId })
    throw err
  }

  // Flush internal filters for diagnostics, but never emit raw provider
  // reasoning or pre-code planning prose as if it were verified build progress.
  // Structured progress is emitted through the initial phase and tool events.
  pseudoFilter.flush()
  pseudoReasoning.flush()

  const typedToolNames = [...new Set([...pseudoFilter.names(), ...pseudoReasoning.names()])]
  if (typedToolNames.length > 0) {
    console.warn(
      `[stream] model TYPED tool calls instead of calling them: ${typedToolNames.join(", ")} ` +
      `— kept out of the chat; the round produced ${toolCalls.length} real tool call(s)`,
    )
  }

  console.log(`[stream] loop done: totalChunks=${chunkCount} contentChunks=${contentChunkCount} fullContentLen=${fullContent.length} stopReason=${stopReason}`)

  // The round's reasoning verdict. This line is the contract that makes a
  // blank thinking row diagnosable from logs alone: it states whether the
  // model produced reasoning at all, which channel delivered it, how much,
  // and how it opened. If a user reports "no thinking", this line answers
  // everything without touching the frontend.
  const reasoning = reasoningRouter.stats()
  console.log(
    `[reasoning] summary: via=${reasoning.via} chunks=${reasoning.reasoningChunks} ` +
    `chars=${reasoning.reasoningChars} contentChars=${reasoning.contentChars}` +
    (reasoning.firstSample ? ` first="${reasoning.firstSample.replace(/\s+/g, " ").slice(0, 120)}"` : " first=<none>"),
  )

  // Close the last file that was being written
  if (lastEmittedWritingFile) {
    emit("build:file_done", { filename: lastEmittedWritingFile, sessionId })
  }

  if (stopReason === "max_tokens") {
    emit("build:warning", {
      message: "Generation was cut off — some files may be incomplete. Try rebuilding or simplifying the request.",
      truncated: true,
      sessionId,
    })
  }

  // ── Write raw LLM output to disk (for audit / replay) ──────────────────────
  const historyText = reasoningRouter.historyText()
  try {
    await mkdir(dirname(outputPath), { recursive: true })
    // historyText, not fullContent: the disk copy is the model's raw turn
    // (thinking tags included) for audit / replay, and the router rebuilt it
    // byte-faithfully from the pieces it saw.
    await writeFile(outputPath, historyText, "utf-8")
  } catch (err) {
    console.error("[StreamHandler] Output file write failed:", err)
  }

  // ── Parse files and emit file events ───────────────────────────────────────
  // Disk writes for the project workspace are still handled by build.ts so
  // the correct outputDir (workspace/{projectId}/{sessionId}/frontend) is used.
  // Here we only parse content to emit the WS events the FileTree needs.
  // Skip pure analysis agents that never produce file output.
  const skipFileEmit = ["security", "connection", "monitor"].includes(agentType ?? "");
  if (!skipFileEmit && fullContent.length > 0) {
    const parsedFiles = parseFilesFromContent(fullContent)

    for (const file of parsedFiles) {
      filesMap.set(file.path, file.code)

      // build:file_write — FileTree populates from these
      emit("build:file_write", {
        path: file.path,
        content: file.code,
        sessionId,
      })

      // build:tool_result — confirms write succeeded
      emit("build:tool_result", {
        tool: "write_file",
        result: "success",
        sessionId,
      })
    }

    // NOTE: build:complete is intentionally NOT emitted here.
    // build.ts (runFastBuild) emits the single authoritative build:complete
    // AFTER files are written to disk, with files + previewUrl + totalFiles.
    // Emitting here too caused a duplicate event reaching the frontend.
  }

  return { content: fullContent, historyText, inputTokens, cachedInputTokens, cacheFigureReported, cacheWriteTokens, outputTokens, stopReason, toolCalls, reasoningItems, mcpToolCalls, pseudoToolNames: typedToolNames }
}
