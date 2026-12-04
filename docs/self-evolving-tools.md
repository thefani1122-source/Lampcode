# Self-evolving tools — design, 2026-12-04

**Status: DESIGN ONLY. Nothing here is built.** Approval pending on the first slice and on
whether to verify E2B isolation now or later.

The ask: when Lampcode is given a task it has no tool or MCP server for, it should write a tool
for that task, run it, and finish the job — and keep the tool for next time. Also the explicit
case: the user says "build a tool that does X, then use it".

---

## 1. What already exists — verified in this repo, 2026-12-04

Not a greenfield build. Roughly 80% of the machinery is here.

| Needed | What exists | Where |
|---|---|---|
| Acquire a capability at runtime | `install_skill_from_github` — fetch, parse, hash, store | `src/agents/tools/install-skill-from-github.ts` |
| Per-user capability store | `user_skills` table | `src/db/schema.ts:1240` |
| Versioning | `version`, `revision` columns | same |
| Kill switch | `enabled` column | same |
| Integrity | `contentHash` column | same |
| Progressive disclosure | `buildSkillIndex()` puts only `name: description` in the prompt; bodies arrive via `load_skill` | `src/agents/prompt-builder.ts:1917` |
| Code execution | `sandbox.commands.run(cmd, { timeoutMs })` | `src/preview/e2b-service.ts` |
| Command security policy | 4 tiers — read / sandbox / approval / refused; unknown is `approval`, fail-closed; secret reads refused outright; output redacted on the way out | `src/verify/shell-policy.ts` |
| Approval gate | shared with the MCP write proxies | `src/agents/tools/request-write-action.ts` |
| 53 tools, statically registered | `src/agents/tools/registry.ts` | — |

### The two real gaps, both precise

**Gap 1 — a skill is an INSTRUCTION, not CODE.** `user_skills.resources` is a
`Record<string, string>` that can hold files. Grepped 2026-12-04: those resources are **never
written to the sandbox filesystem**. They are only loaded as text into the model's context. So
today a skill *tells* the model how to do something; it cannot *do* it.

**Gap 2 — there is nowhere in the sandbox an agent-authored tool may legally live.** Verified:

```
PROJECT_DIR = /home/user/app                 e2b-service.ts:66
TOOLS_DIR   = /home/user/.lampcode-tools     e2b-service.ts:73
```

and `/\.lampcode-tools\b/` is in `OUT_OF_BOUNDS` in `shell-policy.ts:77`, so the agent cannot
touch it at all. Therefore:

- in `/home/user/app` → the tool becomes part of the USER'S APP: committed, deployed, and read
  as their code by `find_dead_code`, `review_code` and the wiring scan. Wrong.
- in `.lampcode-tools` → refused by policy, and could break the harness Playwright/probes. Wrong.

A third directory is required. That is the first design decision, forced by the code.

---

## 2. What was verified outside this repo, 2026-12-04

**Anthropic, "Code execution with MCP"** (published 2025-11-04, updated 2026-10-18,
`anthropic.com/engineering/code-execution-with-mcp`):

- Present tools as files on a filesystem; the agent reads only the ones it needs. Measured:
  **150,000 tokens → 2,000 tokens, a 98.7% reduction.**
- Verbatim: *"Agents can also persist their own code as reusable functions. Once an agent
  develops working code for a task, it can save that implementation for future use… Adding a
  SKILL.md file to these saved functions creates a structured skill… Over time, this allows your
  agent to build a toolbox of higher-level capabilities, evolving the scaffolding that it needs
  to work most effectively."*
- Alternative to a filesystem listing: a **`search_tools`** tool with a detail-level parameter
  (name only / name+description / full schema).
- Their own caveat, verbatim: *"Running agent-generated code requires a secure execution
  environment with appropriate sandboxing, resource limits, and monitoring."*
- Cloudflare calls the same pattern **"Code Mode"**.

**E2B docs** (`docs.e2b.dev/sandbox/persistence`):

- `pause()` preserves **filesystem AND memory** — running processes, loaded variables.
- A paused sandbox is kept **indefinitely**: no default TTL, removed only by an explicit `kill`
  or a configured paused retention.
- States: Running → Paused (`pause`) → Running (`connect`); Running → Snapshotting
  (`createSnapshot`) → Running; → Killed (terminal).

**NOT verified, and must be before launch:** whether E2B isolates with Firecracker microVMs.
Running agent-authored code rests entirely on that isolation, so it is not to be asserted from
memory.

---

## 3. The design

### A tool is four parts, not a script

A bare script is not a tool. What makes it one is the contract around it.

| Part | Why it exists |
|---|---|
| **Manifest** — name, one-line description, inputs, outputs | The catalogue entry must be ONE line; see the ceiling below |
| **Code** | — |
| **Declared capabilities** — named hosts, named secrets, filesystem scope | This is what makes the security tractable. Without it there is only "arbitrary code" |
| **Self-test** | Without a passing test a "tool" is a guess, which is the opposite of this product's pitch |

### Where it is built

```
/home/user/app                        user's app                (NOT here)
/home/user/.lampcode-tools            harness tooling, OUT_OF_BOUNDS  (NOT here)
/home/user/.lampcode-skills/<slug>/   NEW: agent-writable tool workspace
        manifest.json
        run.ts   (or run.py)
        test.ts
```

**Revised 2026-12-04, and it is the opposite of the first sketch.** That sketch said
`shell-policy.ts` should *allow* this path by name. It should not. `shell` is the one tool that
can do something nobody designed, and widening it is the wrong direction: if `shell` can write
into `.lampcode-skills`, then the manifest, the self-test and the approved hash are all
bypassable by a single `sed -i`, and the contract is decoration.

So `.lampcode-skills` is added to `OUT_OF_BOUNDS` alongside `.lampcode-tools`, and the ONLY way
in is `author_tool`, which is gated. Narrower, fewer lines, and it makes the hash mean something.
A tool writing into `/home/user/app` stays refused for the reason it always was: a tool is not
part of the user's app.

### Where it is saved

`user_skills` with `source: "self-authored"`. **No new table.** The schema already fits:
`resources` holds `manifest.json` / `run.ts` / `test.ts`; `revision` is the evolution counter
and old revisions are kept; `contentHash` is pinned at approval; `enabled` is the kill switch;
the unique index on `(userId, slug)` gives per-user isolation.

**The DB is the source of truth, not the sandbox.** A paused E2B sandbox does persist
indefinitely, but it is per-project, costs money to hold, and Lampcode's sandboxes are
ephemeral by design (`e2b:sandbox:{projectId}` in Redis). The sandbox is only where a tool is
materialised to run.

### How it runs

```
read resources from DB
  -> write to /home/user/.lampcode-skills/<slug>/
  -> verify contentHash (what was approved is what runs)
  -> sandbox.commands.run(..., { timeoutMs })
  -> redact output on the way out (reuse the existing redaction)
```

**Not through `shell`.** `shell`'s policy answers "is this COMMAND safe?". A tool run answers a
different question: "may THIS KNOWN ARTIFACT run with THESE DECLARED CAPABILITIES?" Two
questions, two gates. Collapsing them is the mistake `shell-policy.ts`'s own doc warns about.

### The environment

| | Decision | Reason |
|---|---|---|
| Runtime | Node (tsx) default; Python available | Both already in the template; the Python path is real and must not be removed (CLAUDE.md) |
| Dependencies | v1: only what the template already ships | `npm install` at tool-author time is a supply-chain door |
| Network | Off by default; named hosts in the manifest, on approval | Egress is the exfiltration channel |
| Secrets | None by default; when one is genuinely needed, by REFERENCE only | §3.5 |
| Filesystem | Its own `<slug>/` plus a scratch dir; writing to `/home/user/app` refused | — |
| Timeout | Hard, every run | Resource exhaustion |

### 3.5 Secrets — the manifest holds the NAME, never the value

Forced out by the second worked example: a user asks for a tool that reads their own account on
some third-party service. The tool cannot work without a token, and "no secrets by default"
answers what the default is, not what happens when the default does not apply.

The value must never reach the model. Not once — a secret that enters a tool result is in the
model's context, the websocket, the chat transcript and `build_messages` simultaneously, and
there is no taking it back. That is the same reasoning `shell-policy.ts` already applies to
`.env`, and it does not get weaker because the user asked for the tool.

```
manifest:  { "capabilities": { "secrets": ["<name>"] } }     <- a NAME
user:      enters the value in a UI field                     <- never in chat
storage:   project_env_vars, encrypted                        <- existing mechanism
run:       injected into the tool process's env by the runner  <- the model never sees it
output:    existing redaction still applies                    <- covers an accidental print
```

Three consequences worth stating, because each is a thing to get wrong:

- **A named secret makes approval mandatory, not optional.** The user asking for the tool is
  consent to the tool; it is not informed consent to which host it reaches and which credential
  it carries. Those are what the card is for.
- **The runner injects, the author does not read.** `author_tool` must never be able to resolve
  a secret name to its value — otherwise the authoring step becomes the exfiltration step.
- **A network tool's self-test cannot prove the live call works.** It can prove two things: that
  the tool parses a recorded response, and that it fails cleanly with no credential. That limit
  must be PRINTED, the way `formatTenantLeaks` prints its own — a test that proves less than it
  appears to is worse than no test.

### 3.6 Two outcomes, not one: ephemeral and promoted

Also forced out by the examples. `author_tool` finishing is not the same event as a tool joining
the library, and collapsing them is how a self-evolving agent ends up with a library of guesses.

| | Ephemeral | Promoted |
|---|---|---|
| When | one-off work; or no test can be written | reusable, and the self-test passes |
| Bar | it runs, then it is gone with the sandbox | manifest + passing test + approval + hash pinned |
| Risk | bounded to this build | runs in EVERY later build for that user |

The high bar belongs on **promotion**, not on authoring. Putting it on authoring makes the agent
unable to do one-off work at all; leaving it off promotion makes every later build carry whatever
the model wrote once on a bad day. This is also what keeps `search_tools` useful: a catalogue
that accumulates everything returns noise, and the ceiling in §4.5 leaves no room for noise.

---

## 4. Security — the part that decides whether this ships

1. **Prompt injection into tool authoring.** The real risk, and the one most often missed. Not
   that the model turns malicious, but that the agent READ something malicious — this harness has
   `ingest_repo`, `fetch_reference` and `web_search` — and that text got it to author an
   exfiltrating tool. Mitigation: declared capability set, approval on first run, no secrets and
   no network by default.
2. **Credential exfiltration.** `shell-policy.ts` already names this "the real one": the preview
   `.env` holds live Supabase keys, and a user's OWN keys when they connected their project. A
   self-authored tool with egress is a perfect channel. Mitigation: no env at all (`printenv` is
   already refused), a named host allowlist, existing output redaction.
3. **A bad tool persists.** Ordinary generated code runs once; a saved tool runs in EVERY later
   build. One wrongly approved tool is a permanent backdoor. Mitigation: `contentHash` pinned at
   approval, any change is a new revision needing re-approval, `enabled=false` as the kill switch.
4. **The catalogue is itself an injection vector.** Subtle and easy to miss: a tool's
   `description` goes into the SYSTEM PROMPT. A crafted description becomes an injected
   instruction in every future build for that user. Mitigation: treat the description as DATA —
   strip and length-cap it — never as trusted text.
5. **The prompt ceiling is the tightest constraint, and it comes from our own measurements.**
   `MAX_SYSTEM_PROMPT_TOKENS` is 30,000 (93,000 chars). React/Vite + Hono + Supabase + auth
   measures 88,685 chars / ~28,600 tokens. That leaves **~4,300 chars (~1,400 tokens) of
   headroom on the biggest shape**. A per-user catalogue listing that grows will breach the
   ceiling, and `assembleSystemPrompt` then drops the reference section WHOLE — taking the RLS
   guidance with it. So a listing does not scale: the catalogue must be reached through a
   **`search_tools`** tool, which is also Anthropic's own recommendation. Not optional.
6. **Sandbox escape.** Unverified; see §2.

---

## 5. First slice, and what is deliberately excluded

**Build:**

1. `.lampcode-skills/`, and `shell` REFUSED from reaching it (§3, revised)
2. The manifest shape, and materialising resources from the DB onto the sandbox (closes Gap 1)
3. `run_tool` — its own gate, not `shell`; timeout, no env, no network
4. `author_tool` — write, run the self-test, **no save without a passing test**
5. `source: "self-authored"`, with the hash pinned at approval
6. `search_tools` for the catalogue instead of a listing (forced by the ceiling)

**Excluded from v1, with the reason:**

- `npm install` at tool-author time — supply chain.
- Sharing tools between users / a marketplace — running one user's tool in another's sandbox is a
  trust-boundary problem, not a feature.
- Network on by default — exfiltration.
- Saving without a passing self-test — it would build a library of guesses, which contradicts the
  whole product. Note this bars PROMOTION, not an ephemeral run; see §3.6.
- Sharing a tool between PROJECTS of the same user — `user_skills` is keyed on the user, so this
  is allowed by the schema and is probably right, but it has not been thought through and is not
  being relied on in v1.

The regression layer shipped in `fb5efe9` applies directly here: when a tool stops working at
revision 2, the baseline already exists — "this worked before and does not now".
