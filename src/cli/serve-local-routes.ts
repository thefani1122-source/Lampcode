/**
 * `/api/local` — what only a machine has, for the web UI running in the
 * desktop window (`lampcode serve`).
 *
 * Every route calls the SAME function the terminal's `/undo`, `/memory`,
 * `/forget` and `lampcode mcp` call, so a window and a terminal cannot say
 * different things about one folder. Each one is behind `requireAuth`, which
 * on this surface checks the launch token, and each refuses to run while a
 * turn is running in this folder — undoing files the agent is in the middle
 * of writing would leave neither version.
 *
 * The answers are `lines`: the exact sentences the terminal prints, because a
 * second phrasing of the same state is how the two surfaces drifted before.
 */
import { Hono } from "hono";
import { z } from "zod";
import { requireAuth } from "../auth/middleware.js";

const undoBody = z.object({ force: z.boolean() });
const approveBody = z.object({ name: z.string().min(1), fingerprint: z.string().min(1) });

export function localRouter(projectDir: string, projectId: string): Hono {
  const router = new Hono();
  router.use("*", requireAuth);

  // The same column `POST /api/build/fast` refuses a second build on.
  const busy = async (): Promise<boolean> => {
    const { db } = await import("../db/client.js");
    const { projects } = await import("../db/schema.js");
    const { eq } = await import("drizzle-orm");
    const [row] = await db.select({ status: projects.status }).from(projects).where(eq(projects.id, projectId));
    return row?.status === "building";
  };
  const refusedWhileRunning = { ok: false, lines: ["A turn is running in this folder. Wait for it to finish, or stop it, first."] };

  router.get("/info", (c) => c.json({ projectDir, projectId, surface: "desktop" }));

  router.post("/undo", async (c) => {
    // `force` is REQUIRED and must be a boolean: an absent decision is not a
    // licence to overwrite edits the person made after the turn.
    const parsed = undoBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ ok: false, lines: ["Undo needs force: true or false."] }, 400);
    if (await busy()) return c.json(refusedWhileRunning, 409);
    const { undoTurnWithMemory } = await import("../agents/project-memory.js");
    const { result, lines } = await undoTurnWithMemory(projectDir, { force: parsed.data.force });
    return c.json({ ok: !result.refused && result.failure === null, refused: result.refused, lines });
  });

  router.get("/memory", async (c) => {
    const { memoryLines } = await import("../agents/project-memory.js");
    return c.json({ ok: true, lines: await memoryLines(projectDir) });
  });

  router.post("/forget", async (c) => {
    if (await busy()) return c.json(refusedWhileRunning, 409);
    const { forgetLines } = await import("../agents/project-memory.js");
    return c.json({ ok: true, lines: await forgetLines(projectDir) });
  });

  // Listing starts no server; an approval carries the fingerprint of the
  // definition that was shown, and an edited .mcp.json is refused.
  router.get("/mcp", async (c) => {
    const { mcpServerList } = await import("../desktop/window-commands.js");
    const { lines, servers } = await mcpServerList(projectDir);
    return c.json({ ok: true, lines, servers });
  });

  router.post("/mcp/approve", async (c) => {
    const parsed = approveBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ ok: false, lines: ["An approval needs the server's name and the fingerprint that was shown."] }, 400);
    const { approveShownServer } = await import("../desktop/window-commands.js");
    const out = await approveShownServer(projectDir, parsed.data.name, parsed.data.fingerprint);
    return c.json(out, out.ok ? 200 : 409);
  });

  return router;
}
