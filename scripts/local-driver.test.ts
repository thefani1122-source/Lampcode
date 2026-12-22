/**
 * THE LOCAL DRIVER ACTUALLY RUNS. Run by `npm test`.
 *
 * WHY THIS EXISTS. `sandbox-driver.test.ts` proved the seam works against a
 * FAKE — a hand-written object that returns whatever the test wants. That
 * proves the shape, not the substrate. This file runs the real
 * `createLocalDriver` against a real directory with real `bash`, real files
 * and a real non-zero exit, because the whole point of Step 2 was to find out
 * whether the seam from Step 1 was drawn in a place a second substrate can
 * actually sit.
 *
 * THE CASE THAT MATTERS MOST is `updateNetwork`. A local driver cannot enforce
 * a per-tool network limit, and the honest answer to that is to THROW, not to
 * resolve. `src/verify/tool-run-exec.ts` is fail-closed around it: it sets
 * `networkEnforced` only after the call returns, and otherwise refuses to run
 * the tool at all with "network-refused". A driver that resolved silently
 * would type-check, pass a smoke test, show a green preview — and hand every
 * approved-and-limited tool the user's entire home network. That exact failure
 * happened on 2026-12-05 with api.themoviedb.org, and the comment in
 * tool-run-exec.ts states the doctrine: an approval is a limit the user agreed
 * to, not a preference; if it cannot be applied, nothing runs.
 *
 * SECOND: the non-zero exit must be recognisable by `isCommandExit`. E2B
 * throws `CommandExitError` on a failing command and `e2b-service.ts` catches
 * it at two sites to read `stdout`/`exitCode` off the error. A local driver
 * that RETURNED the failure instead would make both sites read success — a
 * `tsc` run with twenty type errors reported as a clean type check.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isCommandExit } from "../src/preview/sandbox-driver.js";
import {
  createLocalDriver,
  LocalCommandExitError,
  NetworkIsolationUnsupportedError,
} from "../src/preview/local-driver.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "lampcode-local-driver-"));
  const projectDir = join(root, "app");
  await mkdir(projectDir, { recursive: true });

  try {
    // ── 1. create() requires a project that EXISTS ─────────────────────────
    // The E2B template is an OS image, not a file set, so this driver cannot
    // conjure one. Saying so beats creating an empty folder and letting the
    // first `npm run dev` fail with something unrelated (bite 32: a check that
    // cannot say WHY is a check that cannot be acted on).
    const missing = createLocalDriver(join(root, "does-not-exist"));
    let createError = "";
    try {
      await missing.create("lampcode-vite", { timeoutMs: 1000 });
    } catch (err) {
      createError = err instanceof Error ? err.message : String(err);
    }
    ok("create() refuses a directory that does not exist", createError !== "");
    ok(
      "and the refusal names the directory and says the template is not materialised",
      createError.includes("does-not-exist") && /template is an OS image/.test(createError),
      createError.slice(0, 200),
    );

    const driver = createLocalDriver(projectDir);
    ok("the driver names itself", driver.name === "local");

    const sandbox = await driver.create("lampcode-vite", { timeoutMs: 60_000 });

    // ── 2. the two substrate properties ────────────────────────────────────
    ok("projectDir is the directory it was built for", sandbox.projectDir === projectDir,
      `got ${sandbox.projectDir}`);
    ok("previewScheme is http, not https", sandbox.previewScheme === "http");
    ok("getHost returns loopback with the port", sandbox.getHost(5173) === "localhost:5173");
    // Together these two are what stop `previewUrlFor` producing
    // `https://localhost:5173`, a URL that never resolves.
    ok(
      "so a preview URL built from them is reachable in shape",
      `${sandbox.previewScheme}://${sandbox.getHost(3000)}` === "http://localhost:3000",
    );

    // ── 3. real commands ───────────────────────────────────────────────────
    const hello = await sandbox.commands.run("echo hello-from-bash");
    ok("a command runs and its stdout comes back", hello.stdout.trim() === "hello-from-bash",
      JSON.stringify(hello));
    ok("and its exit code is 0", hello.exitCode === 0);

    const pwd = await sandbox.commands.run("pwd");
    ok("a command runs in the project directory by default", pwd.stdout.trim() === projectDir,
      pwd.stdout);

    const shellLine = await sandbox.commands.run("mkdir -p sub && cd sub && pwd");
    ok("a whole shell line works (&&, cd), as the E2B callers pass",
      shellLine.stdout.trim() === join(projectDir, "sub"), shellLine.stdout);

    const withEnv = await sandbox.commands.run("echo $LAMPCODE_TEST_VAR", {
      envs: { LAMPCODE_TEST_VAR: "set-by-test" },
    });
    ok("envs reach the command", withEnv.stdout.trim() === "set-by-test", withEnv.stdout);

    const stderrRun = await sandbox.commands.run("echo to-stderr 1>&2");
    ok("stderr is captured separately", stderrRun.stderr.trim() === "to-stderr"
      && stderrRun.stdout === "", JSON.stringify(stderrRun));

    const streamed: string[] = [];
    await sandbox.commands.run("echo streamed-line", { onStdout: (c) => streamed.push(c) });
    ok("onStdout is called", streamed.join("").trim() === "streamed-line", streamed.join(""));

    // ── 4. THE NON-ZERO EXIT. It must THROW, and isCommandExit must see it ──
    let thrown: unknown;
    try {
      await sandbox.commands.run("echo before-failing; exit 7");
    } catch (err) {
      thrown = err;
    }
    ok("a non-zero exit THROWS, as E2B does", thrown !== undefined);
    ok("the throw is a LocalCommandExitError", thrown instanceof LocalCommandExitError);
    ok("isCommandExit RECOGNISES it", isCommandExit(thrown),
      "if this is false, every failing tsc/vitest run in e2b-service.ts reads as 'unavailable'");
    ok("and the output survives on the error, which is what the catch sites read",
      isCommandExit(thrown) && thrown.exitCode === 7 && thrown.stdout.includes("before-failing"),
      JSON.stringify(thrown instanceof Error ? { c: (thrown as LocalCommandExitError).exitCode } : thrown));

    // ── 5. timeouts, including the one that must NOT fire ──────────────────
    let timedOut: unknown;
    try {
      await sandbox.commands.run("sleep 5", { timeoutMs: 300 });
    } catch (err) {
      timedOut = err;
    }
    ok("a command past its timeout is killed and throws", timedOut !== undefined);

    // `timeoutMs: 0` means NO timeout and the dev server depends on it:
    // e2b-service.ts says "0 = no timeout; the dev server lives as long as the
    // sandbox". A falsy check (`|| 60_000`) would substitute the default.
    //
    // The behavioural case below is DELIBERATELY LABELLED as weak. A canary
    // that changed `??` to `||` produced ZERO reds, because `|| 60_000` turns
    // 0 into 60s and a 0.4s command survives either way — the case was
    // vacuous. The only command that distinguishes them runs longer than the
    // 60s default, which is not a test anyone should wait for, so the property
    // is pinned at the source instead and this case is kept only to show that
    // 0 does not kill the command immediately.
    const zeroStart = Date.now();
    const zero = await sandbox.commands.run("sleep 0.4; echo survived", { timeoutMs: 0 });
    ok("timeoutMs: 0 does not kill the command (weak: passes under `||` too)",
      zero.stdout.trim() === "survived" && Date.now() - zeroStart >= 350,
      JSON.stringify(zero));

    // ── 6. background commands ─────────────────────────────────────────────
    const marker = join(projectDir, "bg-marker");
    const bg = await sandbox.commands.run(`sleep 0.2; echo done > "${marker}"`, {
      background: true,
    });
    ok("a background command returns immediately", bg.exitCode === 0 && bg.stdout === "");
    ok("and has not finished yet", !existsSync(marker));
    await new Promise((r) => setTimeout(r, 700));
    ok("but it really was running", existsSync(marker));

    // ── 7. files ───────────────────────────────────────────────────────────
    await sandbox.files.write(`${projectDir}/src/nested/deep.txt`, "written-by-driver");
    ok("write creates intermediate directories",
      (await readFile(join(projectDir, "src/nested/deep.txt"), "utf8")) === "written-by-driver");
    ok("read returns what write wrote",
      (await sandbox.files.read(`${projectDir}/src/nested/deep.txt`)) === "written-by-driver");
    ok("exists is true for a file that is there",
      (await sandbox.files.exists(`${projectDir}/src/nested/deep.txt`)) === true);
    ok("exists is false for one that is not",
      (await sandbox.files.exists(`${projectDir}/no-such-file`)) === false);

    // The binary path: two sites in e2b-service.ts hand `files.write` an
    // ArrayBuffer (screenshots), and the Step-1 typecheck is what found them.
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    await sandbox.files.write(`${projectDir}/shot.png`, bytes.buffer as ArrayBuffer);
    ok("write takes an ArrayBuffer and writes the bytes, not '[object ArrayBuffer]'",
      readFileSync(join(projectDir, "shot.png")).equals(Buffer.from(bytes)));

    await sandbox.files.remove(`${projectDir}/shot.png`);
    ok("remove deletes a file", !existsSync(join(projectDir, "shot.png")));

    let removeMissing: unknown;
    try {
      await sandbox.files.remove(`${projectDir}/never-existed`);
    } catch (err) {
      removeMissing = err;
    }
    ok("remove THROWS on a missing path, as E2B does — both call sites are written for that",
      removeMissing !== undefined);

    // ── 8. containment: the blast radius here is the USER'S MACHINE ────────
    // E2B does not need this; a container is the blast radius. Locally an
    // escape reaches the home directory, and this driver must not rely on a
    // caller above it being careful (bite 23).
    for (const escape of [
      `${projectDir}/../escaped.txt`,
      "/etc/passwd",
      `${projectDir}/../../escaped-twice.txt`,
    ]) {
      // Assert the CONTAINMENT error specifically, not merely "something
      // threw". A bare try/catch here had a hole: with the guard removed,
      // writing to /etc/passwd throws EACCES on most machines, which would
      // have satisfied `blocked` and passed the case for the wrong reason.
      // Found while reasoning about what a canary for this guard would show.
      let blockedBy = "";
      try {
        await sandbox.files.write(escape, "should never be written");
      } catch (err) {
        blockedBy = err instanceof Error ? err.message : String(err);
      }
      ok(`write refuses a path outside the project: ${escape.replace(projectDir, "<project>")}`,
        /refusing to touch a path outside the project directory/.test(blockedBy),
        blockedBy === "" ? "nothing threw — the write went through" : blockedBy);
    }
    ok("and nothing escaped", !existsSync(join(root, "escaped.txt")));
    let cwdBlockedBy = "";
    try {
      await sandbox.commands.run("pwd", { cwd: "/etc" });
    } catch (err) {
      cwdBlockedBy = err instanceof Error ? err.message : String(err);
    }
    ok("a command's cwd is contained too, not just file paths",
      /refusing to touch a path outside the project directory/.test(cwdBlockedBy),
      cwdBlockedBy === "" ? "the command ran in /etc" : cwdBlockedBy);

    // ── 9. THE NO-OP RULE ──────────────────────────────────────────────────
    // Resolves where nothing was promised…
    let leaseOk = true;
    try {
      await sandbox.setTimeout(3_600_000);
      await sandbox.pause();
    } catch {
      leaseOk = false;
    }
    ok("setTimeout and pause resolve — a local directory has no lease and no hourly bill",
      leaseOk);

    // …and THROWS where something was.
    let networkErr: unknown;
    try {
      // Deliberately the 2026-12-05 shape: the real allowlist, sentinel and all.
      await sandbox.updateNetwork({
        allowInternetAccess: true,
        allowOut: ["api.themoviedb.org"],
        denyOut: ["ALL_TRAFFIC"],
      });
    } catch (err) {
      networkErr = err;
    }
    ok("updateNetwork THROWS rather than silently doing nothing", networkErr !== undefined,
      "a resolve here hands every approved-and-limited tool the user's whole network");
    ok("and it throws the named error, so a caller need not match on a message string",
      networkErr instanceof NetworkIsolationUnsupportedError);
    ok("whose message says an approved limit cannot be applied",
      networkErr instanceof Error && /approved limit cannot be applied/.test(networkErr.message),
      networkErr instanceof Error ? networkErr.message : String(networkErr));

    // ── 10. connect ────────────────────────────────────────────────────────
    const reconnected = await driver.connect(sandbox.sandboxId, { timeoutMs: 1000 });
    ok("connect returns a handle for its own id", reconnected.projectDir === projectDir);
    let wrongId = false;
    try {
      await driver.connect("isb0mesomeoneelse", { timeoutMs: 1000 });
    } catch {
      wrongId = true;
    }
    ok("and refuses another id rather than quietly serving its own directory", wrongId);

    // ── 11. kill stops what it started ─────────────────────────────────────
    const killMarker = join(projectDir, "killed-marker");
    await sandbox.commands.run(`sleep 1.5; echo alive > "${killMarker}"`, { background: true });
    await sandbox.kill();
    await new Promise((r) => setTimeout(r, 2_000));
    ok("kill really stops a background command", !existsSync(killMarker),
      "if this file exists, kill() did nothing and a dev server would outlive the session");
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // ── 12. the E2B driver WRAPS BY DELEGATION, never by spread ─────────────
  // A source assertion because it cannot be run: constructing a real E2B
  // sandbox needs the network and an API key.
  //
  // Canary-measured, and it corrected what this comment first said. A spread
  // IS caught by typecheck — TypeScript models a class-instance spread as its
  // own properties, so `getHost`, `setTimeout`, `pause`, `kill` and
  // `updateNetwork` are reported missing, while `files` and `commands` (which
  // are instance properties on E2B's Sandbox, not prototype methods) survive.
  // So this case is a second line of defence, not the only one. Kept anyway:
  // it names the property in words, and it is the thing that fails first and
  // most legibly if someone reaches for a spread again.
  const driverSrc = readFileSync("src/preview/sandbox-driver.ts", "utf8");
  // Strip comments LINE BY LINE (bite 27: a block-comment regex eats string
  // literals containing `/*`, and this file's own docstring contains the very
  // words these assertions look for).
  const driverCode = driverSrc
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  // Integrity of the stripper, pinned to the PROPERTY and not to a ratio.
  // The first version of this case asserted `> 40% of the original survives`,
  // borrowed from a test on a different file, and went red honestly:
  // sandbox-driver.ts is 71% documentation, so 29% surviving is correct there.
  // A ratio was the wrong thing to measure anyway. What bite 27 warns about is
  // a BLOCK regex eating string literals that contain `/*`; a line-by-line
  // stripper cannot do that, and the way to show it still works is that code
  // immediately AFTER a long comment block survives while the block's own
  // words are gone — which is also the exact hole C6 fell into in Step 1,
  // where this file's docstring satisfied an assertion about its code.
  ok("the comment stripper removes comment text",
    !driverCode.includes("THIS MUST DELEGATE") && !driverCode.includes("E2B's is `/home/user/app`"));
  ok("and keeps the code that follows it",
    driverCode.includes("export const E2B_PROJECT_DIR")
      && driverCode.includes("export function sandboxDriver()")
      && driverCode.length > 1500,
    `${driverSrc.length} → ${driverCode.length}`);
  ok("wrapE2bSandbox exists in CODE, not only in a comment",
    /function wrapE2bSandbox\(/.test(driverCode));
  ok("and it never spreads the SDK object",
    !/\.\.\.\s*sbx\b/.test(driverCode),
    "a spread loses every prototype method and typecheck cannot see it");
  ok("every handle method delegates to sbx by calling it on sbx",
    ["sbx.commands.run(", "sbx.files.write(", "sbx.files.read(", "sbx.files.remove(",
     "sbx.files.exists(", "sbx.getHost(", "sbx.setTimeout(", "sbx.pause(", "sbx.kill(",
     "sbx.updateNetwork("].every((m) => driverCode.includes(m)));
  ok("sandboxId is delegated through a getter, so it tracks the SDK object",
    /get sandboxId\(\)\s*\{\s*return sbx\.sandboxId;/.test(driverCode));
  ok("the E2B project dir is exported from here, next to the template that bakes it",
    /export const E2B_PROJECT_DIR = "\/home\/user\/app"/.test(driverCode));
  ok("and the E2B handle's scheme is https",
    /previewScheme: "https"/.test(driverCode));

  // ── 13. e2b-service no longer owns the project directory ────────────────
  const service = readFileSync("src/preview/e2b-service.ts", "utf8");
  const serviceCode = service
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  ok("the PROJECT_DIR constant is gone from e2b-service",
    !/const PROJECT_DIR\s*=/.test(serviceCode),
    "left as a fallback it would let a missed site compile and point at E2B's path");
  ok("and the path is not hardcoded anywhere else in it either",
    !serviceCode.includes("/home/user/app"));
  ok("sites read sandbox.projectDir instead",
    (serviceCode.match(/sandbox\.projectDir/g) ?? []).length >= 15,
    `${(serviceCode.match(/sandbox\.projectDir/g) ?? []).length} sites`);
  ok("previewUrlFor no longer hardcodes the scheme",
    !/`https:\/\/\$\{sandbox\.getHost/.test(serviceCode)
      && /\$\{sandbox\.previewScheme\}:\/\//.test(serviceCode));

  // ── 14. the local driver is import-safe (bite 9) ────────────────────────
  // This file imported it at the top and reached here, which IS the proof —
  // but pin the reason so a future `import { somethingFromConfig }` is caught
  // by a case instead of by a hung CI run.
  const localSrc = readFileSync("src/preview/local-driver.ts", "utf8");
  const topLevelImports = [...localSrc.matchAll(/^import\s+(?:type\s+)?.*?from\s+"([^"]+)"/gm)]
    .filter((m) => !/^import\s+type\s/.test(m[0]))
    .map((m) => m[1]);
  // One sibling is allowed: the protected-path rule (phase 2, M1), which the
  // service asks too, so it lives in one place. It must itself import NOTHING,
  // or this exception becomes the door the hang comes back through.
  // A second sibling since 2026-12-22: the per-platform shell decision
  // (local-shell.ts), which `doctor` and the build preflight read too. It may
  // import node builtins and nothing else — checked below, line by line.
  ok("the local driver imports only node builtins at runtime, plus the path rule and the shell decision",
    topLevelImports.every((m) => m?.startsWith("node:") || m === "./user-paths.js" || m === "./local-shell.js"),
    `value imports: ${JSON.stringify(topLevelImports)}`);
  const shellImports = [...readFileSync("src/preview/local-shell.ts", "utf8").matchAll(/^\s*import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
  ok("and the shell decision imports node builtins only",
    shellImports.length > 0 && shellImports.every((m) => m?.startsWith("node:")),
    JSON.stringify(shellImports));
  const pathRuleSrc = readFileSync("src/preview/user-paths.ts", "utf8");
  ok("and that path rule imports nothing at all",
    !/^\s*import\s/m.test(pathRuleSrc) && /export function protectedPathReason/.test(pathRuleSrc));
  ok("it does not import e2b", !/from "e2b"/.test(localSrc));

  // ── 15. the timeout is read with ??, never with || ──────────────────────
  // See section 5: this is the ONLY practical guard for "timeoutMs: 0 means no
  // timeout". `||` would turn 0 into the 60s default and kill the dev server
  // one minute after boot — the exact bug e2b-service.ts's comment records
  // against E2B's own default. Bite 26's family: a falsy check on a number
  // whose zero is meaningful.
  const localCode = localSrc
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  ok("the local driver's comment stripper works too",
    !localCode.includes("A no-op is honest when") && localCode.includes("export function createLocalDriver"),
    `${localSrc.length} → ${localCode.length}`);
  ok("the command timeout is read with ?? so 0 survives",
    /const timeoutMs = opts\.timeoutMs \?\? 60_000;/.test(localCode)
      && !/opts\.timeoutMs \|\|/.test(localCode),
    "`|| 60_000` turns 0 into 60s and kills the dev server a minute after boot");
}

main().then(() => {
  console.log(failures === 0
    ? "\nAll local-driver cases passed."
    : `\n${failures} local-driver case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("local-driver test crashed:", err);
  process.exit(1);
});
