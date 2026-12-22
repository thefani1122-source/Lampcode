/**
 * Self-authored tools on the user's own machine (P3, 2026-12-22): the
 * catalogue is a folder, and a tool runs as a program.
 *
 * WHERE A TOOL IS KEPT. `~/.lampcode/tools/<slug>/` holds the three files the
 * web keeps in a database row — manifest, entry, test — plus `record.json`
 * with the owner, the revision and the content hash taken at save. Per user,
 * across projects, as on the web: a tool written in one folder is found by
 * `search_tools` in the next. The record is written LAST, so a save cut off
 * half way leaves new files under an old hash — and `run_tool` refuses a tool
 * whose files no longer match its hash. Torn state fails closed by the same
 * rule that stops a tampered one.
 *
 * WHERE IT RUNS. A fresh folder under the system temp directory, holding a
 * COPY of the files that were just hash-checked and its `scratch/input.json`,
 * removed afterwards. Not the catalogue folder: a tool must not be able to
 * change its own approved copy, and two runs must not see each other's
 * scratch.
 *
 * WHAT IS — AND IS NOT — ENFORCED HERE. This is the part to keep honest.
 *  - The ENVIRONMENT is enforced, and more tightly than the sandbox manages: a
 *    tool gets a minimal base (PATH, HOME, temp, locale) plus exactly the
 *    secrets its manifest named. Not Lampcode's model key, not the user's
 *    other variables. A secret named after one of Lampcode's own settings is
 *    refused outright.
 *  - The TIMEOUT is enforced, on the whole process tree.
 *  - The arguments go in a file, never on a command line, as on the web.
 *  - The NETWORK is NOT limited. There is no per-process egress control on a
 *    user's machine that Lampcode could apply, so every run reports
 *    `networkEnforced: false` with `onMachine: true`, and the words the model
 *    and the user see say that the host list is what the code was CHECKED
 *    against, never a limit in force. A tool declaring hosts or credentials
 *    still asks the user before every run, and the card says this.
 *  - FILE WRITES are not limited either. The static screen refuses the
 *    obvious escapes, and the end-of-turn folder snapshot sees anything that
 *    changed in the project — but it is a program on the user's machine, the
 *    same as a script `shell` would run, and the card does not pretend
 *    otherwise.
 *
 * NODE TOOLS RUN ON NODE ITSELF, not through `tsx`. The floor is 22.19.0
 * (CLAUDE.md, bite 13), and Node strips erasable TypeScript on its own since
 * 22.18 — so `run.ts` runs with nothing installed, in any folder. Inside the
 * desktop window `process.execPath` is Electron's binary, which only behaves
 * as `node` with ELECTRON_RUN_AS_NODE set, so that is passed when it is.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { parseEnvFile } from "./config.js";
import { treeKill } from "../preview/local-shell.js";
import {
  ENTRY_FILE,
  MANIFEST_FILE,
  TEST_FILE,
  parseToolManifest,
  type ToolManifest,
} from "../agents/tool-manifest.js";
import { INPUT_FILE, OUTPUT_FILE, type ToolRunOutcome } from "../verify/tool-run-plan.js";
import type {
  SavedSelfTool,
  SelfToolBackend,
  SelfToolCatalogueRow,
  SelfToolRunRequest,
  SelfToolRunResult,
} from "../agents/self-tool-backend.js";

export const RECORD_FILE = "record.json";
/** What a run keeps of each stream. The handler clips again for the model. */
const MAX_STREAM_CHARS = 64 * 1024;
/** What is read back from scratch/output.json. */
export const MAX_SCRATCH_OUTPUT_CHARS = 4_000;
/** Read straight from the folder, so it is checked here too — a slug is a path segment. */
const SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** The only names a tool inherits from Lampcode's environment, by platform. */
const BASE_ENV_NAMES = [
  "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "WINDIR", "ComSpec",
  "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
] as const;

export function toolsRoot(home: string = homedir()): string {
  return join(home, ".lampcode", "tools");
}

export class LocalToolDamagedError extends Error {
  constructor(readonly path: string, detail: string) {
    super(`the saved tool at ${path} is damaged (${detail}). Nothing was run or overwritten; remove that folder to start again.`);
    this.name = "LocalToolDamagedError";
  }
}

interface ToolRecord {
  userId: string;
  revision: number;
  contentHash: string;
  runtime: string;
  savedAt: string;
}

export interface LocalSelfToolOptions {
  projectDir: string;
  home?: string;
  /** Lampcode's own setting names. A tool may never declare one as a secret. */
  hiddenNames: readonly string[];
  /** For tests. */
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  /** Defaults to whether this process is Electron's. */
  electron?: boolean;
  /** Overrides the Python interpreter (tests; a user's unusual install). */
  python?: string;
  tempRoot?: string;
}

let writeCounter = 0;
/** Temp file, fsync-free but renamed into place, mode 600 — a reader never sees half a file. */
async function writeAtomic(path: string, text: string): Promise<void> {
  writeCounter += 1;
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${writeCounter}`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, path);
}

/** The minimal environment, plus exactly the given extras. */
export function toolEnvironment(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string>,
  opts: { electron: boolean },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of BASE_ENV_NAMES) {
    const v = base[name];
    if (typeof v === "string" && v !== "") out[name] = v;
  }
  // Python writes bytecode beside the file otherwise; the folder is temporary
  // anyway, and this keeps a run from leaving anything behind.
  out["PYTHONDONTWRITEBYTECODE"] = "1";
  if (opts.electron) out["ELECTRON_RUN_AS_NODE"] = "1";
  return { ...out, ...extra };
}

/** How a tool is started on this machine: interpreter and arguments, no shell. */
export function toolLaunch(
  runtime: ToolManifest["runtime"],
  entry: string,
  opts: { execPath: string; platform: NodeJS.Platform; python?: string },
): { file: string; args: string[] } {
  if (runtime === "node") {
    // Type stripping is on by default from Node 22.18; the warning it prints
    // would otherwise lead every tool's output.
    return { file: opts.execPath, args: ["--disable-warning=ExperimentalWarning", entry] };
  }
  return { file: opts.python ?? (opts.platform === "win32" ? "python" : "python3"), args: [entry] };
}

function contained(root: string, path: string): string | null {
  const abs = isAbsolute(path) ? resolvePath(path) : resolvePath(root, path);
  const r = resolvePath(root);
  return abs === r || abs.startsWith(r + sep) ? abs : null;
}

function keepTail(prev: string, chunk: string): string {
  const next = prev + chunk;
  return next.length > MAX_STREAM_CHARS ? next.slice(next.length - MAX_STREAM_CHARS) : next;
}

/** Every child a run has started that is still alive, killed if Lampcode exits. */
const LIVE = new Set<ChildProcess>();
let exitHook = false;
function track(child: ChildProcess, platform: NodeJS.Platform): void {
  LIVE.add(child);
  child.once("exit", () => LIVE.delete(child));
  if (!exitHook) {
    exitHook = true;
    process.once("exit", () => {
      for (const c of LIVE) killTree(c, platform);
    });
  }
}

function killTree(child: ChildProcess, platform: NodeJS.Platform): void {
  const how = treeKill(platform);
  const pid = child.pid;
  if (pid === undefined) return;
  if (how.groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // ESRCH: the group is already gone.
    }
  } else if (how.command) {
    const { file, args } = how.command(pid);
    try {
      spawn(file, args, { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
    } catch {
      // Best effort; the direct kill below still runs.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

export function createLocalSelfToolBackend(options: LocalSelfToolOptions): SelfToolBackend {
  const home = options.home ?? homedir();
  const root = toolsRoot(home);
  const projectDir = resolvePath(options.projectDir);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const electron = options.electron ?? typeof process.versions["electron"] === "string";
  const hidden = new Set(options.hiddenNames);
  const tempRoot = options.tempRoot ?? tmpdir();

  async function readRecord(dir: string): Promise<ToolRecord | null> {
    const path = join(dir, RECORD_FILE);
    let text: string;
    try {
      text = await readFile(path, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new LocalToolDamagedError(dir, `record.json could not be read: ${(err as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LocalToolDamagedError(dir, "record.json is not valid JSON");
    }
    const r = parsed as Partial<ToolRecord>;
    if (
      typeof r?.userId !== "string" || typeof r.revision !== "number" ||
      typeof r.contentHash !== "string" || typeof r.runtime !== "string"
    ) {
      throw new LocalToolDamagedError(dir, "record.json is missing a field");
    }
    return r as ToolRecord;
  }

  async function loadFrom(dir: string, slug: string, userId: string): Promise<SavedSelfTool | null> {
    const record = await readRecord(dir);
    // Another user's tool on a shared machine is not this user's — the local
    // store honours userId rather than ignoring it (CLAUDE.md, BuildStore).
    if (!record || record.userId !== userId) return null;
    let manifestRaw: string;
    try {
      manifestRaw = await readFile(join(dir, MANIFEST_FILE), "utf-8");
    } catch {
      throw new LocalToolDamagedError(dir, "manifest.json is missing");
    }
    const parsed = parseToolManifest(manifestRaw);
    if (!parsed.ok) throw new LocalToolDamagedError(dir, `manifest.json is not valid: ${parsed.error}`);
    if (parsed.manifest.slug !== slug) throw new LocalToolDamagedError(dir, "manifest.json names a different tool");
    const files: Record<string, string> = { [MANIFEST_FILE]: manifestRaw };
    for (const name of [ENTRY_FILE[parsed.manifest.runtime], TEST_FILE[parsed.manifest.runtime]]) {
      try {
        files[name] = await readFile(join(dir, name), "utf-8");
      } catch {
        // Left out: the hash check before a run then fails, which is the
        // refusal this deserves, worded as "no longer match".
      }
    }
    return { slug, manifest: parsed.manifest, files, revision: record.revision, contentHash: record.contentHash };
  }

  return {
    where: "machine",

    async load(userId, slug) {
      if (!SLUG_RE.test(slug)) return null;
      return loadFrom(join(root, slug), slug, userId);
    },

    async list(userId) {
      let names: string[];
      try {
        names = await readdir(root);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        return null;
      }
      const rows: Array<SelfToolCatalogueRow & { at: number }> = [];
      for (const slug of names) {
        if (!SLUG_RE.test(slug)) continue;
        const dir = join(root, slug);
        try {
          const tool = await loadFrom(dir, slug, userId);
          if (!tool) continue;
          const at = (await stat(join(dir, RECORD_FILE))).mtimeMs;
          rows.push({ slug, name: tool.manifest.name, description: tool.manifest.description, revision: tool.revision, at });
        } catch {
          // A damaged tool is not offered by search. It is not hidden either:
          // author_tool under that slug refuses to overwrite it and names the
          // folder, and run_tool says it is damaged.
        }
      }
      return rows.sort((a, b) => b.at - a.at).map(({ at: _at, ...row }) => row);
    },

    async save(userId, manifest, files, contentHash, existing) {
      const dir = join(root, manifest.slug);
      // Read the record that is there NOW, not the one the caller loaded: a
      // record that cannot be read is never overwritten.
      const current = await readRecord(dir);
      if (current && current.userId !== userId) {
        throw new Error(`a tool called ${manifest.slug} on this machine belongs to another Lampcode user, so it was not overwritten.`);
      }
      const revision = (current?.revision ?? existing?.revision ?? 0) + 1;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(root, 0o700).catch(() => undefined);
      for (const [name, body] of Object.entries(files)) {
        await writeAtomic(join(dir, name), body);
      }
      const record: ToolRecord = { userId, revision, contentHash, runtime: manifest.runtime, savedAt: new Date().toISOString() };
      // LAST: until this lands, the files on disk do not match the recorded
      // hash, and run_tool refuses them.
      await writeAtomic(join(dir, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
      return revision;
    },

    refuseSecretName(name) {
      if (!hidden.has(name)) return null;
      return `${name} is one of Lampcode's own settings — its model key and configuration — and a tool is never given one. Declare the service's own credential instead.`;
    },

    async resolveSecrets(_projectId, names) {
      const out: Record<string, string> = {};
      if (names.length === 0) return out;
      let fromFile = new Map<string, string>();
      try {
        fromFile = new Map(parseEnvFile(await readFile(join(projectDir, ".env"), "utf-8")).values);
      } catch {
        // No .env: the shell environment is the only source.
      }
      for (const name of names) {
        if (hidden.has(name)) continue;
        const value = fromFile.get(name) ?? env[name];
        if (typeof value === "string" && value.trim() !== "") out[name] = value;
      }
      return out;
    },

    prepareArgs(manifest, args) {
      const out: Record<string, unknown> = { ...args };
      for (const [name, type] of Object.entries(manifest.inputs)) {
        if (type !== "path") continue;
        const v = out[name];
        if (v === undefined || v === null) continue;
        if (typeof v !== "string" || v.trim() === "") {
          return { ok: false, error: `"${name}" is a path input and must be a non-empty string.` };
        }
        const abs = contained(projectDir, v);
        if (!abs) {
          return { ok: false, error: `"${name}" is ${JSON.stringify(v)}, which is outside the project folder. A tool here reads only inside the project; nothing ran.` };
        }
        out[name] = abs;
      }
      return { ok: true, args: out };
    },

    async run(request: SelfToolRunRequest): Promise<SelfToolRunResult> {
      const { manifest, files, mode, plan } = request;
      const secrets = Object.values(plan.env).filter((v) => v.length > 0);
      const blank: ToolRunOutcome = {
        ran: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        networkEnforced: false,
        onMachine: true,
        restoreFailed: false,
        timedOut: false,
        timeoutMsUsed: plan.timeoutMs,
        missingSecretsReported: plan.missingSecrets,
      };

      let dir: string;
      try {
        await mkdir(tempRoot, { recursive: true });
        dir = await mkdtemp(join(tempRoot, `lampcode-tool-${manifest.slug}-`));
      } catch (err) {
        return { ...blank, notRunReason: "materialise-failed", notRunDetail: (err as Error).message, secrets };
      }

      try {
        const entry = mode === "test" ? TEST_FILE[manifest.runtime] : ENTRY_FILE[manifest.runtime];
        const input = Object.entries(plan.write).find(([path]) => path.endsWith(`/${INPUT_FILE}`))?.[1] ?? "{}";
        try {
          await mkdir(join(dir, "scratch"), { recursive: true });
          for (const name of [MANIFEST_FILE, ENTRY_FILE[manifest.runtime], TEST_FILE[manifest.runtime]]) {
            await writeFile(join(dir, name), files[name] ?? "", { mode: 0o600 });
          }
          await writeFile(join(dir, "scratch", INPUT_FILE), input, { mode: 0o600 });
        } catch (err) {
          return { ...blank, notRunReason: "materialise-failed", notRunDetail: (err as Error).message, secrets };
        }

        const launch = toolLaunch(manifest.runtime, entry, {
          execPath,
          platform,
          ...(options.python ? { python: options.python } : {}),
        });
        const how = treeKill(platform);
        const child = spawn(launch.file, launch.args, {
          cwd: dir,
          env: toolEnvironment(env, plan.env, { electron }),
          stdio: ["ignore", "pipe", "pipe"],
          detached: how.groups,
          windowsHide: true,
        });

        let stdout = "";
        let stderr = "";
        child.stdout?.setEncoding("utf-8").on("data", (c: string) => { stdout = keepTail(stdout, c); });
        child.stderr?.setEncoding("utf-8").on("data", (c: string) => { stderr = keepTail(stderr, c); });

        const result = await new Promise<{ code: number | null; error?: NodeJS.ErrnoException; timedOut: boolean }>((resolve) => {
          let timedOut = false;
          let settled = false;
          const timer = setTimeout(() => {
            timedOut = true;
            killTree(child, platform);
          }, plan.timeoutMs);
          child.once("error", (error: NodeJS.ErrnoException) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ code: null, error, timedOut });
          });
          child.once("close", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ code, timedOut });
          });
          if (child.pid !== undefined) track(child, platform);
        });

        if (result.error && !result.timedOut) {
          const missing = result.error.code === "ENOENT";
          return {
            ...blank,
            notRunReason: missing ? "interpreter-missing" : "materialise-failed",
            notRunDetail: missing
              ? `${launch.file} was not found on this machine${manifest.runtime === "python" ? " — install Python 3, or write the tool for node" : ""}`
              : result.error.message,
            secrets,
          };
        }

        let scratchOutput: string | undefined;
        const outPath = join(dir, "scratch", OUTPUT_FILE);
        if (existsSync(outPath)) {
          try {
            const text = await readFile(outPath, "utf-8");
            scratchOutput = text.length > MAX_SCRATCH_OUTPUT_CHARS
              ? `${text.slice(0, MAX_SCRATCH_OUTPUT_CHARS)}\n… cut here: ${text.length - MAX_SCRATCH_OUTPUT_CHARS} more characters were in the file.`
              : text;
          } catch {
            // Unreadable output is reported as no output.
          }
        }

        return {
          ...blank,
          ran: true,
          exitCode: result.timedOut ? null : result.code,
          stdout,
          stderr,
          timedOut: result.timedOut,
          secrets,
          ...(scratchOutput !== undefined ? { scratchOutput } : {}),
        };
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}
