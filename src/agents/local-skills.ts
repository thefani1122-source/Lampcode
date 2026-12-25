/**
 * Skills that ship WITH Lampcode for the terminal and the window (2026-12-24).
 *
 * The web's built-in skills (src/skills/*.md) are written for its Next.js
 * template and its sandbox, so they are not offered on a person's own machine
 * — and the package ships only `dist`, so the files are not even there. These
 * are written for this surface instead: what is true of ANY folder and ANY
 * toolchain, plus what the harness here can and cannot do. They are text in a
 * module so the bundle carries them; nothing reads them from the disk, which
 * is the point — a file on disk under a known name is something a cloned
 * repository can supply.
 *
 * Bodies are loaded on demand (load_skill "lampcode:<name>"); only the name
 * and description reach every request, through the local skill index.
 *
 * Keep each one about what a model gets WRONG without it, not a tutorial on
 * what it already knows. When a fact here is about a tool, check it against
 * the tool's own definition (src/agents/tools.ts) — bite 4 is this file's
 * failure mode as much as the prompt's.
 */

export const BUNDLED_SKILL_PREFIX = "lampcode:";

export interface BundledSkill {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

const CHECK_YOUR_WORK = `# Checking your work on this machine

There is no preview pane here and no browser tool. What you can measure, you
measure with the project's own commands and the process tools. Say what you
measured, and never describe a page as looking right unless you looked at it.

## Order
1. The project's own checks: tests, then the type check or lint if declared.
   Lampcode runs the declared ones itself when you say you are done, so make
   \`npm test\` (or pytest, cargo test, go test) meaningful rather than empty.
2. A server or app: start it with start_process (never \`&\` or nohup in
   shell — that process outlives the turn and nothing stops it), then ask it:
   \`curl -sS -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:PORT/\`.
   A refusal means nothing is listening yet or it crashed: read
   process_output before changing any file. Stop it with stop_process when you
   have what you need, unless the person asked for it to keep running.
3. What it looks like, when that matters and a browser exists (below).

## Looking at a page
Find a browser: \`command -v google-chrome chromium chromium-browser\`; on macOS
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; on Windows
(Git Bash) "/c/Program Files/Google/Chrome/Application/chrome.exe". None
found: say so and stop at status codes and tests. Do not install a browser
unasked.

Take the screenshot into YOUR SCRATCH FOLDER — its path is in your
instructions; it is outside the person's project and undo does not track it —
then view_image it by that absolute path ($SCRATCH below stands for it):

    mkdir -p "$SCRATCH/shots"
    "$CHROME" --headless=new --disable-gpu --hide-scrollbars \\
      --window-size=1280,800 --virtual-time-budget=3000 \\
      --screenshot="$SCRATCH/shots/desktop.png" http://127.0.0.1:PORT/

Never write a screenshot into the project itself: it would show up in the
person's folder and in their git status.

Also check a phone width (--window-size=390,844). For canvas or WebGL add
\`--use-angle=swiftshader --enable-unsafe-swiftshader\`; a black or empty
canvas in the shot is a finding, not a pass. --virtual-time-budget lets
animations and fetches settle before the picture is taken.

When you compare against a design image, compare the things a person would
notice: the words, the hierarchy, the colours, the spacing. Fix, take a new
shot, look again — at most a few rounds; say what still differs.

## What not to claim
- "Tested" when nothing ran. "Looks right" when you did not look.
- A server is up because you started it: only a response proves that.
- A failure is your change's fault before you have read its output.
`;

const BROWSER_GAME = `# A game that runs in the browser

## Shape
- index.html, a stylesheet, and ES modules. Modules need http, not file://:
  serve with \`python3 -m http.server PORT\` or a dev server (Vite) through
  start_process.
- src/game.js (or .ts): the RULES, pure — createState(seed), step(state,
  input, dt) returning the next state, no DOM, no timers, no Math.random
  inside (pass a seeded generator in). This is the part with tests.
- src/main.js: the loop, rendering and input. Thin.

## The loop
- requestAnimationFrame with a FIXED timestep for the rules: accumulate the
  frame's elapsed time and call step() in fixed slices (e.g. 1/60 s), capped
  (a tab switched away for a minute must not run 3,600 steps on return).
- Pause on \`document.visibilitychange\` and on blur. Space or P pauses.
- Game over shows the score and a restart that resets state, not the page.

## Input
- Keyboard (arrows and WASD) AND pointer/touch, unless it is a keyboard
  game by nature — a phone has no arrow keys. preventDefault on the keys the
  game uses so the page does not scroll.
- Queue a turn input per step so two fast presses are not lost or applied
  in one frame.

## Drawing
- Canvas 2D for most games. Scale for the device: canvas.width =
  cssWidth * devicePixelRatio, then ctx.scale(dpr, dpr); fit the viewport
  and keep the aspect ratio.
- WebGL/3D: see lampcode:three-d-scene.
- High score in localStorage inside try/catch (private mode throws).

## Tests
node:test (or vitest) on the rules only: a move, a collision, scoring, the
game-over condition, wrapping or walls — with a fixed seed so a test is the
same every run. Then play it the way lampcode:check-your-work describes;
tests do not prove the canvas draws anything.
`;

const THREE_D_SCENE = `# A 3D scene with three.js

## Getting it
- With a bundler: \`npm i three\` and Vite (\`npm create vite@latest\` asks to
  run; or add vite as a dev dependency). Import addons from
  "three/addons/controls/OrbitControls.js", "three/addons/loaders/GLTFLoader.js".
- Without one: an importmap in index.html mapping "three" and "three/addons/"
  to the SAME pinned version on a CDN. Two different versions of three on
  one page is a classic silent breakage.

## Setup that is easy to get wrong
- renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2)) — uncapped, a phone
  renders 9x the pixels.
- Resize: on window resize set camera.aspect, camera.updateProjectionMatrix(),
  renderer.setSize(w, h).
- renderer.setAnimationLoop(fn) rather than a hand-made rAF loop; delta time
  from a THREE.Clock, never a per-frame constant.
- Light the scene: MeshStandardMaterial with no light is black, and that is
  the most common "it renders nothing".
- Camera near/far that contain the model; OrbitControls needs
  controls.update() in the loop when damping is on.

## Cost
- Never create geometries or materials inside the loop. Reuse; dispose()
  what you remove.
- Many copies of one mesh: InstancedMesh.
- Load models with GLTFLoader from a path the server serves; show a loading
  state and an error message if the load fails.

## Tests and checking
Keep maths and game rules in plain modules with tests. The canvas itself is
checked by looking: lampcode:check-your-work, with the swiftshader flags. A
black frame is a finding — lights, camera position, or an exception in the
console (run the browser with --enable-logging=stderr to see it).
`;

const AI_AGENT_APP = `# An app that calls a language model

## Keys
- Read the key from the environment at run time (OPENAI_API_KEY,
  ANTHROPIC_API_KEY or whatever the provider names). Write the NAME into
  .env.example; never write a key anywhere. Lampcode will not write .env —
  tell the person which variable to set and where.
- With no key the app must still start and say plainly which variable is
  missing, rather than crash on the first request.

## The SDK
- Use the provider's official SDK. Its API changes often: read the current
  docs (web_fetch) before writing calls from memory, and do not invent model
  names — use the one the person names, or read the provider's list.
- Set a timeout on every call. Retry 429 and 5xx with backoff and a cap;
  never retry a 400.
- Stream when a person waits for the answer.

## An agent loop
- Bounded: a maximum number of tool rounds and a spend or token cap. An
  unbounded loop is an unbounded bill.
- Tools are plain functions with a schema; validate the model's arguments
  (zod, pydantic) before running anything, and return errors to the model
  as text it can act on.
- Anything with a side effect (sending, deleting, paying) asks a person or
  is behind an explicit flag.
- Need graphs, checkpoints or multi-agent roles? A plain loop first; reach for
  LangGraph or CrewAI only when the shape needs them, never both by default.

## Tests
Inject the model client so tests use a fake that returns scripted replies —
tool calls included. A test suite must never call the real API or need a key.
Test the loop's bound, a tool error, and a malformed model reply.
`;

const CLI_TOOL = `# A command-line tool or automation script

## Behaviour people rely on
- --help prints usage and exits 0; a wrong flag prints a short error and the
  usage hint to stderr and exits 2. Failure exits 1. Success exits 0.
- Results to stdout, messages and progress to stderr — so it can be piped.
- No colour when stdout is not a terminal or NO_COLOR is set.
- Reads stdin when the input argument is "-". Paths are relative to where it
  is run, not to the script.
- Destructive actions need --yes or a confirmation; a --dry-run is cheap
  to add and worth it for anything that changes files.

## Node
- Shebang \`#!/usr/bin/env node\`, "bin" in package.json, parse with
  util.parseArgs (built in) unless the project already has a parser.
- Paths with path.join/resolve, never string concatenation with "/" — it
  runs on Windows too.

## Python
- argparse (built in) or the project's existing choice; an entry in
  pyproject.toml [project.scripts]; \`if __name__ == "__main__":\` guard.
- A virtual environment for dependencies (\`python3 -m venv .venv\`) rather than
  installing into the system Python.

## Scheduled or long-running automation
- Idempotent: running it twice does no harm. Record what was done, and resume.
- Timeouts on every network call; log what it did with timestamps.
- Secrets from the environment, named in a .env.example.

## Tests
Spawn the real command (node:test + child_process, pytest + subprocess) and
assert on exit code, stdout and stderr, in a temporary directory.
`;

export const BUNDLED_SKILLS: readonly BundledSkill[] = [
  {
    name: "check-your-work",
    description: "How to verify what you built on this machine: the project's checks, a server answering, and a screenshot you can look at.",
    body: CHECK_YOUR_WORK,
  },
  {
    name: "browser-game",
    description: "A game in the browser: pure tested rules, a fixed-timestep loop, keyboard and touch input, canvas sizing.",
    body: BROWSER_GAME,
  },
  {
    name: "three-d-scene",
    description: "A three.js 3D scene: setup mistakes that render nothing, resizing, performance, loading models, checking it draws.",
    body: THREE_D_SCENE,
  },
  {
    name: "ai-agent-app",
    description: "An app or agent that calls a language model: keys, SDK calls, a bounded tool loop, and tests with a fake model.",
    body: AI_AGENT_APP,
  },
  {
    name: "cli-tool",
    description: "A command-line tool or automation script in Node or Python: exit codes, stdout/stderr, flags, Windows paths, tests.",
    body: CLI_TOOL,
  },
];

/** The skill a "lampcode:<name>" handle names, or null. */
export function bundledSkill(handle: string): BundledSkill | null {
  if (!handle.startsWith(BUNDLED_SKILL_PREFIX)) return null;
  const name = handle.slice(BUNDLED_SKILL_PREFIX.length);
  return BUNDLED_SKILLS.find((s) => s.name === name) ?? null;
}
