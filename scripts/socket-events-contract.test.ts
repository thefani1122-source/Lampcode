/**
 * Three events the web client did not listen for until 2026-12-25, and the
 * payload shape the client now reads from each. Neither repository can read
 * the other's source, so each side guards its half; the client's is
 * `vibe-coder-suite/scripts/build-events.test.tsx`.
 *
 * - `build:failed` — replay of a finished build that failed. The client reads
 *   its reason from `error` (it also accepts `message`).
 * - `build:preview_failed` — resume-on-open failure. The client reads
 *   `message`.
 * - `build:plan` — the checklist. The client reads `steps: [{ step, status }]`
 *   with status pending | in_progress | done, and DROPS the whole plan on any
 *   other status — so a new status here must be added there in the same
 *   change, or every plan using it silently disappears from the chat.
 *
 * Renaming any of these, or moving their reason to another field, puts the
 * client back to showing nothing — no error anywhere, just an empty panel.
 */
import { readFileSync } from "node:fs";

let failures = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    console.log(`✔ ${name}`);
    return;
  }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

const strip = (s: string): string =>
  s
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");

const handlerRaw = readFileSync(new URL("../src/websocket/handlers/build-handler.ts", import.meta.url), "utf8");
const planRaw = readFileSync(new URL("../src/agents/tools/plan.ts", import.meta.url), "utf8");
const handler = strip(handlerRaw);
const plan = strip(planRaw);

ok("the stripper keeps the code", handler.length > handlerRaw.length * 0.5 && plan.length > planRaw.length * 0.5);

// build:failed carries its reason in `error`.
const failedAt = handler.indexOf('emitRaw("build:failed", {');
ok("build:failed is still emitted under that name", failedAt !== -1);
ok(
  "…with its reason in `error`, which is the field the client reads",
  failedAt !== -1 && /^\s*error:/m.test(handler.slice(failedAt, failedAt + 300)),
  handler.slice(failedAt, failedAt + 300),
);

// build:preview_failed carries `message` at every site.
const pfSites = [...handler.matchAll(/emitRaw\("build:preview_failed", \{([\s\S]{0,200}?)\}\)/g)];
ok("build:preview_failed is still emitted under that name", pfSites.length > 0);
ok(
  "…and every site carries `message`, which is the field the client reads",
  pfSites.length > 0 && pfSites.every((m) => /\bmessage:/.test(m[1] ?? "")),
  pfSites.map((m) => m[1]).join(" | "),
);

// build:plan carries `steps`, and its statuses are exactly the three the client knows.
ok("build:plan is still emitted with `steps`", /emitToRoom\(sessionId, "build:plan", \{ sessionId, steps: /.test(plan));
const statusType = plan.match(/type PlanStatus = ([^;]+);/)?.[1] ?? "";
const statuses = [...statusType.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
ok(
  "a plan step's status is one of exactly pending | in_progress | done — the client drops a plan with any other",
  JSON.stringify(statuses) === JSON.stringify(["done", "in_progress", "pending"]),
  `found ${JSON.stringify(statuses)} in ${JSON.stringify(statusType)}`,
);

console.log(failures === 0 ? "\nall socket event contract cases passed" : `\n${failures} case(s) failed`);
process.exit(failures === 0 ? 0 : 1);
