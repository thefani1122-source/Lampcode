/**
 * Hand-written types for `engine.mjs`.
 *
 * The implementation is plain JavaScript on purpose: Electron's main process
 * runs it directly, and a build step in `desktop/` would be one more thing to
 * get wrong in the one place that has to work before anything can be debugged.
 * These declarations exist so the backend's own suite can drive it under
 * `tsc -p tsconfig.scripts.json` rather than through `any`.
 */

export declare const WINDOW_PROTOCOL_VERSION: 1;
export declare const MAX_LINE_BYTES: number;

export interface ReadResult {
  readonly frames: Record<string, unknown>[];
  readonly problems: string[];
}

export declare class FrameReader {
  push(chunk: string): ReadResult;
  flush(): ReadResult;
}

export type EnginePath =
  | { readonly kind: "found"; readonly path: string; readonly how: string }
  | { readonly kind: "problem"; readonly message: string; readonly tried: string[] };

export declare function resolveEnginePath(opts: {
  readonly env: Record<string, string | undefined>;
  readonly exists: (path: string) => boolean;
  readonly appDir: string;
  readonly resourcesDir?: string;
}): EnginePath;

export declare const APPROVAL_EVENT: "build:write_action_approval_required";
export declare const QUESTION_EVENT: "build:question_asked";
export declare const PROMPT_MAX_CHARS: number;

export type SanitisedCommand =
  | { readonly command: Record<string, unknown> }
  | { readonly problem: string };

export declare function sanitiseCommand(raw: unknown): SanitisedCommand;

export interface EngineHandle {
  send(command: Record<string, unknown>): boolean;
  alive(): boolean;
  close(): void;
  kill(signal?: string): void;
  readonly child: unknown;
}

export declare function startEngine(opts: {
  readonly enginePath: string;
  readonly projectDir: string;
  readonly execPath: string;
  readonly env: Record<string, string | undefined>;
  readonly spawn: (...args: never[]) => unknown;
  readonly onFrame: (frame: Record<string, unknown>) => void;
  readonly onProblem: (message: string) => void;
  readonly onStderr: (text: string) => void;
  readonly onExit: (code: number | null, signal: string | null) => void;
  readonly driver?: string;
}): EngineHandle;
