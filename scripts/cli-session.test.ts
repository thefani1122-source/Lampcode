/**
 * THE INTERACTIVE SESSION. Run by `npm test`.
 *
 * The property that would cost the most if it broke is the first one driven
 * here: **an unrecognised slash command must never become a build prompt.** A
 * build is a real dispatch against a real model, so `/exti` silently becoming
 * one spends the owner's money on a typo. Same doctrine as an unknown flag in
 * `args.ts`, with a larger bill attached.
 *
 * The second is that a failed build does not end the session. The whole reason
 * this command exists is that re-running a one-shot means retyping everything,
 * and throwing somebody back to the shell the first time a provider hiccups
 * gives that back. Driven both for a build that returns non-zero and for one
 * that throws, since those take different paths.
 *
 * Everything is driven through injected dependencies, so no pseudo-terminal, no
 * sandbox and no model are involved and no money is spent. What is NOT covered
 * that way is the readline wiring itself, which is why the non-TTY refusal is
 * driven through the real `runCli`: this suite does not run on a terminal, so
 * that path is the one it can actually exercise end to end.
 */
import {
  isSessionCommand,
  parseSessionInput,
  runSession,
  SESSION_COMMANDS,
  SESSION_HELP,
  type SessionDeps,
} from "../src/cli/session.js";
import { localIdentity } from "../src/cli/identity.js";
import { runCli, type CliIo } from "../src/cli/main.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

interface Harness {
  readonly deps: SessionDeps;
  readonly out: string[];
  readonly err: string[];
  readonly built: string[];
  readonly doctored: () => number;
  readonly configured: () => number;
  readonly wheres: () => number;
  readonly undos: boolean[];
}

/** A session fed a fixed script of lines, then end of input. */
function harness(
  lines: readonly string[],
  opts: { readonly buildCode?: (prompt: string) => number; readonly buildThrows?: string } = {},
): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const built: string[] = [];
  let doctored = 0;
  let configured = 0;
  let wheres = 0;
  const undos: boolean[] = [];
  let i = 0;

  const deps: SessionDeps = {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    banner: ["BANNER-LINE"],
    readLine: async () => (i < lines.length ? lines[i++]! : null),
    runBuild: async (prompt) => {
      built.push(prompt);
      if (opts.buildThrows !== undefined) throw new Error(opts.buildThrows);
      return opts.buildCode ? opts.buildCode(prompt) : 0;
    },
    showConfig: () => { configured += 1; },
    runDoctor: async () => { doctored += 1; return 0; },
    describeWhere: () => { wheres += 1; return ["WHERE-LINE"]; },
    undo: async (force) => { undos.push(force); return [`UNDO-LINE force=${force}`]; },
    memory: async () => ["MEMORY-LINE"],
    forget: async () => ["FORGET-LINE"],
    mcp: async () => ["MCP-LINE"],
    skills: async () => ["SKILLS-LINE"],
  };

  return { deps, out, err, built, doctored: () => doctored, configured: () => configured, wheres: () => wheres, undos };
}

async function main(): Promise<void> {
  // ── Reading a line ────────────────────────────────────────────────────────

  ok("a blank line is nothing", parseSessionInput("   ").kind === "blank");
  {
    const p = parseSessionInput("  build me a recipe app  ");
    ok("ordinary text is a prompt, trimmed", p.kind === "prompt" && p.text === "build me a recipe app");
  }
  {
    const c = parseSessionInput("/help");
    ok("a slash word is a command", c.kind === "command" && c.name === "help" && c.rest === "");
  }
  {
    const c = parseSessionInput("/EXIT");
    ok("a command is case-insensitive", c.kind === "command" && c.name === "exit");
  }
  {
    const c = parseSessionInput("/doctor --verbose");
    ok("a command keeps the rest of the line", c.kind === "command" && c.rest === "--verbose");
  }
  ok("every listed command is recognised", SESSION_COMMANDS.every((c) => isSessionCommand(c)));
  ok("an unlisted one is not", !isSessionCommand("exti") && !isSessionCommand("build"));

  {
    const h = harness(["/skills", "/skills all"]);
    await runSession(h.deps);
    ok("/skills prints the library listing and builds nothing", h.out.includes("SKILLS-LINE") && h.built.length === 0);
    ok("/skills with a word after it is refused, not guessed at", h.err.some((l) => /\/skills takes nothing/.test(l)) && h.out.filter((l) => l === "SKILLS-LINE").length === 1);
    ok("/help names /skills", SESSION_HELP.includes("/skills"));
  }
  {
    const { parseArgs } = await import("../src/cli/args.js");
    ok("`lampcode skills` and `lampcode memory` parse", parseArgs(["skills"]).command === "skills" && parseArgs(["memory"]).command === "memory");
    let refused = 0;
    for (const argv of [["skills", "install"], ["memory", "clear"]]) { try { parseArgs(argv); } catch { refused += 1; } }
    ok("…and a word after either is refused", refused === 2);
  }

  // ── The refusal that protects money ───────────────────────────────────────

  {
    const h = harness(["/exti", "/buil", "/home/me/project look at this"]);
    await runSession(h.deps);
    ok(
      "an unrecognised slash command runs NO build",
      h.built.length === 0,
      `built: ${JSON.stringify(h.built)}`,
    );
    ok(
      "and says it was not sent as a prompt",
      h.err.some((l) => l.includes("NOT been sent as a build prompt")),
      h.err.join("\n"),
    );
    ok("it names the typo back", h.err.some((l) => l.includes("/exti")));
    ok("and lists what it does understand", h.err.some((l) => l.includes("/help") && l.includes("/exit")));
    ok(
      "a path-looking line is refused too, visibly, rather than built on a guess",
      h.err.some((l) => l.includes("/home")) && h.built.length === 0,
    );
    ok("the session stays open through a refusal", h.out.some((l) => l.includes("Left without building")));
  }

  // ── A turn ────────────────────────────────────────────────────────────────

  {
    const h = harness(["", "  ", "a recipe app with a shopping list", ""]);
    const r = await runSession(h.deps);
    ok("a prompt becomes exactly one build", h.built.length === 1, JSON.stringify(h.built));
    ok("with the text the person typed", h.built[0] === "a recipe app with a shopping list");
    ok("blank lines build nothing", r.builds === 1);
    ok("the banner is printed", h.out[0] === "BANNER-LINE");
    ok("and the summary counts the builds", h.out.some((l) => l.includes("Left after 1 build")));
  }

  // ── A failure does not end the session ────────────────────────────────────

  {
    const h = harness(["first", "second", "third"], { buildCode: (p) => (p === "first" ? 1 : 0) });
    const r = await runSession(h.deps);
    ok(
      "a build that fails does not end the session",
      h.built.join(",") === "first,second,third",
      h.built.join(","),
    );
    ok("the failure is reported", h.err.some((l) => l.includes("did not finish")));
    ok("and it says the session is still open", h.err.some((l) => l.includes("still open")));
    ok("the failure is counted", r.failed === 1 && r.builds === 3, JSON.stringify(r));
    ok(
      "the session's exit code reports the SESSION, not the last build",
      r.exitCode === 0,
      `exit ${r.exitCode}`,
    );
    ok("and the summary says how many did not finish", h.out.some((l) => l.includes("1 of which did not finish")));
  }

  {
    // A throw takes a different path from a non-zero return, and must also not
    // take the session down — the next prompt may well work.
    const h = harness(["boom", "again"], { buildThrows: "gateway exploded" });
    const r = await runSession(h.deps);
    ok("a build that THROWS does not end the session", h.built.join(",") === "boom,again");
    ok("the thrown reason reaches the person", h.err.some((l) => l.includes("gateway exploded")));
    ok("and it is counted as a failure", r.failed === 2, JSON.stringify(r));
  }

  // ── Leaving ───────────────────────────────────────────────────────────────

  for (const word of ["/exit", "/quit"]) {
    const h = harness([word, "this must never run"]);
    await runSession(h.deps);
    ok(`${word} leaves at once`, h.built.length === 0, JSON.stringify(h.built));
  }
  {
    // End of input — Ctrl-D — is how a person leaves, not an error.
    const h = harness([]);
    const r = await runSession(h.deps);
    ok("end of input leaves cleanly", r.exitCode === 0 && r.builds === 0);
    ok("and says nothing was built", h.out.some((l) => l.includes("Left without building anything")));
  }

  // ── The other commands ────────────────────────────────────────────────────

  {
    const h = harness(["/help", "/where", "/config", "/doctor", "/exit"]);
    await runSession(h.deps);
    ok("/help prints the help", h.out.join("\n").includes(SESSION_HELP));
    ok("/where asks for the places", h.wheres() === 1 && h.out.includes("WHERE-LINE"));
    ok("/config asks for the configuration", h.configured() === 1);
    ok("/doctor runs and reports", h.doctored() === 1 && h.out.some((l) => l.includes("can build")));
    ok("none of them ran a build", h.built.length === 0);
  }

  ok(
    "the help states the Ctrl-C limitation instead of implying a build can be cancelled",
    /cannot cancel one build and keep the\nsession/.test(SESSION_HELP),
    SESSION_HELP,
  );
  ok(
    "and warns that a prompt spends real money",
    /REAL build and spends real money/.test(SESSION_HELP),
  );

  // ── Identity across turns ─────────────────────────────────────────────────

  {
    const dir = "/some/project";
    const a = localIdentity(dir);
    const b = localIdentity(dir);
    ok(
      "two turns of one session share the project, so history and memory carry",
      a.projectId === b.projectId && a.userId === b.userId,
    );
    ok(
      "but get their own session id, so neither writes over the other's record",
      a.sessionId !== b.sessionId,
    );
    ok("a different directory is a different project", localIdentity("/other").projectId !== a.projectId);
  }

  // ── The real command, where this suite is not a terminal ──────────────────

  {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { out: (l) => out.push(l), err: (l) => err.push(l) };
    // This suite runs without a terminal, which is exactly the case the session
    // refuses — so the refusal can be driven for real rather than read off the
    // source. If a future runner DOES give it a TTY the case says so instead of
    // quietly passing on the wrong branch.
    if (process.stdin.isTTY) {
      ok("non-TTY refusal", false, "this runner gave the suite a TTY; the refusal path was not exercised");
    } else {
      const code = await runCli(["session", "--dir", process.cwd()], io);
      ok("a session refuses to start without a terminal", code === 2, `exit ${code}`);
      ok(
        "and names the command that can be piped instead",
        err.some((l) => l.includes("lampcode build")),
        err.join("\n"),
      );
      ok("it starts nothing before refusing", out.length === 0, out.join("\n"));
    }
  }

  // ── Source guards ─────────────────────────────────────────────────────────

  {
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile("src/cli/main.ts", "utf8");
    const src = raw
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
      })
      .join("\n");
    ok("the stripper left main.ts intact", src.length > raw.length * 0.4);

    const sessionAt = src.indexOf("async function session(");
    ok("main.ts has the session command", sessionAt >= 0);
    const body = src.slice(sessionAt);

    ok(
      "the banner states what a build costs — said once, not per turn",
      /spends real money/.test(body) && /MAX_BUILD_COST_USD/.test(body),
      "the session banner must name the spend",
    );
    ok(
      "each turn mints a fresh identity rather than reusing one",
      /turn = localIdentity\(ctx\.projectDir\)/.test(body),
    );
    ok(
      "while the build keeps the project's own id, so history carries",
      // Through `runTurn` since phase 2 (M2), which is whichever loop the
      // driver picks — the property is the arguments, not the loop's name.
      /runTurn\(\s*turn\.sessionId,\s*base\.projectId/.test(body),
      body.slice(body.indexOf("runTurn("), body.indexOf("runTurn(") + 160),
    );
    ok(
      "readline is paused around a build so its prompt does not redraw into the output",
      /rl\.pause\(\);/.test(body) && /rl\.resume\(\);/.test(body),
    );
    ok(
      "the seams are installed once for the session, not per turn",
      (body.match(/installPieces\(/g) ?? []).length === 1,
    );
  }
}

main().then(() => {
  console.log(failures === 0 ? "\nAll CLI session cases passed." : `\n${failures} CLI session case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("CLI session test crashed:", err);
  process.exit(1);
});
