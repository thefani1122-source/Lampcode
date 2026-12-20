/**
 * THE SANDBOX SEAM IS REAL, NOT DECORATION. Run by `npm test`.
 *
 * WHY THIS EXISTS. `src/preview/sandbox-driver.ts` claims that the substrate
 * under `e2b-service.ts` is twelve operations wide and that a second one can
 * be plugged in. An interface with exactly one implementation is a claim
 * nobody has tested — bite #28's rule, applied to a boundary instead of a
 * gate: a relaxation is only as trustworthy as the non-model check behind it.
 * So this file INJECTS a fake driver and runs it, and the fact that this file
 * can `import` the module at all is itself the proof of import-safety (bite
 * #9: importing `e2b-service.ts` hangs, which is exactly why the seam had to
 * be a separate module).
 *
 * The case that matters most is `isCommandExit`. It replaced
 * `err instanceof CommandExitError`, an E2B class no other driver can throw —
 * so getting it wrong means a local or CI driver reports every `tsc` type
 * error as `unavailable: true`: a build that looks green and checked nothing.
 */
import { readFileSync } from "node:fs";
import {
  sandboxDriver,
  setSandboxDriver,
  isCommandExit,
  e2bDriver,
  type SandboxDriver,
  type SandboxHandle,
} from "../src/preview/sandbox-driver.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

// ── 1. a fake driver can exist, be injected, and actually serve ───────────
// Written WITHOUT importing e2b — which is the whole point. If a second
// substrate needed the E2B SDK to satisfy the interface, there would be no
// second substrate.
const calls: string[] = [];
function fakeHandle(id: string): SandboxHandle {
  return {
    sandboxId: id,
    // Added 2026-12-16 with the two substrate properties. The compiler
    // REQUIRED this edit, which is the interface doing its job: a fake that
    // satisfies a widened contract without being touched is a fake that is
    // no longer testing the contract.
    projectDir: "/fake/project",
    previewScheme: "http",
    commands: {
      async run(cmd) {
        calls.push(`run:${cmd}`);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
      async stop(pattern) { calls.push(`stop:${pattern}`); },
      async running(pattern) { calls.push(`running:${pattern}`); return false; },
    },
    files: {
      async write(path) { calls.push(`write:${path}`); return undefined; },
      async read(path) { calls.push(`read:${path}`); return "contents"; },
      async remove(path) { calls.push(`remove:${path}`); return undefined; },
      async exists(path) { calls.push(`exists:${path}`); return true; },
    },
    getHost(port) { return `fake-host:${port}`; },
    async setTimeout(ms) { calls.push(`timeout:${ms}`); return undefined; },
    async pause() { calls.push("pause"); return undefined; },
    async kill() { calls.push("kill"); return undefined; },
    async updateNetwork() { calls.push("network"); return undefined; },
  };
}
const fakeDriver: SandboxDriver = {
  name: "fake",
  requiresApiKey: true,
  usesTemplates: true,
  userOwnsDirectory: false,
  async create(templateId) { calls.push(`create:${templateId}`); return fakeHandle("fake-1"); },
  async connect(sandboxId) { calls.push(`connect:${sandboxId}`); return fakeHandle(sandboxId); },
};

ok("the default driver is E2B", sandboxDriver().name === "e2b",
   `got "${sandboxDriver().name}" — production must not boot on a fake`);

const restore = setSandboxDriver(fakeDriver);
ok("a fake driver can be injected", sandboxDriver().name === "fake");

const made = await sandboxDriver().create("lampcode-vite", { timeoutMs: 1000 });
ok("and it actually serves a handle", made.sandboxId === "fake-1");
ok("and the call reached the fake, not E2B", calls.includes("create:lampcode-vite"));

const ran = await made.commands.run("npx tsc --noEmit", { cwd: "/home/user/app" });
ok("the handle runs commands", ran.exitCode === 0 && ran.stdout === "ok");
await made.files.write("a.ts", "x");
await made.files.write("bin.zip", new ArrayBuffer(4));
ok("the handle writes text AND bytes", calls.includes("write:a.ts") && calls.includes("write:bin.zip"),
   "an ingested repository arrives as an ArrayBuffer — a string-only write silently cannot take it");
ok("the handle answers exists before remove", await made.files.exists("a.ts"));
ok("the handle maps a port to a host", made.getHost(5173) === "fake-host:5173");

const resumed = await sandboxDriver().connect("snap-9", { timeoutMs: 1000 });
ok("a paused sandbox can be resumed through the seam", resumed.sandboxId === "snap-9");

restore();
ok("and restoring puts the real driver back", sandboxDriver().name === "e2b",
   "the suites are &&-joined in one npm test, so a leaked fake fails the WRONG file");

ok("the restore is idempotent-safe to call once per swap",
   typeof setSandboxDriver(fakeDriver) === "function" && (setSandboxDriver(e2bDriver), sandboxDriver().name === "e2b"));

// ── 2. isCommandExit: ran-and-failed vs never-ran ─────────────────────────
// THE HAZARD SHAPE, asserted directly. E2B exposes stdout/exitCode as
// prototype GETTERS (node_modules/e2b/dist/index.d.ts:5696 — CommandExitError
// `implements CommandResult` through four getters), so an own-property check
// returns false on the very class this must recognise. A canary that swaps the
// access for `Object.hasOwn` has to go red here.
class GetterShapedExit extends Error {
  #r = { exitCode: 2, stdout: "src/a.ts(1,1): error TS2345", stderr: "" };
  get exitCode(): number { return this.#r.exitCode; }
  get stdout(): string { return this.#r.stdout; }
  get stderr(): string { return this.#r.stderr; }
}
const getterExit = new GetterShapedExit("exit 2");
ok("a getter-shaped exit error is recognised", isCommandExit(getterExit),
   "this is E2B's real shape — a hasOwn check passes every other case and fails this one");
ok("and the hazard is real, not hypothetical",
   !Object.hasOwn(getterExit, "stdout") && !Object.hasOwn(getterExit, "exitCode"),
   "if these became own properties the case above would stop proving anything");
ok("and its stdout is reachable through the narrowing",
   isCommandExit(getterExit) && getterExit.stdout.includes("TS2345"),
   "the diagnostics ARE the stdout of a non-zero exit — that is the whole point");

ok("a plain result object is recognised",
   isCommandExit({ exitCode: 1, stdout: "fail", stderr: "" }),
   "a local driver throws a plain object, not an E2B class");
ok("a zero exit is still a run", isCommandExit({ exitCode: 0, stdout: "", stderr: "" }),
   "exitCode 0 is falsy — a truthiness check here would call a clean run 'never ran'");
ok("an empty stdout is still a run", isCommandExit({ exitCode: 3, stdout: "", stderr: "boom" }),
   "a command can fail with everything on stderr");

ok("a bare Error is NOT a run", !isCommandExit(new Error("ECONNREFUSED")));
ok("null is NOT a run", !isCommandExit(null));
ok("undefined is NOT a run", !isCommandExit(undefined));
ok("a string is NOT a run", !isCommandExit("exit 2"));
ok("a number is NOT a run", !isCommandExit(2));
ok("stdout without exitCode is NOT a run", !isCommandExit({ stdout: "x", stderr: "" }),
   "a timeout rejection can carry partial output and no code — that is infrastructure, not a verdict");
ok("exitCode without stdout is NOT a run", !isCommandExit({ exitCode: 1, stderr: "" }));
ok("a non-numeric exitCode is NOT a run", !isCommandExit({ exitCode: "1", stdout: "x" }),
   "a stringly-typed code is a different driver's bug, not a verdict to act on");
ok("a non-string stdout is NOT a run", !isCommandExit({ exitCode: 1, stdout: Buffer.from("x") }));

// ── 3. import-safety, which nothing else can enforce ──────────────────────
// tsc is perfectly happy with a top-level `import { Sandbox } from "e2b"` here.
// Only this case stops it — and if it ever lands, no fake can be injected
// anywhere and every behavioural case above silently becomes unreachable.
const driverSrc = readFileSync("src/preview/sandbox-driver.ts", "utf8");
// Comments stripped LINE BY LINE before any match (bite #27). This file's own
// docstring contains the words `await import("e2b")` as prose, and the first
// version of the case below matched THAT — so a canary that deleted the real
// dynamic import stayed green. A comment satisfying a source assertion is the
// hole bite #27 is about, and this test shipped with it until the canary ran.
const driverCode = driverSrc
  .split("\n")
  .filter((l) => { const t = l.trim(); return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")); })
  .join("\n");
const topLevelE2b = driverCode
  .split("\n")
  .filter((l) => /^\s*import\s/.test(l) && /["']e2b["']/.test(l) && !/^\s*import\s+type\s/.test(l));
ok("sandbox-driver.ts has no top-level value import of e2b", topLevelE2b.length === 0,
   `found: ${topLevelE2b.join(" | ")} — this module must stay loadable outside the server process`);
ok("the comment stripper kept the driver's code intact",
   driverCode.includes("export function sandboxDriver()") && driverCode.length > 1_000,
   "a stripper that ate the code would make every case below vacuous");
ok("and it reaches the SDK lazily, in code and not in prose",
   [...driverCode.matchAll(/await import\("e2b"\)/g)].length === 2,
   "create and connect each need one — without them the driver cannot make a real sandbox at all");
ok("and this file proved loadability by running", sandboxDriver().name === "e2b",
   "reaching this line means the import above did not hang");

// ── 4. e2b-service.ts no longer speaks E2B directly ───────────────────────
// Read as TEXT for bite #9's reason. Comments are dropped LINE BY LINE
// (bite #27): this file carries prompt text with glob patterns in string
// literals, so a block-comment regex eats thousands of lines of real code.
const rawService = readFileSync("src/preview/e2b-service.ts", "utf8");
const service = rawService
  .split("\n")
  .filter((l) => { const t = l.trim(); return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")); })
  .join("\n");
ok("the line-by-line stripper kept the file roughly intact",
   service.length > rawService.length * 0.5,
   `${service.length} of ${rawService.length} chars — a block-comment regex destroys this file`);

ok("e2b-service.ts does not import the e2b package any more",
   !/from ["']e2b["']/.test(service),
   "every E2B-specific thing it needed now has a driver-shaped replacement");
ok("and it no longer tests for CommandExitError",
   !/instanceof CommandExitError/.test(service),
   "that class is E2B's, so no other driver can ever throw it");
ok("and it asks isCommandExit instead, at both gate sites",
   [...service.matchAll(/isCommandExit\(err\)/g)].length === 2,
   "runTests and runTypeCheck both depend on telling a non-zero exit from a dead sandbox");
ok("and it builds sandboxes through the driver",
   /sandboxDriver\(\)\.create\(/.test(service) && /sandboxDriver\(\)\.connect\(/.test(service));

// ── 5. the handle covers what the service actually calls ──────────────────
// tsc enforces this today, which is why it is asserted loosely here: the value
// of the case is the LIST, so the next person widening the surface can see at
// a glance what a second driver has to implement.
for (const op of ["commands", "files", "getHost", "setTimeout", "pause", "kill", "updateNetwork", "sandboxId", "projectDir", "previewScheme"]) {
  ok(`SandboxHandle declares ${op}`, new RegExp(`\\b${op}\\b`).test(driverCode));
}
for (const op of ["write", "read", "remove", "exists"]) {
  ok(`SandboxHandle's files declares ${op}`, new RegExp(`${op}\\(path: string`).test(driverCode));
}

console.log(failures === 0
  ? "\nAll sandbox-driver cases passed."
  : `\n${failures} sandbox-driver case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
