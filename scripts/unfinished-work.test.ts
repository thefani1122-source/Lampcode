/**
 * Cases for unfinished work carried between local turns, and for the local
 * round cap. Run by `npm test`. Costs nothing.
 *
 * Why: a big request (a whole program, a game) does not fit one local turn. A
 * terminal user got 12 rounds (config's web default), and the checklist lived
 * in memory under a session id every turn replaces, so "continue" started
 * from nothing. These cases pin that the plan and the request survive a stop,
 * that a finished plan clears the record, that a question asked mid-build
 * does not erase it, and that undo and /forget drop it.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { isolateHome } = await import("./support/temp-records.js");
isolateHome();
const uw = await import("../src/agents/unfinished-work.js");
const mem = await import("../src/agents/project-memory.js");
const journal = await import("../src/preview/turn-journal.js");
const plan = await import("../src/agents/tools/plan.js");
const local = await import("../src/build/run-local-agent.js");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures++;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

const dirs: string[] = [];
async function fresh(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "lampcode-unfinished-"));
  dirs.push(d);
  return d;
}

type Step = { step: string; status: "pending" | "in_progress" | "done" };
const P = (...s: Array<[string, Step["status"]]>): Step[] => s.map(([step, status]) => ({ step, status }));
const end = (o: Partial<Parameters<typeof uw.decideUnfinished>[0]>) => ({
  turnId: "t1",
  prompt: "build a tower defence game",
  budgetExhausted: false,
  turnsExhausted: false,
  plan: [] as Step[],
  seededPlan: [] as Step[],
  changed: [] as string[],
  ...o,
});

// ════ A. What a turn's end decides ═══════════════════════════════════════════
{
  const open = P(["scaffold", "done"], ["game loop", "in_progress"], ["towers", "pending"]);
  const d1 = uw.decideUnfinished(end({ turnsExhausted: true, plan: open, changed: ["src/main.ts"] }), null);
  ok("a turn cut short by its round limit saves the work", d1.action === "save" && d1.work.reason === "rounds");
  ok("…with the plan exactly as the model left it", d1.action === "save" && JSON.stringify(d1.work.plan) === JSON.stringify(open));
  ok("…and the files it changed", d1.action === "save" && d1.work.changed.join() === "src/main.ts");

  const d2 = uw.decideUnfinished(end({ budgetExhausted: true }), null);
  ok("a turn cut short by its spending ceiling saves it too, even with no plan",
    d2.action === "save" && d2.work.reason === "budget" && d2.work.plan.length === 0);

  const d3 = uw.decideUnfinished(end({ plan: open }), null);
  ok("a turn that ends with planned steps still open saves them", d3.action === "save" && d3.work.reason === "open-plan");

  const allDone = P(["scaffold", "done"], ["game loop", "done"]);
  const prev = d1.action === "save" ? d1.work : null;
  ok("a turn that ends with every step done clears the record",
    uw.decideUnfinished(end({ turnId: "t2", prompt: "continue", plan: allDone, seededPlan: open }), prev).action === "clear");

  ok("a question asked mid-build (plan untouched, not cut short) leaves the record alone",
    uw.decideUnfinished(end({ turnId: "t2", prompt: "what does main.ts do?", plan: open, seededPlan: open }), prev).action === "keep");
  ok("a turn with no plan at all, not cut short, leaves the record alone",
    uw.decideUnfinished(end({ turnId: "t2", prompt: "fix the typo" }), prev).action === "keep");

  const advanced = P(["scaffold", "done"], ["game loop", "done"], ["towers", "in_progress"]);
  const d4 = uw.decideUnfinished(
    end({ turnId: "t2", prompt: "continue", turnsExhausted: true, plan: advanced, seededPlan: open, changed: ["src/towers.ts"] }),
    prev,
  );
  ok("a resumed turn keeps the ORIGINAL request, not the word \"continue\"",
    d4.action === "save" && d4.work.request === "build a tower defence game");
  ok("…is recorded against the turn that advanced it", d4.action === "save" && d4.work.turnId === "t2");
  ok("…and adds its files to the earlier ones, newest first",
    d4.action === "save" && d4.work.changed.join() === "src/towers.ts,src/main.ts");

  const secret = uw.decideUnfinished(end({ turnsExhausted: true, prompt: "deploy with OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456" }), null);
  ok("a secret in the request is not written to disk",
    secret.action === "save" && !secret.work.request.includes("sk-abcdefghijklmnopqrstuvwxyz123456"), JSON.stringify(secret));
}

// ════ B. On disk ═════════════════════════════════════════════════════════════
{
  const dir = await fresh();
  ok("no record reads as absent", (await uw.readUnfinished(dir)).state === "absent");
  const d = uw.decideUnfinished(end({ turnsExhausted: true, plan: P(["a", "done"], ["b", "pending"]) }), null);
  await uw.applyUnfinished(dir, d);
  const r = await uw.readUnfinished(dir);
  ok("a saved record reads back whole", r.state === "ok" && r.work.plan.length === 2 && r.work.request === "build a tower defence game");
  ok("it lives OUTSIDE the folder, in ~/.lampcode/projects — nothing is written into the person's folder",
    !existsSync(join(dir, ".lampcode")) && uw.unfinishedFile(dir).startsWith(join(process.env["HOME"]!, ".lampcode", "projects")) && existsSync(uw.unfinishedFile(dir)));
  await uw.applyUnfinished(dir, { action: "keep" });
  ok("keep writes nothing", (await uw.readUnfinished(dir)).state === "ok");
  await uw.applyUnfinished(dir, { action: "clear" });
  ok("clear removes it", (await uw.readUnfinished(dir)).state === "absent");

  writeFileSync(uw.unfinishedFile(dir), "{ not json");
  const bad = await uw.readUnfinished(dir);
  ok("a damaged file reads as damaged, not absent", bad.state === "damaged");
  writeFileSync(uw.unfinishedFile(dir), JSON.stringify({ version: 1, work: { turnId: "x" } }));
  ok("a record of the wrong shape is damaged too", (await uw.readUnfinished(dir)).state === "damaged");
  ok("/memory reports a damaged record rather than hiding it",
    (await mem.memoryLines(dir)).some((l) => /could not be read/.test(l)));
}

// ════ C. What the model is shown ═════════════════════════════════════════════
{
  const w = {
    turnId: "t1", at: "2026-12-24T10:00:00.000Z", request: "build a tower defence game", reason: "rounds" as const,
    plan: P(["scaffold", "done"], ["game loop", "in_progress"], ["towers", "pending"]), changed: ["src/main.ts"],
  };
  const block = uw.unfinishedBlock(w);
  ok("the block names the request", block.includes("build a tower defence game"));
  ok("…why it stopped", /round limit/.test(block));
  ok("…the checklist with its marks", block.includes("[x] scaffold") && block.includes("[>] game loop") && block.includes("[ ] towers"));
  ok("…the files, as the thing to read first", block.includes("src/main.ts") && /read the files/.test(block));
  ok("…and that an unrelated message leaves it alone", /something else/.test(block));

  const task = local.localTaskDescription({ history: [], repoMap: "REPOSITORY MAP", prompt: "continue", unfinished: block });
  ok("the task carries the block before the map and the message",
    task.indexOf("UNFINISHED WORK") >= 0 && task.indexOf("UNFINISHED WORK") < task.indexOf("REPOSITORY MAP") &&
    task.indexOf("REPOSITORY MAP") < task.indexOf("USER MESSAGE"));
  ok("and leaves it out when there is none",
    local.localTaskDescription({ history: [], repoMap: "M", prompt: "p", unfinished: "" }) ===
      local.localTaskDescription({ history: [], repoMap: "M", prompt: "p" }));

  const hint = uw.resumeHint(w, { rounds: 60, costUsd: 1 });
  ok("the closing hint says why, how many steps remain and how to resume",
    /round limit \(60/.test(hint) && /2 step\(s\) left/.test(hint) && /"continue"/.test(hint));
  ok("a budget stop names the ceiling and the variable that raises it",
    /\$1\.00; MAX_BUILD_COST_USD/.test(uw.resumeHint({ ...w, reason: "budget" }, { rounds: 60, costUsd: 1 })));
}

// ════ D. The plan carries into the next turn ═════════════════════════════════
{
  const steps = P(["one", "done"], ["two", "pending"]);
  plan.seedPlan("turn-next", steps);
  ok("a seeded plan is the new turn's plan", JSON.stringify(plan.currentPlan("turn-next")) === JSON.stringify(steps));
  ok("and update_plan continues from it",
    /1 of 2 done/.test(await plan.updatePlanHandler({ steps: P(["one", "done"], ["two", "in_progress"]) }, { sessionId: "turn-next" } as never)));
  plan.forgetPlan("turn-next");
  ok("a finished turn's plan is dropped", plan.currentPlan("turn-next").length === 0);
  plan.seedPlan("turn-empty", []);
  ok("seeding nothing leaves no plan", plan.currentPlan("turn-empty").length === 0);
}

// ════ E. The round cap a terminal user gets ══════════════════════════════════
{
  ok("unset AGENTIC_MAX_TURNS gives a local turn 60 rounds, not the web's 12",
    local.localMaxRounds({}, 12) === 60 && local.LOCAL_DEFAULT_ROUNDS === 60);
  ok("an empty value counts as unset (bite 30)", local.localMaxRounds({ AGENTIC_MAX_TURNS: "  " }, 12) === 60);
  ok("an explicit value always wins", local.localMaxRounds({ AGENTIC_MAX_TURNS: "8" }, 8) === 8);

  const strip = (src: string) => src.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
  const { roundCap } = await import("../src/agents/dispatcher.js");
  ok("an agentic dispatch takes the caller's round cap", roundCap(true, 60, 12) === 60);
  ok("…and the configured one when none is given", roundCap(true, undefined, 12) === 12);
  ok("…never a zero, negative, fractional or NaN cap", [0, -3, 2.5, Number.NaN].every((n) => roundCap(true, n, 12) === 12));
  ok("a plain tool dispatch is not changed by it", roundCap(false, 60, 12) === roundCap(false, undefined, 12) && roundCap(false, 60, 12) !== 60);
  const disp = strip(readFileSync(new URL("../src/agents/dispatcher.ts", import.meta.url), "utf8"));
  ok("the dispatch loop uses it with the caller's value",
    /const maxRounds = roundCap\(agenticBuild, options\.maxRounds, config\.AGENTIC_MAX_TURNS[,)]/.test(disp));  // a 4th argument, queryMode, since 2026-12-24
  const run = strip(readFileSync(new URL("../src/build/run-local-agent.ts", import.meta.url), "utf8"));
  ok("the local turn passes it", /maxRounds:\s*localMaxRounds\(\)/.test(run));
  ok("the local turn restores the plan before it dispatches",
    run.includes("seedPlan(sessionId") && run.indexOf("seedPlan(sessionId") < run.indexOf("getDispatcher().dispatch("));
  ok("…decides what is left open after it",
    run.includes("decideUnfinished(") && run.indexOf("decideUnfinished(") > run.indexOf("getDispatcher().dispatch("));
  ok("…and never writes over a damaged record", /if \(unfinishedRead\.state !== "damaged"\)\s*\{\s*leftOpen = decideUnfinished\(/.test(run));
  ok("…and drops the turn's plan when it ends", /finally\s*\{[\s\S]*forgetPlan\(sessionId\)/.test(run));
}

// ════ F. /memory, /forget and /undo know about it ════════════════════════════
{
  const dir = await fresh();
  writeFileSync(join(dir, "a.js"), "one\n");
  const j = new journal.TurnJournal(dir, "turn-A", "start the game");
  await j.recordChanges({ "a.js": "two\n" });
  writeFileSync(join(dir, "a.js"), "two\n");
  await j.close();
  await uw.applyUnfinished(dir, uw.decideUnfinished(end({ turnId: "turn-A", turnsExhausted: true, plan: P(["a", "pending"]) }), null));
  ok("/memory shows unfinished work", (await mem.memoryLines(dir)).some((l) => /Unfinished work: "build a tower defence game"/.test(l)));

  const undone = await mem.undoTurnWithMemory(dir);
  ok("undoing the turn that left it drops it", (await uw.readUnfinished(dir)).state === "absent" && !undone.result.refused);
  ok("and says so", undone.lines.some((l) => /unfinished-work record/.test(l)));

  // An undo of a DIFFERENT turn leaves another turn's record alone.
  const dir2 = await fresh();
  writeFileSync(join(dir2, "b.js"), "one\n");
  const j2 = new journal.TurnJournal(dir2, "turn-B", "small fix");
  await j2.recordChanges({ "b.js": "two\n" });
  writeFileSync(join(dir2, "b.js"), "two\n");
  await j2.close();
  await uw.applyUnfinished(dir2, uw.decideUnfinished(end({ turnId: "turn-A", turnsExhausted: true }), null));
  await mem.undoTurnWithMemory(dir2);
  ok("undoing another turn leaves the record", (await uw.readUnfinished(dir2)).state === "ok");

  const forgot = await mem.forgetLines(dir2);
  ok("/forget drops it", (await uw.readUnfinished(dir2)).state === "absent" && forgot.some((l) => /unfinished work/.test(l)));

  const dir3 = await fresh();
  mkdirSync(join(uw.unfinishedFile(dir3), ".."), { recursive: true });
  writeFileSync(uw.unfinishedFile(dir3), "garbage");
  await mem.forgetLines(dir3);
  ok("/forget deletes a damaged record too — it is the remedy the warning names", !existsSync(uw.unfinishedFile(dir3)));
}

for (const d of dirs) await rm(d, { recursive: true, force: true });
if (failures > 0) {
  console.error(`\n${failures} unfinished-work case(s) failed.`);
  process.exit(1);
}
console.log("\nAll unfinished-work cases passed.");
process.exit(0);
