/**
 * `lampcode skills` and the session's `/skills` (2026-12-24): what skills a
 * turn in this folder can load, and from where. Reads only; spends nothing;
 * one function behind both doors so they cannot say different things.
 *
 * A damaged record is NAMED, never left out — the listing is how someone finds
 * out a file under ~/.lampcode/skills no longer matches what was installed.
 */
import { skillLibrary } from "../agents/skill-library.js";
import { listPersonalSkills, listProjectSkills } from "../agents/project-skills.js";
import { BUNDLED_SKILLS } from "../agents/local-skills.js";
import { homedir } from "node:os";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export async function skillsLines(projectDir: string, userId: string): Promise<string[]> {
  const out: string[] = [];
  const library = skillLibrary();
  if (!library) {
    out.push("No skill library is installed in this process, so only this project's own skills are listed.");
  } else {
    const [skills, plugins] = await Promise.all([
      library.listSkills(userId).catch((err: unknown) => ({ items: [], damaged: [`${library.location.skills} could not be read: ${(err as Error).message}`] })),
      library.listPlugins(userId).catch((err: unknown) => ({ items: [], damaged: [`${library.location.plugins} could not be read: ${(err as Error).message}`] })),
    ]);
    out.push(`Installed skills (${library.location.skills}): ${skills.items.length}`);
    for (const s of skills.items) {
      out.push(`  ${s.enabled ? "·" : "○"} ${s.name}${s.enabled ? "" : " (disabled)"} — ${clip(s.description, 90)}`);
      out.push(`      from ${s.source}`);
    }
    out.push(`Installed plugins (${library.location.plugins}): ${plugins.items.length}`);
    for (const p of plugins.items) {
      const kinds = new Map<string, number>();
      for (const c of p.capabilities) kinds.set(c.kind, (kinds.get(c.kind) ?? 0) + 1);
      const what = [...kinds].map(([k, n]) => `${n} ${k}${n === 1 ? "" : "s"}`).join(", ") || "nothing loadable";
      out.push(`  ${p.enabled ? "·" : "○"} ${p.name} ${p.version}${p.enabled ? "" : " (disabled)"} — ${what}`);
    }
    for (const d of [...skills.damaged, ...plugins.damaged]) out.push(`  ✗ ${d}`);
  }
  const project = await listProjectSkills(undefined, undefined, projectDir).catch((err: unknown) => {
    out.push(`  ✗ this project's skills could not be read: ${(err as Error).message}`);
    return [];
  });
  out.push(`This project's skills (.lampcode/skills, .agents/skills): ${project.length}`);
  for (const s of project) out.push(`  · ${s.name} — ${clip(s.description, 90)}`);
  const personal = await listPersonalSkills(homedir()).catch(() => []);
  out.push(`Your own skills (~/.lampcode/skills, ~/.agents/skills): ${personal.length}`);
  for (const s of personal) out.push(`  · ${s.name} — ${clip(s.description, 90)}`);
  out.push(`Shipped with Lampcode: ${BUNDLED_SKILLS.length}`);
  for (const s of BUNDLED_SKILLS) out.push(`  · ${s.name} — ${clip(s.description, 90)}`);
  out.push(
    "A turn is shown these names and loads a skill's text only when its task needs it. To install one, " +
      "ask in a prompt (\"install the skill at <github url>\"): it is saved only after you approve it.",
  );
  return out;
}
