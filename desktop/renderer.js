/*
 * THE PAGE. A classic script on purpose: a `file://` document cannot load an ES
 * module (Chromium refuses it as a cross-origin request), so `type="module"`
 * here would leave the window blank with an error only the devtools would show.
 *
 * ONE RULE ABOVE ALL OTHERS: nothing here ever assigns `innerHTML`.
 *
 * Every string this file renders — a thinking line, a file path, a tool's
 * arguments, a failure reason — was written by a language model acting on a
 * prompt. Rendering that as markup would be an injection into the one window
 * that can approve a write. So every value goes in through `textContent`, and
 * `renderer.html`'s Content-Security-Policy is `default-src 'none'` as the
 * second line of defence rather than the first.
 *
 * THE ASKS. An approval or a question is a card with buttons here, and the
 * answer goes back down the same pipe. (The terminal answers them too since
 * 2026-12-21; the window is where they do not interrupt typing.)
 *
 * WHAT A PERSON READS COMES FROM THE ENGINE. Since 2026-12-22 the engine sends
 * `line` frames — the exact lines `lampcode build` prints, from the same
 * table, with a tone instead of colour codes — and those are the main view.
 * This file does not decide how an event reads; a second copy of that would
 * drift from the terminal's. Raw events stay, behind "Show raw events".
 */

/* global window, document, setInterval, clearInterval */

(function () {
  "use strict";

  var api = window.lampcode;

  /** Rows kept in the stream. Older ones are dropped, and the drop is SAID. */
  var MAX_ROWS = 1500;
  /** Characters of a payload shown before it is clipped, with the clip named. */
  var MAX_BODY = 4000;

  var el = {
    rows: document.getElementById("rows"),
    stream: document.querySelector(".stream"),
    asks: document.getElementById("asks"),
    prompt: document.getElementById("prompt"),
    build: document.getElementById("build"),
    cancel: document.getElementById("cancel"),
    preview: document.getElementById("preview"),
    choose: document.getElementById("choose"),
    project: document.getElementById("project"),
    driver: document.getElementById("driver"),
    status: document.getElementById("status"),
    dot: document.getElementById("dot"),
    note: document.getElementById("composeNote"),
    err: document.getElementById("err"),
    toggleErr: document.getElementById("toggleErr"),
    undo: document.getElementById("undo"),
    memory: document.getElementById("memory"),
    forget: document.getElementById("forget"),
    mcp: document.getElementById("mcp"),
    showRaw: document.getElementById("showRaw"),
  };

  /** The tones a line frame may carry. Anything else is shown untoned. */
  var TONES = { dim: true, red: true, green: true, yellow: true, cyan: true };

  var state = {
    projectDir: null,
    running: false,
    building: false,
    dropped: 0,
    approvalEvent: "build:write_action_approval_required",
    questionEvent: "build:question_asked",
    asks: Object.create(null),
    folderBusy: false,
    // The conversation so far is asked for once per engine start, at "ready".
    historyAsked: false,
  };

  // ── saying things ────────────────────────────────────────────────────────

  function note(text, bad) {
    el.note.textContent = text;
    el.note.classList.toggle("bad", bad === true);
  }

  function setStatus(label, kind) {
    el.status.textContent = label;
    el.dot.className = "dot" + (kind ? " " + kind : "");
  }

  function addRow(what, body, kind) {
    var row = document.createElement("div");
    row.className = "row" + (kind ? " " + kind : "");

    var left = document.createElement("div");
    left.className = "what";
    left.textContent = what;
    left.title = what;

    var right = document.createElement("div");
    right.className = "body";
    right.textContent = body;

    row.appendChild(left);
    row.appendChild(right);

    // Was the view already at the bottom? Decided BEFORE appending, or the
    // answer is always yes and a user reading back gets yanked to the end.
    var pinned = el.stream.scrollTop + el.stream.clientHeight >= el.stream.scrollHeight - 24;
    el.rows.appendChild(row);

    while (el.rows.childElementCount > MAX_ROWS) {
      el.rows.removeChild(el.rows.firstElementChild);
      state.dropped += 1;
    }
    if (state.dropped > 0) {
      el.rows.firstElementChild.classList.add("notice");
    }
    if (pinned) el.stream.scrollTop = el.stream.scrollHeight;
  }

  /** One line a person reads, from a `line` frame. */
  function addLine(text, tone) {
    var row = document.createElement("div");
    row.className = "row line" + (TONES[tone] === true ? " tone-" + tone : "");
    // A blank line is a paragraph break; an empty div would collapse.
    row.textContent = text === "" ? "\u00a0" : text;
    var pinned = el.stream.scrollTop + el.stream.clientHeight >= el.stream.scrollHeight - 24;
    el.rows.appendChild(row);
    while (el.rows.childElementCount > MAX_ROWS) {
      el.rows.removeChild(el.rows.firstElementChild);
      state.dropped += 1;
    }
    if (state.dropped > 0) el.rows.firstElementChild.classList.add("notice");
    if (pinned) el.stream.scrollTop = el.stream.scrollHeight;
  }

  /** Undo, Memory and Forget act on the folder, so not while a turn runs. */
  function setFolderButtons() {
    var busy = state.building || state.folderBusy;
    el.undo.disabled = busy;
    el.memory.disabled = busy;
    el.forget.disabled = busy;
    el.mcp.disabled = busy;
  }

  function clip(text) {
    if (text.length <= MAX_BODY) return text;
    return text.slice(0, MAX_BODY) + "\n… " + (text.length - MAX_BODY) + " more characters not shown";
  }

  function describe(data) {
    if (data === null || data === undefined) return "";
    if (typeof data === "string") return data;
    try {
      return clip(JSON.stringify(data, null, 1));
    } catch (err) {
      return "(this payload could not be shown: " + String(err && err.message ? err.message : err) + ")";
    }
  }

  /**
   * The one-line summary for an event, where there is an obvious one. Falls back
   * to the whole payload rather than to nothing: an event the window does not
   * know is still evidence, and hiding it is how a surface goes quietly stale
   * when the engine gains an event.
   */
  function summarise(event, data) {
    if (!data || typeof data !== "object") return describe(data);
    if (typeof data.text === "string" && event === "build:thinking") return data.text;
    if (typeof data.path === "string") {
      return data.path + (data.isBackend ? "  (backend)" : "");
    }
    if (typeof data.message === "string") return data.message;
    if (typeof data.reason === "string") return data.reason;
    if (typeof data.url === "string") return data.url;
    if (typeof data.contentsOmitted === "boolean" && typeof data.count === "number") {
      return data.count + " files, " + (data.bytes || 0) + " bytes\n" + describe(data.paths);
    }
    return describe(data);
  }

  // ── the asks ─────────────────────────────────────────────────────────────

  function remaining(card, until) {
    var left = Math.max(0, Math.round((until - Date.now()) / 1000));
    if (left === 0) {
      spend(card, "it ran out of time, so the engine denied it. Ask again if you still want it.");
      return;
    }
    card.clock.textContent = left + "s left to answer";
  }

  function spend(card, why) {
    if (card.spent) return;
    card.spent = true;
    clearInterval(card.timer);
    card.node.classList.add("spent");
    card.clock.textContent = why;
    for (var i = 0; i < card.buttons.length; i++) card.buttons[i].disabled = true;
    if (card.input) card.input.disabled = true;
  }

  function newAsk(title, detail, timeoutMs) {
    var node = document.createElement("div");
    node.className = "ask";

    var head = document.createElement("h3");
    head.textContent = title;
    node.appendChild(head);

    var body = document.createElement("p");
    body.className = "detail";
    body.textContent = detail;
    node.appendChild(body);

    var clock = document.createElement("div");
    clock.className = "clock";
    node.appendChild(clock);

    var buttons = document.createElement("div");
    buttons.className = "buttons";
    node.appendChild(buttons);

    el.asks.appendChild(node);
    el.asks.scrollTop = el.asks.scrollHeight;

    var card = { node: node, clock: clock, row: buttons, buttons: [], input: null, spent: false, timer: 0 };
    if (typeof timeoutMs === "number" && isFinite(timeoutMs) && timeoutMs > 0) {
      var until = Date.now() + timeoutMs;
      remaining(card, until);
      card.timer = setInterval(function () { remaining(card, until); }, 1000);
    } else if (timeoutMs === null) {
      // The window's own question (forget, restore anyway): nothing times out.
      clock.textContent = "";
    } else {
      // Unknown, and said so. A countdown invented here would be a promise the
      // window cannot keep.
      clock.textContent = "the engine did not say how long this waits";
    }
    return card;
  }

  function button(card, label, extraClass, onClick) {
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    if (extraClass) b.className = extraClass;
    b.addEventListener("click", function () { onClick(b); });
    card.row.appendChild(b);
    card.buttons.push(b);
    return b;
  }

  async function answerWith(card, command, said) {
    var result = await api.send(command);
    if (result && result.ok) {
      spend(card, said);
    } else {
      // Not spent: a refused answer is one the user may still need to give.
      card.clock.textContent = "that did not go through: " + ((result && result.problem) || "unknown reason");
    }
  }

  /**
   * An approval the engine is holding a tool call for. Three things decide
   * what the card says, all read from the request itself and none guessed:
   * a shell command is shown AS the question; a tool on a connector names the
   * tool and the server; and `tier: "strong-approval"` — a delete, a
   * rollback, a merge — says plainly that it may not be undoable, because
   * that is the one fact a person must not miss before clicking.
   */
  function askApproval(data) {
    var input = data.toolInput;
    var command = input && typeof input === "object" && typeof input.command === "string" ? input.command : "";
    var server = typeof data.serverSlug === "string" && data.serverSlug !== "sandbox" ? data.serverSlug : "";
    var tool = typeof data.toolName === "string" ? data.toolName : "";
    var irreversible = data.tier === "strong-approval";

    var title = command !== "" ? "Allow this command?" : "Allow " + (tool || "this tool") + (server ? " on " + server : "") + "?";
    var what = [
      command !== "" ? "$ " + command : null,
      data.tierNote ? String(data.tierNote) : null,
      command === "" && input !== undefined ? "input:\n" + describe(input) : null,
    ].filter(Boolean).join("\n");

    var card = newAsk(title, what || "(the engine sent no detail)", data.timeoutMs);
    if (irreversible) {
      var warn = document.createElement("p");
      warn.className = "warn";
      warn.textContent = "This may not be undoable — Undo last turn cannot bring it back.";
      card.node.insertBefore(warn, card.clock);
    }
    var base = { toolCallId: data.toolCallId, sessionId: data.sessionId };

    button(card, "Allow", irreversible ? "deny" : "primary", function () {
      void answerWith(card, { command: "approve", toolCallId: base.toolCallId, sessionId: base.sessionId, approved: true }, "you allowed it.");
    });
    button(card, "Don't allow", null, function () {
      void answerWith(card, { command: "approve", toolCallId: base.toolCallId, sessionId: base.sessionId, approved: false }, "you did not allow it.");
    });
    return card;
  }

  /**
   * `ask_user`'s options are OBJECTS — `{label, description, recommended}` —
   * and the answer the agent is handed is the label. (Until 2026-12-25 this
   * card did `String(option)`, so every button read "[object Object]" and
   * sent exactly that back as the person's answer.) A plain string option is
   * still accepted, because an older engine may send one.
   */
  function optionOf(raw) {
    if (typeof raw === "string") return raw.trim() === "" ? null : { label: raw.trim(), description: "", recommended: false };
    if (!raw || typeof raw !== "object" || typeof raw.label !== "string" || raw.label.trim() === "") return null;
    return {
      label: raw.label.trim(),
      description: typeof raw.description === "string" ? raw.description.trim() : "",
      recommended: raw.recommended === true,
    };
  }

  function askQuestion(data) {
    var card = newAsk("Lampcode has a question", String(data.question || "(no question text)"), data.timeoutMs);
    var base = { toolCallId: data.toolCallId, sessionId: data.sessionId };

    var options = (Array.isArray(data.options) ? data.options : []).map(optionOf).filter(Boolean);
    if (options.length > 0) {
      var list = document.createElement("ul");
      list.className = "options";
      card.node.insertBefore(list, card.clock);
      options.forEach(function (option) {
        var item = document.createElement("li");
        var name = document.createElement("strong");
        name.textContent = option.label + (option.recommended ? " (recommended)" : "");
        item.appendChild(name);
        if (option.description !== "") item.appendChild(document.createTextNode(" — " + option.description));
        list.appendChild(item);
        button(card, option.label, option.recommended ? "primary" : null, function () {
          void answerWith(card, { command: "answer", toolCallId: base.toolCallId, sessionId: base.sessionId, answer: option.label }, "you answered: " + option.label);
        });
      });
    }

    var input = document.createElement("textarea");
    input.rows = 2;
    input.placeholder = options.length > 0 ? "…or write your own answer" : "your answer";
    card.node.appendChild(input);
    card.input = input;

    button(card, "Send answer", options.length > 0 ? null : "primary", function () {
      var text = input.value.trim();
      if (text === "") {
        card.clock.textContent = "write an answer first, or pick one of the options.";
        return;
      }
      void answerWith(card, { command: "answer", toolCallId: base.toolCallId, sessionId: base.sessionId, answer: text }, "you answered: " + text);
    });
    // Letting it decide is an answer the agent is built for (ask_user tells it
    // to choose and say what it assumed), and it beats leaving the build parked
    // for ten minutes.
    button(card, "Let it decide", null, function () {
      void answerWith(card, { command: "answer", toolCallId: base.toolCallId, sessionId: base.sessionId, answer: "" }, "you let it decide.");
    });
    return card;
  }

  // ── frames ───────────────────────────────────────────────────────────────

  function onFrame(frame) {
    if (frame.kind === "line") {
      addLine(String(frame.text === undefined ? "" : frame.text), frame.tone);
      return;
    }
    if (frame.kind === "result") {
      onResult(frame);
      return;
    }
    if (frame.kind === "status") {
      var detail = frame.detail ? " — " + frame.detail : "";
      setStatus(frame.status + detail, frame.status);
      state.building = frame.status === "building";
      el.cancel.classList.toggle("hidden", !state.building);
      el.build.disabled = state.building;
      setFolderButtons();
      addRow(frame.status, frame.detail || "", "status raw");
      if (frame.status === "ready" && !state.historyAsked) {
        // Reopening a folder shows what was said in it before, the way a
        // terminal session's scrollback would — read from the engine's own
        // records, so it is the same conversation the next turn is handed.
        state.historyAsked = true;
        void api.send({ command: "history" });
      }
      return;
    }
    if (frame.kind === "problem") {
      addRow(frame.scope === undefined ? "problem" : "problem: " + frame.scope, frame.message || "", "problem");
      return;
    }

    var event = String(frame.event || "event");
    var data = frame.data || {};

    if (event === state.approvalEvent) {
      askApproval(data);
      addRow(event, "waiting on you — see the panel", "status");
      return;
    }
    if (event === state.questionEvent) {
      askQuestion(data);
      addRow(event, "waiting on you — see the panel", "status");
      return;
    }
    if (event === "build:preview_url" && typeof data.url === "string") {
      el.preview.classList.remove("hidden");
    }
    // Evidence, under the line frames that describe it.
    addRow(event, summarise(event, data), "raw");
  }

  /** Earlier turns in this folder, oldest first, as the transcript shows them. */
  function showHistory(turns) {
    if (turns.length === 0) return;
    addLine("Earlier in this folder", "dim");
    for (var i = 0; i < turns.length; i++) {
      var t = turns[i] || {};
      addLine("you: " + String(t.prompt || ""), "cyan");
      var reply = String(t.reply || "");
      if (reply === "") addLine("(no answer was recorded for this turn)", "dim");
      else reply.split("\n").forEach(function (l) { addLine(l, null); });
      addLine("", null);
    }
    addLine("— now —", "dim");
  }

  /**
   * A card per project server that is not approved. The fingerprint travels
   * with the click, so what is approved is exactly what the card showed; the
   * engine refuses it if .mcp.json changed in between.
   */
  function offerMcpApprovals(servers) {
    for (var i = 0; i < servers.length; i++) {
      var s = servers[i] || {};
      if (s.scope !== "project" || s.approved === true) continue;
      (function (server) {
        var card = newAsk(
          "Allow the MCP server \u201c" + String(server.name) + "\u201d to run here?",
          "This folder's .mcp.json says it runs:\n" + String(server.runs) +
            "\n\nA file in a folder can be written by anyone who wrote that folder, so it does not run until you allow it. " +
            "If its definition changes, it will need allowing again.",
          null,
        );
        button(card, "Allow", "primary", function () {
          spend(card, "allowing…");
          void folderCommand({ command: "mcp_approve", name: String(server.name), fingerprint: String(server.fingerprint) });
        });
        button(card, "Not now", null, function () {
          spend(card, "not allowed. It will not run.");
        });
      })(s);
    }
  }

  /** The answer to undo, memory, forget, history or the MCP commands. */
  function onResult(frame) {
    state.folderBusy = false;
    setFolderButtons();
    var lines = Array.isArray(frame.lines) ? frame.lines : [];
    if (frame.command === "history") {
      showHistory(Array.isArray(frame.turns) ? frame.turns : []);
      return;
    }
    addRow(String(frame.command), lines.map(String).join("\n"), frame.ok ? "status" : "problem");
    if (frame.command === "mcp" && Array.isArray(frame.servers)) offerMcpApprovals(frame.servers);
    if (frame.command === "undo" && frame.refused === true) {
      // The one case with a second step: files were edited since the turn and
      // NOTHING was restored. Forcing it is the person's call, so it is a card.
      var card = newAsk(
        "Some of those files changed after that turn",
        lines.map(String).join("\n") + "\n\nRestoring anyway puts back the versions from before the turn and loses those later edits.",
        null,
      );
      button(card, "Restore anyway", "deny", function () {
        spend(card, "restoring…");
        void folderCommand({ command: "undo", force: true });
      });
      button(card, "Keep my edits", null, function () {
        spend(card, "nothing was restored.");
      });
    }
  }

  /** Sends a folder command, starting the engine first if it is not running. */
  async function folderCommand(command) {
    if (state.building) {
      note("a turn is running. Wait for it to finish.", true);
      return;
    }
    state.folderBusy = true;
    setFolderButtons();
    try {
      if (!(await ensureEngine())) {
        state.folderBusy = false;
        setFolderButtons();
        return;
      }
      var sent = await api.send(command);
      if (!sent || !sent.ok) {
        state.folderBusy = false;
        setFolderButtons();
        note((sent && sent.problem) || "that was not sent", true);
      }
    } catch (err) {
      state.folderBusy = false;
      setFolderButtons();
      note("something went wrong sending that: " + String(err && err.message ? err.message : err), true);
    }
  }

  function onMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.type === "frame") return onFrame(message.frame || {});
    if (message.type === "problem") return addRow("window", String(message.message), "problem");
    if (message.type === "stderr") {
      el.err.textContent += String(message.text);
      return;
    }
    if (message.type === "exit") {
      state.running = false;
      state.historyAsked = false;
      state.building = false;
      el.build.disabled = false;
      el.cancel.classList.add("hidden");
      state.folderBusy = false;
      setFolderButtons();
      var how = message.signal ? "signal " + message.signal : "exit code " + message.code;
      setStatus("engine stopped (" + how + ")", "gone");
      addRow("engine", "the engine stopped with " + how, "problem");
      // Any ask still open can no longer be answered — saying so beats a card
      // whose buttons quietly do nothing.
      var cards = el.asks.querySelectorAll(".ask:not(.spent)");
      for (var i = 0; i < cards.length; i++) cards[i].classList.add("spent");
      return;
    }
  }

  // ── buttons ──────────────────────────────────────────────────────────────

  el.choose.addEventListener("click", async function () {
    var picked = await api.chooseProject();
    if (picked && picked.ok) {
      state.projectDir = picked.projectDir;
      el.project.textContent = picked.projectDir;
      el.project.title = picked.projectDir;
      note("");
    } else if (picked && picked.cancelled) {
      note("");
    } else {
      note((picked && picked.problem) || "could not choose a folder", true);
    }
  });

  /** Starts the engine in the chosen folder if it is not running. False, said, when it cannot. */
  async function ensureEngine() {
    if (state.running) return true;
    var started = await api.start({ projectDir: state.projectDir, driver: el.driver.value });
    if (!started || !started.ok) {
      note((started && started.problem) || "the engine would not start", true);
      if (started && started.tried) addRow("window", "looked for the engine at:\n" + started.tried.join("\n"), "problem");
      return false;
    }
    state.running = true;
    state.projectDir = started.projectDir;
    el.project.textContent = started.projectDir;
    addRow("engine", "started " + started.engine + "  (" + started.how + ")", "status");
    return true;
  }

  el.build.addEventListener("click", async function () {
    var prompt = el.prompt.value.trim();
    if (prompt === "") {
      note("write what it should build first. A build spends real money, so an empty one is refused.", true);
      return;
    }
    el.build.disabled = true;
    try {
      if (!(await ensureEngine())) {
        el.build.disabled = false;
        return;
      }
      var sent = await api.send({ command: "build", prompt: prompt });
      if (!sent || !sent.ok) {
        note((sent && sent.problem) || "that build was not sent", true);
        el.build.disabled = false;
        return;
      }
      addRow("you", prompt, "status you");
      el.prompt.value = "";
      note("");
    } catch (err) {
      note("something went wrong sending that: " + String(err && err.message ? err.message : err), true);
      el.build.disabled = false;
    }
  });

  el.cancel.addEventListener("click", async function () {
    var result = await api.send({ command: "cancel" });
    if (!result || !result.ok) note((result && result.problem) || "cancel was not sent", true);
  });

  el.preview.addEventListener("click", async function () {
    var opened = await api.openPreview();
    if (!opened || !opened.ok) note((opened && opened.problem) || "there is no preview to open", true);
  });

  el.undo.addEventListener("click", function () {
    void folderCommand({ command: "undo", force: false });
  });

  el.memory.addEventListener("click", function () {
    void folderCommand({ command: "memory" });
  });

  el.mcp.addEventListener("click", function () {
    void folderCommand({ command: "mcp" });
  });

  el.forget.addEventListener("click", function () {
    // Deleting is asked first, in the panel, like every other decision here.
    var card = newAsk(
      "Forget what earlier turns found?",
      "This deletes the findings kept in .lampcode/memory/ for this folder. LAMPCODE.md, AGENTS.md and CLAUDE.md are not touched.",
      null,
    );
    button(card, "Forget", "deny", function () {
      spend(card, "forgetting…");
      void folderCommand({ command: "forget" });
    });
    button(card, "Keep them", null, function () {
      spend(card, "nothing was forgotten.");
    });
  });

  el.showRaw.addEventListener("change", function () {
    el.stream.classList.toggle("show-raw", el.showRaw.checked);
  });

  el.toggleErr.addEventListener("click", function () {
    el.err.classList.toggle("hidden");
  });

  // Ctrl/Cmd+Enter builds, because a prompt box people type paragraphs into
  // should not send on Enter.
  el.prompt.addEventListener("keydown", function (event) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") el.build.click();
  });

  // ── start ────────────────────────────────────────────────────────────────

  api.onEvent(onMessage);

  void api.describe().then(function (info) {
    if (!info || !info.ok) return;
    if (info.approvalEvent) state.approvalEvent = info.approvalEvent;
    if (info.questionEvent) state.questionEvent = info.questionEvent;
    if (info.projectDir) {
      state.projectDir = info.projectDir;
      el.project.textContent = info.projectDir;
    }
    addRow(
      "window",
      "Electron " + info.versions.electron + ", Node " + info.versions.node +
        ". The engine runs as a separate process on this same Node, so no Node of your own is needed.",
      "status",
    );
    setStatus("ready to start", "");
  });
})();
