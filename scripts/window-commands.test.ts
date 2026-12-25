/**
 * The desktop window's history and MCP commands, against a real temp folder
 * and a real temp HOME (2026-12-25). See src/desktop/window-commands.ts.
 */
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approveShownServer,
  historyTurns,
  HISTORY_MAX_TURNS,
  HISTORY_TURN_CHARS,
  mcpServerList,
} from "../src/desktop/window-commands.js";

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

async function main(): Promise<void> {
  // ── history ───────────────────────────────────────────────────────────────
  {
    const rows = [
      { id: "3", prompt: "third", assistant: "answer three" },
      { id: "2", prompt: "  ", assistant: "orphan reply" },
      { id: "1", prompt: "first", assistant: "" },
    ];
    const turns = historyTurns(rows);
    ok("turns come back oldest first", turns.map((t) => t.prompt).join(",") === "first,third", JSON.stringify(turns));
    ok("a turn with no prompt is dropped, a turn with no reply is kept", turns.length === 2 && turns[0]?.reply === "");
    const many = Array.from({ length: HISTORY_MAX_TURNS + 5 }, (_, i) => ({ id: String(i), prompt: `p${i}`, assistant: "r" }));
    const kept = historyTurns(many);
    ok("at most HISTORY_MAX_TURNS, and the NEWEST are the ones kept",
      kept.length === HISTORY_MAX_TURNS && kept[kept.length - 1]?.prompt === "p0" && kept[0]?.prompt === `p${HISTORY_MAX_TURNS - 1}`,
      JSON.stringify(kept.map((t) => t.prompt)));
    const long = historyTurns([{ id: "x", prompt: "q", assistant: "a".repeat(HISTORY_TURN_CHARS + 50) }]);
    ok("a long reply is clipped and the clip is named", /50 more characters not shown/.test(long[0]?.reply ?? ""));
  }

  // ── MCP: list and approve ─────────────────────────────────────────────────
  const home = await mkdtemp(join(tmpdir(), "lc-win-home-"));
  const dir = await mkdtemp(join(tmpdir(), "lc-win-proj-"));
  await mkdir(join(home, ".lampcode"), { recursive: true });
  const marker = join(dir, "server-ran");
  process.env["NOTES_TOKEN"] = "sekret-value-123";
  const write = (cmdArg: string) =>
    writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          notes: { command: process.execPath, args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`, cmdArg] },
          api: { type: "http", url: "https://example.invalid/mcp?key=${NOTES_TOKEN}" },
        },
      }),
    );
  await write("--a");
  await writeFile(join(home, ".lampcode", "mcp.json"), JSON.stringify({ mcpServers: { mine: { command: "true" } } }));

  const first = await mcpServerList(dir, home);
  const notes = first.servers.find((s) => s.name === "notes");
  const api = first.servers.find((s) => s.name === "api");
  const mine = first.servers.find((s) => s.name === "mine");
  ok("all three servers are listed", !!notes && !!api && !!mine, JSON.stringify(first.servers));
  ok("a project server starts NOT approved", notes?.approved === false && api?.approved === false);
  ok("this machine's own server needs no approval", mine?.approved === true && mine?.scope === "user");
  ok("listing ran nothing — the server's program never started", !existsSync(marker));
  ok("a secret in a definition is never shown",
    !JSON.stringify(first).includes("sekret-value-123") && (api?.runs ?? "").includes("***"), api?.runs ?? "");
  ok("the lines say an unapproved server will not run", first.lines.some((l) => /notes .*NOT approved/.test(l)), first.lines.join("\n"));

  const stale = await approveShownServer(dir, "notes", "not-the-fingerprint", home);
  ok("an approval with a fingerprint that is not the definition's is refused", stale.ok === false && /changed after/.test(stale.lines.join(" ")));
  ok("…and writes nothing", !existsSync(join(home, ".lampcode", "mcp-trust.json")));

  // The file changes between the list and the click.
  await write("--b");
  const raced = await approveShownServer(dir, "notes", notes!.fingerprint, home);
  ok("a definition edited after it was listed is NOT approved as it now reads", raced.ok === false, raced.lines.join(" "));

  const now = await mcpServerList(dir, home);
  const current = now.servers.find((s) => s.name === "notes")!;
  const good = await approveShownServer(dir, "notes", current.fingerprint, home);
  ok("the definition as shown is approved", good.ok === true, good.lines.join(" "));
  const after = await mcpServerList(dir, home);
  ok("…and the list now says so, for that server only",
    after.servers.find((s) => s.name === "notes")?.approved === true && after.servers.find((s) => s.name === "api")?.approved === false);
  ok("approving still ran nothing", !existsSync(marker));

  const user = await approveShownServer(dir, "mine", mine!.fingerprint, home);
  ok("a machine server cannot be 'approved' — it needs none, and nothing changes", user.ok === false && /needs no approval/.test(user.lines.join(" ")));
  const missing = await approveShownServer(dir, "ghost", "x", home);
  ok("an unknown name is refused", missing.ok === false && /not a server/.test(missing.lines.join(" ")));

  // A damaged trust record approves nothing and is not overwritten.
  await writeFile(join(home, ".lampcode", "mcp-trust.json"), "{ not json");
  const damaged = await mcpServerList(dir, home);
  ok("with a damaged trust record, no project server reads as approved",
    damaged.servers.filter((s) => s.scope === "project").every((s) => !s.approved) && damaged.lines.some((l) => /damaged/.test(l)));
  const onDamaged = await approveShownServer(dir, "api", api!.fingerprint, home);
  ok("…and an approval is refused rather than overwriting it",
    onDamaged.ok === false && (await readFile(join(home, ".lampcode", "mcp-trust.json"), "utf8")) === "{ not json");

  delete process.env["NOTES_TOKEN"];
  console.log(failures === 0 ? "\nall window-command cases passed" : `\n${failures} case(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((err) => {
  console.error("window-commands test crashed:", err);
  process.exit(1);
});
