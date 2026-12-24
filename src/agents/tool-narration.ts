/**
 * The one place a tool call is turned into words a person can read.
 *
 * The chat used to show the model's raw reasoning and a bare snake_case tool
 * name, which is why the build looked unreadable even when it went well. Both
 * tenses live here, together, so the live status line and the finished row can
 * never describe the same call differently — and so the frontend never has to
 * guess a verb from a tool name it does not own.
 *
 * Phrasing rule: say what it did for the USER, not what it did to the repo.
 * `find_wiring_gaps` is "Checked every button and form", not "Ran the wiring
 * analyser". The checks are the product's best argument; naming them in
 * maintainer language is how they stayed invisible.
 */

export interface ToolNarration {
  /** Finished row: "Read src/App.tsx". */
  label: string;
  /** Live line, present tense, no ellipsis: "Reading src/App.tsx". */
  active: string;
}

interface Phrase {
  past: string;
  present: string;
  /** Argument holding the thing to name after the verb. */
  arg?: string;
  /** Said after the verb when `arg` is absent, so the row still reads as a sentence. */
  orElse?: string;
  /** Argument holding a list whose LENGTH is named: "Wrote 19 files". */
  countArg?: string;
  countNoun?: string;
}

const PHRASES: Record<string, Phrase> = {
  read_file: { past: "Read", present: "Reading", arg: "path" },
  read_project_file: { past: "Read", present: "Reading", arg: "path" },
  write_files: {
    past: "Wrote",
    present: "Writing",
    countArg: "files",
    countNoun: "file",
  },
  edit_file: { past: "Edited", present: "Editing", arg: "path" },
  // `paths` is a LIST (tools.ts), and naming `path` here printed a bare
  // "Deleted" on every real deletion (2026-12-24).
  delete_file: { past: "Deleted", present: "Deleting", arg: "paths" },
  glob: { past: "Looked for files matching", present: "Looking for files matching", arg: "pattern" },
  grep: { past: "Searched the code for", present: "Searching the code for", arg: "pattern" },
  web_fetch: { past: "Read the page", present: "Reading the page", arg: "url" },
  search_engineering_decisions: { past: "Searched past decisions for", present: "Searching past decisions for", arg: "query" },
  get_engineering_decision: { past: "Retrieved decision", present: "Retrieving decision", arg: "id" },
  get_symbol_history: { past: "Checked history for", present: "Checking history for", arg: "target" },
  integrations_status: { past: "Checked connected services", present: "Checking connected services" },
  github_query: { past: "Checked GitHub", present: "Checking GitHub" },
  vercel_query: { past: "Checked Vercel", present: "Checking Vercel" },
  shopify_query: { past: "Checked Shopify", present: "Checking Shopify" },
  netlify_query: { past: "Checked Netlify", present: "Checking Netlify" },
  supabase_query: { past: "Checked Supabase", present: "Checking Supabase" },
  wordpress_query: { past: "Checked WordPress", present: "Checking WordPress" },
  twilio_query: { past: "Checked Twilio", present: "Checking Twilio" },
  sendgrid_query: { past: "Checked SendGrid", present: "Checking SendGrid" },
  mailchimp_query: { past: "Checked Mailchimp", present: "Checking Mailchimp" },
  // REST-backed writes — the approval card already names exactly what will
  // happen, so narration stays provider-level.
  shopify_write: { past: "Updated Shopify", present: "Updating Shopify" },
  wordpress_write: { past: "Updated WordPress", present: "Updating WordPress" },
  twilio_write: { past: "Sent the message", present: "Sending the message" },
  sendgrid_write: { past: "Updated SendGrid", present: "Updating SendGrid" },
  mailchimp_write: { past: "Updated Mailchimp", present: "Updating Mailchimp" },
  // GitHub PAT writes — same provider-level narration as the REST writes.
  github_write: { past: "Updated GitHub", present: "Updating GitHub" },
  github_merge: { past: "Merged the pull request", present: "Merging the pull request" },
  code_intel: { past: "Looked up", present: "Looking up", arg: "symbol" },
  impact_analysis: { past: "Checked what this affects", present: "Checking what this affects" },

  // The gates. Plain language on purpose: these are the lines that tell a
  // person the build was checked rather than hoped over.
  // Shown because it is work, not chatter: the user sees that the agent is
  // keeping track of what it learned rather than re-deriving it later.
  note_finding: { past: "Wrote down what it found", present: "Writing down what it found" },
  start_process: { past: "Started a process", present: "Starting a process", arg: "name" },
  process_output: { past: "Read a process's output", present: "Reading a process's output", arg: "name" },
  stop_process: { past: "Stopped a process", present: "Stopping a process", arg: "name" },
  update_plan: { past: "Updated the plan", present: "Updating the plan" },
  research: { past: "Looked something up in a separate read", present: "Looking something up" },
  view_image: { past: "Looked at", present: "Looking at", arg: "path", orElse: "an image" },
  find_wiring_gaps: {
    past: "Checked every button and form",
    present: "Checking every button and form",
  },
  find_dead_code: { past: "Looked for unused code", present: "Looking for unused code" },
  review_code: { past: "Reviewed the code", present: "Reviewing the code" },
  browser_interact: {
    past: "Tried the controls in a browser",
    present: "Trying the controls in a browser",
  },
  look_at_page: { past: "Looked at the page", present: "Looking at the page" },
  ingest_repo: { past: "Loaded the repository", present: "Loading the repository" },
  check_api: { past: "Checked the API contract", present: "Checking the API contract" },
  check_authz: { past: "Probed authorization", present: "Probing authorization" },
  check_inputs: { past: "Tried malformed input", present: "Trying malformed input" },
  check_render: { past: "Checked every page renders", present: "Checking every page renders" },

  read_logs: { past: "Read the logs", present: "Reading the logs" },
  shell: { past: "Ran a command", present: "Running a command" },
  fetch_reference: { past: "Read the documentation", present: "Reading the documentation" },
  web_search: { past: "Searched the web for", present: "Searching the web for", arg: "query" },
  list_skills: { past: "Checked your Skills Library", present: "Checking your Skills Library" },
  load_skill: { past: "Loaded extra guidance", present: "Loading extra guidance" },
  install_skill_from_github: { past: "Installed a GitHub skill", present: "Installing a GitHub skill" },
  // Self-authored tools. Worded for the person watching the build, who has not
  // read any of this: "a tool" means nothing to them, so each phrase says what
  // the tool is FOR. The authoring phrase deliberately mentions the test,
  // because that is the part that makes the whole thing trustworthy.
  search_tools: { past: "Looked for a tool it already has", present: "Looking for a tool it already has" },
  author_tool: { past: "Wrote and tested a new tool", present: "Writing a new tool, then testing it" },
  run_tool: { past: "Used a tool it wrote earlier", present: "Using a tool it wrote earlier" },
  install_plugin_from_github: { past: "Installed a GitHub plugin", present: "Installing a GitHub plugin" },
  list_plugins: { past: "Checked your installed plugins", present: "Checking your installed plugins" },
  load_plugin_capability: { past: "Loaded plugin guidance", present: "Loading plugin guidance" },
  manage_plugin: { past: "Updated an installed plugin", present: "Updating an installed plugin" },

  checkpoint: { past: "Saved a checkpoint", present: "Saving a checkpoint" },
  revert: { past: "Rolled the files back", present: "Rolling the files back" },
  diff_since: { past: "Compared the changes", present: "Comparing the changes" },

  deploy_app: { past: "Deployed the app", present: "Deploying the app" },
  ask_user: { past: "Asked you a question", present: "Asking you a question" },
  request_write_action: { past: "Asked for permission", present: "Asking for permission" },
};

/** Keeps a long path readable without hiding which file it is. */
function shortenPath(value: string): string {
  const clean = value.replace(/^\.?\//, "");
  if (clean.length <= 48) return clean;
  const parts = clean.split("/");
  const name = parts[parts.length - 1] ?? clean;
  return name.length >= 44 ? `…${name.slice(-44)}` : `…/${name}`;
}

/**
 * A URL is shortened from the RIGHT, keeping the host.
 *
 * `shortenPath` keeps the last segment, which is the right answer for a file —
 * `…/Component.tsx` is what the user is looking for. It is the wrong answer for
 * a URL: `https://nextjs.org/docs/app/building-your-application/routing` is 61
 * characters, so the old rule showed `…/routing` and threw away the host, which
 * is the one part of a URL that says WHERE the model went. Added 2026-12-09 with
 * `web_fetch`, whose argument is always a URL.
 */
function shortenUrl(value: string): string | undefined {
  let host: string;
  let rest: string;
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    host = u.host;
    rest = u.pathname === "/" ? "" : u.pathname;
  } catch {
    return undefined;
  }
  if (value.length <= 48) return value;
  // Host first, then as much of the tail of the path as fits beside it.
  const room = 44 - host.length;
  if (room <= 3) return host;
  return rest.length <= room ? `${host}${rest}` : `${host}/…${rest.slice(-(room - 2))}`;
}

function describeArg(value: unknown): string | undefined {
  // A list of names: the first, and how many more — "Deleted a.ts and 2 more".
  if (Array.isArray(value)) {
    const named = value.map(describeArg).filter((v): v is string => v !== undefined);
    if (named.length === 0) return undefined;
    return named.length === 1 ? named[0] : `${named[0]} and ${named.length - 1} more`;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const asUrl = shortenUrl(trimmed);
  if (asUrl !== undefined) return asUrl;
  if (trimmed.includes("/") || /\.\w{1,10}$/.test(trimmed)) return shortenPath(trimmed);
  return trimmed.length <= 48 ? `"${trimmed}"` : `"${trimmed.slice(0, 47)}…"`;
}

/**
 * A tool this module has no phrase for still gets readable words rather than a
 * raw identifier — a new tool should look unpolished, not broken.
 */
function fallback(tool: string): Phrase {
  // `<server>__<tool>` is a connected service's tool (MCP, REST). Read as
  // words it came out "Ran notes  get note" (a real turn, 2026-12-22); the
  // server and the tool are two things and are named as two things.
  const sep = tool.indexOf("__");
  if (sep > 0) {
    const server = tool.slice(0, sep);
    const words = tool.slice(sep + 2).replace(/_/g, " ");
    return { past: `Ran ${words} on ${server}`, present: `Running ${words} on ${server}` };
  }
  const words = tool.replace(/_/g, " ");
  return { past: `Ran ${words}`, present: `Running ${words}` };
}

/**
 * Tool arguments reach both callers as the JSON STRING the model emitted, not
 * as an object — `toolCalls: Array<{ id; name; arguments: string }>` in
 * stream-handler.ts, and the same values in dispatcher.ts.
 *
 * Getting this wrong is what shipped "Read" and "Edited" with no filename on
 * them: the object check silently rejected every string, so no argument was
 * ever read and every label lost its target. Seen in production 2026-10-23.
 * The first version of the test for this passed an object, which the callers
 * never send — a test can only prove what it was given is handled.
 */
function argumentBag(args: unknown): Record<string, unknown> {
  if (typeof args === "string") {
    const text = args.trim();
    if (!text) return {};
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      // A partially streamed tool call is not yet valid JSON. Saying less is
      // right here: the result event will re-label the row once it completes.
      return {};
    }
  }
  return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
}

export function narrateTool(tool: string, args?: unknown): ToolNarration {
  const phrase = PHRASES[tool] ?? fallback(tool);
  const bag = argumentBag(args);

  let suffix = "";
  if (phrase.countArg) {
    const list = bag[phrase.countArg];
    const count = Array.isArray(list) ? list.length : 0;
    // A count of zero means the arguments were not on this event, not that the
    // model wrote nothing — so say nothing rather than "0 files".
    if (count > 0) suffix = ` ${count} ${phrase.countNoun}${count === 1 ? "" : "s"}`;
  } else if (phrase.arg) {
    const described = describeArg(bag[phrase.arg]) ?? phrase.orElse;
    if (described) suffix = ` ${described}`;
  }

  return { label: `${phrase.past}${suffix}`, active: `${phrase.present}${suffix}` };
}

/** "+12 −3" for an edit row. Uses a real minus sign, not a hyphen. */
export function formatLineDelta(added: number, removed: number): string | undefined {
  if (added <= 0 && removed <= 0) return undefined;
  const parts: string[] = [];
  if (added > 0) parts.push(`+${added}`);
  if (removed > 0) parts.push(`−${removed}`);
  return parts.join(" ");
}
