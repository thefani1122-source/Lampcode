/**
 * The project's own checks beyond package.json, and changes made by commands
 * — 2026-12-22.
 *
 *   1. pytest, cargo, go and make are planned only on the project's own
 *      evidence, never from the language alone;
 *   2. a toolchain that is not installed reads `unavailable` with its reason,
 *      never `fail` — the model cannot fix it;
 *   3. pytest runs for real against a real folder: a passing suite passes, a
 *      broken one fails with pytest's own line in the tail;
 *   4. the folder snapshot sees a change a command made, ignores test
 *      artefacts and gitignored output, and sees a deletion.
 */
import { mkdirSync, rmSync, writeFileSync, unlinkSync, statSync, utimesSync, existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const pc = await import("../src/agents/project-checks.js");
const { snapshotFolder, changedSince } = await import("../src/agents/folder-snapshot.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

const NO = { hasTsconfig: false, hasLocalTsc: false };
const has = (cmd: string): boolean => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
const run = (dir: string): import("../src/agents/project-checks.js").CheckRunner => async (command, timeoutMs) => {
  const r = spawnSync("bash", ["-c", command], { cwd: dir, encoding: "utf8", timeout: timeoutMs });
  return { ran: true, exitCode: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

const tmp: string[] = [];
async function folder(files: Record<string, string>): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "lampcode-eco-"));
  tmp.push(d);
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(d, p, ".."), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  return d;
}

try {
  // ── 1. evidence, not language ───────────────────────────────────────────
  const plain = await folder({ "main.py": "print(1)\n" });
  ok("a Python file alone plans no pytest", !pc.detectOtherEcosystems(plain).pytest);
  ok("and says why nothing runs", /no pytest setup/.test(pc.detectProjectChecks(plain).noneReason ?? ""));
  ok("pytest.ini plans pytest", pc.detectOtherEcosystems(await folder({ "pytest.ini": "[pytest]\n" })).pytest);
  ok("[tool.pytest.ini_options] in pyproject plans pytest",
    pc.detectOtherEcosystems(await folder({ "pyproject.toml": "[project]\nname='x'\n\n[tool.pytest.ini_options]\n" })).pytest);
  ok("pytest in requirements plus a test file plans pytest",
    pc.detectOtherEcosystems(await folder({ "requirements.txt": "flask\npytest>=8\n", "test_app.py": "" })).pytest);
  ok("pytest in requirements with no test anywhere does not",
    !pc.detectOtherEcosystems(await folder({ "requirements.txt": "pytest\n" })).pytest);
  ok("the interpreter is python on Windows", pc.detectOtherEcosystems(plain, "win32").python === "python");
  const cargo = pc.planProjectChecks(null, { ...NO, other: { ...pc.NO_OTHER_ECOSYSTEMS, cargo: true } });
  ok("Cargo.toml plans cargo test", cargo.checks.some((c) => c.command === "cargo test"));
  const go = pc.planProjectChecks(null, { ...NO, other: { ...pc.NO_OTHER_ECOSYSTEMS, goMod: true } });
  ok("go.mod plans go test ./...", go.checks.some((c) => c.command === "go test ./..."));
  const make = pc.planProjectChecks({ scripts: { test: "vitest run" } }, { ...NO, other: { ...pc.NO_OTHER_ECOSYSTEMS, makeTest: true } });
  ok("make test is not run beside a declared test", !make.checks.some((c) => c.command === "make test"));
  const makeOnly = pc.planProjectChecks(null, { ...NO, other: { ...pc.NO_OTHER_ECOSYSTEMS, makeTest: true } });
  ok("but is when nothing else tests", makeOnly.checks.some((c) => c.command === "make test"));
  ok("a Makefile with no test target plans nothing", !pc.detectOtherEcosystems(await folder({ Makefile: "build:\n\techo x\n" })).makeTest);
  const both = pc.detectProjectChecks(await folder({ "package.json": '{"scripts":{"test":"node --test"}}', "pytest.ini": "[pytest]\n" }));
  ok("a Node front end over a Python API gets both", both.checks.some((c) => c.command === "npm test") && both.checks.some((c) => /-m pytest/.test(c.command)));

  // ── 2. not installed is not a failure ────────────────────────────────────
  ok("exit 127 is unavailable", pc.unavailableReason("cargo test", 127, "bash: cargo: command not found") !== null);
  ok("Windows' not-recognised is unavailable", pc.unavailableReason("go test ./...", 1, "'go' is not recognized as an internal or external command") !== null);
  ok("pytest missing is unavailable", /not installed/.test(pc.unavailableReason("python3 -m pytest -q", 1, "No module named pytest") ?? ""));
  ok("pytest collecting nothing is unavailable, not a pass", /no tests/.test(pc.unavailableReason("python3 -m pytest -q", 5, "") ?? ""));
  ok("a real failure is not excused", pc.unavailableReason("python3 -m pytest -q", 1, "1 failed, 2 passed") === null);
  const [missing] = await pc.runProjectChecks([{ kind: "test", command: "definitely-not-a-tool-xyz test", source: "x" }], run(plain));
  ok("a missing toolchain runs as unavailable with the reason", missing?.verdict === "unavailable" && /not installed/.test(missing.reason ?? ""), JSON.stringify(missing));
  ok("and is described with that reason", /not installed or not on PATH/.test(pc.describeCheckResult(missing!)));
  ok("and the turn is not verified by it", pc.checksVerdict([missing!]) === "unverified");
  ok("and the model is not nudged to fix it", pc.checksNudge([missing!], 1) === null);

  // ── 3. pytest, for real ──────────────────────────────────────────────────
  if (spawnSync("python3", ["-m", "pytest", "--version"]).status === 0) {
    const py = await folder({
      "pytest.ini": "[pytest]\n",
      "calc.py": "def add(a, b):\n    return a + b\n",
      "test_calc.py": "from calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n",
    });
    const plan = pc.detectProjectChecks(py);
    const good = await pc.runProjectChecks(plan.checks, run(py));
    ok("a passing pytest suite passes", good.length === 1 && good[0]!.verdict === "pass", JSON.stringify(good));
    // Same size AND the same mtime as the passing version: exactly the case
    // in which Python would reuse the stale bytecode and test the old code.
    const st = statSync(join(py, "calc.py"));
    writeFileSync(join(py, "calc.py"), "def add(a, b):\n    return a - b\n");
    utimesSync(join(py, "calc.py"), st.atime, st.mtime);
    ok("the check runs with a fresh bytecode cache", plan.checks[0]?.runPrefix?.includes("PYTHONPYCACHEPREFIX") === true);
    ok("which the user is not shown as part of the command", !/PYTHONPYCACHEPREFIX/.test(plan.checks[0]?.command ?? ""));
    const bad = await pc.runProjectChecks(plan.checks, run(py));
    ok("the folder's own __pycache__ was not written", !existsSync(join(py, "__pycache__")));
    ok("a broken one fails even when its size and mtime match the old one, with pytest's own line in the tail", bad[0]?.verdict === "fail" && /assert -1 == 5|1 failed/.test(bad[0].tail), bad[0]?.tail.slice(-200));
    rmSync(join(py, "test_calc.py"));
    const none = await pc.runProjectChecks(plan.checks, run(py));
    ok("no tests collected is unavailable, not a pass", none[0]?.verdict === "unavailable", JSON.stringify(none[0]));
  } else {
    console.log("· pytest is not installed here — the real pytest cases were NOT CHECKED");
  }
  if (has("go")) {
    const g = await folder({
      "go.mod": "module example.com/x\n\ngo 1.21\n",
      "x.go": "package x\n\nfunc Add(a, b int) int { return a + b }\n",
      "x_test.go": "package x\n\nimport \"testing\"\n\nfunc TestAdd(t *testing.T) { if Add(2, 3) != 5 { t.Fatal(\"bad\") } }\n",
    });
    const r = await pc.runProjectChecks(pc.detectProjectChecks(g).checks, run(g));
    ok("go test ./... runs and passes on a real module", r.length === 1 && r[0]!.verdict === "pass", JSON.stringify(r[0]).slice(0, 300));
  } else {
    console.log("· go is not installed here — the real go case was NOT CHECKED");
  }

  // ── 4. the folder snapshot ────────────────────────────────────────────────
  const snap = await folder({ "src/a.py": "x = 1\n", "src/b.py": "y = 2\n", "README.md": "hi\n" });
  const before = await snapshotFolder(snap);
  ok("the snapshot lists the project's files", before.files.size === 3 && before.complete, [...before.files.keys()].join(","));
  await new Promise((r) => setTimeout(r, 20));
  execFileSync("bash", ["-c", "sed -i 's/1/42/' src/a.py && mkdir -p __pycache__ && touch __pycache__/a.cpython-312.pyc .coverage app.log"], { cwd: snap });
  ok("a change made by a command is seen; test artefacts are not",
    JSON.stringify(await changedSince(snap, before)) === JSON.stringify(["src/a.py"]), JSON.stringify(await changedSince(snap, before)));
  unlinkSync(join(snap, "src/b.py"));
  writeFileSync(join(snap, "new.py"), "z = 3\n");
  const after = await changedSince(snap, before);
  ok("a deletion and a new file are seen too", after.includes("src/b.py") && after.includes("new.py"), JSON.stringify(after));

  const git = await folder({ ".gitignore": "out/\n", "main.go": "package main\n" });
  execFileSync("git", ["init", "-q"], { cwd: git });
  const g0 = await snapshotFolder(git);
  mkdirSync(join(git, "out"));
  writeFileSync(join(git, "out", "bin"), "x");
  ok("in a git repo, ignored output is not a change", (await changedSince(git, g0)).length === 0, JSON.stringify(await changedSince(git, g0)));
  mkdirSync(join(git, ".lampcode"), { recursive: true });
  writeFileSync(join(git, ".lampcode", "rec.json"), "{}");
  ok("and Lampcode's own records are never one", (await changedSince(git, g0)).length === 0);
} finally {
  for (const d of tmp) await rm(d, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? "all passed" : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
