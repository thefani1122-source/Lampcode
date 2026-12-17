/**
 * WHERE THE CLI'S SETTINGS COME FROM. Run by `npm test`.
 *
 * Three properties here would cost a person something real if they broke, and
 * each is DRIVEN rather than read off the source:
 *
 *   - **A value that is already set is never overwritten.** Someone typing
 *     `LLM_MODEL_NAME=gpt-6-luna lampcode build …` is overriding on purpose; a
 *     file that wins that argument makes the command do something other than
 *     what was asked, which is the failure this whole surface exists to avoid.
 *
 *   - **A value is never printed.** `lampcode config` exists to answer "is my
 *     key being picked up, and from where" — and the obvious way to answer it
 *     puts a live credential in a terminal scrollback, a screenshot and any CI
 *     log the command ever runs in. The case drives real-looking secrets
 *     through and asserts not one of them appears in the output.
 *
 *   - **A damaged file is not an absent file.** They have opposite remedies and
 *     a reader that cannot tell them apart sends the person looking in the
 *     wrong place (bite #25). Driven with unparsable JSON and with a directory
 *     standing where a file should be.
 *
 * The parse cases are about one shape in particular: a value must not be
 * TRUNCATED. A key containing `#` cut short at the comment marker is present
 * and does not authenticate, which is bite #36's `anonKey: ""` wearing another
 * costume, and strictly worse than an unread trailing comment.
 */
import { mkdir, mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  describeConfig,
  loadCliConfig,
  looseFilePermissions,
  parseEnvFile,
  parseUserConfig,
  resolveConfig,
  userConfigPath,
} from "../src/cli/config.js";
import { PREFLIGHT_VARS } from "../src/cli/preflight.js";
import { runCli, type CliIo } from "../src/cli/main.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

/** A resolve against in-memory text, so no branch needs a fixture tree. */
function res(opts: {
  env?: Record<string, string | undefined>;
  projectEnv?: string | null;
  userConfig?: string | null;
}) {
  return resolveConfig({
    env: opts.env ?? {},
    projectEnvPath: "/p/.env",
    projectEnvText: opts.projectEnv ?? null,
    userConfigPath: "/h/.lampcode/config.json",
    userConfigText: opts.userConfig ?? null,
  });
}

async function main(): Promise<void> {
  // ── Precedence ────────────────────────────────────────────────────────────

  {
    const r = res({
      env: { LLM_MODEL_NAME: "from-shell" },
      projectEnv: "LLM_MODEL_NAME=from-project",
      userConfig: JSON.stringify({ env: { LLM_MODEL_NAME: "from-user" } }),
    });
    ok("the shell wins over both files", r.sources.get("LLM_MODEL_NAME") === "environment");
    ok(
      "a name already set is not applied again",
      !r.apply.has("LLM_MODEL_NAME"),
      `apply held ${JSON.stringify([...r.apply])}`,
    );
  }

  {
    const r = res({
      projectEnv: "LLM_MODEL_NAME=from-project",
      userConfig: JSON.stringify({ env: { LLM_MODEL_NAME: "from-user" } }),
    });
    ok("the project .env wins over the user config", r.apply.get("LLM_MODEL_NAME") === "from-project");
    ok("and the source says so", r.sources.get("LLM_MODEL_NAME") === "project-env");
  }

  {
    const r = res({ userConfig: JSON.stringify({ env: { LLM_API_KEY: "k" } }) });
    ok("the user config applies when nothing above it does", r.apply.get("LLM_API_KEY") === "k");
  }

  // Bite #30: empty means absent everywhere else, so it must mean absent here.
  {
    const r = res({ env: { LLM_API_KEY: "   " }, projectEnv: "LLM_API_KEY=real" });
    ok("an EMPTY shell variable counts as absent and is filled in", r.apply.get("LLM_API_KEY") === "real");
  }
  {
    const r = res({
      projectEnv: "LLM_API_KEY=",
      userConfig: JSON.stringify({ env: { LLM_API_KEY: "real" } }),
    });
    ok(
      "an empty value in a file does not shadow the source below it",
      r.apply.get("LLM_API_KEY") === "real",
      `got ${JSON.stringify(r.apply.get("LLM_API_KEY"))}`,
    );
  }

  // ── Parsing a .env ────────────────────────────────────────────────────────

  {
    const { values, badLines } = parseEnvFile(
      [
        "# a comment",
        "",
        "  ",
        "export LLM_API_KEY=sk-abc",
        'LLM_ENDPOINT_URL="https://x.openai.azure.com/openai"',
        "SINGLE='quoted value'",
        "WITH_HASH=sk-live-a#b#c",
        "LITERAL=$HOME/${OTHER}",
        "EQUALS_IN_VALUE=a=b=c",
      ].join("\n"),
    );
    ok("`export KEY=value` is understood", values.get("LLM_API_KEY") === "sk-abc");
    ok("double quotes are stripped", values.get("LLM_ENDPOINT_URL") === "https://x.openai.azure.com/openai");
    ok("single quotes are stripped", values.get("SINGLE") === "quoted value");
    ok(
      "a value containing # is kept WHOLE, not truncated at the hash",
      values.get("WITH_HASH") === "sk-live-a#b#c",
      `got ${JSON.stringify(values.get("WITH_HASH"))}`,
    );
    ok(
      "nothing is interpolated — $HOME stays literal",
      values.get("LITERAL") === "$HOME/${OTHER}",
      `got ${JSON.stringify(values.get("LITERAL"))}`,
    );
    ok("only the FIRST = splits the line", values.get("EQUALS_IN_VALUE") === "a=b=c");
    ok("comments and blank lines produce no complaints", badLines.length === 0, JSON.stringify(badLines));
  }

  {
    const { values, badLines } = parseEnvFile(
      ["GOOD_ONE=1", "this line has no equals sign", "9BAD=x", "GOOD_TWO=2"].join("\n"),
    );
    ok("a malformed line is REPORTED, not dropped in silence", badLines.length === 2, JSON.stringify(badLines));
    ok("the bad lines are named by line number", badLines.map((b) => b.line).join(",") === "2,3");
    ok("good lines on either side of a bad one still apply", values.get("GOOD_ONE") === "1" && values.get("GOOD_TWO") === "2");
  }

  // ── Parsing a user config ─────────────────────────────────────────────────

  {
    const r = parseUserConfig('{"env":{"A":"1","B":2,"C":null,"D":"4"}}');
    ok("a string value is taken", r.values.get("A") === "1" && r.values.get("D") === "4");
    ok("a non-string value is skipped with the key named", r.badKeys.join(",") === "B,C", r.badKeys.join(","));
    ok("a file with some bad keys is still usable", r.fatal === undefined);
  }
  for (const [text, label] of [
    ["{not json", "unparsable JSON"],
    ["[1,2,3]", "a top-level array"],
    ['{"other":1}', "no env key"],
    ['{"env":"LLM_API_KEY=x"}', "an env that is not an object"],
  ] as const) {
    const r = parseUserConfig(text);
    ok(`${label} is fatal and says why`, r.fatal !== undefined && r.fatal.length > 20, JSON.stringify(r.fatal));
    ok(`${label} contributes no values`, r.values.size === 0);
  }

  // A damaged file must not read as an absent one.
  {
    const r = res({ userConfig: "{not json" });
    const file = r.files.find((f) => f.source === "user-config")!;
    ok("a damaged user config is reported as damaged, not absent", file.state === "damaged", file.state);
    ok("and it produces a problem naming the path", r.problems.some((p) => p.path.includes("config.json")));
  }
  {
    const r = res({});
    const file = r.files.find((f) => f.source === "user-config")!;
    ok("a missing user config is absent, not damaged, and is no problem", file.state === "absent" && r.problems.length === 0);
  }

  // ── Nothing is ever printed ───────────────────────────────────────────────

  {
    const SECRETS = ["sk-super-secret-key-value", "https://tenant-abc.openai.azure.com/openai", "gpt-6-private-deploy"];
    const r = res({
      env: { LLM_API_KEY: SECRETS[0]! },
      projectEnv: `LLM_ENDPOINT_URL=${SECRETS[1]}`,
      userConfig: JSON.stringify({ env: { LLM_MODEL_NAME: SECRETS[2] } }),
    });
    // The secrets go into the real environment for the length of this case as
    // well as into the resolved config. A leak has two routes out — the
    // `apply` map and a `process.env` read — and a case that covers only the
    // first lets the second ship. Canaried: both now fire.
    const before = { ...process.env };
    let text: string;
    try {
      process.env["LLM_API_KEY"] = SECRETS[0]!;
      process.env["LLM_ENDPOINT_URL"] = SECRETS[1]!;
      process.env["LLM_MODEL_NAME"] = SECRETS[2]!;
      text = describeConfig({ ...r, warnings: [] }, [...PREFLIGHT_VARS]).join("\n");
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
      Object.assign(process.env, before);
    }
    const leaked = SECRETS.filter((s) => text.includes(s));
    ok("describeConfig prints no value, from any source", leaked.length === 0, `leaked: ${leaked.join(", ")}`);
    ok("it still says the names are set", text.includes("LLM_API_KEY") && text.includes("✓ LLM_API_KEY"));
    ok("and where each came from", text.includes("from environment") && text.includes("from project-env") && text.includes("from user-config"));
    ok("a name set nowhere is marked as such", text.includes("✗ E2B_API_KEY"));
  }

  // ── On a real disk ────────────────────────────────────────────────────────

  const root = await mkdtemp(join(tmpdir(), "lampcode-config-"));
  try {
    const projectDir = join(root, "project");
    const home = join(root, "home");
    await mkdir(projectDir, { recursive: true });
    await mkdir(join(home, ".lampcode"), { recursive: true });
    await writeFile(join(projectDir, ".env"), "FROM_PROJECT_FILE=p\n", "utf8");
    await writeFile(
      join(home, ".lampcode", "config.json"),
      JSON.stringify({ env: { FROM_USER_FILE: "u", FROM_PROJECT_FILE: "overridden" } }),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = { ALREADY: "kept" };
    const loaded = await loadCliConfig({ projectDir, home, env });
    ok("both files are read off a real disk", loaded.apply.get("FROM_PROJECT_FILE") === "p" && loaded.apply.get("FROM_USER_FILE") === "u");
    ok("the values are APPLIED to the environment object", env["FROM_PROJECT_FILE"] === "p" && env["FROM_USER_FILE"] === "u");
    ok("a pre-existing value is left byte for byte", env["ALREADY"] === "kept");
    ok("userConfigPath points inside the home it was given", userConfigPath(home) === join(home, ".lampcode", "config.json"));

    // A directory where a file belongs: present, unusable. chmod 000 would not
    // do it — this suite can run as root, for whom the bit is advisory.
    const blockedProject = join(root, "blocked");
    await mkdir(join(blockedProject, ".env"), { recursive: true });
    const blocked = await loadCliConfig({ projectDir: blockedProject, home, env: {} });
    ok(
      "an unreadable .env is a reported problem, not silent absence",
      blocked.problems.some((p) => p.path.endsWith(".env")),
      JSON.stringify(blocked.problems),
    );

    // Permissions. 600 is clean; 644 is a warning, because the file holds keys
    // and only the person who made it can fix it.
    const tight = join(root, "tight.json");
    await writeFile(tight, "{}", "utf8");
    await chmod(tight, 0o600);
    ok("mode 600 produces no permission warning", (await looseFilePermissions(tight)) === null);
    await chmod(tight, 0o644);
    const warn = await looseFilePermissions(tight);
    ok("a world-readable config warns and names the fix", warn !== null && warn.includes("chmod 600"), String(warn));
    ok("a file that is not there warns about nothing", (await looseFilePermissions(join(root, "nope.json"))) === null);

    // ── The command, end to end ─────────────────────────────────────────────
    // `runCli` applies to the REAL process.env, so the environment is put back
    // afterwards: a suite that leaks a variable into itself makes every later
    // case depend on its order.
    const before = { ...process.env };
    try {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = { out: (l) => out.push(l), err: (l) => err.push(l) };
      const code = await runCli(["config", "--dir", projectDir], io);
      const text = out.join("\n");
      ok("`lampcode config` exits 0 — reporting is its job, not judging", code === 0, `exit ${code}, err: ${err.join(" | ")}`);
      ok("it names the project directory", text.includes(projectDir));
      ok("it lists every preflight variable", PREFLIGHT_VARS.every((v) => text.includes(v)));
      ok(
        "it tells a person with no key where to put one",
        text.includes(".lampcode") && text.includes("chmod 600"),
        text.slice(-400),
      );
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
      Object.assign(process.env, before);
    }
    ok("the suite's own environment is unchanged afterwards", process.env["FROM_PROJECT_FILE"] === undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // ── Source guards ─────────────────────────────────────────────────────────

  {
    const main = await (await import("node:fs/promises")).readFile("src/cli/main.ts", "utf8");
    const stripped = main
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
      })
      .join("\n");
    ok("the stripper left main.ts itself intact", stripped.length > main.length * 0.5);

    const loadAt = stripped.indexOf("loadCliConfig(");
    const preflightAt = stripped.indexOf("buildPreflight(");
    const serverImportAt = stripped.indexOf('import("../server/');
    ok("main.ts loads the configuration", loadAt >= 0);
    ok("it does so BEFORE the preflight reads process.env", loadAt >= 0 && preflightAt > loadAt);
    ok(
      "and before any dynamic import of a server module, which validates the whole environment at load",
      loadAt >= 0 && serverImportAt > loadAt,
      `load ${loadAt}, server import ${serverImportAt}`,
    );
  }

  {
    const cfg = await (await import("node:fs/promises")).readFile("src/cli/config.ts", "utf8");
    // Interpolation and comment-stripping are both DELIBERATELY absent. Each
    // would be a one-line addition that silently changes a credential, so the
    // absence is pinned where someone would add it.
    ok(
      "config.ts states why it does not interpolate",
      /No interpolation/.test(cfg) && /No inline comment stripping/.test(cfg),
    );
    ok(
      "config.ts has no `config set`, which would put a secret in shell history",
      !/export\s+(async\s+)?function\s+setConfigValue/.test(cfg),
    );
  }
}

main().then(() => {
  console.log(failures === 0 ? "\nAll CLI config cases passed." : `\n${failures} CLI config case(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((err) => {
  console.error("CLI config test crashed:", err);
  process.exit(1);
});
