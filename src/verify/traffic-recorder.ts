/**
 * The one definition of how a browser run records the app's API traffic.
 *
 * Interpolated into three scripts that each drive a real browser in the
 * sandbox — the render sweep, the model-authored journey, and the interaction
 * probe. Shared rather than copied because the three see DIFFERENT traffic and
 * all of it matters: the render sweep catches the GETs a page issues on load,
 * while the journey and the probe are the only things that ever make the app
 * POST, PUT and DELETE. A contract built from page loads alone describes half
 * an app.
 *
 * TWO RULES THESE SNIPPETS MUST OBEY, both learned the hard way:
 *
 *  1. NO BACKTICKS. They are interpolated into `String.raw` template literals,
 *     so one backtick anywhere — a comment included, which is where it
 *     happened — closes the literal and silently truncates the host script.
 *     scripts/sandbox-scripts.test.ts parses every result with node to catch it.
 *  2. No `const` at the top level of the snippet for anything the host's
 *     `finally` block needs, because a `const` declared inside a `try` is not
 *     in scope there. The host declares the two arrays; this only fills them.
 */

/**
 * Attaches the recorder. Expects `page`, `__lcExchanges` and `__lcPending` to
 * already exist in scope.
 *
 * Only xhr and fetch: that is exactly what the app asked its own backend for.
 * The document itself and every asset are skipped, since a stylesheet has no
 * contract. Bodies are read but never leave the sandbox as bodies — the caller
 * turns them into shapes, which carry no values and so cannot carry a user's
 * email address or the preview anon key out with them.
 */
/**
 * How many exchanges one run records. Exported because a rule that reasons
 * about what is MISSING from a recording has to know when the recording was
 * cut short: at the cap, a read-back that really happened may simply not be
 * here, and reporting its absence would be a false alarm.
 */
export const TRAFFIC_MAX_EXCHANGES = 60;

export const TRAFFIC_RECORDER_JS = `
  // ── the app's own API traffic, recorded for a contract ──────────────────
  const __LC_MAX_EXCHANGES = ${TRAFFIC_MAX_EXCHANGES}
  const __LC_MAX_BODY = 262144
  page.on("response", (res) => {
    if (__lcPending.length >= __LC_MAX_EXCHANGES) return
    const req = res.request()
    const type = req.resourceType()
    if (type !== "xhr" && type !== "fetch") return
    let path = ""
    let hadQuery = false
    // The query string is deliberately dropped — it carries values. Only
    // WHETHER there was one is kept, for the same reason as hadAuth below.
    try { const u = new URL(res.url()); path = u.pathname; hadQuery = u.search !== "" } catch { return }
    // Stamped HERE, where the response was seen. The record itself is appended
    // once its body resolves, which is a different order — see Exchange.seq.
    const record = { method: req.method(), path, status: res.status(), seq: __lcSeq++, hadQuery }
    // WHETHER it carried credentials, never WHAT they were. A boolean is all
    // the authorization probe needs: it replays the call without them and sees
    // whether the server still answers. Recording the token itself would put a
    // live credential into a tool result, the chat and build_messages at once.
    try {
      const h = req.headers()
      record.hadAuth = Boolean(h["authorization"] || h["cookie"] || h["x-api-key"])
    } catch { /* headers unavailable: leave it unknown */ }
    const sent = req.postData()
    if (sent) {
      try { record.requestBody = JSON.parse(sent) } catch { /* not JSON: nothing observed */ }
    }
    // Bodies are awaited AFTER the run, so reading them cannot slow a
    // navigation or change what the page does.
    __lcPending.push(
      res.text().then((text) => {
        if (text === "") {
          // A 204, or a deliberate empty body. Nothing was observed about its
          // shape, and claiming "not JSON" would be a finding about nothing.
        } else if (text.length > __LC_MAX_BODY) {
          // Too large to parse cheaply. Honest silence rather than guessing:
          // calling a huge JSON document "not JSON" would invent a problem.
        } else {
          try { record.responseBody = JSON.parse(text) } catch { record.responseNotJson = true }
        }
        __lcExchanges.push(record)
      }).catch(() => { __lcExchanges.push(record) }),
    )
  })
`;

/**
 * Drains the bodies. Must run BEFORE the browser closes — res.text() on a
 * closed page fails, and a contract half-read is worse than one honestly short.
 */
export const TRAFFIC_DRAIN_JS = `
  try { await Promise.allSettled(__lcPending) } catch {}
`;

/** The host script declares these; the recorder only fills them. */
export const TRAFFIC_DECLARE_JS = `
let __lcExchanges = []
let __lcPending = []
let __lcSeq = 0
`;
