/**
 * Where self-authored tools are KEPT and where they RUN — the seam between the
 * three tools (`search_tools`, `author_tool`, `run_tool`) and the surface they
 * are on. Added 2026-12-22 (P3).
 *
 * On the web a tool is a row in Postgres (`user_skills`) and runs inside the
 * project's E2B sandbox, whose network can be set per run. On the terminal and
 * the window there is no database and no sandbox: the catalogue is a folder in
 * `~/.lampcode/tools/`, and a tool runs as a program on the user's own machine
 * (`src/agents/local-self-tools.ts`).
 *
 * The decisions — what a tool may be (`tool-manifest.ts`), whether its code may
 * run (`tool-policy.ts`), what a run is given (`tool-run-plan.ts`), the
 * hash pinned at save and checked before every run, and the approval gate —
 * are NOT behind this seam. They stay one copy in `self-tools.ts`, so a second
 * surface cannot quietly loosen them. What differs is only storage and the
 * runner, and the one thing the runner must be honest about: on a machine,
 * nothing limits a program's internet, so a run there is never reported as if
 * it had been.
 *
 * Same shape as every other seam here: a module-level slot, `setX` returning a
 * `restore()`, and `x()` for callers. Nothing registered means the web's own
 * database-and-sandbox backend, which lives in `self-tools.ts` — so the server
 * never installs anything and its behaviour does not change. Only `src/cli/`
 * may install one; `scripts/local-self-tools.test.ts` fails otherwise.
 */
import type { ToolManifest } from "./tool-manifest.js";
import type { ToolRunMode, ToolRunOutcome, ToolRunPlan } from "../verify/tool-run-plan.js";

export interface SavedSelfTool {
  slug: string;
  manifest: ToolManifest;
  /** By file name: manifest.json, run.ts|run.py, test.ts|test.py. */
  files: Record<string, string>;
  revision: number;
  /** Recorded at save. Re-computed from `files` before every run. */
  contentHash: string;
}

export interface SelfToolCatalogueRow {
  slug: string;
  name: string;
  description: string;
  revision: number;
}

export interface SelfToolRunRequest {
  projectId: string;
  manifest: ToolManifest;
  files: Record<string, string>;
  mode: ToolRunMode;
  plan: ToolRunPlan;
}

export interface SelfToolRunResult extends ToolRunOutcome {
  /** Values to scrub from what the tool printed — every secret it was given. */
  secrets: string[];
  /** What the tool left in scratch/output.json, clipped. Only a machine run has
   *  this: there the run folder is removed afterwards, so the model could never
   *  read the file the way it can in a sandbox. */
  scratchOutput?: string;
}

export interface SelfToolBackend {
  /** `sandbox`: E2B, with the network set per run. `machine`: the user's own
   *  computer, where nothing limits a program's network. */
  readonly where: "sandbox" | "machine";
  /** One of THIS user's tools, or null when there is none. Throws when one is
   *  there but cannot be read — damaged is not absent. */
  load(userId: string, slug: string): Promise<SavedSelfTool | null>;
  /** This user's catalogue, newest first. Null when it could not be read at all. */
  list(userId: string): Promise<SelfToolCatalogueRow[] | null>;
  /** Save a tool whose self-test passed. Returns the revision written. Throws
   *  rather than overwrite a record it cannot read. */
  save(userId: string, manifest: ToolManifest, files: Record<string, string>, contentHash: string, existing: SavedSelfTool | null): Promise<number>;
  /** Values for the declared NAMES only. A name with no value is left out. */
  resolveSecrets(projectId: string, names: readonly string[]): Promise<Record<string, string>>;
  /** A sentence refusing a secret name this surface will never hand to a tool,
   *  or null. The terminal refuses Lampcode's own settings — its model key
   *  among them. */
  refuseSecretName?(name: string): string | null;
  /** Rewrite a run's arguments for this surface, or refuse them. The terminal
   *  turns a `path` input into an absolute path inside the project. */
  prepareArgs?(manifest: ToolManifest, args: Record<string, unknown>): { ok: true; args: Record<string, unknown> } | { ok: false; error: string };
  run(request: SelfToolRunRequest): Promise<SelfToolRunResult>;
}

let installed: SelfToolBackend | null = null;

/** Install a backend. Returns a function that puts the previous one back. */
export function setSelfToolBackend(backend: SelfToolBackend | null): () => void {
  const previous = installed;
  installed = backend;
  return () => {
    installed = previous;
  };
}

/** The installed backend, or null for the web's database-and-sandbox one. */
export function selfToolBackend(): SelfToolBackend | null {
  return installed;
}
