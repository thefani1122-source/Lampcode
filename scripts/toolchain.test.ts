/**
 * THE TOOLCHAIN PROBE, run against the real machine. Run by `npm test`.
 *
 * WHY THIS EXISTS. `local-driver.ts` creates a handle over a directory and
 * promises nothing about what is installed in it; every gate a build runs goes
 * through `npx`. So the probe is the thing standing between a user and four
 * consecutive errors about something else. Three of its properties can only be
 * shown by running it:
 *
 *   - **"could not be checked" is not "not installed".** A tool that is on the
 *     machine but cannot answer must come back `unavailable` with the reason,
 *     not `missing`. Telling someone to install git when their git is right
 *     there sends them the wrong way entirely. Driven by shadowing git on the
 *     PATH — once with a script that exits non-zero, once with one that hangs
 *     — because no source assertion can show what `spawn` does with either.
 *
 *   - **The version floor is compared numerically.** `"20.9.0" > "20.19.0"` is
 *     TRUE as strings, and 20.18.1 is the version measured to die at boot
 *     (bite #13). A string comparison passes exactly the version that cannot
 *     work.
 *
 *   - **An install is not reported successful on its exit code alone.** Driven
 *     with a command that exits 0 and installs nothing, which must come back
 *     `ok: false` saying so.
 */
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  compareVersions,
  describeToolchain,
  installDependencies,
  NODE_FLOOR,
  NODE_FLOOR_REASON,
  parseVersion,
  probeToolchain,
  PROBED_TOOLS,
  PROJECT_TOOLS,
  resolveLaunch,
} from "../src/cli/toolchain.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

async function main(): Promise<void> {
/**
 * A version one patch BELOW the floor (`step` -1) or one major ABOVE it (+1),
 * computed from NODE_FLOOR so the cases using it survive a floor move. The
 * floor's patch is never 0 in practice; if it ever is, this drops to the minor
 * below rather than producing a negative segment.
 */
function floorStep(step: -1 | 1): string {
  const [major, minor, patch] = NODE_FLOOR.split(".").map((n) => Number.parseInt(n, 10) || 0);
  if (step === 1) return `${(major ?? 0) + 1}.0.0`;
  if ((patch ?? 0) > 0) return `${major}.${minor}.${(patch ?? 0) - 1}`;
  if ((minor ?? 0) > 0) return `${major}.${(minor ?? 0) - 1}.0`;
  return `${(major ?? 0) - 1}.0.0`;
}

  // ── 1. the comparison that a string would get wrong ──────────────────────
  ok("20.9.0 is older than 20.19.0 (a string comparison says the opposite)",
    compareVersions("20.9.0", "20.19.0") < 0);
  ok("20.18.1 — the version measured to die at boot — is below the floor",
    compareVersions("20.18.1", NODE_FLOOR) < 0);
  // Derived from NODE_FLOOR rather than written out, because these three cases
  // are about the COMPARISON, not about today's number. Pinned to a literal
  // they go red on every floor move and get edited to match, which is how a
  // case stops testing anything (bite 35). `floorStep` walks one patch down and
  // one major up from whatever the floor currently is.
  ok("the floor meets itself exactly", compareVersions(NODE_FLOOR, NODE_FLOOR) === 0);
  ok("one patch below the floor is below it",
    compareVersions(floorStep(-1), NODE_FLOOR) < 0, `${floorStep(-1)} vs ${NODE_FLOOR}`);
  ok("a major above the floor is above it",
    compareVersions(floorStep(+1), NODE_FLOOR) > 0, `${floorStep(+1)} vs ${NODE_FLOOR}`);
  ok("a leading v is accepted", compareVersions("v22.0.0", "22.0.0") === 0);
  ok("a short version is padded, not misread", compareVersions("21", "20.19.0") > 0);
  ok("a prerelease of the floor counts as the floor",
    compareVersions(`${NODE_FLOOR}-rc.1`, NODE_FLOOR) === 0,
    "erring towards letting a build start beats refusing a version that works");
  ok("a non-numeric segment does not throw or sort high",
    compareVersions("20.x.0", "20.19.0") < 0);

  // ── 2. version parsing of the shapes these programs really print ─────────
  ok("node's `v20.19.0` parses", parseVersion("v20.19.0") === "20.19.0");
  ok("npm's bare `10.8.2` parses", parseVersion("10.8.2") === "10.8.2");
  ok("`Python 3.11.2` parses", parseVersion("Python 3.11.2") === "3.11.2");
  ok("`git version 2.39.5` parses", parseVersion("git version 2.39.5") === "2.39.5");
  ok("a two-part version is completed with .0", parseVersion("vite 7.1") === "7.1.0");
  ok("output with no version at all gives null", parseVersion("command not found") === null);

  // ── 3. the floor agrees with package.json, which is the only safe form of
  //       duplication here (bite #4) ─────────────────────────────────────────
  {
    const pkg = JSON.parse(await readFile("package.json", "utf8")) as { engines?: { node?: string } };
    const declared = pkg.engines?.node ?? "";
    ok("NODE_FLOOR matches package.json engines.node",
      declared.includes(NODE_FLOOR), `engines.node = ${declared}, NODE_FLOOR = ${NODE_FLOOR}`);
    ok("the floor's reason names the boot failure rather than just the number",
      /exits before it can do anything/.test(NODE_FLOOR_REASON)
        && /CommonJS/.test(NODE_FLOOR_REASON), NODE_FLOOR_REASON);
  }

  // ── 4. a real probe of this machine ──────────────────────────────────────
  const root = await mkdtemp(join(tmpdir(), "lampcode-toolchain-"));
  try {
    const bare = await probeToolchain(root);
    const node = bare.tools.find((t) => t.name === "node");
    ok("node is found on the machine running this suite", node?.state === "found",
      JSON.stringify(node));
    ok("and its version was read", (node?.version ?? null) !== null, JSON.stringify(node));
    ok("and the raw line it printed is kept beside it",
      typeof node?.raw === "string" && node.raw.length > 0, JSON.stringify(node));
    ok("npm is found too", bare.tools.find((t) => t.name === "npm")?.state === "found");
    ok("npx is found too", bare.tools.find((t) => t.name === "npx")?.state === "found");

    // An empty directory is not a project, and the probe says which thing is
    // wrong rather than reporting the machine as broken.
    ok("an empty directory reports no package.json", bare.packageJson.state === "absent");
    // The property this case exists for, added 2026-12-17: an empty directory
    // is where a NEW PROJECT starts, and `canBuild` used to require a manifest,
    // so `lampcode build` refused there — in exactly the place the product is
    // for. On the e2b driver the local directory is not even where the build
    // runs, since that template is an OS image.
    ok(
      "and an empty directory can still START a build — it is a new project, not a fault",
      bare.canBuild,
      `blockers: ${bare.blockers.map((b) => b.name).join(", ")}, nodeTooOld: ${JSON.stringify(bare.nodeTooOld)}`,
    );
    ok("and says what that means in words",
      /new project/.test(bare.packageJson.problem ?? ""),
      String(bare.packageJson.problem));
    ok(
      "and does not tell the person to go and fix it",
      /not something to fix first/.test(bare.packageJson.problem ?? ""),
      String(bare.packageJson.problem));
    ok("and says dependencies are not installed", bare.dependenciesInstalled === false);
    ok("but no REQUIRED tool is blamed for it", bare.blockers.length === 0,
      bare.blockers.map((b) => b.name).join(" "));
    ok(
      "the absent manifest is not printed as a ✗, which reads as a blocker",
      !describeToolchain(bare).some((l) => l.includes("✗") && l.includes("new project")),
      describeToolchain(bare).filter((l) => l.includes("new project")).join("\n"));

    // The OTHER half of the three states, and the one that must still block: a
    // manifest that is THERE and cannot be read. Writing into a project whose
    // package.json is broken loses whatever it was meant to say, so this is a
    // fault with a remedy, unlike an absent one. Driven, because the two
    // arrive by different code paths and used to be one boolean.
    const brokenDir = await mkdtemp(join(tmpdir(), "lampcode-broken-"));
    try {
      await writeFile(join(brokenDir, "package.json"), "{ this is not json", "utf8");
      const broken = await probeToolchain(brokenDir);
      ok("a package.json that cannot be parsed is `unreadable`, not `absent`",
        broken.packageJson.state === "unreadable", broken.packageJson.state);
      ok("it says the file IS there, which is the difference that matters",
        /is here but could not be read/.test(broken.packageJson.problem ?? ""),
        String(broken.packageJson.problem));
      ok("and it DOES stop a build", broken.canBuild === false);
      ok("and it is printed as a ✗",
        describeToolchain(broken).some((l) => l.includes("✗") && l.includes("could not be read")),
        describeToolchain(broken).join("\n"));
    } finally {
      await rm(brokenDir, { recursive: true, force: true });
    }

    // ── 5. the distinction that cannot be shown from source ────────────────
    // A tool that IS on the machine but cannot answer must come back
    // `unavailable` with the reason — never `missing`, which would tell
    // someone to install what they already have. Driven two ways, because the
    // two arrive by different code paths: a program that exits non-zero, and
    // one that never answers at all.
    //
    // A non-EXECUTABLE file was the obvious third way and is deliberately not
    // used: POSIX `execvp` skips a non-executable entry and keeps searching
    // the PATH, so it finds the real git and the probe is right to say
    // `found`. Measured here before the case was rewritten.
    const shadow = join(root, "shadow-bin");
    await mkdir(shadow, { recursive: true });
    const originalPath = process.env["PATH"];
    try {
      await writeFile(join(shadow, "git"), "#!/bin/sh\nexit 3\n", "utf8");
      await chmod(join(shadow, "git"), 0o755);
      process.env["PATH"] = `${shadow}:${originalPath ?? ""}`;
      const refusing = await probeToolchain(root);
      const g = refusing.tools.find((t) => t.name === "git");
      ok("a tool that answers with a failure is `unavailable`, not `missing`",
        g?.state === "unavailable", JSON.stringify(g));
      ok("and the reason names the exit code it gave",
        /exited 3 when asked for its version/.test(g?.reason ?? ""), JSON.stringify(g));
      const lines = describeToolchain(refusing);
      ok("and the description says plainly it is not the same as missing",
        lines.some((l) => l.includes("git") && /not the same as missing/.test(l)),
        lines.filter((l) => l.includes("git")).join("\n"));
      ok("and the reason is printed rather than kept in the object",
        lines.some((l) => l.includes("exited 3")), lines.filter((l) => l.includes("git")).join("\n"));

      // A tool that hangs. The timeout must become its own reason, not a
      // crash and not a silent "missing".
      await writeFile(join(shadow, "git"), "#!/bin/sh\nsleep 30\n", "utf8");
      await chmod(join(shadow, "git"), 0o755);
      const hanging = await probeToolchain(root, { timeoutMs: 300 });
      const h = hanging.tools.find((t) => t.name === "git");
      ok("a tool that never answers is `unavailable` too", h?.state === "unavailable",
        JSON.stringify(h));
      ok("and the reason says it timed out, with the budget it was given",
        /ETIMEDOUT/.test(h?.reason ?? "") && /300ms/.test(h?.reason ?? ""), JSON.stringify(h));
      ok("an unavailable OPTIONAL tool does not become a blocker",
        hanging.blockers.every((b) => b.name !== "git"),
        hanging.blockers.map((b) => b.name).join(" "));
    } finally {
      if (originalPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = originalPath;
    }

    // ── 5b. the floor, MEASURED rather than read off the source ───────────
    // `node` is shadowed on the PATH with a script that reports v20.9.0 — the
    // version a string comparison calls NEWER than 20.19.0. This is the only
    // way to see the decision rather than the code that makes it, and it is
    // worth the trouble: 20.18.1 was measured to exit at boot (bite #13), so
    // a floor that lets it through is a floor that does nothing.
    {
      const fakeNode = join(root, "fake-node");
      await mkdir(fakeNode, { recursive: true });
      await writeFile(join(fakeNode, "node"), "#!/bin/sh\necho v20.9.0\n", "utf8");
      await chmod(join(fakeNode, "node"), 0o755);
      const original = process.env["PATH"];
      let old: Awaited<ReturnType<typeof probeToolchain>>;
      try {
        process.env["PATH"] = `${fakeNode}:${original ?? ""}`;
        old = await probeToolchain(root, { timeoutMs: 5_000 });
      } finally {
        if (original === undefined) delete process.env["PATH"];
        else process.env["PATH"] = original;
      }
      ok("node 20.9.0 is read as the version it is", old.nodeTooOld?.version === "20.9.0",
        JSON.stringify(old.tools.find((t) => t.name === "node")));
      ok("and it is reported as BELOW the floor, which a string comparison would not",
        old.nodeTooOld !== null && old.nodeTooOld.floor === NODE_FLOOR, JSON.stringify(old.nodeTooOld));
      ok("and that alone makes canBuild false", old.canBuild === false);
      ok("and the description gives the version, the floor and the reason",
        describeToolchain(old).some(
          (l) => l.includes("20.9.0") && l.includes(NODE_FLOOR) && l.includes("CommonJS")),
        describeToolchain(old).filter((l) => l.includes("20.9.0")).join("\n"));
      ok("node being too old is NOT reported as node missing",
        old.tools.find((t) => t.name === "node")?.state === "found",
        "they have opposite remedies: upgrade versus install");
    }

    // ── 6. a tool that genuinely is not installed ─────────────────────────
    // Driven through the real list: PATH emptied so even node is not found,
    // which is the only way to see the `missing` branch for a required tool
    // on a machine that has everything.
    {
      const originalPath2 = process.env["PATH"];
      process.env["PATH"] = join(root, "definitely-empty");
      let empty: Awaited<ReturnType<typeof probeToolchain>>;
      try {
        empty = await probeToolchain(root, { timeoutMs: 3_000 });
      } finally {
        if (originalPath2 === undefined) delete process.env["PATH"];
        else process.env["PATH"] = originalPath2;
      }
      ok("with nothing on the PATH every required tool is reported missing",
        empty.blockers.length === PROBED_TOOLS.filter((t) => t.required).length,
        empty.blockers.map((b) => `${b.name}:${b.state}`).join(" "));
      ok("a missing tool carries no version and no reason",
        empty.blockers.every((b) => b.version === null && b.reason === null),
        JSON.stringify(empty.blockers));
      ok("and canBuild is false", empty.canBuild === false);
      const lines = describeToolchain(empty);
      ok("the description marks a missing REQUIRED tool with a cross",
        lines.some((l) => l.startsWith("  ✗ node")), lines.join("\n"));
      ok("and a missing OPTIONAL tool with a dash, not a cross",
        lines.some((l) => l.startsWith("  – python3")), lines.join("\n"));
      ok("and every missing tool says what is lost without it",
        lines.filter((l) => /is not installed —/.test(l)).length >= 4, lines.join("\n"));
      ok("and the last line says a build cannot start",
        (lines.at(-1) ?? "").includes("cannot start"), String(lines.at(-1)));
    }

    // ── 7. a tool the PROJECT owns is not one the machine is missing ──────
    const proj = join(root, "app");
    await mkdir(join(proj, "node_modules", ".bin"), { recursive: true });
    await writeFile(
      join(proj, "package.json"),
      JSON.stringify({ name: "x", devDependencies: { typescript: "^5", vite: "^7" } }),
      "utf8",
    );
    await writeFile(join(proj, "node_modules", ".bin", "vite"), "#!/bin/sh\n", "utf8");
    {
      const r = await probeToolchain(proj);
      const byName = new Map(r.projectTools.map((p) => [p.name, p]));
      ok("vite in the project's own .bin is reported installed",
        byName.get("vite")?.installed === true, JSON.stringify(r.projectTools));
      ok("tsc is reported DECLARED because the project declares typescript",
        byName.get("tsc")?.declared === true,
        "the binary's name is not the package's name, and checking only the binary misreads it");
      ok("tsx is neither installed nor declared here",
        byName.get("tsx")?.installed === false && byName.get("tsx")?.declared === false);
      ok("every project tool is reported on", r.projectTools.length === PROJECT_TOOLS.length);
      ok("node_modules being present is noticed", r.dependenciesInstalled === true);
      ok("a project with a package.json and every required tool CAN build", r.canBuild === true,
        JSON.stringify({ blockers: r.blockers.map((b) => b.name), nodeTooOld: r.nodeTooOld }));
      const lines = describeToolchain(r);
      ok("a declared-but-not-installed tool is described as installing with the project",
        lines.some((l) => l.includes("tsc") && /installing dependencies provides it/.test(l)),
        lines.join("\n"));
      ok("an undeclared one says the build would have to add it",
        lines.some((l) => l.includes("tsx") && /have to add it/.test(l)), lines.join("\n"));
      ok("and the last line says nothing stops a build",
        (lines.at(-1) ?? "").includes("nothing here stops a build"), String(lines.at(-1)));
    }

    // ── 8. an install is not believed on its exit code alone ──────────────
    // `npm --version` exits 0 and installs nothing. A helper that trusted the
    // code would report success, and the next `npx vitest` would fail with a
    // test error for a project that has no node_modules.
    {
      const emptyProj = join(root, "nothing-installed");
      await mkdir(emptyProj, { recursive: true });
      const r = await installDependencies(emptyProj, { args: ["--version"], timeoutMs: 30_000 });
      ok("a command that exits 0 and installs nothing is NOT reported ok", r.ok === false,
        JSON.stringify(r));
      ok("the exit code is still reported honestly as 0", r.exitCode === 0, JSON.stringify(r));
      ok("and the problem says the exit code is not evidence on its own",
        /not evidence on its own/.test(r.problem ?? ""), String(r.problem));
      ok("and the command that ran is given back so a person can run it",
        r.command === "npm --version", r.command);
      ok("and its output is kept", r.output.trim().length > 0, JSON.stringify(r.output));
      ok("and the duration is measured", r.durationMs >= 0 && Number.isFinite(r.durationMs));
    }

    // ── 9. the install is bounded, and says so when the bound is hit ──────
    {
      const slow = join(root, "slow");
      await mkdir(slow, { recursive: true });
      const r = await installDependencies(slow, { timeoutMs: 1 });
      ok("an install that exceeds its timeout is stopped and reported", r.ok === false);
      ok("and the problem names the timeout rather than guessing a cause",
        /ETIMEDOUT|exceeded/.test(r.problem ?? ""), String(r.problem));
      ok("and the exit code is null, not 0, when nothing exited",
        r.exitCode === null, JSON.stringify(r));
    }

    // ── 10. the output cap is a cap, not a suggestion ─────────────────────
    {
      const noisy = join(root, "noisy");
      await mkdir(noisy, { recursive: true });
      const r = await installDependencies(noisy, { args: ["help"], maxOutputChars: 80, timeoutMs: 30_000 });
      ok("install output is bounded by maxOutputChars", r.output.length <= 80,
        `kept ${r.output.length}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // ── 11. source properties ───────────────────────────────────────────────
  const src = await readFile("src/cli/toolchain.ts", "utf8");
  const code = src
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
  ok("the comment stripper works and keeps the file roughly intact",
    !code.includes("FOUR RULES DECIDED EVERY LINE")
      && code.includes("export async function probeToolchain")
      && code.length > src.length * 0.3,
    `${src.length} → ${code.length}`);

  const imports = [...code.matchAll(/^import\s+(?:type\s+)?.*?from\s+"([^"]+)";/gm)]
    .map((m) => ({ line: m[0]!, from: m[1]! }));
  ok("every import is a node: builtin — a CLI loads this before anything else",
    imports.every((i) => i.from.startsWith("node:")),
    imports.map((i) => i.line).join("\n"));

  ok("the Node floor is compared with compareVersions, never with < or >",
    /compareVersions\(node\.version, NODE_FLOOR\) < 0/.test(code)
      && !/node\.version < NODE_FLOOR/.test(code),
    "a string comparison passes 20.9.0 as newer than 20.19.0");
  ok("ENOENT is singled out before the general failure branch",
    code.indexOf('r.failure.code === "ENOENT"') < code.indexOf("state: \"unavailable\""),
    "otherwise every un-runnable tool is reported as not installed");
  ok("the install checks node_modules on the disk after a zero exit",
    /await exists\(join\(projectDir, "node_modules"\)\)/.test(code)
      && code.includes("not evidence on its own"));
  ok("every probed tool says what it matters for",
    PROBED_TOOLS.every((t) => t.matters.length > 20 && t.matters.includes(" ")),
    PROBED_TOOLS.map((t) => `${t.name}: ${t.matters}`).join("\n"));
  ok("node, npm and npx are the required three and nothing else is",
    PROBED_TOOLS.filter((t) => t.required).map((t) => t.name).join(",") === "node,npm,npx",
    PROBED_TOOLS.filter((t) => t.required).map((t) => t.name).join(","));
  ok("python3 is probed but NOT required — the Python path is real but optional",
    PROBED_TOOLS.some((t) => t.name === "python3" && !t.required));
  ok("the probe never throws out of runProbe",
    /resolveRun\(/.test(code) && !/throw new Error\(/.test(code.split("async function runProbe")[1]?.split("interface ToolSpec")[0] ?? ""),
    "a probe that threw would make the first caller who forgot to wrap it report a good machine as broken");
}

// ── Windows: a program named by NAME (2026-12-22, a real Windows runner) ──────
// `doctor` said npm and npx were "not installed" on a machine that had both,
// because they are npm.cmd and npx.cmd there and spawn() without a shell found
// nothing called `npm`. Driven with a fake PATH, so it runs on any OS.
function windowsCases(): void {
  const files = new Set([
    "C:\\Program Files\\nodejs\\npm.cmd",
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Program Files\\Git\\cmd\\git.exe",
    "C:\\Tools\\both.exe",
    "C:\\Tools\\both.cmd",
  ]);
  const env = {
    Path: "C:\\Program Files\\nodejs\\;C:\\Program Files\\Git\\cmd;C:\\Tools",
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    ComSpec: "C:\\Windows\\system32\\cmd.exe",
  };
  const win = (program: string, args: string[]) =>
    resolveLaunch(program, args, { platform: "win32", env, exists: (p) => files.has(p) });

  const npm = win("npm", ["--version"]);
  ok("Windows: npm is found as npm.cmd and run through cmd.exe, by its full path",
    npm !== null && npm.viaCmd && npm.file === env.ComSpec &&
      JSON.stringify(npm.args) === JSON.stringify(["/d", "/s", "/c", '""C:\\Program Files\\nodejs\\npm.cmd" --version"']),
    JSON.stringify(npm));
  const git = win("git", ["--version"]);
  ok("Windows: an .exe starts directly, with no shell between",
    git !== null && !git.viaCmd && git.file === "C:\\Program Files\\Git\\cmd\\git.exe" && git.args[0] === "--version", JSON.stringify(git));
  const both = win("both", []);
  ok("Windows: PATHEXT's order decides — .EXE before .CMD", both !== null && both.file === "C:\\Tools\\both.exe", JSON.stringify(both));
  ok("Windows: a program on no PATH entry is null — which the callers report as ENOENT, i.e. missing", win("pip3", ["--version"]) === null);
  let refused = "";
  try { win("npm", ["install", "left-pad & del /q C:\\x"]); } catch (e) { refused = (e as { code?: string }).code ?? "threw"; }
  ok("Windows: an argument cmd.exe would read as syntax is refused, not passed", refused === "EUNSAFEARG", refused);
  const posix = resolveLaunch("npm", ["--version"], { platform: "linux", env, exists: () => false });
  ok("elsewhere the name is used as it is", posix !== null && posix.file === "npm" && !posix.viaCmd);

  const code = readFileSync(join(process.cwd(), "src", "cli", "toolchain.ts"), "utf8");
  const probeBody = code.split("async function runProbe")[1]?.split("interface ToolSpec")[0] ?? "";
  const installBody = code.split("export async function installDependencies")[1] ?? "";
  ok("the probe starts what resolveLaunch resolved, and a null is ENOENT",
    /resolveLaunch\(program, args\)/.test(probeBody) && /code: "ENOENT"/.test(probeBody) && /spawn\(launch\.file, launch\.args/.test(probeBody));
  ok("and so does the dependency install", /resolveLaunch\("npm", args\)/.test(installBody) && /spawn\(launch\.file, launch\.args/.test(installBody));
}
windowsCases();

main().then(() => {
  console.log(failures === 0
    ? "\nAll toolchain cases passed."
    : `\n${failures} toolchain case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("toolchain test crashed:", err);
  process.exit(1);
});
