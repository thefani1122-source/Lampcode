/**
 * THE CLI: arguments, identity, the Node floor, and refusing instead of
 * half-running. Run by `npm test`.
 *
 * WHY THESE CASES AND NOT OTHERS. Three properties here are the ones that
 * would cost a user something real if they broke, and each is driven rather
 * than read off the source:
 *
 *   - **`bin.ts` has NO static imports.** In ESM every static import is
 *     evaluated before a line of the importing file runs, so a version check
 *     below an import does not run before it — the process dies inside
 *     somebody else's module, on a Node that cannot load it, with an error
 *     naming neither the version nor the floor. That is bite #13 and it cost a
 *     deploy. The case counts the static imports and requires zero, and
 *     separately requires that the floor inlined there matches NODE_FLOOR,
 *     because the duplication is deliberate and must not drift.
 *
 *   - **A refused build leaves nothing behind.** `lampcode build` with no
 *     model credential must not have created the record directory, registered
 *     a store, or spent anything. "Nothing has been started" is a claim the
 *     command makes in words, so it is checked on the disk.
 *
 *   - **An unrecognised flag is an error.** A silently ignored `--drivr` means
 *     the command does something other than what was asked, which is the
 *     failure mode this whole task list exists to remove.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ArgumentError, parseArgs, USAGE } from "../src/cli/args.js";
import { describeIdentity, localIdentity } from "../src/cli/identity.js";
import { checkNodeFloor, NODE_FLOOR } from "../src/cli/node-floor.js";
import { buildPreflight, describePreflight, PREFLIGHT_VARS } from "../src/cli/preflight.js";
import { readVersion, runCli, type CliIo } from "../src/cli/main.js";
import { projectStateDir } from "../src/preview/project-state.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

/** parseArgs with a throw turned into a comparable value. */
function parse(argv: string[]): { ok: true; args: ReturnType<typeof parseArgs> } | { ok: false; message: string } {
  try {
    return { ok: true, args: parseArgs(argv) };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

function collector(): CliIo & { out_: string[]; err_: string[]; all(): string } {
  const out_: string[] = [];
  const err_: string[] = [];
  return {
    out_, err_,
    out: (l) => { out_.push(l); },
    err: (l) => { err_.push(l); },
    all: () => [...out_, ...err_].join("\n"),
  };
}

async function main(): Promise<void> {
  // ── 1. commands and positionals ─────────────────────────────────────────
  {
    const r = parse(["build", "a recipe app with a shopping list"]);
    ok("build takes its prompt", r.ok && r.args.command === "build"
      && r.args.prompt === "a recipe app with a shopping list", JSON.stringify(r));
  }
  {
    const r = parse(["build", "a", "recipe", "app"]);
    ok("unquoted words are joined into one prompt",
      r.ok && r.args.prompt === "a recipe app", JSON.stringify(r));
  }
  ok("doctor needs no prompt", parse(["doctor"]).ok);
  // Changed deliberately when the session landed: bare `lampcode` opens a
  // session, which is what typing a tool's name with no arguments asks for.
  // `--help` still wins over everything, so the usage text is one flag away.
  ok("no arguments at all opens a session rather than erroring",
    (() => { const r = parse([]); return r.ok && r.args.command === "session"; })());
  ok("`session` can also be named outright",
    (() => { const r = parse(["session"]); return r.ok && r.args.command === "session"; })());
  ok("--help still wins over the bare form",
    (() => { const r = parse(["--help"]); return r.ok && r.args.command === "help"; })());
  for (const flag of ["--help", "-h"]) {
    const r = parse([flag]);
    ok(`${flag} asks for help`, r.ok && r.args.command === "help");
  }
  for (const flag of ["--version", "-v"]) {
    const r = parse([flag]);
    ok(`${flag} asks for the version`, r.ok && r.args.command === "version");
  }
  ok("--help wins over a command, because that is what was asked for",
    (() => { const r = parse(["build", "x", "--help"]); return r.ok && r.args.command === "help"; })());

  // ── 2. flags with values ───────────────────────────────────────────────
  {
    const r = parse(["doctor", "--dir", "/tmp/x", "--driver", "local"]);
    ok("--dir and --driver are read",
      r.ok && r.args.dir === "/tmp/x" && r.args.driver === "local",
      JSON.stringify(r));
    // Records have ONE place, outside the folder (project-state.ts); a flag that
    // put them somewhere else would split what the terminal and the window share.
    const gone = parse(["doctor", "--store", "/tmp/s"]);
    ok("--store is gone, and refused by name rather than ignored",
      !gone.ok && /--store/.test(JSON.stringify(gone)), JSON.stringify(gone));
  }
  ok("--color is off unless asked for",
    (() => { const r = parse(["doctor"]); return r.ok && r.args.color === false; })());
  ok("--color turns it on",
    (() => { const r = parse(["doctor", "--color"]); return r.ok && r.args.color === true; })());
  ok("--no-color turns it back off",
    (() => { const r = parse(["doctor", "--color", "--no-color"]); return r.ok && r.args.color === false; })());
  ok("--yes is read",
    (() => { const r = parse(["doctor", "--yes"]); return r.ok && r.args.assumeYes === true; })());

  // ── 3. THE REFUSALS ────────────────────────────────────────────────────
  {
    const r = parse(["doctor", "--drivr", "local"]);
    ok("an unrecognised flag is an error, not an ignored word", !r.ok, JSON.stringify(r));
    ok("and the message says it was NOT ignored, and why that matters",
      !r.ok && /NOT been ignored/.test(r.message) && /something other than what you asked/.test(r.message),
      !r.ok ? r.message : "");
    ok("and the usage follows it", !r.ok && r.message.includes("lampcode doctor"));
  }
  {
    const r = parse(["doctor", "--dir"]);
    ok("a value flag with nothing after it is an error", !r.ok, JSON.stringify(r));
    ok("and it names the flag", !r.ok && r.message.includes("--dir"), !r.ok ? r.message : "");
  }
  {
    const r = parse(["doctor", "--dir", "--driver", "local"]);
    ok("a value flag followed by another flag is an error, not a directory called --driver",
      !r.ok, JSON.stringify(r));
    ok("and the message explains that the next word is a flag",
      !r.ok && /which is a flag, not a value/.test(r.message), !r.ok ? r.message : "");
  }
  {
    const r = parse(["build"]);
    ok("build with no prompt is an error", !r.ok);
    ok("and it shows how to quote one",
      !r.ok && /lampcode build "a recipe app/.test(r.message), !r.ok ? r.message : "");
  }
  {
    const r = parse(["buidl", "something"]);
    ok("a mistyped command is an error", !r.ok);
    ok("and it suggests the build form with the words that were typed",
      !r.ok && r.message.includes('lampcode build "buidl something"'), !r.ok ? r.message : "");
  }
  ok("the error type is ArgumentError, so a caller can tell it from a crash",
    (() => { try { parseArgs(["--nope"]); return false; } catch (e) { return e instanceof ArgumentError; } })());
  ok("the usage text lists every command and option it accepts",
    ["doctor", "build", "--dir", "--driver", "--color", "--yes"].every((t) => USAGE.includes(t)),
    USAGE);

  // ── 4. local identity ──────────────────────────────────────────────────
  {
    const a = localIdentity("/tmp/project-one");
    const b = localIdentity("/tmp/project-one");
    const c = localIdentity("/tmp/project-two");
    ok("the same directory is the same project every time",
      a.projectId === b.projectId && a.userId === b.userId,
      `${a.projectId} vs ${b.projectId}`);
    ok("a different directory is a different project",
      a.projectId !== c.projectId, `${a.projectId} vs ${c.projectId}`);
    ok("the session is fresh on every run — two runs must not share a record",
      a.sessionId !== b.sessionId, `${a.sessionId} vs ${b.sessionId}`);
    ok("the ids are prefixed so they cannot be mistaken for real account ids",
      a.projectId.startsWith("local-") && a.userId.startsWith("local-user-"),
      `${a.projectId} / ${a.userId}`);
    ok("the user id and the project id are not the same string",
      a.userId.replace("local-user-", "") !== a.projectId.replace("local-", ""));
    ok("a relative directory is resolved to an absolute one",
      localIdentity(".").projectDir.startsWith("/"), localIdentity(".").projectDir);
    ok("the description says plainly that this is not a Lampcode account",
      describeIdentity(a).some((l) => /not a Lampcode account/.test(l)),
      describeIdentity(a).join("\n"));
    ok("and says the web app does not know it",
      describeIdentity(a).some((l) => /web app does not know it/.test(l)));
  }

  // ── 5. the Node floor ──────────────────────────────────────────────────
  ok("20.18.1 is refused — the version measured to die at boot",
    checkNodeFloor("v20.18.1").ok === false);
  ok("and the refusal gives the version, the floor and what to do",
    (() => {
      const m = checkNodeFloor("v20.18.1").message;
      return m.includes("20.18.1") && m.includes(NODE_FLOOR) && /Nothing has been started/.test(m);
    })(), checkNodeFloor("v20.18.1").message);
  // The floor itself and a version above it, both derived from NODE_FLOOR: a
  // literal here goes red on every floor move and gets edited to match, which
  // is how a case stops testing anything (bite 35).
  ok("the floor itself passes", checkNodeFloor(`v${NODE_FLOOR}`).ok === true);
  ok("a major above the floor passes",
    checkNodeFloor(`v${Number.parseInt(NODE_FLOOR, 10) + 1}.0.0`).ok === true);
  ok("20.9.0 is refused, which a string comparison would not do",
    checkNodeFloor("20.9.0").ok === false);
  ok("a version that cannot be read is NOT refused, and says so",
    (() => {
      const v = checkNodeFloor("something-odd");
      return v.ok === true && /has not been checked/.test(v.message);
    })(), checkNodeFloor("something-odd").message);
  ok("a passing version produces no message at all",
    checkNodeFloor(`v${Number.parseInt(NODE_FLOOR, 10) + 1}.0.0`).message === "");

  // bin.ts: the property that makes the check run first.
  {
    const bin = await readFile("src/cli/bin.ts", "utf8");
    const code = bin
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
      })
      .join("\n");
    const statics = [...code.matchAll(/^\s*import\s+[^(]/gm)];
    ok("bin.ts has ZERO static imports", statics.length === 0,
      statics.map((m) => m[0]).join(" | "));
    ok("and it reaches the rest of the CLI with await import",
      /await import\("\.\/main\.js"\)/.test(code), "otherwise there is nothing to defer");
    ok("the floor inlined in bin.ts is the same floor",
      code.includes(`const FLOOR = [${NODE_FLOOR.split(".").join(", ")}];`),
      `NODE_FLOOR is ${NODE_FLOOR}; bin.ts says ${/const FLOOR = \[[^\]]*\]/.exec(code)?.[0]}`);
    // Both halves, because `indexOf` returns -1 for something absent and -1 is
    // less than everything: an ordering assertion alone PASSES when the exit is
    // deleted. Canary C3 removed it and produced zero reds (2026-12-17) — the
    // same disarming-by-absence that bite #37 records for negative assertions,
    // in positive form.
    const exitAt = code.indexOf("process.exit(1)");
    const importAt = code.indexOf('await import("./main.js")');
    ok("bin.ts stops the process on an old version",
      exitAt >= 0, "without an exit the message is a warning, and the build then dies elsewhere");
    ok("and it stops BEFORE it loads anything",
      exitAt >= 0 && importAt >= 0 && exitAt < importAt,
      `exit at ${exitAt}, import at ${importAt} — a check that runs after the import is not a check`);
    ok("bin.ts exits explicitly, because the build route leaves a Redis timer",
      /process\.exit\(code\)/.test(code));
    ok("bin.ts carries a shebang so it can be a bin entry",
      bin.startsWith("#!/usr/bin/env node"), bin.slice(0, 40));
    ok("the comment stripper left the file's code intact",
      code.includes("const running = process.versions.node;"), code.slice(0, 120));
  }

  // ── 6. the build preflight ─────────────────────────────────────────────
  {
    const full = {
      LLM_ENDPOINT_URL: "https://x.openai.azure.com/openai",
      LLM_API_KEY: "k",
      LLM_MODEL_NAME: "gpt-6-sol",
      E2B_API_KEY: "e",
    };
    ok("a complete openai-mode environment passes for e2b",
      buildPreflight(full, "e2b").ok === true, JSON.stringify(buildPreflight(full, "e2b")));
    ok("and for local", buildPreflight(full, "local").ok === true);
    ok("the local driver does not need an E2B key",
      buildPreflight({ ...full, E2B_API_KEY: undefined }, "local").ok === true);
    ok("but the e2b driver does",
      buildPreflight({ ...full, E2B_API_KEY: undefined }, "e2b").missing
        .some((m) => m.name === "E2B_API_KEY"));
    ok("and that refusal points at --driver local as the alternative",
      buildPreflight({ ...full, E2B_API_KEY: undefined }, "e2b").missing
        .some((m) => /--driver local/.test(m.matters)));
    for (const name of ["LLM_ENDPOINT_URL", "LLM_API_KEY", "LLM_MODEL_NAME"]) {
      ok(`a missing ${name} is reported`,
        buildPreflight({ ...full, [name]: undefined }, "local").missing
          .some((m) => m.name === name));
      ok(`an empty ${name} counts as missing, as empty does everywhere`,
        buildPreflight({ ...full, [name]: "   " }, "local").missing
          .some((m) => m.name === name));
    }
    ok("anthropic mode asks for the Anthropic key instead",
      buildPreflight({ LLM_PROVIDER_MODE: "anthropic" }, "local").missing
        .map((m) => m.name).join(",") === "ANTHROPIC_API_KEY",
      JSON.stringify(buildPreflight({ LLM_PROVIDER_MODE: "anthropic" }, "local")));
    ok("and does not ask for the gateway variables",
      buildPreflight({ LLM_PROVIDER_MODE: "anthropic", ANTHROPIC_API_KEY: "k" }, "local").ok === true);
    ok("auto is treated as the gateway route, not as 'maybe fine'",
      buildPreflight({ LLM_PROVIDER_MODE: "auto" }, "local").missing.length === 3,
      "a local build has no plan, so auto resolves to the gateway and would fail at the first dispatch");
    ok("an unrecognised provider mode falls back to auto rather than passing",
      buildPreflight({ LLM_PROVIDER_MODE: "nonsense" }, "local").providerMode === "auto");
    ok("the refusal says nothing has been spent",
      describePreflight(buildPreflight({}, "local")).some((l) => /nothing has been spent/.test(l)),
      describePreflight(buildPreflight({}, "local")).join("\n"));
    ok("a passing preflight produces no refusal text",
      describePreflight(buildPreflight(full, "local")).length === 0);
    ok("every requirement says what it is for",
      buildPreflight({}, "e2b").missing.every((m) => m.matters.length > 20));
  }

  // The names are duplicated from config.ts on purpose; they must not drift.
  {
    const config = await readFile("src/server/config.ts", "utf8");
    const absent = PREFLIGHT_VARS.filter((v) => !config.includes(`${v}:`));
    ok("every variable the preflight reads exists in the config schema",
      absent.length === 0, `not in config.ts: ${absent.join(", ")}`);
  }

  // ── 7. runCli end to end ───────────────────────────────────────────────
  {
    const io = collector();
    ok("`--help` prints usage and succeeds", (await runCli(["--help"], io)) === 0
      && io.all().includes("lampcode build"), io.all().slice(0, 120));
  }
  {
    const io = collector();
    const code = await runCli(["--version"], io);
    ok("`--version` prints a version and succeeds",
      code === 0 && /^\d+\.\d+\.\d+$/.test(io.out_[0] ?? ""), io.all());
  }
  {
    const io = collector();
    ok("a bad flag exits 2 and writes to stderr",
      (await runCli(["doctor", "--drivr", "x"], io)) === 2 && io.err_.length > 0 && io.out_.length === 0,
      io.all().slice(0, 200));
  }
  {
    const io = collector();
    const code = await runCli(["doctor", "--driver", "loca"], io);
    ok("a bad driver name exits 2", code === 2, io.all().slice(0, 200));
    ok("and the refusal names --driver, not an environment variable",
      io.err_.join("\n").includes("--driver"), io.all().slice(0, 200));
  }
  ok("the version is reported as unknown rather than guessed from a stray package.json",
    (await readVersion("/")) === "unknown", await readVersion("/"));

  const root = await mkdtemp(join(tmpdir(), "lampcode-cli-"));
  try {
    const projectDir = join(root, "app");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "package.json"), JSON.stringify({ name: "demo" }), "utf8");

    {
      const io = collector();
      const code = await runCli(["doctor", "--dir", projectDir, "--driver", "local"], io);
      const text = io.all();
      ok("doctor reports the toolchain", text.includes("Toolchain for") && text.includes("node"));
      ok("doctor reports the project identity it would build under",
        text.includes("Project local-"));
      ok("doctor says what the local driver cannot do about network limits",
        /network limits cannot be applied/.test(text), text.slice(0, 400));
      ok("doctor says where the records go and what they cannot do",
        text.includes(projectStateDir(projectDir)) && !text.includes(join(projectDir, ".lampcode")) && /No credits are checked/.test(text));
      // The exit code depends on this machine's environment, so it is computed
      // from the same preflight rather than assumed — asserting 0 here would
      // make the suite pass or fail on whether a key happens to be set.
      const expected = buildPreflight(process.env, "local").ok ? 0 : 1;
      ok("doctor's exit code matches whether a build could actually start",
        code === expected, `code ${code}, expected ${expected}`);
      ok("doctor does NOT create the record directory — it only reports",
        !(await exists(join(projectDir, ".lampcode"))),
        "a command that inspects must not change the thing it inspects");
    }

    // ── 8. a refused build leaves nothing behind ────────────────────────
    {
      const io = collector();
      const code = await runCli(
        ["build", "a recipe app", "--dir", projectDir, "--driver", "local"],
        io,
      );
      const text = io.all();
      // With no model credential in this environment the build must refuse.
      // If one IS set, the case would start a real build and spend money, so
      // it is skipped with that stated rather than run.
      if (buildPreflight(process.env, "local").ok) {
        console.log("⊘ skipped: a model credential is set in this environment, so a real build would run and cost money");
      } else {
        ok("a build with no model credential exits 1", code === 1, text.slice(0, 300));
        ok("and says what is missing by name",
          /LLM_API_KEY/.test(text), text.slice(0, 300));
        ok("and says nothing has been started or spent",
          /nothing has been spent/.test(text), text.slice(0, 300));
        ok("and the record directory was NEVER created",
          !(await exists(join(projectDir, ".lampcode"))),
          "'nothing has been started' is a claim, so it is checked on the disk");
        ok("and nothing was written into the project either",
          !(await exists(join(projectDir, "node_modules"))));
      }
    }

    // ── 9. a machine that cannot build refuses BEFORE it asks for a key ──
    //
    // This used to drive the refusal with an empty directory, on the grounds
    // that no package.json meant no project. That was the bug, not the case:
    // an empty directory is where a NEW app starts, and `lampcode build`
    // refused in exactly the place the product is for (fixed 2026-12-17,
    // toolchain.ts). So the toolchain failure is now driven by the state that
    // really is a fault — a manifest that is THERE and cannot be parsed.
    {
      const broken = join(root, "broken");
      await mkdir(broken, { recursive: true });
      await writeFile(join(broken, "package.json"), "{ not json at all", "utf8");
      const io = collector();
      const code = await runCli(["build", "x", "--dir", broken, "--driver", "local"], io);
      ok("a build in a project whose manifest cannot be read exits 1", code === 1, io.all().slice(0, 200));
      ok("and the toolchain report is what explains it",
        /could not be read/.test(io.all()), io.all().slice(0, 300));
      ok("and it says nothing has been started",
        /Nothing has been started/.test(io.all()), io.all().slice(-200));
      ok("the toolchain refusal comes BEFORE the credential one — cheap checks first",
        io.all().includes("could not be read") && !io.all().includes("LLM_API_KEY"),
        "a machine that cannot build should not be asked for a key it does not need yet");
    }

    // ── 9b. and the mirror: an EMPTY directory is not a fault ────────────
    // The same command in a directory with nothing in it must get past the
    // toolchain and stop at the credential instead. Without this half, the
    // cheap way to pass 9 is to make everything a toolchain failure again.
    {
      const fresh = join(root, "fresh");
      await mkdir(fresh, { recursive: true });
      const io = collector();
      const code = await runCli(["build", "x", "--dir", fresh, "--driver", "local"], io);
      if (buildPreflight(process.env, "local").ok) {
        console.log("⊘ skipped: a model credential is set in this environment, so a real build would run and cost money");
      } else {
        ok("an empty directory gets PAST the toolchain", !/could not be read/.test(io.all()), io.all().slice(0, 300));
        ok("and stops at the credential instead", code === 1 && /LLM_API_KEY/.test(io.all()), io.all().slice(0, 300));
        ok("nothing in the output calls the missing manifest a blocker",
          !/✗[^\n]*package\.json/.test(io.all()),
          io.all().split("\n").filter((l) => l.includes("package.json")).join("\n"));
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // ── 10. the package declares the bin, and the build produces it ────────
  {
    const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
      bin?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    ok("package.json declares the lampcode bin", pkg.bin?.["lampcode"] === "dist/bin.js",
      JSON.stringify(pkg.bin));
    const build = pkg.scripts?.["build"] ?? "";
    ok("the build script builds the server entry", build.includes("src/server/index.ts"));
    ok("and the bin entry too", build.includes("src/cli/bin.ts"), build);
    ok("both land flat in dist, so `node dist/index.js` still works",
      (build.match(/--out-dir dist/g) ?? []).length === 2, build);

    // ── Only the FIRST pass may clean ────────────────────────────────────
    // Two passes write into one directory, so whoever cleans decides what
    // survives. Pass 1 cleans (otherwise dist accumulates a fresh ~1.7MB
    // hashed chunk per build — three generations were sitting there on
    // 2026-12-17, which is exactly the mess that makes someone reach for a
    // clean flag). Pass 2 must NOT: it would delete `dist/index.js`, which
    // `npm start`, the Dockerfile CMD and every host start command name, and
    // the symptom on Railway is a HEALTHCHECK failure that reads like
    // networking and is not — bites 13 and 30, for the third time.
    const passes = build.split("&&").map((x) => x.trim());
    ok("the build is exactly two tsup passes", passes.length === 2, build);
    ok("the first pass cleans dist, so stale chunks do not pile up",
      /--clean\b/.test(passes[0] ?? ""), passes[0]);
    ok("the second pass does NOT clean, or it would delete dist/index.js",
      !/--clean\b/.test(passes[1] ?? ""),
      `${passes[1]} — cleaning here removes the server bundle the host starts`);

    // tsup.config.ts's `clean` would apply to BOTH passes, so it must stay
    // unset: setting it true there is the same deletion by another door.
    // Comments stripped LINE BY LINE (bite 27): the block-comment regex is the
    // one that eats whole files, and this config's comment explains the very
    // rule below, so prose must not be able to satisfy or break the check.
    const cfgRaw = await readFile("tsup.config.ts", "utf8");
    const cfg = cfgRaw.split("\n")
      .filter((l) => { const t = l.trim(); return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")); })
      .join("\n");
    ok("the tsup config stripper left the config itself intact",
      cfg.includes("defineConfig") && cfg.includes("entry"), cfg);
    ok("tsup.config.ts does not set clean, which would clean on both passes",
      !/\bclean\s*:/.test(cfg), cfg);
  }
}

async function exists(p: string): Promise<boolean> {
  try { await stat(p); return true; } catch { return false; }
}

main().then(() => {
  console.log(failures === 0 ? "\nAll CLI cases passed." : `\n${failures} CLI case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("CLI test crashed:", err);
  process.exit(1);
});
