import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client.js";
import { userSkills } from "../../db/schema.js";
import type { ToolHandler } from "./registry.js";
import { skillLibrary } from "../skill-library.js";
import { formatSkillIndex } from "./library-format.js";
import { localListSkills } from "./library-local.js";
import { listPersonalSkills } from "../project-skills.js";
import { BUNDLED_SKILLS, BUNDLED_SKILL_PREFIX } from "../local-skills.js";
import { homedir } from "node:os";
import type { ToolExecutionContext } from "../tools.js";

export const listUserSkillsHandler: ToolHandler = async (
  _args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<string> => {
  if (!ctx.userId) return "User-installed skills are unavailable because this dispatch has no authenticated user context.";
  const library = skillLibrary();
  if (library) {
    // The library, then what else this machine has: the person's own skills
    // and the ones Lampcode ships here (load_skill takes either handle).
    const [listed, personal] = await Promise.all([
      localListSkills(library, ctx.userId),
      listPersonalSkills(homedir()).catch(() => []),
    ]);
    return [
      listed,
      ...(personal.length > 0 ? ["", "Personal skills (~/.lampcode/skills, ~/.agents/skills):",
        ...personal.map((s) => "- " + s.id + " — " + JSON.stringify(s.description))] : []),
      "", "Shipped with Lampcode for this machine:",
      ...BUNDLED_SKILLS.map((s) => "- " + BUNDLED_SKILL_PREFIX + s.name + " — " + JSON.stringify(s.description)),
    ].join("\n");
  }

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
