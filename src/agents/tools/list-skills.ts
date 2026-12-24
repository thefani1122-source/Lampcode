import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client.js";
import { userSkills } from "../../db/schema.js";
import type { ToolHandler } from "./registry.js";
import { skillLibrary } from "../skill-library.js";
import { formatSkillIndex } from "./library-format.js";
import { localListSkills } from "./library-local.js";
import type { ToolExecutionContext } from "../tools.js";

export const listUserSkillsHandler: ToolHandler = async (
  _args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<string> => {
  if (!ctx.userId) return "User-installed skills are unavailable because this dispatch has no authenticated user context.";
  const library = skillLibrary();
  if (library) return localListSkills(library, ctx.userId);

  const rows = await db
    .select({
      id: userSkills.id,
      name: userSkills.name,
      description: userSkills.description,
      version: userSkills.version,
      revision: userSkills.revision,
    })
    .from(userSkills)
    .where(and(eq(userSkills.userId, ctx.userId), eq(userSkills.enabled, true)))
    .orderBy(desc(userSkills.updatedAt))
    .limit(100)
    .catch(() => null);

  if (!rows) {
    return "Your personal Skills Library could not be queried. The server may need the user_skills database migration.";
  }
  return formatSkillIndex(rows);
};
