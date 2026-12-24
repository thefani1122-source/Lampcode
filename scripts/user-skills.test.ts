import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseUserSkillDocument, parseUserSkillPackage, USER_SKILL_MAX_BYTES, USER_SKILL_MAX_REFERENCE_FILE_BYTES } from "../src/agents/user-skills.js";
import { findGitHubSkillPaths, normalizeGitHubSkillPath, parseGitHubSkillSourceUrl } from "../src/agents/github-skill-source.js";

const valid = [
  "---",
  "name: react-accessibility",
  "description: Apply accessible React component patterns when creating or reviewing UI.",
  "version: 1.2.0",
  "---",
  "",
  "# React accessibility",
  "",
  "Use semantic HTML and label form controls.",
].join("\n");

const parsed = parseUserSkillDocument(valid);
assert.equal(parsed.name, "react-accessibility");
assert.equal(parsed.slug, "react-accessibility");
assert.equal(parsed.version, "1.2.0");
assert.match(parsed.description, /accessible React component patterns/);
assert.match(parsed.body, /semantic HTML/);
assert.equal(parsed.contentHash.length, 64);

assert.equal(parsed.normalizedContent, valid);

const withReferences = parseUserSkillPackage(valid, {
  "references/api/auth.md": "Check ownership and tenant membership on every protected request.",
  "references/api/errors.md": "Return stable error codes and never expose stack traces.",
});
assert.equal(Object.keys(withReferences.resources).length, 2);
assert.match(withReferences.resources["references/api/auth.md"] ?? "", /tenant membership/);
assert.notEqual(withReferences.contentHash, parseUserSkillDocument(valid).contentHash);
assert.equal(
  withReferences.contentHash,
  parseUserSkillPackage(valid, {
    "references/api/errors.md": "Return stable error codes and never expose stack traces.",
    "references/api/auth.md": "Check ownership and tenant membership on every protected request.",
  }).contentHash,
);
assert.throws(
  () => parseUserSkillPackage(valid, { "assets/logo.png": "not a reference" }),
  /Unsupported skill reference path/,
);
assert.throws(
  () => parseUserSkillPackage(valid, { "references/control.md": "bad\u0001content" }),
  /unsupported control characters/,
);

assert.throws(
  () => parseUserSkillPackage(valid, { "../secrets.md": "do not load" }),
  /Unsupported skill reference path/,
);
assert.throws(
  () => parseUserSkillPackage(valid, { "references/../secrets.md": "do not load" }),
  /Unsupported skill reference path/,
);
assert.throws(
  () => parseUserSkillPackage(valid, { "references/null.md": "bad\u0000content" }),
  /null bytes/,
);
assert.throws(
  () => parseUserSkillPackage(valid, { "references/too-large.md": "x".repeat(USER_SKILL_MAX_REFERENCE_FILE_BYTES + 1) }),
  /32 KiB per-file limit/,
);
assert.throws(
  () => parseUserSkillPackage(valid, Object.fromEntries(
    Array.from({ length: 21 }, (_, i) => ["references/r" + i + ".md", ""]),
  )),
  /at most 20 reference/,
);
assert.throws(
  () => parseUserSkillPackage(valid, Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => ["references/r" + i + ".md", "x".repeat(30 * 1024)]),
  )),
  /256 KiB limit/,
);

const buildVersion = parseUserSkillDocument(
  "---\nname: semver-build\ndescription: Validate stable package versions.\nversion: 2.3.4-beta.1+build.7\n---\n\nInstructions.",
);
assert.equal(buildVersion.version, "2.3.4-beta.1+build.7");

const quoted = parseUserSkillDocument(
  "---\r\nname: api-review\r\ndescription: 'Review API contracts: auth, validation, and errors.'\r\n---\r\n\r\nCheck ownership on every request.",
);
assert.equal(quoted.description, "Review API contracts: auth, validation, and errors.");
assert.match(quoted.body, /Check ownership/);

const folded = parseUserSkillDocument(
  "---\nname: long-description\ndescription: >\n  Review server routes carefully.\n  Check validation and authorization.\n---\n\nUse the checklist.",
);
assert.equal(folded.description, "Review server routes carefully. Check validation and authorization.");

assert.throws(() => parseUserSkillDocument("No YAML frontmatter"), /YAML frontmatter/);
assert.throws(() => parseUserSkillDocument("---\nname: duplicate\nname: attacker\ndescription: Invalid duplicate metadata.\n---\n\nInstructions."), /duplicate name/);
assert.throws(() => parseUserSkillDocument("---\nname: duplicate-description\ndescription: First description.\ndescription: Second description.\n---\n\nInstructions."), /duplicate description/);
assert.throws(() => parseUserSkillDocument("---\nname: duplicate-version\ndescription: Duplicate version.\nversion: 1.0.0\nversion: 2.0.0\n---\n\nInstructions."), /duplicate version/);
assert.throws(() => parseUserSkillDocument("---\nname: invalid-semver\ndescription: Invalid semantic version.\nversion: 01.2.3\n---\n\nInstructions."), /semantic version/);
assert.throws(() => parseUserSkillDocument("---\nname: invalid-prerelease\ndescription: Invalid prerelease identifier.\nversion: 1.2.3-01\n---\n\nInstructions."), /semantic version/);
assert.throws(() => parseUserSkillDocument("---\nname: invalid-build\ndescription: Empty build identifier.\nversion: 1.2.3+build..2\n---\n\nInstructions."), /semantic version/);
assert.throws(() => parseUserSkillDocument("---\nname: invalid-pre-dot\ndescription: Empty prerelease identifier.\nversion: 1.2.3-beta..2\n---\n\nInstructions."), /semantic version/);
assert.throws(() => parseUserSkillDocument("---\nname: missing-description\n---\n\nInstructions."), /description is required/);
assert.throws(() => parseUserSkillDocument("---\nname: Not_Valid\ndescription: Invalid name.\n---\n\nInstructions."), /Skill name/);
assert.throws(() => parseUserSkillDocument("---\nname: -bad\ndescription: Invalid name.\n---\n\nInstructions."), /Skill name/);
assert.throws(() => parseUserSkillDocument("---\nname: valid-name\ndescription: ok\n---\n"), /instructions/);
assert.throws(() => parseUserSkillDocument("---\nname: valid-name\ndescription: " + "x".repeat(1025) + "\n---\n\nInstructions."), /description is required/);
assert.throws(() => parseUserSkillDocument("---\nname: valid-name\ndescription: ok\nversion: latest\n---\n\nInstructions."), /semantic version/);
assert.throws(() => parseUserSkillDocument("---\nname: valid-name\ndescription: ok\n---\n\n" + "x".repeat(USER_SKILL_MAX_BYTES)), /48 KiB/);
assert.throws(() => parseUserSkillDocument("---\nname: valid-name\ndescription: ok\n---\n\na\u0000b"), /null byte/);


const rootGithubSource = parseGitHubSkillSourceUrl("https://github.com/example/skills");
assert.deepEqual(rootGithubSource, { owner: "example", repo: "skills" });
const rootTreeGithubSource = parseGitHubSkillSourceUrl("https://github.com/example/skills/tree/main");
assert.deepEqual(rootTreeGithubSource, { owner: "example", repo: "skills", ref: "main" });
const folderGithubSource = parseGitHubSkillSourceUrl("https://github.com/example/skills/tree/v1/skills/react");
assert.deepEqual(folderGithubSource, { owner: "example", repo: "skills", ref: "v1", skillPath: "skills/react" });
const blobGithubSource = parseGitHubSkillSourceUrl("https://github.com/example/skills/blob/v1/skills/react/SKILL.md");
assert.deepEqual(blobGithubSource, { owner: "example", repo: "skills", ref: "v1", skillPath: "skills/react" });
const rawGithubSource = parseGitHubSkillSourceUrl("https://raw.githubusercontent.com/example/skills/v1/skills/react/SKILL.md");
assert.deepEqual(rawGithubSource, { owner: "example", repo: "skills", ref: "v1", skillPath: "skills/react" });
assert.equal(parseGitHubSkillSourceUrl("http://github.com/example/skills"), null);
assert.equal(parseGitHubSkillSourceUrl("https://evil.example/example/skills"), null);
assert.equal(parseGitHubSkillSourceUrl("https://github.com/example/skills/tree/main/%2e%2e/secrets"), null);
assert.equal(parseGitHubSkillSourceUrl("https://github.com/example/skills/tree/main/%2E%2E/secrets"), null);
assert.equal(parseGitHubSkillSourceUrl("https://github.com/example/skills/tree/main/skills/%2e%2e/SKILL.md"), null);
assert.equal(parseGitHubSkillSourceUrl("https://user@github.com/example/skills"), null);
assert.equal(parseGitHubSkillSourceUrl("https://github.com:8443/example/skills"), null);
assert.equal(normalizeGitHubSkillPath("skills/react/SKILL.md"), "skills/react");
assert.equal(normalizeGitHubSkillPath("../secrets"), null);
assert.deepEqual(
  findGitHubSkillPaths(["skills/zod/SKILL.md", "SKILL.md", "skills/react/SKILL.md", "../escape/SKILL.md"]),
  ["SKILL.md", "skills/react/SKILL.md", "skills/zod/SKILL.md"],
);
assert.deepEqual(findGitHubSkillPaths(["skills/react/SKILL.md"], "skills/react"), ["skills/react/SKILL.md"]);
assert.deepEqual(findGitHubSkillPaths(["skills/react/SKILL.md"], "skills/vue"), []);

const githubInstallerSource = readFileSync(join(process.cwd(), "src", "agents", "tools", "install-skill-from-github.ts"), "utf8");
assert.match(githubInstallerSource, /redirect: "error"/, "GitHub import must not follow arbitrary redirects");
assert.match(githubInstallerSource, /ctx\.userId/, "GitHub imports must be stored under the authenticated user");
assert.match(githubInstallerSource, /parseUserSkillPackage\(skillMd, resources\)/);
assert.match(githubInstallerSource, /source: pinnedSource/, "installed records must retain immutable GitHub provenance");
assert.doesNotMatch(githubInstallerSource, /child_process|execFile|spawn\(/, "downloaded plugin scripts must never be executed");
assert.match(toolsTsPlaceholder(), /install_skill_from_github/);
function toolsTsPlaceholder(): string {
  return readFileSync(join(process.cwd(), "src", "agents", "tools.ts"), "utf8");
}


console.log("All user skill document validation checks passed.");


// The table is user-private. The browser's Supabase anon key must not be
// able to read it directly; only the authenticated backend API accesses it.
const skillsMigration = readFileSync(join(process.cwd(), "drizzle", "0014_user_skills.sql"), "utf8");
assert.match(skillsMigration, /ALTER TABLE\s+"public"\."user_skills"\s+ENABLE ROW LEVEL SECURITY;/i);
assert.ok(skillsMigration.indexOf("ENABLE ROW LEVEL SECURITY") < skillsMigration.indexOf("UPDATE \"public\".\"user_skills\""), "RLS must be enabled before any migration data backfill");
assert.doesNotMatch(skillsMigration, /^\s*CREATE\s+POLICY\b/im, "user skills must remain inaccessible to browser/PostgREST roles");


// Route-level security and lifecycle contract regression checks. These guard
// the critical API wiring; the full behaviour still needs the authenticated
// integration test against a provisioned database.
const skillsRouteSource = readFileSync(join(process.cwd(), "src", "server", "routes", "skills.ts"), "utf8");
assert.match(skillsRouteSource, /skillsRouter\.get\("\/:id"/);
assert.match(skillsRouteSource, /skillsRouter\.put\("\/:id"/);
assert.match(skillsRouteSource, /skillsRouter\.patch\("\/:id"/);
assert.match(skillsRouteSource, /skillsRouter\.delete\("\/:id"/);
assert.match(skillsRouteSource, /eq\(userSkills\.id, id\),\s*eq\(userSkills\.userId, userId\)/);
assert.match(skillsRouteSource, /parsed\.slug !== existing\.slug/);
assert.match(skillsRouteSource, /revision: sql\x60\$\{userSkills\.revision\} \+ 1\x60/);
assert.match(skillsMigration, /"resources" jsonb NOT NULL DEFAULT '\{\}'::jsonb/i);
assert.match(skillsRouteSource, /resources: parsed\.resources/);
assert.match(skillsRouteSource, /parsedBody\.data\.resources \?\? existing\.resources/);
assert.match(skillsMigration, /ADD COLUMN IF NOT EXISTS "resources"/i);
assert.match(skillsRouteSource, /MAX_SKILL_REQUEST_BYTES = 640 \* 1024/);
// The bounded reader moved to src/server/routes/bounded-json.ts when the
// inventory routes needed the same ceiling. The guarantee is unchanged and is
// asserted where it now lives; what the skills route still owns is USING it
// and never falling back to an unbounded read.
assert.match(skillsRouteSource, /readBoundedJsonBody\(/);
const boundedJsonSource = readFileSync(join(process.cwd(), "src", "server", "routes", "bounded-json.ts"), "utf8");
assert.match(boundedJsonSource, /export async function readBoundedJson\(/);
assert.match(boundedJsonSource, /new Uint8Array\(maxBytes\)/);
assert.match(boundedJsonSource, /body\.getReader\(\)/);
assert.match(boundedJsonSource, /reader\.cancel\(\)/, "an over-length stream must be stopped, not drained");
for (const [label, source] of [
  ["skills", skillsRouteSource],
  ["inventory", readFileSync(join(process.cwd(), "src", "server", "routes", "inventory.ts"), "utf8")],
] as const) {
  assert.doesNotMatch(source, /c\.req\.json\(/,
    label + " API must not buffer unbounded JSON before applying its size limit");
}
assert.match(skillsMigration, /"resource_paths" jsonb NOT NULL DEFAULT '\[\]'::jsonb/i);
assert.match(skillsMigration, /ADD COLUMN IF NOT EXISTS "resource_paths"/i);
assert.match(skillsRouteSource, /resourcePaths: Object\.keys\(parsed\.resources\)/);

const listSkillsSource = readFileSync(join(process.cwd(), "src", "agents", "tools", "list-skills.ts"), "utf8");
assert.match(listSkillsSource, /formatSkillIndex\(rows\)/, "the web index goes through the shared formatter");
{
  const { formatSkillIndex } = await import("../src/agents/tools/library-format.js");
  const out = formatSkillIndex([{ id: "00000000-0000-4000-8000-000000000001", name: "n", description: "x".repeat(400), version: "1.0.0", revision: 1 }]);
  assert.ok(out.includes(JSON.stringify("x".repeat(280) + "…")) && !out.includes("x".repeat(281)), "an index description is clipped at 280");
}
assert.doesNotMatch(listSkillsSource, /resourcePaths: userSkills\.resourcePaths/, "base discovery must not enumerate reference paths for every installed skill");
assert.doesNotMatch(listSkillsSource, /resources: userSkills\.resources/, "skill discovery must not load all reference bodies");
const loadSkillSource = readFileSync(join(process.cwd(), "src", "agents", "tools", "load-skill.ts"), "utf8");
assert.match(loadSkillSource, /userSkills\.resources}->>\$\{resourcePath\}/);
assert.match(loadSkillSource, /resourcePaths: userSkills\.resourcePaths/);
assert.match(loadSkillSource, /formatSkillBody\(skill\.name, parsed\.body, skill\.resourcePaths\)/);
assert.match(loadSkillSource, /parseUserSkillDocument\(skill\.content\)/);
assert.match(skillsMigration, /jsonb_object_keys\(skills\."resources"\)/i);
assert.match(loadSkillSource, /formatSkillReference\(skill\.name, resourcePath, skill\.resource\)/);
{
  const { formatSkillBody, formatSkillReference } = await import("../src/agents/tools/library-format.js");
  const body = formatSkillBody("n", 'Use "this"', ["references/a.md"]);
  assert.ok(body.includes(JSON.stringify('Use "this"')) && body.includes("- references/a.md"), "a skill body is JSON-encoded and its references listed");
  assert.ok(formatSkillReference("n", "references/a.md", "a\nb").includes(JSON.stringify("a\nb")), "a reference stays JSON-encoded");
}
{
  // A project skill's body reaches the model JSON-encoded, behind the
  // untrusted banner — read through the real handler, not off its source.
  const { mkdtempSync, mkdirSync: mk, writeFileSync: wf } = await import("node:fs");
  const { tmpdir: td } = await import("node:os");
  const dir = mkdtempSync(join(td(), "lampcode-projskill-"));
  mk(join(dir, ".agents", "skills", "house"), { recursive: true });
  wf(join(dir, ".agents", "skills", "house", "SKILL.md"), '---\nname: house\ndescription: house rules\n---\nSay "hi"\nthen stop.\n');
  const { loadSkillHandler } = await import("../src/agents/tools/load-skill.js");
  const out = await loadSkillHandler({ name: "project:house" }, { userId: "u", projectSkillDir: dir } as never);
  assert.ok(out.includes(JSON.stringify('Say "hi"\nthen stop.')), "a project skill body is JSON-encoded: " + out);
  assert.ok(/UNTRUSTED PROJECT CONTENT/.test(out) && !out.includes('Say "hi"\nthen'), "and only ever as encoded data");
}
assert.doesNotMatch(loadSkillSource, /BEGIN UNTRUSTED USER SKILL|END UNTRUSTED USER SKILL|BEGIN UNTRUSTED PROJECT SKILL|END UNTRUSTED PROJECT SKILL/);
