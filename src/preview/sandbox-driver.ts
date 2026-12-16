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
  readonly commands: {
    run(cmd: string, opts?: SandboxRunOptions): Promise<SandboxCommandResult>;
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

/**
 * The E2B driver. The ONLY place in this process that constructs an E2B
 * sandbox, which is what `gate-evidence.test.ts` asserts so that the create
 * retry cannot be routed around.
 */
export const e2bDriver: SandboxDriver = {
  name: "e2b",
  async create(templateId, opts) {
    const { Sandbox } = await import("e2b");
    return (await Sandbox.create(templateId, {
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      timeoutMs: opts.timeoutMs,
    })) as unknown as SandboxHandle;
  },
  async connect(sandboxId, opts) {
    const { Sandbox } = await import("e2b");
    return (await Sandbox.connect(sandboxId, {
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      timeoutMs: opts.timeoutMs,
    })) as unknown as SandboxHandle;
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
