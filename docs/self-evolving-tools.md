# Self-evolving tools — design, 2026-12-04

**Status, updated 2026-12-04: the first slice is BUILT, behind `SELF_TOOLS_ENABLED`
(opt-in, default off).** `search_tools`, `author_tool` and `run_tool` exist, are gated, and are
covered by cases in `scripts/self-tools.test.ts`. What is NOT built is listed in §6.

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

**E2B can change a RUNNING sandbox's egress** — verified 2026-12-04 by reading the installed
SDK's own types, `node_modules/e2b/dist/index.d.ts`:

- `Sandbox.updateNetwork(network: SandboxNetworkUpdate)` — *"Update the network configuration of
  the sandbox. Replaces the current egress configuration atomically — fields that are omitted are
  cleared on the server."*
- `allowInternetAccess?: boolean` — *"When set to `false`, it behaves the same as specifying
  `denyOut: ['0.0.0.0/0']` in the network config."*
- `allowOut?: string[]` / `denyOut?: string[]`, and an egress proxy that can be set *"on a
  sandbox that is already running, with no restart"*.

**This is what turns "no internet" from a claim into an enforced limit**, with no second sandbox
and therefore no extra cost. It also forces two things into the design: the restore must be
written out IN FULL (an omitted field is cleared, not kept), and it must run in a `finally` —
a sandbox left with egress denied breaks the next `npm install` in the same build, which is
almost untraceable back to here.

Also read from the installed types on 2026-12-05, because the manifest's host list depends on it:
`allowOut` takes a **domain**, not only a CIDR — *"Each entry can be a CIDR block (e.g.
\"8.8.8.8/32\"), a bare IP address (e.g. \"8.8.8.8\"), or a domain name (e.g. \"example.com\",
\"*.example.com\")"*. So a manifest's `capabilities.network` can be enforced as the model wrote
it, with no resolving step of our own. `denyOut` is the asymmetric half: *"Domain names are not
supported for deny rules."* — which is why this design is an allowlist and could not be a
denylist.

**An allowlist must deny something, and only a live call says so.** Measured in production on
2026-12-05, when the first real network tool ran: E2B answered the egress update with

> `400: When specifying allowed domains in allow out, you must include 'ALL_TRAFFIC' in deny out
> to block all other traffic.`

The sentinel is **not in the installed types** — nothing short of a real request could have found
it, which is the whole argument for `scripts/probe-self-tool-sandbox.ts`. E2B is also right on the
merits: an allowlist that denies nothing permits everything, so the shape it insists on is the
shape this design meant. The planner now always sends `denyOut: ["ALL_TRAFFIC"]` alongside
`allowOut`, and a tool that declared no hosts still uses `allowInternetAccess: false`, E2B's own
shorthand for deny-all.

**And a limit that cannot be applied now STOPS the run.** The first version ran the tool anyway
and marked the result "unverified". That is honest reporting of the wrong behaviour: the user
approved a tool for one host, the update was refused, and the tool ran with the sandbox's whole
network — told afterwards. An approval is a limit the user agreed to, not a preference. The run is
refused (`notRunReason: "network-refused"`), the sandbox is restored anyway, the failure is logged
at ERROR, and the checks card says the tool was stopped before it started and that nothing ran
with more access than was agreed to. `networkEnforced` survives as a field only because a future
platform could report success and not mean it.

One limit remains, stated because it is real: the setting is SANDBOX-wide, so while a tool runs
with egress denied nothing else in that sandbox can reach the network either (tool runs are
sequential within a turn, and the timeout is capped at 120s to keep the window short).

**Now VERIFIED (2026-12-05), from E2B's own security page.** This was the open question the whole
feature rested on, since running agent-authored code is only as safe as the boundary around it:

> *"Every E2B sandbox runs in its own Firecracker microVM with its own kernel. Isolation is at the
> hypervisor boundary, not the container or process boundary, which is what makes it safe to run
> untrusted or AI-generated code. Sandboxes never share a kernel, a filesystem, or memory with
> another customer's sandboxes."*

Also stated there, and relevant to two decisions taken here: the platform allows or blocks egress
*"by IP, CIDR, and domain"* — which is why a manifest can name hosts — and it *"blocks cloud
metadata access by default"*. The manifest's own refusal of `169.254.169.254` and
`metadata.google.internal` therefore sits on top of a platform default rather than being the only
thing in the way, which is the right order for a defence nobody should have to get right twice.
E2B also states SOC 2 Type II and HIPAA compliance.

So the isolation question is closed. What remains unmeasured is not the boundary but our own code
against the live client — see §6.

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
read resources from DB                      (the DB is the source of truth)
  -> re-hash and compare to contentHash     (approved describes the ARTIFACT, not a moment)
  -> write to /home/user/.lampcode-skills/<slug>/
  -> write the caller's arguments to scratch/input.json   (NEVER onto a command line)
  -> sandbox.updateNetwork(declared hosts, or deny all)   (enforced, see §2)
  -> sandbox.commands.run(cwd = the tool's dir, { timeoutMs, envs: declared secrets only })
  -> finally: sandbox.updateNetwork({ allowInternetAccess: true })
  -> redact output on the way out, then cap it
```

**Arguments go in a file, never on a command line.** The model supplies them, so interpolating
them into a command is a shell injection with the model as the delivery mechanism — and it would
be invisible to `shell-policy.ts`, which never sees this command. A file has no quoting rules to
get wrong.

**A SELF-TEST GETS NEITHER THE NETWORK NOR THE SECRETS**, whatever the manifest declared. If the
test could reach the host, then "the self-test passed" on the card would be a claim about a third
party's live API rather than about the tool — and it would spend the user's rate limit, and
possibly cause a real side effect, before they had approved anything. If the test could read the
credential, the authoring step would be the first thing to touch it. So what a pass proves is
bounded, and `formatToolRun` prints that bound instead of implying more.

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
| Environment | Nothing is ADDED beyond declared secrets. Not claimed to be empty | E2B's `envs` adds to the sandbox's own environment rather than replacing it, so an empty environment is not something this can promise. The code screen refuses whole-environment enumeration, which is the mitigation that is actually in force |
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

**Built, 2026-12-04:**

1. ✅ `.lampcode-skills/`, and `shell` REFUSED from reaching it (§3, revised)
2. ✅ The manifest shape (`src/agents/tool-manifest.ts`), and resources materialised from the DB
   onto the sandbox — Gap 1 closed
3. ✅ `run_tool` — its own gate (`src/verify/tool-policy.ts`), capped timeout, enforced egress
4. ✅ `author_tool` — write, self-test, **no save without a passing test**
5. ✅ `source: "self-authored"`, hash pinned at save and **re-checked before every run**
6. ✅ `search_tools` instead of a listing (forced by the ceiling)

All of it behind **`SELF_TOOLS_ENABLED`, opt-in and default off** — and opt-in rather than a kill
switch on purpose. It runs code the model wrote, so an operator should say yes once rather than
find out from a changelog; and it costs model turns (author, test, maybe fix, then run) on builds
that may not need it, so a default of on would spend money on every project to benefit a few.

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

---

## 6. What is NOT built, and what each omission costs

Named so that nobody has to read the code to find out.

| Not built | Consequence today |
|---|---|
| The **ephemeral** path of §3.6 | v1 implements only the promoted path: a tool must pass its self-test and be saved before `run_tool` will touch it. Case A still works end to end, because authoring and running happen in the same build. What is missing is the one-off whose test cannot be written. |
| The **approval card and the key field** — BUILT 2026-12-05 | Both were frontend-only gaps, and the first was a defect rather than an omission: a self-authored tool's approval arrives on the same socket event as a write to a connected service, so the card read *"Allow run tool on your sandbox account?"*, claimed the action could not be undone, and folded the limits card behind a "View" link — approval requested with the limits hidden. `tierNote` was dropped by the socket handler as well. Fixed in `WriteApprovalPrompt.tsx` (own heading, the backend's own reason, limits rendered open). `ProjectKeysPanel.tsx` is the key field: names and dates only, a write-only value, an explicit "Replace value of X" on a 409, and no read path at all, because the list endpoint returns no values. |
| A **live run** of a network tool | **Done once, 2026-12-05, and it found the 400 above.** A real build authored a TMDB client, the approval card rendered as designed, the run was attempted and the egress update was refused. Its self-test runs with the internet off by design, so the first real call is still the first proof that a given client works. `scripts/probe-self-tool-sandbox.ts` measures the sandbox's side (egress on a running sandbox, the refusal without the sentinel, a domain in `allowOut` with it, the `tsx` entry) with no LLM and no build — one short sandbox, about a minute. It needs `E2B_API_KEY` and exits without spending anything when there is none. |
| **`npm install`** at author time | A tool may use only what the template ships. Deliberate: a tool that needs a package needs a supply chain, which is a separate decision. |
| A run against a **real sandbox** | The sequence — limit applied before the command, restore in a `finally`, a path outside the tools root refused, a non-zero exit read as a result, a timeout told apart from a crash — is covered against a FAKE sandbox (`src/verify/tool-run-exec.ts`, driven in `scripts/self-tools.test.ts` §19), which is why it lives apart from `e2b-service.ts`. What a fake cannot prove is that the real client behaves as its types say: `updateNetwork` on a running sandbox, an absolute-path `files.write`, and the `tsx` invocation have never executed live. That needs a real build, which is real money. |
| Sharing tools **between users** | Unchanged: a trust-boundary problem, not a feature. |

## 7. Does this design survive a change of sandbox?

Worth asking now rather than after launch, because the approval card's "Internet: no" is not a
label — it is a claim that something enforces it. If the sandbox cannot enforce egress per
sandbox, at run time, the card has to stop making that claim.

Checked against OpenSandbox (Apache-2.0, self-hosted: Docker locally, Kubernetes in production)
on 2026-12-05, from its own `docs/architecture/network/egress.md`:

| Property this design needs | What that project documents |
|---|---|
| Per-sandbox egress policy | Yes — declared at create time as `networkPolicy`, or by the platform |
| Changeable while the sandbox runs | Yes — *"Your policy is set per sandbox and can be mutated at runtime (add, replace, remove by target) through the API the SDKs expose"* |
| Allow by hostname, not just IP | Yes — FQDN rules, wildcards, IP or CIDR, optionally scoped to TCP ports |
| Not bypassable from inside | A sidecar in the sandbox's own network namespace, so *"every outbound packet passes it — no application configuration, and no way around it from inside"*; DNS filtering plus default-deny `nftables` |
| Honest about failure | Stronger than what is relied on here: *"If enforcement cannot be installed, the sidecar exits — it never runs as a no-op"* |
| A TypeScript client | Yes, `@alibaba-group/opensandbox`, alongside Python, Java/Kotlin, C#/.NET and Go |

So the design is not E2B-shaped by accident of one vendor; the property it depends on exists in
at least one other place, and `ToolSandbox` in `src/verify/tool-run-exec.ts` is already the
three-method surface a second implementation would satisfy.

Two things that project's docs say which would have to be handled, not assumed, before any such
move:

- **Pre-warmed pools cannot take a per-request policy.** *"Pre-warmed pods cannot gain a sidecar
  per request — put required controls in the Pool template (per-request `networkPolicy` + pool
  references are rejected)."* This platform keeps sandboxes warm, so a per-tool limit and a warm
  pool are in tension there in a way they are not on the current client.
- **Established connections survive a tightening by default**, unless the policy change asks for
  them to be dropped. A tool that already has a socket open keeps it.

This is a recorded comparison, not a decision. Moving the sandbox is a hosting change with its
own cost (a cluster to run, or a daemon per host), and nothing here is blocked on it.

### Things that would be easy to get wrong later

- **`shell` must stay out of `.lampcode-skills`.** The moment a general command can edit those
  files, the hash stops meaning anything. There is a case for it.
- **A tool's `description` is DATA.** It reaches the system prompt. It is flattened, stripped of
  invisible characters and capped on the way in, and that is not cosmetic.
- **The static code screen is NOT the security boundary** and `formatToolScreen` says so on every
  report, including clean ones. What holds is the sandbox, the enforced egress, the capped
  timeout, the cwd and the path rules.
- **`author_tool` must never resolve a secret name to its value.** Only the runner does, and only
  for a real run.
