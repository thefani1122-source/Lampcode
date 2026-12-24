/**
 * THE SANDBOX SEAM.
 *
 * WHY THIS FILE EXISTS. `e2b-service.ts` is 3,651 lines and every one of them
 * assumes E2B. That is not actually true of the LOGIC — the screenshots, the
 * journeys, the authorization probes, the vitest parsing and the readiness
 * poll all sit on top of a very small substrate. Measured 2026-12-16 by
 * counting the E2B SDK calls in that file, the whole substrate is TWELVE
 * operations:
 *
 *     commands.run  x22      files.write  x14     sandboxId  x11
 *     files.read     x6      setTimeout    x2     getHost     x2
 *     files.remove   x2      pause         x1     kill        x1
 *     files.exists   x1      updateNetwork x1     (write also takes bytes)
 *
 * plus exactly TWO places that construct a sandbox at all —
 * `createSandboxWithRetry` and `tryResumeSandbox`. Everything else is built
 * on those. So a second place to run code (the user's own machine, CI, a
 * container that is not E2B) does not need 3,651 lines reimplemented: it
 * needs these twelve, behind this interface.
 *
 * THE FIRST COUNT SAID NINE, AND IT WAS WRONG. `files.exists` was missing from
 * the grep pattern, `updateNetwork` was lost in a truncated count, and
 * `files.write` was assumed to take a string when two sites hand it an
 * `ArrayBuffer` (an uploaded archive). `tsc` found all three in one pass the
 * moment the handle was retyped. The lesson is in the file because the next
 * person to widen this interface will be tempted to grep for the surface too:
 * grep proposes, the compiler decides.
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT DO. It does not import `e2b` at the top
 * level, and it must never start to. `e2b@2.55.0` is CommonJS and pulls chalk,
 * config and Redis through with it — bite #9: importing `e2b-service.ts`
 * outside the server process HANGS. A seam that cannot be loaded in a test is
 * a seam no fake can be injected into, which makes the interface decoration
 * rather than a boundary. The E2B driver therefore does `await import("e2b")`
 * inside `create`/`connect`, so this module stays loadable anywhere and the
 * SDK is paid for only when a sandbox is actually made.
 *
 * The visible cost of that choice: a broken or missing SDK now fails when the
 * first sandbox is created rather than at module load. That is the better of
 * the two — module load happens in scripts and tests that will never touch a
 * sandbox — but it IS a change, and `scripts/sandbox-driver.test.ts` pins it.
 */

// A TYPE-ONLY import, which TypeScript erases entirely — so this costs nothing
// at runtime and cannot threaten the import-safety described above. The shape
// is NOT copied: a duplicated type is the drift this codebase keeps recording.
import type { NetworkSetting } from "../verify/tool-run-plan.js";
// Also type-only, and deliberately so: it gives the compiler the real SDK
// shape to check `wrapE2bSandbox`'s delegation against, while erasing to
// nothing at runtime. A VALUE import of "e2b" here would end import-safety.
import type { Sandbox as E2bSandbox } from "e2b";

/**
 * The result of a command that RAN. A non-zero `exitCode` is still a run:
 * `tsc --noEmit` exits 2 with the diagnostics on stdout, and reading that as
 * "the sandbox is unavailable" is the bug `isCommandExit` below exists to stop.
 */
export interface SandboxCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string | undefined;
}

/**
 * Only the options this codebase actually passes, measured rather than copied
 * from the SDK: `cwd` (8 sites), `timeoutMs` (16), `envs`, `background`,
 * `onStdout`/`onStderr` (the two dev-server starts). A driver that cannot
 * honour one of these cannot run this product's commands.
 */
export interface SandboxRunOptions {
  cwd?: string | undefined;
  /** 0 means "no timeout" — the dev server must outlive its own start call. */
  timeoutMs?: number | undefined;
  envs?: Record<string, string> | undefined;
  background?: boolean | undefined;
  onStdout?: ((data: string) => void) | undefined;
  onStderr?: ((data: string) => void) | undefined;
}

/**
 * A live sandbox. Structurally a subset of E2B's `Sandbox`, so the real SDK
 * object satisfies it with no adapter — which is what keeps the 22 call sites
 * in `e2b-service.ts` unchanged by this refactor.
 */
export interface SandboxHandle {
  readonly sandboxId: string;
  /**
   * Where this substrate keeps the project. E2B's is `/home/user/app`, baked
   * into its template; a local substrate's is wherever the user's folder is,
   * which is why this cannot stay a module constant. Until 2026-12-16 it was
   * one — `const PROJECT_DIR = "/home/user/app"` — read from 18 sites, and a
   * local driver built against it would have been a fake: correct inside a
   * container nobody owns, wrong on the machine the code is meant to run on.
   */
  readonly projectDir: string;
  /**
   * `https` on E2B, `http` for a substrate serving on loopback. `previewUrlFor`
   * hardcoded `https://` until 2026-12-16, so a local driver would have handed
   * out `https://localhost:5173` — a URL that never resolves, from a driver
   * reporting success. The scheme belongs to the substrate, not to the caller.
   */
  readonly previewScheme: "http" | "https";
  readonly commands: {
    run(cmd: string, opts?: SandboxRunOptions): Promise<SandboxCommandResult>;
    /**
     * Stops processes whose command line contains `pattern` — WITHIN THIS
     * SANDBOX. Never throws: a stop that finds nothing has done its job.
     *
     * Its own operation since 2026-12-20, because "within this sandbox" means
     * opposite things on the two substrates. On E2B the VM is the blast
     * radius, so `pkill -f` is exactly right and is what runs. On the user's
     * own machine `pkill -f next` kills EVERY process whose command line says
     * "next" — their other projects' dev servers, an editor's helpers, and,
     * the day this was found, the shell that launched the CLI. There the
     * driver may stop only what it started itself.
     */
    stop(pattern: string): Promise<void>;
    /** Whether a process matching `pattern` is alive within this sandbox.
     *  Diagnostic only — on a user's machine, someone else's process is not
     *  evidence that ours is up. */
    running(pattern: string): Promise<boolean>;
  };
  readonly files: {
    /** `ArrayBuffer` is not decoration: an ingested repository arrives as bytes. */
    write(path: string, content: string | ArrayBuffer): Promise<unknown>;
    read(path: string): Promise<string>;
    remove(path: string): Promise<unknown>;
    /** Remove is NOT a no-op for a missing path, so a retry has to ask first. */
    exists(path: string): Promise<boolean>;
  };
  /** The externally reachable host for a port inside the sandbox. */
  getHost(port: number): string;
  /** Extends the sandbox's lifetime. Both create and connect default to 5 min. */
  setTimeout(timeoutMs: number): Promise<unknown>;
  pause(): Promise<unknown>;
  kill(): Promise<unknown>;
  /**
   * Opens or closes the sandbox's network. Required by `ToolSandbox` in
   * `src/verify/tool-run-exec.ts`, which a self-authored tool run is handed —
   * so a driver without it cannot run a user's own tool at all.
   */
  updateNetwork(update: NetworkSetting): Promise<unknown>;
}

/** What both construction calls need. `timeoutMs` is required on purpose:
 *  forgetting it is how every resumed sandbox used to die after five minutes. */
export interface SandboxCreateOptions {
  apiKey?: string | undefined;
  timeoutMs: number;
}

export interface SandboxDriver {
  /** Named so a log line can say which substrate a build actually ran on. */
  readonly name: string;
  /**
   * Whether this substrate needs `E2B_API_KEY` to create or connect.
   *
   * REQUIRED, not optional, on purpose. Until 2026-12-20 four entry points in
   * `e2b-service.ts` tested `config.E2B_API_KEY` BEFORE asking the driver
   * anything, so `--driver local` never reached the local driver: the CLI
   * reported "E2B_API_KEY is not configured on the server" in a folder on the
   * user's own machine. A driver that cannot say what it needs gets the old
   * behaviour back by default, so the compiler makes every driver say it.
   */
  readonly requiresApiKey: boolean;
  /**
   * Whether `create()` takes a template id at all. E2B's does — the template
   * is an OS image chosen per framework, and `selectTemplate` refuses a
   * framework with no verified image. A local directory has no templates, and
   * that refusal ("NEXTJS_TEMPLATE_ID is not set …") is meaningless there.
   */
  readonly usesTemplates: boolean;
  /**
   * Whether `projectDir` is the USER'S OWN folder rather than a disposable copy.
   *
   * E2B's `/home/user/app` exists only inside a sandbox the build created, so
   * writing a preview `.env` there is plumbing. A local directory is the user's
   * repository: the preview `.env` used to be written over theirs with
   * `files.write`, and one build turned a nine-line `.env` — holding the CLI's
   * own model credentials and the app's secrets — into a single `JWT_SECRET`
   * line (measured 2026-12-20). Where this is true, nothing is written into the
   * folder that the user did not ask for; preview variables go to the dev
   * server's PROCESS instead.
   */
  readonly userOwnsDirectory: boolean;
  create(templateId: string, opts: SandboxCreateOptions): Promise<SandboxHandle>;
  /** Resumes a paused sandbox. Throws if the snapshot is gone. */
  connect(sandboxId: string, opts: SandboxCreateOptions): Promise<SandboxHandle>;
}

/**
 * "The command ran and exited non-zero" — the one distinction every gate in
 * this codebase depends on, told apart from "nothing ran at all".
 *
 * This replaces `err instanceof CommandExitError`, which is an E2B class and
 * therefore a thing no other driver can ever throw. Without this, a local or
 * CI driver running `tsc` would have its type errors reported as
 * `unavailable: true` — a green-looking build that checked nothing. That is
 * the silent break this seam would otherwise have shipped.
 *
 * Duck-typed on `stdout` and `exitCode`, read by ACCESS and not by
 * `Object.hasOwn`: E2B exposes both as prototype GETTERS, so an own-property
 * check returns false on the very class this must recognise. Verified against
 * `node_modules/e2b/dist/index.d.ts:5696`, where `CommandExitError`
 * `implements CommandResult` through four getters.
 */
export function isCommandExit(err: unknown): err is SandboxCommandResult {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { stdout?: unknown; stderr?: unknown; exitCode?: unknown };
  return typeof e.stdout === "string" && typeof e.exitCode === "number";
}

/** Where the E2B template puts the project. Baked into `e2b-template/template.ts`
 *  as `.setWorkdir('/home/user/app')`, so this value and that one move together. */
export const E2B_PROJECT_DIR = "/home/user/app";

/**
 * Wraps an E2B sandbox as a `SandboxHandle`, adding the two properties the SDK
 * object does not carry.
 *
 * THIS MUST DELEGATE, NEVER SPREAD. `{ ...sbx, projectDir }` produces an
 * object missing every method, because `commands` and `files` are instance
 * properties on E2B's `Sandbox` while `getHost`, `setTimeout`, `pause`, `kill`
 * and `updateNetwork` live on the prototype, and a spread copies own
 * enumerable properties only.
 *
 * MEASURED, because the first version of this comment claimed the opposite.
 * It said typecheck would NOT catch a spread. It does: TypeScript models the
 * spread of a class instance as its own properties, so the five prototype
 * methods are reported missing at compile time —
 *   `TS2739: Type '{ … files: Filesystem; commands: Commands; … }' is missing
 *    the following properties from type 'SandboxHandle': getHost, setTimeout,
 *    pause, kill, updateNetwork`
 * while `files` and `commands` survive. So the compiler catches the prototype
 * half and the case in `local-driver.test.ts` is belt-and-braces rather than
 * the only guard — which is a better position to be in, and worth stating
 * accurately rather than keeping the scarier story.
 *
 * Delegation is still what this does, for a reason the spread cannot give:
 * each method below is called ON ITS OWNER, so `this` is whatever the SDK
 * expects, and the compiler checks every argument and return against the real
 * SDK types at one named place. That check is what found the
 * `exactOptionalPropertyTypes` mismatch the Step-1 blanket cast had hidden.
 */
function wrapE2bSandbox(sbx: E2bSandbox): SandboxHandle {
  return {
    projectDir: E2B_PROJECT_DIR,
    previewScheme: "https",
    get sandboxId() { return sbx.sandboxId; },
    // Two casts, both at this one boundary, both for reasons worth naming.
    //  * `opts`: this codebase compiles with `exactOptionalPropertyTypes`, so
    //    our `background?: boolean | undefined` is not assignable to the SDK's
    //    `background?: boolean`. Identical at runtime, different to the
    //    checker. The Step-1 blanket cast hid this; delegation surfaced it.
    //  * the result: the SDK returns a `CommandHandle` instead of a result
    //    when `background: true`, a distinction `SandboxCommandResult` does
    //    not model. Callers that pass `background` already know that.
    // `files.write` needs NEITHER: `string | ArrayBuffer` is a subset of the
    // SDK's data union, so the compiler checks that one for real. A cast there
    // would have been noise pretending to be rigour — and `Parameters<>` on an
    // overloaded method resolves to its LAST overload, which for `write` is the
    // batch form, so the cast I first wrote was not just unnecessary but wrong.
    commands: {
      run: (cmd, opts) =>
        sbx.commands.run(
          cmd,
          opts as Parameters<E2bSandbox["commands"]["run"]>[1],
        ) as Promise<SandboxCommandResult>,
      // The exact commands the service ran inline before this existed.
      stop: async (pattern) => {
        await sbx.commands.run(`pkill -f '${pattern}' || true`, { timeoutMs: 10_000 }).catch(() => {});
      },
      running: async (pattern) => {
        const probe = await sbx.commands.run(`pgrep -f '${pattern}' && echo ALIVE || echo DEAD`, {
          timeoutMs: 10_000,
        });
        return probe.stdout.trim().includes("ALIVE");
      },
    },
    files: {
      write: (path, content) => sbx.files.write(path, content),
      read: (path) => sbx.files.read(path),
      remove: (path) => sbx.files.remove(path),
      exists: (path) => sbx.files.exists(path),
    },
    getHost: (port) => sbx.getHost(port),
    setTimeout: (timeoutMs) => sbx.setTimeout(timeoutMs),
    pause: () => sbx.pause(),
    kill: () => sbx.kill(),
    updateNetwork: (update) => sbx.updateNetwork(update),
  };
}

/**
 * The E2B driver. The ONLY place in this process that constructs an E2B
 * sandbox, which is what `gate-evidence.test.ts` asserts so that the create
 * retry cannot be routed around.
 */
/**
 * The proxy the E2B SDK should use, read the way curl and npm read it.
 *
 * e2b's Node path talks through its OWN undici (8.x) Agent, which ignores
 * HTTPS_PROXY: behind a corporate proxy `--driver e2b` failed with ENOTFOUND
 * api.e2b.app (measured 2026-12-23). The SDK takes a `proxy` option and
 * honours it, so it is handed one. NO_PROXY that covers the E2B hosts, or `*`,
 * means no proxy, as it would for any other client.
 */
export function e2bProxyFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const proxy = [env["HTTPS_PROXY"], env["https_proxy"], env["HTTP_PROXY"], env["http_proxy"]]
    .map((v) => v?.trim()).find((v) => v);
  if (!proxy) return undefined;
  const noProxy = (env["NO_PROXY"] ?? env["no_proxy"] ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  const domain = (env["E2B_DOMAIN"]?.trim() || "e2b.app").toLowerCase();
  const covers = (entry: string) => {
    const bare = entry.replace(/^\*?\./, "");
    return entry === "*" || domain === bare || domain.endsWith(`.${bare}`);
  };
  return noProxy.some(covers) ? undefined : proxy;
}

const NODE_FETCH_DISPATCHER = Symbol.for("undici.globalDispatcher.1");

/**
 * Runs an E2B SDK call and puts back the dispatcher Node's own fetch uses.
 *
 * e2b's undici 8 installs ITSELF as the process-wide dispatcher on its first
 * request (measured 2026-12-24: `Symbol.for("undici.globalDispatcher.1")`
 * becomes a `Dispatcher1Wrapper`). Every later `fetch` in the process — the
 * model gateway's included — then went through an Agent that ignores
 * HTTPS_PROXY, so the next model request behind a proxy failed (HTTP 401 when
 * a proxy injects the key). Once put back, it stays put: a second SDK call did
 * not replace it again. The SDK's own requests are unaffected, since it keeps
 * its Agent for itself.
 */
export async function keepingNodeFetchDispatcher<T>(call: () => Promise<T>): Promise<T> {
  const g = globalThis as unknown as Record<symbol, unknown>;
  const before = g[NODE_FETCH_DISPATCHER];
  try {
    return await call();
  } finally {
    if (g[NODE_FETCH_DISPATCHER] !== before) {
      try { g[NODE_FETCH_DISPATCHER] = before; } catch { /* a frozen slot: nothing more can be done here */ }
    }
  }
}

export const e2bDriver: SandboxDriver = {
  name: "e2b",
  requiresApiKey: true,
  usesTemplates: true,
  userOwnsDirectory: false,
  async create(templateId, opts) {
    const { Sandbox } = await import("e2b");
    const proxy = e2bProxyFromEnv();
    return wrapE2bSandbox(await keepingNodeFetchDispatcher(() => Sandbox.create(templateId, {
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(proxy ? { proxy } : {}),
      timeoutMs: opts.timeoutMs,
    })));
  },
  async connect(sandboxId, opts) {
    const { Sandbox } = await import("e2b");
    const proxy = e2bProxyFromEnv();
    return wrapE2bSandbox(await keepingNodeFetchDispatcher(() => Sandbox.connect(sandboxId, {
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(proxy ? { proxy } : {}),
      timeoutMs: opts.timeoutMs,
    })));
  },
};

let activeDriver: SandboxDriver = e2bDriver;

/** The driver every sandbox in this process is built by. */
export function sandboxDriver(): SandboxDriver {
  return activeDriver;
}

/**
 * Swap the driver. Returns a function that puts the previous one back, so a
 * test cannot leak a fake into the suites that run after it — these files are
 * `&&`-joined in one `npm test`, so a leaked driver is a failure attributed to
 * the wrong file.
 */
export function setSandboxDriver(driver: SandboxDriver): () => void {
  const previous = activeDriver;
  activeDriver = driver;
  return () => {
    activeDriver = previous;
  };
}
