/**
 * What the app actually shows, on every page it declares — not just `/`.
 *
 * The check this replaces opened one URL and answered one question: did it
 * crash. It returned a single sentence, and that sentence is all the model has
 * ever seen of its own work. Two measured failures come straight out of that:
 *
 *   ROTA (2026-10-07) shipped a dashboard reading "No shifts scheduled" while
 *   four requested views were never imported. check_page said **pass** — truly,
 *   because `#root` had children and the console was quiet. Correct, and
 *   useless. The rendered TEXT would have said so in four words.
 *
 *   And the owner's standing complaint, that pages in a multi-page app do
 *   nothing: the harness never opened those pages. `/` was the only URL it
 *   ever visited, so every other route was unobserved by construction.
 *
 * So this collects the same crash signals for EVERY declared route, plus the
 * text each one renders. The text is the part that answers "is this actually
 * the app the user asked for", which no error count can.
 *
 * ## What it costs in time — measured, not assumed
 *
 * Against a real four-page site: old check, one route, 1.88s. This one, one
 * route, 1.70s; four routes, 4.56s; eight routes, 8.31s. So roughly 1.7s to
 * start and ~0.95s per extra page, most of it the settle wait that lets async
 * errors surface.
 *
 * It is therefore NOT free, and an earlier claim here that more routes would
 * somehow beat one route was simply wrong. What it is, is about half what the
 * naive version would cost — launching a browser per route would be ~1.9s
 * EACH — and the thing being bought is the only evidence anyone has ever had
 * about the pages after the first.
 *
 * ## What actually costs money
 *
 * Not the browser — the sandbox is already running and nobody is billed for a
 * page load. The cost is TOKENS: whatever this returns is appended to the
 * model's context and paid for again on every subsequent round. That is why
 * the formatter below is miserly by default and verbose only where something
 * is wrong, and why `formatRenderForAgent` takes the previous result: a
 * re-check of an app that has not changed should cost almost nothing.
 */

/** Objective layout facts collected in a real browser at one viewport. */
import type { Exchange } from "./http-shape.js";
import { parseExchangeList } from "./exchange-parse.js";
import { TRAFFIC_DECLARE_JS, TRAFFIC_DRAIN_JS, TRAFFIC_RECORDER_JS } from "./traffic-recorder.js";

export type ViewportLayout = {
  width: number;
  height: number;
  scrollWidth: number;
  horizontalOverflow: number;
  mainCount: number;
  navCount: number;
  asideCount: number;
  headingCount: number;
  passwordFormWidth: number | null;
  bodyFontFamily: string;
  bodyBackground: string;
};

/** One route, as the browser found it. */
export type RouteRender = {
  route: string;
  /** Nothing wrong was observed: not blank, no errors, no overlay. */
  ok: boolean;
  /** `#root` exists but has no children — the page is structurally empty. */
  blank: boolean;
  /** Console errors and uncaught exceptions, HMR noise already removed. */
  errors: string[];
  /** Vite's error overlay text, which never reaches the console. */
  overlay?: string;
  /** Requests the page made that came back 4xx/5xx, cosmetic assets removed. */
  failedRequests: { url: string; status: number }[];
  /** What the page actually says, trimmed and capped. */
  text: string;
  /** Visible first-run empty-state copy that should have been populated with sample data. */
  emptyState?: string;
  /** A collection-based product rendered only a shell instead of a usable workspace. */
  contentIssue?: string;
  /** Browser-measured layout at desktop and mobile widths. */
  layout?: { desktop?: ViewportLayout; mobile?: ViewportLayout };
  /** Objective responsive/auth-layout defects; subjective aesthetics remain a separate review. */
  layoutIssues?: string[];
};

export type RenderReport = {
  routes: RouteRender[];
  /** A route was declared but the browser could not be driven to it at all. */
  unreachable: string[];
  /**
   * WHY each unreachable route failed, keyed by route.
   *
   * This used to be thrown away in the script's own catch, so a browser
   * failure reached the model as "the browser could not be driven to it" and
   * nothing else. A real build then spent rounds running fresh production
   * builds and type checks against a cause that was never ours to see, and
   * ended by saying so: "No source change would honestly clear that verdict
   * based on the evidence available." It was right — we had discarded the
   * evidence. Same disease as bite 25: an absence must say why it is there.
   *
   * `navigated` separates the two states the old catch merged. False means
   * the navigation itself failed (nothing listening, wrong port, timeout);
   * true means the page opened and a later inspection step threw, in which
   * case calling the route "unreachable" was never accurate.
   *
   * Optional, because a report from an older script carries no reasons.
   */
  unreachableReasons?: Record<string, { navigated: boolean; message: string }>;
  /**
   * A plain HTTP GET of the base URL, made BEFORE Chromium launches.
   *
   * It answers the one question a browser failure cannot: is anything serving
   * on this port at all? `ok: false` means the port is wrong or the dev server
   * is down — ours to fix, and no amount of rewriting the app will help.
   * `ok: true` with a browser failure means the server is fine and the problem
   * is the page or the driver. Costs nothing and runs even when the browser
   * is broken.
   */
  preflight?: { ok: true; status: number; ms: number } | { ok: false; error: string };
  /** The script threw before or around the route loop; it inspected nothing. */
  fatal?: string;
  /**
   * Every xhr/fetch the app made while this ran, as request/response pairs.
   *
   * This is the only evidence in the harness about whether the two halves of a
   * fullstack app agree. The render check sees that a page appeared, the type
   * check never crosses from the backend's types into the frontend's, and a
   * test imports its module directly rather than going over HTTP — so a
   * frontend reading `res.data.items` from a backend that answers
   * `{ results: [...] }` passes all three.
   *
   * Absent on a report from an older script, so every reader must treat it as
   * optional rather than assume an empty list means no traffic.
   */
  exchanges?: Exchange[];
};

/**
 * Vite's HMR client is configured for the EXTERNAL e2b.app preview domain, but
 * this script opens pages on localhost INSIDE the sandbox, so its websocket is
 * always refused there. It says nothing about the generated app, and left in it
 * made the old gate report failure on pages that rendered fine — costing a
 * repair dispatch and inviting the model to change working code to satisfy a
 * complaint about the environment.
 *
 * Matched narrowly, exactly as e2b-service.ts matches it: a localhost websocket
 * failure and Vite's own two messages. An app's websocket to its real backend
 * does not match.
 */
const HMR_NOISE = [
  /^WebSocket connection to 'wss?:\/\/localhost[:/][^']*' failed/i,
  /^\[vite\] failed to connect to websocket/i,
  /^Error: WebSocket closed without opened\.?$/i,
];

/**
 * The console's own line for a failed request, which is pure noise HERE because
 * the response listener records the same event with its URL and status. Found
 * by running this against a real page: a missing favicon produced exactly this
 * message, which would have marked every page of every app as broken.
 */
const GENERIC_RESOURCE_ERROR = /^Failed to load resource:/i;

function isHmrNoise(message: string): boolean {
  const m = message.trim();
  return HMR_NOISE.some((re) => re.test(m)) || GENERIC_RESOURCE_ERROR.test(m);
}

/**
 * Assets whose absence is cosmetic and never means the app is broken.
 *
 * A generated app almost never ships a favicon, so without this every single
 * page would be reported as failing — a false accusation that costs a repair
 * dispatch and teaches the model to "fix" working code. Everything else that
 * comes back 4xx/5xx is kept, because in a generated app a failing request to
 * its own backend IS the feature not working, and that is precisely the
 * complaint this check exists to surface.
 */
const COSMETIC_ASSET = /\/(favicon\.\w+|apple-touch-icon[^/]*\.png|site\.webmanifest|manifest\.json|robots\.txt)(\?|$)/i;

/** How much of a page's text is worth carrying back. See the cost note above. */
export const MAX_TEXT_CHARS = 400;

/**
 * First-run empty-state copy that indicates a new frontend/mock app failed to
 * initialise its requested sample content. Kept outside the browser script so
 * the exact detector can be regression-tested without launching Chromium.
 */
export const INITIAL_EMPTY_STATE_RE =
  /\b(?:no (?:habits?|tasks?|items?|entries|records?|data|events?|orders?|customers?|projects?|notes?|shifts?|transactions?|messages?)\s+yet|nothing (?:here|to show|to display) yet|create your first (?:habit|task|item|entry|record|event|order|customer|project|note|shift|transaction|message)|add your first (?:habit|task|item|entry|record|event|order|customer|project|note|shift|transaction|message))\b/i;

/**
 * Whether a first-run frontend should be expected to contain seeded content.
 * Kept pure so the initial agentic sweep and the post-repair freshness check
 * cannot quietly apply different acceptance rules to the same build.
 */
export function shouldRequireInitialContent(opts: {
  agentType: string;
  taskDescription: string;
  userPrompt?: string | undefined;
  projectFiles?: Record<string, string> | undefined;
}): boolean {
  const isFullstackBuild =
    opts.taskDescription.startsWith("FULLSTACK BUILD:") ||
    opts.taskDescription.startsWith("FULLSTACK AUTH BUILD:");
  const existingProjectHasBackend = Object.keys(opts.projectFiles ?? {}).some((path) =>
    /(^|\/)(?:server|backend|api|db|database)(?:\/|\.|$)/i.test(path),
  );
  const originalUserRequest = opts.userPrompt ?? opts.taskDescription;
  const explicitlyRequestsEmptyFirstRun =
    /\bno sample data\b|\b(?:first|initial|default|start|begin|launch|open)\b.{0,45}\b(?:empty|blank)\b|\b(?:empty|blank)\b.{0,45}\b(?:first|initial|default|start|begin|launch)\b/i.test(
      originalUserRequest,
    );

  // This policy concerns seeded RECORDS only. A full-stack app may have a
  // genuinely empty database, and an explicit no-sample-data request must be
  // respected. Workspace completeness is checked separately below.
  return opts.agentType === "frontend" &&
    !isFullstackBuild &&
    !existingProjectHasBackend &&
    !explicitlyRequestsEmptyFirstRun;
}

const COLLECTION_SURFACE_PROMPT_RE =
  /\b(?:habits?|tasks?|to[ -]?do|trackers?|dashboards?|managers?|management|catalogs?|crm|inventory|kanban|calendars?|schedulers?|shift planners?|rosters?|expenses?|budgets?|invoices?|orders?|products?|customers?|clients?|contacts?|projects?|employees?|staff|bookings?|events?|transactions?|subscriptions?)\b/i;

const COLLECTION_SURFACE_EXEMPT_RE =
  /\b(?:blank|empty)\s+(?:starter|template|canvas)|(?:starter|template|canvas)\s+(?:blank|empty)|wireframe(?:\s+only)?|mock[- ]?up\s+only|static\s+prototype\s+only\b/i;

/**
 * Whether this build promises a real collection/workspace UI, independently
 * from whether its first-run data should be seeded. A live database may contain
 * zero rows, but that does not justify shipping only a heading and one button.
 */
export function shouldRequireCollectionSurface(opts: {
  agentType: string;
  taskDescription: string;
  userPrompt?: string | undefined;
}): boolean {
  if (opts.agentType !== "frontend") return false;
  const request = opts.userPrompt ?? opts.taskDescription;
  return COLLECTION_SURFACE_PROMPT_RE.test(request) &&
    !COLLECTION_SURFACE_EXEMPT_RE.test(request);
}

const CORE_JOURNEY_PROMPT_RE =
  /\b(?:habits?|tasks?|to[ -]?do|trackers?|kanban|calendars?|schedulers?|shift planners?|rosters?|crm|inventory|expenses?|budgets?|invoices?|orders?|products?|customers?|clients?|contacts?|projects?|employees?|staff|bookings?|events?|transactions?|subscriptions?)\b/i;

/** Products with a primary create/update/complete workflow need a real browser journey, not click-only evidence. */
export function shouldRequireCoreJourney(opts: {
  agentType: string;
  taskDescription: string;
  userPrompt?: string | undefined;
}): boolean {
  if (opts.agentType !== "frontend") return false;
  // browser_interact can create/complete records. Never make that a mandatory
  // side effect against a live user-owned database without an isolated test tenant.
  if (/^(?:FULLSTACK BUILD:|FULLSTACK AUTH BUILD:|EXISTING FULLSTACK EDIT:)/i.test(opts.taskDescription)) return false;
  const request = opts.userPrompt ?? opts.taskDescription;
  return CORE_JOURNEY_PROMPT_RE.test(request) &&
    !COLLECTION_SURFACE_EXEMPT_RE.test(request);
}

/**
 * Routes to visit, from the project's own files.
 *
 * `/` is always included and always first: it is the one route every app has,
 * and if it is broken nothing else matters. The rest come from whatever the
 * code declares, which is the same source `wiring.ts` uses to decide whether a
 * link points anywhere real — so the two agree by construction.
 *
 * Parameterised routes are dropped rather than guessed. Visiting `/shift/:id`
 * literally lands on a page with no such record and reports an empty state as
 * a failure, which is a false accusation, and inventing an id would be worse.
 */
export function routesToVisit(declared: string[]): string[] {
  const out = new Set<string>(["/"]);
  for (const r of declared) {
    if (!r.startsWith("/")) continue;
    if (r.includes(":") || r.includes("*")) continue;
    out.add(r);
  }
  return [...out];
}

/**
 * The script, written into the sandbox at runtime and run with the baked
 * Playwright.
 *
 * Deliberately NOT baked into the template image. `check-render.mjs` is, and
 * changing it means a template rebuild — where a failed build silently leaves
 * the last good image serving, which is how check_page stayed broken for three
 * weeks. A runtime write has no such failure mode: it either lands or the run
 * errors out loud. Same pattern as `lampcode-interact.mjs`.
 */
export const RENDER_SCRIPT = String.raw`import { chromium } from "playwright"
import { readFile } from "node:fs/promises"

const MAX_TEXT = ${MAX_TEXT_CHARS}
const INITIAL_EMPTY_STATE_RE = new RegExp(${JSON.stringify(INITIAL_EMPTY_STATE_RE.source)}, "i")
let base = "http://localhost:5173"
let routes = ["/"]
let REQUIRE_INITIAL_CONTENT = true
let REQUIRE_COLLECTION_SURFACE = false

const out = { routes: [], unreachable: [], unreachableReasons: {}, preflight: null }
let browser
// Declared out here so the finally block can drain them even if launch throws.
${TRAFFIC_DECLARE_JS}

try {
  const input = JSON.parse(await readFile(process.argv[2], "utf8"))
  if (typeof input.base === "string") base = input.base
  if (Array.isArray(input.routes)) routes = input.routes
  REQUIRE_INITIAL_CONTENT = input.requireInitialContent !== false
  REQUIRE_COLLECTION_SURFACE = input.requireCollectionSurface === true

  // Ask the dev server over plain HTTP BEFORE launching Chromium. This is the
  // one measurement that tells "nothing is listening on this port" apart from
  // "the browser could not drive the page", and the two have completely
  // different fixes: the first is ours (wrong port, dead dev server), the
  // second is the app's. Without it every failure arrived as the same
  // unusable sentence and a model burned rounds guessing between them.
  // Free, no browser, and it runs even when Chromium is broken.
  try {
    const t0 = Date.now()
    const res = await fetch(base + "/", { method: "GET", redirect: "manual" })
    out.preflight = { ok: true, status: res.status, ms: Date.now() - t0 }
  } catch (err) {
    out.preflight = { ok: false, error: String(err && err.message ? err.message : err).slice(0, 300) }
  }

  browser = await chromium.launch()
  const page = await browser.newPage()
  await page.setViewportSize({ width: 1440, height: 900 })

  // Record objective layout facts: these cannot judge visual taste, but they
  // catch mobile overflow and full-width authentication forms that DOM text
  // checks never see.
  const inspectLayout = () => page.evaluate(() => {
    const password = document.querySelector('input[type="password"]')
    const form = password ? (password.closest("form") || password) : null
    const formWidth = form ? Math.round(form.getBoundingClientRect().width) : null
    const bodyStyle = getComputedStyle(document.body)
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      horizontalOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      mainCount: document.querySelectorAll("main").length,
      navCount: document.querySelectorAll("nav").length,
      asideCount: document.querySelectorAll("aside").length,
      headingCount: document.querySelectorAll("h1").length,
      passwordFormWidth: formWidth,
      bodyFontFamily: bodyStyle.fontFamily.slice(0, 120),
      bodyBackground: bodyStyle.backgroundColor,
    }
  })

  // Collected per navigation: reset before each goto so one broken route does
  // not smear its errors across every route checked after it.
  let errors = []
  let failedRequests = []
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()) })
  page.on("pageerror", (err) => errors.push(String(err)))
  // Watched separately from the console because the console's own message for
  // a failed request is the useless "Failed to load resource: the server
  // responded with a status of 404" -- no URL, no method. Here the URL and
  // status are both available, which turns an unactionable line into "GET
  // /api/shifts returned 500": the single most useful thing this check can
  // tell a model about an app whose buttons appear to do nothing.
  page.on("response", (res) => {
    const status = res.status()
    if (status >= 400) failedRequests.push({ url: res.url(), status })
  })

${TRAFFIC_RECORDER_JS}

  let navigated = false
  for (const route of routes) {
    errors = []
    failedRequests = []
    try {
      navigated = false
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(base + route, { waitUntil: "networkidle", timeout: 12000 })
      navigated = true
      await page.waitForTimeout(400) // let async errors surface after load

      const blank = await page.evaluate(() => {
        const root = document.querySelector("#root, #__next")
        if (root) return (root.textContent || "").trim().length === 0
        const main = document.querySelector("main, [role=main]")
        const bodyText = (document.body?.innerText || "").replace(/\\s+/g, " ").trim()
        return !(main && (main.textContent || "").trim()) && bodyText.length < 20
      })

      // Vite's error overlay is a CUSTOM ELEMENT on document.body, not a child
      // of #root, and a module-resolution failure never reaches the console --
      // so neither of the checks above can see it. Its message text is the one
      // string that says what to fix.
      const overlay = await page.evaluate(() => {
        const el = document.querySelector("vite-error-overlay")
        if (!el) return null
        const text = (el.shadowRoot ? el.shadowRoot.textContent : el.textContent) || ""
        return text.replace(/\s+/g, " ").trim().slice(0, 500)
      })

      // page.evaluate() accepts exactly ONE argument. Four were passed here
      // from 2026-11-08, so Playwright threw "Too many arguments. If you need
      // to pass more than 1 argument to the function wrap them in an object."
      // on EVERY route of EVERY build. The throw landed in the route catch
      // below, which reported the page "unreachable" -- so the page gate has
      // been failing for a month on apps that rendered perfectly. Measured on
      // build 88b79822 (2026-12-10): the pre-flight GET answered 200 in 56ms
      // and the recorded reason was that exact sentence. One object, which is
      // what the error itself tells you to do.
      const pageContent = await page.evaluate(({ cap, emptyStatePattern, requireInitialContent, requireCollectionSurface }) => {
        const body = document.body
        const fullText = (body?.innerText || "").replace(/\s+/g, " ").trim()
        const emptyState = requireInitialContent
          ? fullText.match(new RegExp(emptyStatePattern, "i"))?.[0] || null
          : null

        // Measure the primary workspace, not just the whole document. A real
        // backend can return zero records, but the app must still render its
        // summary, list/table container, guidance and useful empty-state actions.
        const root = document.querySelector("#root, #__next")
        const surface = document.querySelector("main, [role=main]") || root || body
        const visible = (el) => {
          const style = getComputedStyle(el)
          return style.display !== "none" && style.visibility !== "hidden" &&
            Number(style.opacity) !== 0 && el.getClientRects().length > 0
        }
        const surfaceText = (surface?.innerText || "").replace(/\s+/g, " ").trim()
        const semanticBlocks = surface
          ? [...surface.querySelectorAll("section, article, table, ul, ol, form, [role=list], [role=grid], [role=table]")]
              .filter(visible).length
          : 0
        const headings = surface
          ? [...surface.querySelectorAll("h1, h2, h3")].filter(visible).length
          : 0
        const candidates = surface
          ? [surface, ...surface.querySelectorAll("div, section, article, main, ul, ol, table, form")]
          : []
        let meaningfulGroups = 0
        for (const node of candidates) {
          const count = [...node.children].filter((child) =>
            visible(child) && (child.innerText || "").replace(/\s+/g, " ").trim().length >= 12
          ).length
          meaningfulGroups = Math.max(meaningfulGroups, count)
        }
        const hasWorkspaceContent = surfaceText.length >= 90 &&
          (semanticBlocks > 0 || meaningfulGroups >= 2 || headings >= 3)
        const contentIssue = requireCollectionSurface && !hasWorkspaceContent
          ? "The collection product is only a shell: the primary workspace has " +
            surfaceText.length + " text characters, " + semanticBlocks +
            " semantic content block(s), " + meaningfulGroups +
            " meaningful content group(s), and " + headings +
            " heading(s). Build the actual dashboard/list/table/progress surface and a useful empty-data state. Do not invent rows in a real database."
          : null

        return {
          text: fullText.slice(0, cap),
          emptyState,
          contentIssue,
        }
      }, {
        cap: MAX_TEXT,
        emptyStatePattern: INITIAL_EMPTY_STATE_RE.source,
        requireInitialContent: REQUIRE_INITIAL_CONTENT,
        requireCollectionSurface: REQUIRE_COLLECTION_SURFACE,
      })

      const desktopLayout = await inspectLayout()
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForTimeout(120)
      const mobileLayout = await inspectLayout()
      await page.setViewportSize({ width: 1440, height: 900 })

      out.routes.push({
        route,
        blank,
        overlay: overlay || undefined,
        errors,
        failedRequests,
        text: pageContent.text,
        emptyState: pageContent.emptyState || undefined,
        contentIssue: pageContent.contentIssue || undefined,
        layout: { desktop: desktopLayout, mobile: mobileLayout },
      })
    } catch (err) {
      // The reason used to be discarded here, which is why every browser
      // failure reached the model, the owner and the record as the same
      // four words with no cause attached. The navigated flag separates the
      // two cases this catch used to merge: a route that never opened, and a
      // route that opened fine and then failed during inspection. Calling
      // the second one "unreachable" was simply untrue.
      // (No backticks in this comment: the whole script is a String.raw
      // template literal, so one would end it mid-file.)
      out.unreachable.push(route)
      out.unreachableReasons[route] = {
        navigated,
        message: String(err && err.message ? err.message : err).slice(0, 300),
      }
    }
  }
} catch (err) {
  out.fatal = String(err && err.stack ? err.stack : err).slice(0, 600)
} finally {
  // Drained BEFORE the browser closes: res.text() on a closed page fails, and
  // a contract half-read is worse than one honestly short.
${TRAFFIC_DRAIN_JS}
  out.exchanges = __lcExchanges
  if (browser) { try { await browser.close() } catch {} }
}

console.log("LAMPCODE_RENDER:" + JSON.stringify(out))
`;

/**
 * Read the script's one marked line.
 *
 * Marked rather than "the last line" because this runs in a sandbox where npm
 * and node are free to print whatever they like, before or after. The old
 * check parsed the last line and a single trailing warning would have made a
 * working page look unverifiable.
 *
 * Returns null when nothing parseable was produced — the caller must report
 * that as "could not check", never as a pass. Saying the pages rendered fine
 * when the browser never opened them is how an agent ships a blank app while
 * believing it verified one.
 */
export function parseRenderReport(stdout: string): RenderReport | null {
  const marker = "LAMPCODE_RENDER:";
  const line = stdout.split("\n").reverse().find((l) => l.includes(marker));
  if (!line) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(line.slice(line.indexOf(marker) + marker.length).trim());
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;

  const o = raw as Record<string, unknown>;
  const rawRoutes = Array.isArray(o["routes"]) ? o["routes"] : [];
  const routes: RouteRender[] = [];

  for (const entry of rawRoutes) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const route = typeof e["route"] === "string" ? e["route"] : null;
    if (!route) continue;

    const blank = e["blank"] === true;
    const overlay = typeof e["overlay"] === "string" && e["overlay"].trim() ? e["overlay"].trim() : undefined;
    const errors = (Array.isArray(e["errors"]) ? e["errors"] : [])
      .filter((x): x is string => typeof x === "string")
      .map((x) => x.trim())
      .filter((x) => x.length > 0 && !isHmrNoise(x));
    const text = typeof e["text"] === "string" ? e["text"].slice(0, MAX_TEXT_CHARS) : "";
    const emptyState = typeof e["emptyState"] === "string" && e["emptyState"].trim()
      ? e["emptyState"].trim().slice(0, 120)
      : undefined;
    const contentIssue = typeof e["contentIssue"] === "string" && e["contentIssue"].trim()
      ? e["contentIssue"].trim().slice(0, 500)
      : undefined;

    const failedRequests = (Array.isArray(e["failedRequests"]) ? e["failedRequests"] : [])
      .flatMap((x) => {
        if (typeof x !== "object" || x === null) return [];
        const f = x as Record<string, unknown>;
        const url = typeof f["url"] === "string" ? f["url"] : null;
        const status = typeof f["status"] === "number" ? f["status"] : null;
        if (url === null || status === null || COSMETIC_ASSET.test(url)) return [];
        return [{ url, status }];
      });

    const rawLayout = typeof e["layout"] === "object" && e["layout"] !== null
      ? e["layout"] as Record<string, unknown>
      : null;
    const parseViewport = (value: unknown): ViewportLayout | undefined => {
      if (typeof value !== "object" || value === null) return undefined;
      const v = value as Record<string, unknown>;
      const number = (key: string): number | null =>
        typeof v[key] === "number" && Number.isFinite(v[key]) ? v[key] as number : null;
      const width = number("width"), height = number("height"), scrollWidth = number("scrollWidth");
      const horizontalOverflow = number("horizontalOverflow"), mainCount = number("mainCount");
      const navCount = number("navCount"), asideCount = number("asideCount"), headingCount = number("headingCount");
      if ([width, height, scrollWidth, horizontalOverflow, mainCount, navCount, asideCount, headingCount].some((n) => n === null)) return undefined;
      return {
        width: width!, height: height!, scrollWidth: scrollWidth!, horizontalOverflow: horizontalOverflow!,
        mainCount: mainCount!, navCount: navCount!, asideCount: asideCount!, headingCount: headingCount!,
        passwordFormWidth: number("passwordFormWidth"),
        bodyFontFamily: typeof v["bodyFontFamily"] === "string" ? v["bodyFontFamily"].slice(0, 120) : "",
        bodyBackground: typeof v["bodyBackground"] === "string" ? v["bodyBackground"].slice(0, 80) : "",
      };
    };
    const desktop = rawLayout ? parseViewport(rawLayout["desktop"]) : undefined;
    const mobile = rawLayout ? parseViewport(rawLayout["mobile"]) : undefined;
    const layoutIssues: string[] = [];
    if (mobile && mobile.horizontalOverflow > 8) {
      layoutIssues.push(`mobile layout overflows horizontally by ${mobile.horizontalOverflow}px at ${mobile.width}px`);
    }
    if (desktop?.passwordFormWidth !== null && desktop?.passwordFormWidth !== undefined && desktop.passwordFormWidth > 560) {
      layoutIssues.push(`authentication form is too wide on desktop (${desktop.passwordFormWidth}px; expected a constrained card/panel no wider than 560px)`);
    }
    if (mobile?.passwordFormWidth !== null && mobile?.passwordFormWidth !== undefined && mobile.passwordFormWidth > 370) {
      layoutIssues.push(`authentication form has no safe mobile side margin (${mobile.passwordFormWidth}px at ${mobile.width}px)`);
    }
    const layout = desktop || mobile ? {
      ...(desktop ? { desktop } : {}),
      ...(mobile ? { mobile } : {}),
    } : undefined;

    routes.push({
      route,
      // Layout findings are ADVISORY and deliberately not part of `ok`.
      //
      // Measured 2026-12-07 by running this file's own three rules, through
      // the same Playwright measurement, against ordinary pages: a correct
      // five-column data table inside a `max-width` wrapper overflows a 390px
      // viewport by 73px, and a `max-width: 420px` card centred with `mx-auto`
      // is exactly 390px wide on a 390px screen — so BOTH of the most common
      // shapes a generated app has failed this gate with nothing wrong in the
      // markup. While they were ANDed in here, a 73px mobile overflow carried
      // the same verdict as a page that renders nothing, and production went
      // three weeks with zero verified successes.
      //
      // Same treatment, for the same stated reason, as `orphan-endpoint` and
      // `placeholder-text` in wiring.ts: the fix is a product decision, so it
      // is reported, not enforced. `formatRenderForAgent` still presses the
      // model to fix them during the build, and `layoutFindings` keeps them on
      // the checks card — what changed is only that a design note can no
      // longer claim the app does not open.
      // `emptyState` is deliberately NOT a term here any more (2026-12-11).
      // Whether a first run should show seeded sample rows is a product
      // decision, so it is reported as an advisory finding and never fails the
      // gate — bite 22, same treatment as `layoutIssues`, and for the same
      // reason: a complete, working habit tracker was failed on the words
      // "Add your first habit" while its type check passed and every control
      // was wired. `contentIssue` STAYS: a promised workspace that shipped a
      // heading and a button is hollow whoever is asked.
      ok: !blank && !overlay && !contentIssue && errors.length === 0 && failedRequests.length === 0,
      blank,
      errors,
      ...(emptyState ? { emptyState } : {}),
      ...(contentIssue ? { contentIssue } : {}),
      ...(overlay ? { overlay } : {}),
      failedRequests,
      text,
      ...(layout ? { layout } : {}),
      ...(layoutIssues.length ? { layoutIssues } : {}),
    });
  }

  const unreachable = (Array.isArray(o["unreachable"]) ? o["unreachable"] : [])
    .filter((x): x is string => typeof x === "string");

  // Kept even when empty is impossible to distinguish from absent here, so
  // the field is omitted rather than defaulted: a reader must be able to tell
  // "this report predates reason capture" from "this run recorded no reason".
  const rawReasons = o["unreachableReasons"];
  const unreachableReasons: Record<string, { navigated: boolean; message: string }> = {};
  if (rawReasons && typeof rawReasons === "object") {
    for (const [route, value] of Object.entries(rawReasons as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const v = value as Record<string, unknown>;
      const message = typeof v["message"] === "string" ? v["message"] : "";
      if (!message) continue;
      unreachableReasons[route] = { navigated: v["navigated"] === true, message };
    }
  }

  const rawPreflight = o["preflight"];
  let preflight: RenderReport["preflight"];
  if (rawPreflight && typeof rawPreflight === "object") {
    const p = rawPreflight as Record<string, unknown>;
    if (p["ok"] === true && typeof p["status"] === "number") {
      preflight = { ok: true, status: p["status"], ms: typeof p["ms"] === "number" ? p["ms"] : 0 };
    } else if (p["ok"] === false && typeof p["error"] === "string") {
      preflight = { ok: false, error: p["error"] };
    }
  }

  // `fatal` was written by the script and read by nobody, so a run that threw
  // before it ever opened a page reported exactly as much as a run that
  // worked. Carry it.
  const fatal = typeof o["fatal"] === "string" && o["fatal"] ? o["fatal"] : undefined;

  // Omitted entirely when the script recorded none, so a reader can tell "this
  // report predates traffic recording" from "this run made no requests".
  const exchanges = parseExchangeList(o["exchanges"]);

  return {
    routes,
    unreachable,
    ...(Object.keys(unreachableReasons).length > 0 ? { unreachableReasons } : {}),
    ...(preflight ? { preflight } : {}),
    ...(fatal ? { fatal } : {}),
    ...(exchanges.length > 0 ? { exchanges } : {}),
  };
}

/** Everything rendered and nothing errored. */
export function allRoutesOk(report: RenderReport): boolean {
  // A sweep that visited NO route has not shown that anything renders.
  // `[].every(...)` is true, so without this line a parseable report carrying
  // an empty route list read as a clean PASS — the exact false pass this gate
  // exists to prevent, and it reached all three callers: the page verdict, the
  // post-repair revalidation status, and the gate that lets the interaction
  // probe run. `routesToVisit` always seeds "/", so an empty list means the
  // sandbox script came back without having observed the page, not that there
  // was nothing to observe.
  if (report.routes.length === 0) return false;
  return report.unreachable.length === 0 && report.routes.every((r) => r.ok);
}

/**
 * A second check reports only what MOVED.
 *
 * The browser sweep is nearly free; the expensive part is that everything this
 * tool returns is re-paid in the model's context on every round that follows.
 * A build that checks eight times should not pay eight times to be told the
 * same four pages are still fine.
 *
 * Two rules keep this from becoming a way to hide problems:
 *
 *   A route that is STILL broken is always restated. Silence about a known
 *   failure reads as "fixed" to a model that has forgotten it, and the one
 *   thing this whole module exists to prevent is an agent believing it
 *   verified something it did not.
 *
 *   Text that changed is always shown, even on a page that was and remains
 *   fine. That is how the model finds out whether its last edit reached the
 *   screen — which, for a model whose written code sometimes never applies, is
 *   the single most useful thing a re-check can say.
 */
function formatRenderDiff(now: RenderReport, before: RenderReport): string {
  const prior = new Map(before.routes.map((r) => [r.route, r]));
  const fixed: string[] = [];
  const brokeNow: RouteRender[] = [];
  const stillBroken: RouteRender[] = [];
  const changedText: RouteRender[] = [];
  const appeared: RouteRender[] = [];

  for (const r of now.routes) {
    const was = prior.get(r.route);
    if (!was) {
      appeared.push(r);
      continue;
    }
    if (was.ok && !r.ok) brokeNow.push(r);
    else if (!was.ok && r.ok) fixed.push(r.route);
    else if (!r.ok) stillBroken.push(r);
    else if (r.text !== was.text) changedText.push(r);
  }

  const gone = before.routes.filter((r) => !now.routes.some((n) => n.route === r.route));
  const lines: string[] = [];

  for (const r of brokeNow) {
    lines.push(`  ${r.route} BROKE: ${describeProblem(r)}`);
    if (r.text) lines.push(`      shows: "${r.text}"`);
  }
  for (const r of appeared) {
    lines.push(
      r.ok
        ? `  ${r.route} is new — ${r.text ? `shows "${r.text}"` : "renders, but has NO text on it at all"}`
        : `  ${r.route} is new and BROKEN: ${describeProblem(r)}`,
    );
  }
  for (const route of fixed) lines.push(`  ${route} is fixed — it renders now`);
  // Always restated. See the second rule above.
  for (const r of stillBroken) lines.push(`  ${r.route} is STILL broken: ${describeProblem(r)}`);
  for (const r of changedText) lines.push(`  ${r.route} now shows: "${r.text}"`);
  if (gone.length > 0) lines.push(`  no longer declared: ${gone.map((r) => r.route).join(", ")}`);

  if (now.unreachable.length > 0) {
    lines.push(
      `  could not open: ${now.unreachable.join(", ")} — nothing was verified about these.`,
    );
  }

  if (lines.length === 0) {
    const n = now.routes.length;
    return `No change since the last check — all ${n} page(s) still render, with the same content.`;
  }

  return `Since the last check:\n${lines.join("\n")}`;
}

/** `GET /api/shifts returned 500`, which is actionable, rather than a count. */
function describeRequests(r: RouteRender): string {
  return r.failedRequests
    .map((f) => {
      // Only the path. The sandbox host is noise the model cannot act on and
      // pays for on every later round.
      let path = f.url;
      try { path = new URL(f.url).pathname; } catch { /* not absolute; use as-is */ }
      return `${path} returned ${f.status}`;
    })
    .join("; ");
}

function describeProblem(r: RouteRender): string {
  // `emptyState` is deliberately NOT consulted here, and its removal from this
  // function matters as much as its removal from `ok` (2026-12-11). It used to
  // be the FIRST branch, so a route that failed on a console error while also
  // showing "Add your first habit" was described to the model as showing an
  // empty state "instead of populated sample content" — the real cause hidden
  // behind an advisory note. Now that it cannot fail a route on its own, a
  // failing route always has one of the causes below, and the empty state is
  // reported separately as the note it is.
  if (r.contentIssue) return r.contentIssue;
  if (r.blank) {
    return r.errors.length > 0
      ? `renders NOTHING (#root is empty) — ${r.errors[0]}`
      : "renders NOTHING (#root is empty, and no error explains why)";
  }
  if (r.overlay) return `Vite error overlay: ${r.overlay}`;
  const parts: string[] = [];
  if (r.errors.length > 0) parts.push(`console error: ${r.errors.join("; ")}`);
  if (r.failedRequests.length > 0) parts.push(`request failed: ${describeRequests(r)}`);
  if (r.layoutIssues?.length) parts.push(...r.layoutIssues);
  return parts.join(" · ");
}

/**
 * What the model is told.
 *
 * Verbose exactly where something is wrong and terse everywhere else, because
 * every line here is re-paid on every later round. A broken route gets its
 * error AND its text, since the two together are usually what identifies the
 * cause. A working route gets its text once — short, but present, because a
 * page that renders the wrong thing is the failure this check exists to catch
 * and an "ok" alone would hide it exactly as the old one-sentence check did.
 */
export function formatRenderForAgent(report: RenderReport, previous?: RenderReport | null): string {
  if (previous) return formatRenderDiff(report, previous);

  const lines: string[] = [];

  if (report.routes.length === 0 && report.unreachable.length === 0) {
    return "No routes could be checked.";
  }

  const broken = report.routes.filter((r) => !r.ok);
  const working = report.routes.filter((r) => r.ok);

  if (broken.length > 0) {
    lines.push(`${broken.length} of ${report.routes.length} page(s) are broken:`);
    for (const r of broken) {
      lines.push(`  ${r.route} — ${describeProblem(r)}`);
      if (r.text) lines.push(`      shows: "${r.text}"`);
    }
  }

  if (report.unreachable.length > 0) {
    lines.push(
      `Could not open: ${report.unreachable.join(", ")} — the page did not load at all. ` +
      `Nothing was verified about these; do not treat them as working.`,
    );
  }

  if (working.length > 0) {
    lines.push(
      broken.length > 0 || report.unreachable.length > 0
        ? `Rendering normally:`
        : `All ${working.length} page(s) render:`,
    );
    for (const r of working) {
      lines.push(r.text ? `  ${r.route} — "${r.text}"` : `  ${r.route} — renders, but has NO text on it at all`);
    }
  }

  // Report browser-measured facts without pretending they are a subjective aesthetic score.
  for (const r of report.routes) {
    const d = r.layout?.desktop;
    const m = r.layout?.mobile;
    if (!d && !m) continue;
    const summary = [
      d ? `desktop ${d.width}px: overflow=${d.horizontalOverflow}px, main=${d.mainCount}, nav=${d.navCount}, aside=${d.asideCount}, h1=${d.headingCount}${d.passwordFormWidth === null ? "" : `, auth-form=${d.passwordFormWidth}px`}` : "",
      m ? `mobile ${m.width}px: overflow=${m.horizontalOverflow}px${m.passwordFormWidth === null ? "" : `, auth-form=${m.passwordFormWidth}px`}` : "",
    ].filter(Boolean).join("; ");
    lines.push(`  ${r.route} layout audit: ${summary}`);
    for (const issue of r.layoutIssues ?? []) lines.push(`    UI FIX REQUIRED: ${issue}`);
  }

  // The first-run empty state, as a NOTE on whatever the route's verdict was.
  // It is reported on passing routes too, which is the normal case for it, and
  // it is worded as a question rather than an instruction: seeding sample rows
  // into somebody's first run is a product decision, and on a real database it
  // would be inventing their data. Reported because an advisory signal that
  // stops being shown has been deleted, not relaxed (bite 22).
  for (const r of report.routes) {
    if (!r.emptyState) continue;
    lines.push(
      `  ${r.route} opens on the initial empty state "${r.emptyState}". That is not a ` +
      `failure and nothing needs inventing in a real database — but check the screen ` +
      `around it is a real workspace with its sections, counts and controls in place, ` +
      `not just that sentence.`,
    );
  }

  // The point of carrying the text back. A page can render, type-check and
  // pass its tests while showing none of what was asked for — which is exactly
  // what ROTA did — so the model is told to read what it just saw rather than
  // treat a clean error count as success.
  if (broken.length === 0 && report.unreachable.length === 0) {
    lines.push(
      `No errors anywhere. Now read the text above: does each page actually show what ` +
      `the user asked for? A collection product may have zero live records, but its ` +
      `workspace still needs real sections, useful summaries and an intentional empty-data ` +
      `state — a page that renders only a heading and one button is not complete.`,
    );
  }

  return lines.join("\n");
}
