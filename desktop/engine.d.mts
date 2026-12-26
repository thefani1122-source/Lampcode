/**
 * Hand-written types for `engine.mjs`.
 *
 * The implementation is plain JavaScript on purpose: Electron's main process
 * runs it directly, and a build step in `desktop/` would be one more thing to
 * get wrong in the one place that has to work before anything can be debugged.
 * These declarations exist so the backend's own suite can drive it under
 * `tsc -p tsconfig.scripts.json` rather than through `any`.
 */

export declare const READY_VERSION: 1;
export declare const TOKEN_PARAM: "lampcode-token";
export declare const MAX_READY_BYTES: number;
export declare const READY_TIMEOUT_MS: number;

export type Found =
  | { readonly kind: "found"; readonly path: string; readonly how: string }
  | { readonly kind: "problem"; readonly message: string; readonly tried: string[] };

export interface Where {
  readonly env: Record<string, string | undefined>;
  readonly exists: (path: string) => boolean;
  readonly appDir: string;
  readonly resourcesDir?: string;
}

export declare function resolveEnginePath(opts: Where): Found;
export declare function resolveUiDir(opts: Where): Found;

export interface Ready {
  readonly url: string;
  readonly token: string;
  readonly projectId: string;
  readonly projectDir: string;
}

export declare function parseReadyLine(line: string): { ok: true; ready: Ready } | { ok: false; problem: string };
export declare function windowUrl(ready: Ready): string;
export declare function navigationDecision(target: string, engineUrl: string): "stay" | "external" | "deny";
export declare function chooseStartFolder(opts: {
  readonly argv: string[];
  readonly remembered: string | null;
  readonly isDir: (path: string) => boolean;
}): { folder: string; how: string } | { folder: null; problem?: string };

export declare function startServe(opts: {
  readonly enginePath: string;
  readonly uiDir: string;
  readonly projectDir: string;
  readonly execPath: string;
  readonly env: Record<string, string | undefined>;
  readonly spawn: (...args: any[]) => any;
  readonly onReady: (ready: Ready) => void;
  readonly onProblem: (message: string) => void;
  readonly onExit: (code: number | null, signal: string | null, stderrTail: string) => void;
  readonly readyTimeoutMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (t: unknown) => void;
}): { alive: () => boolean; stop: (graceMs: number) => void; child: unknown };

export declare function statusPage(msg: { title: string; lines: string[] }): string;
