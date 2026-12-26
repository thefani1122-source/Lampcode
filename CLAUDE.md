# Lampcode — Project Context

Read this every session. It holds what is TRUE NOW and the rules that stop known mistakes.

**`HISTORY.md` holds the evidence** — every dated measurement, every finding and the reasoning
behind each decision below. It is 160 KB and is **not** loaded automatically. Open it only when
you need the "why" behind something here, or before re-investigating anything that sounds like
it has been looked at before. It almost certainly has.

This split exists because this file reached 2,465 lines and was being read in full at the start
of every session, which cost roughly 40k tokens before any work began.

## What this product is

An AI vibe-coding platform: a user types a prompt and gets a working full-stack web app with a
live preview. Competitors: Lovable, Bolt, Replit. This repo is the **backend**; the frontend is
`vibe-coder-suite`.

## The stack — verified, trust this over any skill file

| Layer | Reality |
|---|---|
| Runtime | **Node ≥22.19.0** — NOT Bun. The floor is a hard one, see bite #13 |
| Framework | Hono (`src/server/index.ts`) |
| Build | tsup → `dist/` |
| Deploy | **Railway** again (new account, $5 credit), Railpack from `main`; `Dockerfile` and `render.yaml` are portable fallbacks |
| LLM | OpenAI-compatible gateway → **Azure AI Foundry**, see below |
| Sandbox | E2B v2 SDK, template `lampcode-vite` (`e2b-template/template.ts` + `build.ts`). Since 2026-12-16 construction goes through `src/preview/sandbox-driver.ts` — a 14-member `SandboxHandle` (12 operations plus `projectDir` and `previewScheme`) — so `e2b-service.ts` no longer imports the `e2b` package, no longer holds `PROJECT_DIR` (that constant was DELETED, not kept as a fallback) and no longer hardcodes the preview scheme. `src/preview/local-driver.ts` is the second driver, on `node:child_process` + `node:fs/promises`, with 58 cases against a real temp directory. `src/preview/driver-selection.ts` is what chooses between them — fail-closed, see "The second surface" below. **It does not materialise a template** — the E2B template is an OS image, not a file set, so `create()` requires a directory that is already a project. Its `updateNetwork` **throws**: see bite #37. |
| Sandbox state | Redis, key `e2b:sandbox:{projectId}` |
| DB | Supabase Postgres + Drizzle |
| Realtime | Socket.IO |
| Frontend repo | React 19 + Vite + TanStack Router, Bun as package manager |

**Deploy is REAL, and this paragraph used to say it was not.** The old text — "there is no
deploy today" — described `src/deploy/pipeline.ts`, deleted 2026-10-11 because every method
returned a hardcoded `success: false`. What replaced it was never recorded here, so the file
claimed for weeks that a working 987-line deploy did not exist. Corrected 2026-12-06. If
something below sounds absent, check the code before believing it.

**Deploy goes to the user's OWN Vercel, never Lampcode's account** — that decision is settled
and implemented. `src/deploy/vercel.ts` detects the shape
(`static | hono | fastapi | vite-fastapi | nextjs`), adds the matching scaffold, uploads through
`callMcpTool`, then **proves the URL answers**: `ok` requires Vercel READY *and* a passing smoke
check, which is the one thing every competitor skips. `src/deploy/smoke.ts` is what does that
proving, and it is imported — by `vercel.ts`.

**There is ONE deploy sequence and two doors into it.** `src/deploy/run-deploy.ts` holds the
gates, their order and the wording of every refusal; `src/agents/tools/deploy-app.ts` (the
`deploy_app` agent tool) and `POST /api/projects/:id/deploy` (the Publish button) are both thin
callers. Put the next door through that module too — a second copy of the security gate is the
kind where one copy gets the fix, and `scripts/deploy-run.test.ts` fails the build if either
caller starts calling `deployToVercel` or the security scan itself.

**The deploy gate FAILS CLOSED, and that is the property to not break.** The scan is re-run on
the exact snapshot about to leave (a build-time verdict describes files that follow-up edits have
already changed), and `runSecurityChecksSafely` reporting `ok: false` is a REFUSAL — an app whose
security status is unknown is never uploaded to a public URL. Same doctrine as the checks card: a
gate that did not run is not a gate that passed.

**The last deploy lives in `projects.settings.lastDeploy`, not in a table.** The numbered SQL
files in `drizzle/` are hand-applied and `meta/_journal.json` only knows about `0000`, so a new
table would need a migration someone has to remember to run — and until they did, the route would
500 on a missing relation. The cost is deliberate: there is no deploy HISTORY, only the most
recent one. If history is wanted, that is a table with a migration, not another field there.

## How a build runs

```
prompt → run-fast-build.ts:runFastBuild()   orchestration, gates, repair loops
       → prompt-builder.ts            system prompt + conditional skills
       → dispatcher.ts → modal-gateway.ts   (OpenAI-compatible; name is historical)
                         ├─ /v1/chat/completions   (its own body)
                         └─ /v1/responses          responses-gateway.ts + responses-transport.ts
                            chosen by LLM_TRANSPORT; shared budget/errors in gateway-shared.ts
       → e2b-service.ts               writes files, starts Vite :5173 / backend :3001
       → repair loops → completion audit → dead-code scan
```

**The agentic harness is the default** (`AGENTIC_BUILD_ENABLED`, true unless set to `"false"`).
The model drives: `glob`, `grep`, `read_file`, `shell`, `write_files`, `edit_file`,
`look_at_page`, `web_fetch`, `web_search`, `read_logs`, `note_finding`, `fetch_reference`,
`find_dead_code`, `find_wiring_gaps`, `review_code`, and since 2026-12-24 `update_plan` and
`research` (a read-only look-up in a fresh context; see the harness section of HISTORY).

**`list_files`, `search_code`, `check_page`, `check_types` and `run_tests` were DELETED as
tools on 2026-12-09, and the first four lines of this section used to name them.** Two reasons,
both measured. The two readers answered from an in-memory snapshot of what *this build* wrote,
so the template's files, every dependency and anything a `shell` command produced were
invisible — on a follow-up edit that is most of the codebase, and the model was told code did
not exist while it sat on disk. The three gates returned a VERDICT: one sentence, no evidence,
nothing to act on. Twelve of the fourteen rows since 2026-11-10 end with `check_page: "fail"`
and the model declaring itself done, and bite 32 is what that costs.

**The three gates themselves are NOT gone, and `build_outcome` is unchanged.** They always ran
server-side regardless of the model's tool calls — the page sweep rides along with every write
(`write-files.ts` → `runPageSweep`) and `build.ts` calls `runTypeCheck`/`runTests` after the
loop. What changed is the AUDIENCE: the gates are the user's receipt, and the model gets raw
evidence instead (`curl` on loopback for a status code, `read_logs`, `npx tsc --noEmit`,
`npx vitest run <file>`, the sweep's own output with the servers' logs attached). The rule that
decided each deletion: a tool returning EVIDENCE stays, a tool returning a VERDICT goes.

**Types are checked INSIDE the loop since 2026-12-23**, at the done-gate beside the test run,
and the nudge quotes the errors. Before, a page with a type error rendered — `next dev` does
not type-check — so the model was told "no errors" and the type check only ran after the loop,
where its repair has no tools. `npm run e2e:web` is where this was measured (HISTORY).

**What the deletion broke, fixed 2026-12-10: the deleted tools were also the only RECORDERS of
`types` and `tests`.** The first build on the new code read `checkTypes: "never"` and
`checkTests: "never"` while the model had run both itself through `shell` and said so. The
type-check repair loop in `build.ts` had been running `runTypeCheck` all along and discarding
the verdict; it records it now, on every attempt so the last reading stands, and never when the
gate was `unavailable`. `tests` had no server-side run at all, so one was added after that loop
— `npx vitest run` in the sandbox, no model money, `none` kept as its own verdict.

**And `none` meant two things until 2026-12-18.** `parseVitestOutput` read test counts only, so
a test file that could not be IMPORTED — which runs no tests and therefore fails none — read as
`none` alone and, beside one working file, as **`passed`**. Measured against vitest 2.1.9: a
collection failure reports `numFailedTests: 0` with an empty `assertionResults`, and shows up
only in `numFailedTestSuites` and the suite's own `status`/`message`. Both are read now, the
file is named as the failure, and a run vitest calls failed while naming nothing is reported as
a failure rather than a pass. `none` now means what it says: nothing failed and nothing was
collected.

**There is no separate planning pass.** `planBuild`, `shouldPlan`, `parsePlan` and
`formatPlanForPrompt` were deleted the same day, with `BUILD_PLANNING_ENABLED` (which by then
had no reader left). The planner planned BLIND — before a single file had been read — and a
failed planner made a GOOD build `partial`, because `planningUnverified` was a term in
`buildIncomplete`. The model plans in its own reasoning inside the loop now, with
`note_finding` to keep a conclusion that would otherwise be compacted away. The notes at the
top of `src/agents/build-planner.ts` and inside `src/build/run-fast-build.ts` hold the full
reasoning; `BuildPlan` stays in `schema.ts` and `plan/ready` in `outcome-projection.ts` so
older rows still read back.

**The three analysers read the DISK, and say what they read** (2026-12-10).
`find_dead_code`, `find_wiring_gaps` and `review_code` went through `analysisFiles(ctx)` — the
build's own RECORD of the project, which on a new build is only what this build wrote. Anything
a `shell` command produced was invisible, so "no dead code" meant "none in the part I held" and
said the first thing: the same defect that got `list_files` and `search_code` deleted the day
before, left behind in the three tools whose output is a conclusion. They go through
`loadAnalysisSource` (`src/agents/analysis-source.ts`) now, which reads the project off the
sandbox and returns a sentence naming the file count and what was excluded. Every one of them
prints that sentence with its answer, because a clean report with no denominator is the one a
model is likeliest to take as proof. It fails soft and never silently — no sandbox means the
in-memory set WITH the sentence saying so.

**The free deterministic checks run INSIDE the tool loop** (2026-12-10).
`deterministicObjection` in `unfinished-gates.ts` runs `findWiringGaps` and `findDeadCode` at
the `break; // model is done` site and puts the findings in the gate nudge, so the model fixes
its own broken wiring while it still has tools — instead of a blind repair dispatch paying for
it after the turn ends (bite 29). An objection is only something that makes the app fail to do
what the user asked: `orphan-endpoint` and `placeholder-text` are excluded because their fix is
a product decision (bite 22), and `unused-import` because spending a round of the owner's money
on tidiness is the wrong trade. It shares `MAX_GATE_NUDGES`, so no new rounds.

**The deterministic repair loops run on BOTH paths**, after the agent finishes — they are gated
on the build's shape, not on the flag. Nothing there is scheduled for deletion. The
fence-parsing fallback protects the agentic path, not the old one; deleting it reintroduces a
fixed bug. (HISTORY: "the repair loops are SHARED".)

## Hosting and provider config — moved off AWS, 2026-11-27

**The AWS account was suspended for security reasons.** That took BOTH the backend host and the
Bedrock gateway with it, so every Bedrock fact below the fold in HISTORY is now history, not
config. MiniMax M2.5 is **not reachable**.

**Azure cannot host this.** The $200 Azure credit is real and usable, but the subscription's
compute quota is **0** and cannot be raised:

| quota | region(s) checked | limit |
|---|---|---|
| `standardBsv2Family` (VM cores) | eastus, eastus2, westus2, centralindia | 0 |
| App Service B1 | eastus | 0 |

Azure rejects the quota-increase request itself — *"not eligible for quota adjustment, consider
upgrading your subscription"* — which Microsoft documents as expected on free/trial offers, and
which it also applies to Container Apps. Do not spend another day on this; it is an offer-level
restriction, not a region or SKU problem.

**So: host elsewhere, spend the Azure credit on the model.** That split is better than it
sounds — the whole $200 goes to inference and evals instead of burning on a box.

### Host — Railway (again), on a new account

The owner opened a second Railway account with $5 of credit, which by his own measurement lasts
him more than a month, and connected `thefani1122-source/Lampcode` to a service named
`lampcode-api` in project `radiant-benevolence`. Builder is **Railpack**, not the Dockerfile:
build `npm ci && npm run build`, start `npm start`, healthcheck `/health`.

First deploy failed — see bite #13. Build and deploy both went green and the **healthcheck**
failed, which looks like networking and was not: the process was dying at boot on Node 20.18.1.

The other hosts were researched and the work is kept, because this is the fourth host in a week:

- **`Dockerfile`** at the repo root — runs on Northflank, Koyeb, Cloud Run, Fly or any VM. This
  is the real insurance; the next migration should be an afternoon.
- **`deploy/NORTHFLANK.md`** — free Sandbox, 2 services + 1 database, $20/mo of resources,
  always on, card verified not charged. The best free option if Railway's credit runs out.
- **`render.yaml`** — no card at all, 512 MB, sleeps after 15 idle minutes.
- `deploy/vm/` — the VM kit, provider-neutral.

Rejected, with the reason, so nobody re-checks them: **Azure** compute quota 0 and unraisable;
**Zeabur** shuts down 31 Dec 2026; **Hugging Face Spaces** now charges for Docker Spaces;
**Back4App** free URLs live 60 minutes per deploy; **Google Cloud** Always Free still needs a
billing account; **Koyeb** scales to zero; **Oracle** no capacity.

**Verified 2026-11-27/28 in a clean container:** `npm run build` succeeds (1.39 MB bundle,
~200 ms); `npm ci --omit=dev` installs 183 packages; on production dependencies only and with
**no environment at all**, the server boots and answers `/health` **200** under Node 20.19.0 and
22. `REQUIRED_VARS` only warns, so a deploy goes green before any secret is filled in — which
also means **a green deploy is not evidence the app is configured**. The ephemeral disk needs no
work: project files already sync to Supabase Storage. **The Docker image has never been built** —
this container has the Docker CLI but no daemon, so the two stages were run by hand.

`/health`'s `commit` reads `GIT_COMMIT` before falling back to `git rev-parse`, because an image
has no `.git`. On Railpack the git fallback works; in a container, pass the build argument.

### Model — Azure AI Foundry, OpenAI-compatible route

```
LLM_PROVIDER_MODE=openai
LLM_ENDPOINT_URL=https://lampcode.openai.azure.com/openai   # ends at /openai, NO trailing slash
LLM_API_KEY=<Foundry resource key, sent as Authorization: Bearer>
LLM_MODEL_NAME=gpt-6-astra          # the DEPLOYMENT name, not the catalogue name
LLM_MAX_OUTPUT_TOKENS=8000
MODAL_REASONING_EFFORT=medium    # production since 2026-12-14; "none" is NOT "off" — bite #16
# LLM_TRANSPORT=auto             # auto|chat|responses. Default auto: try /v1/responses
                                 # (reasoning WITH tools), fall back to chat on a 404.
                                 # "chat" is the rollback. On this transport a configured
                                 # "none" is read as the default effort, not as off.
# LLM_SMALL_MODEL_NAME=gpt-6-luna   # OPTIONAL, off by default — see below
```
**`LLM_SMALL_MODEL_NAME` routes CLOSED QUESTIONS ONLY, and is off unless it is set.** Added
2026-12-06. The eligible agent types live in `src/agents/model-routing.ts` — today only
`classify`, which is the build classifier and the prompt intent pass: each runs as its own
dispatch with no build transcript, returns parsed JSON, and has a retry plus a deterministic
fallback behind it. Thirteen types stay on `LLM_MODEL_NAME` by assertion, `planning`,
`acceptance`, `audit` and `review` among them, and a case FAILS if a new `MODEL_TIERS` key is
added without being classified — so nothing can default into the cheap route. The dispatcher
resolves the model ONCE and uses that name for the request AND the cost, because `MODEL_PRICING`
is an exact lookup that would otherwise misprice the dispatch, the cost guard and the user's
deducted credits. A small model needs its own `MODEL_PRICING` row. The Anthropic path is never
routed: there `MODEL_TIERS` is real.


Both `<resource>.openai.azure.com/openai` and `<resource>.services.ai.azure.com/openai` are
accepted — Microsoft's endpoints page says so outright. The **project** endpoint
(`.../api/projects/<name>`) is NOT this: it serves the Agents SDK, not chat completions.

**Which Azure models can actually call tools here — settled 2026-11-29, the hard way.**

**Do not use the capability table for this.** It marks only `gpt-6.2-astra`, `gpt-6.2-sol` and
`gpt-6.1-sol` as "(Responses API only)", which reads as though `gpt-6-astra` is fine. It is not.
Microsoft's *reasoning* page is the authority and says the opposite:

> For the GPT-6 models the request fails **even when you don't send `reasoning_effort`**, because
> these models don't default to `none`. **Sending `tools` is enough to trigger the error.** […]
> For `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-astra` and `gpt-6.2-sol` it [the Responses API] is
> **the only way** to use function tools. The error message suggests `none`, but these models
> reject it.

| tools work on `/chat/completions` | tools are **Responses-only** |
|---|---|
| `gpt-6-sol`, `gpt-6-luna`, `gpt-6.1-terra`, `gpt-5.6-*` | `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-astra`, `gpt-6.2-sol` |

The left column needs **`reasoning_effort: "none"` on every request that carries `tools`** —
which costs the planning quality reasoning would give, and was the price of this route until
2026-12-12.

**That price is no longer paid, because the other remedy the refusal names is now built.**
`src/agents/responses-gateway.ts` speaks `/v1/responses`, where neither column refuses tools
with reasoning, and `LLM_TRANSPORT` (default **`auto`**) chooses: try Responses, fall back to
Chat Completions on a 404 and remember it for the process. So the right column can run a build
here now, and the left column reasons while it calls tools. `LLM_TRANSPORT=chat` is the
one-variable rollback, no deploy.

**Why this mattered more than the table suggests.** `gpt-6-sol` is in the LEFT column and is
what production runs — and Railway's logs carry *"Provider refused function tools with
reasoning_effort — resending with 'none' and remembering it"* on 2026-12-06 (×2), 12-08 (×2),
12-10 and 12-11. Six dispatches, six days: **every tool-carrying request this product has ever
made reasoned at `none`**, and `MODAL_REASONING_EFFORT` could not change it because the pin is
written from the provider's refusal, not from config. HISTORY, 2026-12-12, has the whole port.

Getting this wrong costs three deploys, because the model reveals it one refusal at a time:
first `max_tokens`, then tools-with-reasoning, then `none` itself. The gateway now answers the
first two and turns the third into a sentence naming the cause and the remedy (bite #16).

Bearer auth is what the gateway already sends, so the provider swap is **config only — no code
change**. Cognitive Services quota is separate from compute quota, which is why Foundry works on
this subscription when App Service does not.

**The route is VERIFIED.** On 2026-11-28 a build against `kimi-k3.1-pro` through this endpoint
answered, streamed, called tools and edited `src/lib/demo-data.ts` — so the path, the Bearer
auth and the SSE parsing are all proven on Foundry. What stopped that build was the deployment's
token-rate quota, not the wiring (bite #14).

**`MODEL_PRICING` now has rows for this family** (added 2026-11-29, Azure's short-context Global
Standard rates). It was deferred while the model was cheap and the run was a test; `gpt-6-astra`
at **$10 in / $50 out** made that untenable, because `DEFAULT_PRICING` is $1/$4 — a TWELFTH of
the real output rate — and `MAX_BUILD_COST_USD=3.0` is enforced against it, so a "$3" build
would have passed roughly **$37** of real spend.

| model | in /1M | out /1M | tool calling on /chat/completions |
|---|---|---|---|
| `gpt-6-astra` ← in use | $10 | $50 | yes |
| `gpt-6.2-astra` | $8 | $40 | **no — Responses API only** |
| `gpt-6-sol` / `gpt-6.1-sol` | $2 | $10 | yes / **no** |
| `gpt-6.1-terra` | $1 | $5 | yes |
| `gpt-6-luna` | $0.10 | $0.50 | yes |
| `kimi-k3.1-pro` | $2.30 | $11.50 | yes |

The key is `LLM_MODEL_NAME.toLowerCase()`, which on Azure is the DEPLOYMENT name — so these rows
only hit while deployments are named after their model, which is Foundry's default. Rename a
deployment and the bill silently halves or doubles. Azure's published cached-input and
cache-write rates are exactly `CACHED_INPUT_RATIO` (1/10) and `CACHE_WRITE_RATIO` (1.25x) of
these for every row, checked against the pricing page, so no explicit `cachedInputPerM` is set.

**On $200, `gpt-6-astra` is the most expensive option that works.** `gpt-6.1-terra` is a tenth
of its output price and `gpt-6-luna` a hundredth, both with unqualified tool calling.

### Rules that cost days to learn — still true, provider-independent

- **The gateway appends the TRANSPORT'S path to `LLM_ENDPOINT_URL`** — `/v1/chat/completions`
  or `/v1/responses` — so the variable must stop one level short or the suffix doubles. Azure's
  OpenAI-compatible routes are `{endpoint}/openai/v1/chat/completions` and
  `{endpoint}/openai/v1/responses`, so the variable ends at `/openai`, no trailing slash, and
  the same value is correct for both. A wrong path can return an envelope with **HTTP 200**,
  which the SSE parser reads as an empty reply and the logs blame on the model.
- **`[stream] loop done: totalChunks=2` means ZERO events parsed** — the generator always emits
  its own trailing `usage`/`done`. Read that number first on an empty reply.
- **A route can be probed with no credential.** A wrong path gives a malformed envelope; the
  right one gives a normal OpenAI-shaped 401.
- **`MODEL_PRICING` is an exact lookup on `LLM_MODEL_NAME`.** A miss falls to `DEFAULT_PRICING`
  with only a warning, mispricing every build and the cost guard with it. Since 2026-12-25 the
  table lives in `src/agents/model-pricing.ts` (no database import, so the terminal reads it),
  and `LLM_PRICE_INPUT_PER_M` / `LLM_PRICE_OUTPUT_PER_M` declare the price of the CONFIGURED
  model, winning over the table; `lampcode doctor` says listed, declared or guessed.
- **`LLM_PROVIDER_MODE=openai` forces every build to this gateway.** Without it the provider is
  chosen PER PLAN, so an admin or paid account silently gets Anthropic. **It also decides which
  credential the boot banner asks for** (2026-12-17): `REQUIRED_VARS` is now the infrastructure
  five, and the model credential comes from `buildPreflight` — `openai`/`auto` wants the three
  `LLM_*` variables, `anthropic` wants `ANTHROPIC_API_KEY`, and the driver decides whether
  `E2B_API_KEY` joins them. Before that the list was fixed, so production was told it was
  missing a key it never reads while nothing checked the three it does.
- **`build_outcome.promptCache` is where prompt caching gets observed.** Added 2026-12-06. The
  gateway always read `prompt_tokens_details.cached_tokens` and `MODEL_PRICING` always priced it
  at a tenth, but nothing reported it, so the one lever that makes a 40-round build affordable
  had never been seen on a real build. `hitRatio: null` means the provider did not report the
  field — NOT that nothing was cached. A compaction rewrites older tool results in place
  (`context-compactor.ts:156`), which breaks the cached prefix from that point, so compactions
  are counted beside the ratio. Whether compaction is a net saving is still unmeasured.

  **First real reading, 2026-12-08** (the invoicing build, 24 rounds): `hitRatio` **0.892** —
  921,618 of 1,033,504 prompt tokens served from cache, across 5 compactions. So caching is
  working, and working well; the earlier worry that it might be broken came from reading
  `null` on rows that predate the field (bite #28). At Azure's 1/10 cached rate that 89% is
  most of the reason a 24-round build costs $0.83 rather than several dollars.
- `MODAL_REASONING_EFFORT=off` means "send no reasoning field". Measured 2026-10-10: `low`
  changed no verdict, cost slightly more, and doubled one task's rounds — **and that reading
  no longer transfers.** It was taken on the pre-Azure provider, and on the chat transport a
  tool-carrying request is pinned to `none` whatever this says (bite #16b), so it never
  measured reasoning BESIDE tools at all. Production is **`medium` since 2026-12-14**, set on
  the owner's instruction with the extra cost accepted, now that `/v1/responses` carries
  reasoning and tools together. What replaces the old "leave it" is a reading from a build on
  the new transport. **The first one, 2026-12-23** (one expense-tracker build on
  `gpt-6-sol`, E2B, effort `medium`): 22 rounds, $0.65 of model cost, 87% of input served
  from cache. One build is a reading, not a verdict; HISTORY has it.

## Current state

- **`WAITLIST_MODE` defaults to true.** Blocks `/api/build/fast` for non-admins and
  `/paddle/config` for everyone. Open the product with `WAITLIST_MODE=false` +
  `VITE_WAITLIST_MODE=false`. Admins bypass the frontend gate via `VITE_ADMIN_EMAILS`, which
  must mirror backend `ADMIN_EMAILS`.
- **Rate limiting is VERIFIED working** (100 req / 60 s, Redis-backed, `app.use("*")`), and a
  forged `X-Forwarded-For` does not reset the bucket. The old note that it is "entirely off" is
  superseded — that was true only while Redis was dead.
- **Redis is alive** and lives in the **`honest-endurance`** Railway project, not next to
  Lampcode. Cross-project traffic goes over the public TCP proxy.
- **`AGENTIC_MAX_TURNS=40`, `MAX_BUILD_COST_USD=3.0` — leave them, but the reason changed.
  Re-measured 2026-12-08 and the old note is now WRONG.** It said the turn cap was binding, on
  one build that hit 40/40 rounds using 4% of the cost ceiling. That held in November: of the
  six builds from 2026-11-12 to 2026-11-21, five hit `rounds: 40` with `turnsExhausted: true`,
  spending $0.42–$0.98. It stopped holding. Across the eight builds from 2026-11-29 to
  2026-12-06, **not one hit either limit** — `rounds` 6–21, `turnsExhausted: false`,
  `budgetExhausted: false` — while spending **$0.32–$0.70 of the $3.00 ceiling, i.e. 11–23%**.
  So **nothing is stopping a build any more except the model saying it is done**
  (`break; // model is done` in the tool loop). Raising the turn cap would change nothing;
  it is not what ends these builds. `check_page: "fail"` on twelve of those fourteen rows
  means the model is declaring itself finished while the evidence says it is not — which
  2026-12-08's nudge (bite #28) is the bounded answer to.

  **An earlier version of this note claimed "cost per round rose about 6×". Delete that
  figure from your head: it was computed from the wrong column.** `usage_usd` is
  `cumulativeCostUsd * USAGE_MARGIN_MULTIPLIER` for the WHOLE build — the plan, criteria
  extraction, the completion audit, review and every repair dispatch, not just the loop's
  rounds — so `usage_usd ÷ rounds` is not a per-round cost and no row holds one. What the
  breakdown does say is that the audit is not the driver (`audit_usd` $0.00–$0.04) and that
  the cost sits in the loop itself. A real per-round figure needs the dispatcher's own
  per-round numbers, which nothing persists yet.

  **And then the paragraph above made the same mistake again.** It said those builds spent
  "$1.26–$2.81 … i.e. 42–94%" of the ceiling — those are `usage_usd` figures, the BILLED
  number at the 4× margin, quoted as if they were spend, in a note whose whole point is that
  `usage_usd` is not spend. Corrected 2026-12-08 against `build_outcome.costUsd`, which is the
  real model cost: the ratio is exactly 4.0 on all ten rows checked
  (3.33/0.83, 1.26/0.32, 1.76/0.44, 1.50/0.37, 2.74/0.69, 2.63/0.66, 2.81/0.70, 1.98/0.49), so
  **a whole build costs roughly $0.30–$0.85 of Azure credit, and the $3.00 ceiling is nowhere
  near binding.** The conclusion the note draws is unchanged and in fact stronger. Read
  `build_outcome.costUsd` for spend; `usage_usd` is what the USER is charged.
- **`QUERY_MAX_COST_USD=0.50` — raised from 0.10 on 2026-12-08, on the owner's instruction.**
  The query path's ceiling (a question, a repo review, a deployment check). 0.10 was an inline
  literal nobody had measured, and this path never wrote `usage_usd`, so every query row from
  2026-11-04 to 2026-12-06 reads 0.00. The money was always deducted — `deductUsage` runs
  per-dispatch in `dispatcher.ts` — so that was a recording gap, not a billing hole, but it was
  the only place a query turn's cost could be read back. The one observation available: the
  casualloom review died on its seventh tool call, so 0.10 buys about seven. Spend goes roughly
  as N² in rounds, so 0.50 is about 16 rounds and 1.00 about 22. **1.00 was rejected because
  `MAX_BUILD_COST_USD` DEFAULTS to 1.0** (production sets 3.0) — a single question allowed to
  cost as much as a whole build on an un-tuned deployment is a pricing mistake, and
  `cost-ceiling.test.ts` now pins the query ceiling at or under half the build default. It is
  recorded now: `usage_usd` on the row plus a `[query] turn cost` line with the cost, the
  ceiling and `budgetExhausted`. Next move comes from those rows, or from the env var, which
  needs no deploy.
  **And the ceiling was never what stopped a question — corrected 2026-12-24.** Every
  non-build dispatch was capped at 3 round trips (`MAX_TOOL_ROUNDTRIPS`), so "0.50 buys about
  16 rounds" described a budget nothing could reach, and the casualloom review's "seventh tool
  call" was the third ROUND. A third round still asking for tools ended the turn with no
  answer — measured on a real project the same day. A question now gets `QUERY_MAX_ROUNDS`
  (16) plus one round to answer in (`roundCap`, `LAST_TOOL_ROUND_NOTE`); the dollar ceiling is
  unchanged. First reading after: 11 tool calls, $0.026, answered.
- **The preview Supabase is ACTIVE again** (checked 2026-10-14: both projects report
  `ACTIVE_HEALTHY`). The older note that it was PAUSED — and that a generated app's server-side
  persistence therefore could not work — is superseded. Free Supabase projects pause themselves
  after inactivity, so re-check rather than assume in either direction.
- **`LLM_PROVIDER_MODE=openai` means an `ANTHROPIC_API_KEY` alone changes nothing.**
  `build.ts` picks the provider BEFORE the key is ever consulted: `openai` → always the Bedrock
  gateway, `anthropic` → always Anthropic, `auto` → per plan (free → Bedrock, paid → Anthropic).
  So switching to Anthropic is two variables, not one. `auto` is the shape the owner described —
  M2.5 for free users, Anthropic for paying ones.

## Things that will bite you

1. **Three Dockerfiles, and only one of them is live for its job.** The root `/Dockerfile`
   builds the BACKEND image for the container host — that one is real. `/e2b.Dockerfile` and
   `/e2b-template/e2b.Dockerfile` are legacy and read by nothing: the sandbox template is built
   from `e2b-template/template.ts` via `Template.build()`, so editing either has no effect.
   **`e2b-template/vite.config.ts` is the same class** (found 2026-12-18): read by nothing, while
   the config the sandbox gets is the `VITE_CONFIG` string in `template.ts` — which, unlike the
   committed file, carries the `/api` proxy of bite 11. All three are KEPT rather than deleted;
   deleting them is a product decision and they should go together. `vite.config.ts` is the one
   exclusion from the typecheck project over that directory, and `e2b-template.test.ts` fails if
   anything starts reading it.
2. **Never generate `src/styles.css`, `vite.config.ts`, `tsconfig.json`, `index.html`,
   `package.json`, `vitest.config.ts`, `vitest.setup.ts`** — the template owns them
   (`BAKED_FILES`). A `dependencies` object in a generated `package.json` IS read and installed;
   everything else there is ignored.
3. **No CMD in the template.** The backend starts Vite itself; a baked CMD causes a port race.
4. **Prompt-vs-reality drift is the #1 bug class here.** The prompt's package lists are
   DERIVED from `template.ts` / `template-nextjs-ubuntu.ts` at runtime, and asserted by
   `scripts/npm-manifest.test.ts`. All three extractor regexes were silently broken until
   2026-11-24 and served a generic fallback that omitted hono, zod, ws, react-router-dom and
   every Radix primitive (HISTORY). Other prompt facts are still hand-written: touch one,
   check the other.
5. **The Python path is real** — FastAPI/uvicorn on :3001, detected from the generated files. Do
   not remove it.
6. **After ANY template build, run `cd e2b-template && npx tsx verify-template.ts`.** A green
   "Template built" has proved nothing twice; a failed build silently leaves the last good image
   serving, which is how `check_page` stayed broken for three weeks. **That command was itself
   broken until 2026-12-18**, which is its own small lesson: it died on
   `ERR_MODULE_NOT_FOUND: Cannot find package 'dotenv'` at line 1, naming neither the key it
   wanted nor a remedy. That directory declares its own `package.json` but runs on the ROOT
   install through `npx tsx` — its lockfile is gitignored and nothing installs there — so
   anything it imports must be declared at the root. `e2b` was; `dotenv` was not. Both are
   cross-asserted against the root's manifest now, because that split manifest produced two
   separate defects in one week.
7. **Node resolves a bare specifier relative to the IMPORTING FILE.** Sandbox-side scripts must
   live in `/home/user/.lampcode-tools`, and a scratch script outside the repo must import
   `undici` by absolute path.
8. **`/health` can answer 200 from the OLD container during a deploy.** It is not a signal that
   a change is live — wait for the host to report the deploy finished before verifying anything
   or starting an eval. Its `commit` field is the real check, and in a container that field is
   only populated if `GIT_COMMIT` was passed as a build argument.
9. **Importing `e2b-service.ts` outside the server process hangs** (it pulls config and Redis.
   The E2B SDK left that list on 2026-12-16 — see the Sandbox row above — but the other two are
   enough, so every rule here is unchanged). `review-units.ts` copies its baked-file list instead,
   guarded by a case that reads the file as TEXT. Two tests read `E2B_PROJECT_DIR` out of
   `sandbox-driver.ts` for the same reason — that module IS import-safe, but a text read beside
   one that cannot be an import keeps the pair consistent.
10. **`selectTemplate` is FAIL-CLOSED, and Next.js is the default build.**
    `DEFAULT_BUILD_FRAMEWORK` is `nextjs`, so most builds ask for the Next.js template — and
    `selectTemplate("nextjs")` **throws** unless `NEXTJS_TEMPLATE_ID` matches
    `^lampcode-nextjs-ubuntu24(-…)?$`. A wrong or empty value fails every default build before a
    sandbox is even created. `selectTemplate("tanstack")` throws unconditionally, so
    `TANSTACK_TEMPLATE_ID` is dead weight wherever it is set. (This supersedes the old note that
    both IDs were ignored.)
11. **The `/api` proxy is a DEV-SERVER feature.** `template.ts` bakes
    `server.proxy['/api'] → localhost:3001` into `vite.config.ts`, so a generated app's
    relative `/api/...` calls work in the preview and **only** there — a production build has no
    dev server and nothing answers them. Fixed 2026-10-11 by routing every call through
    `API_BASE = import.meta.env.VITE_API_URL ?? ''` in the generated `src/lib/api.ts` (unset in
    the preview, so behaviour there is unchanged). If you touch either side, check the other:
    the prompt's `src/lib/api.ts` shape, this proxy, and `wiring.ts`'s `hardcoded-dev-host` rule
    all describe the same contract. The rule itself lives in ONE place —
    `API_BASE_CONTRACT` in `prompt-builder.ts` — and every block that serves a backend
    on :3001 interpolates it. Next.js deliberately does not: its Route Handlers are
    same-origin, so there is no base to point anywhere. `prompt-ceiling.test.ts` asserts
    per shape which side of that line it is on.

12. **The system prompt has a hard ceiling and the biggest build shape sits near it.**
    `MAX_SYSTEM_PROMPT_TOKENS` is 30,000 (93,000 chars) — a CEILING, not the size. Measured
    2026-11-28: Next.js fullstack + auth (the default) is **51,953 chars / ~16,800 tokens**;
    React/Vite + Hono + Supabase + auth is **88,685 / ~28,600**; frontend-only is **53,078 /
    ~17,100**. In every shape the two largest blocks are `REFERENCE MATERIAL — GUIDANCE ONLY`
    (26–39%) and `HOW TO BUILD` (13,781 chars, identical across shapes). Frontend-only costs
    almost as much as a fullstack Next.js build because it still carries the database, RLS and
    tenant-isolation blocks it cannot use — unbilled waste, and the first place to look if
    tokens per request need to come down.

    Nothing is shed or cut on a normal build, and
    it must stay that way: the reference section carries the `database-rls` and
    `supabase-rls` skill bodies, so shedding it routinely costs RLS guidance. Over the
    ceiling, `assembleSystemPrompt` drops the reference section WHOLE and keeps the
    contract — never the other way round, which is what it used to do (HISTORY, 2026-11-24).
    `projectMemory` and `projectManifest` are budgeted (8,000 / 12,000 chars) because both
    are generated here, grow with the project, and are recoverable — unlike the contract.
    If you add prompt text, run `npm test`: `scripts/prompt-ceiling.test.ts` fails when the
    contract is cut OR when an ordinary build starts shedding its reference section.

13. **Node must be ≥22.19.0 as of 2026-12-18, and below 20.19.0 it does not boot at all.**
    The floor moved when `e2b` was bumped from 2.55.0 to 2.68.0 to clear eight npm advisories:
    2.55.0 declared `engines: ">=20.18.1 <21 || >=22"`, and **every release from 2.56.0 onward
    declares `>=22.19.0`** — e2b dropped Node 20. Node 20 is also past end of life. Measured
    first: 2.68.0 imports fine on 20.19.0, `tar@8`/`glob@14` import, and the server still
    answers `/health` 200 there, so nothing breaks today — the floor was raised because the
    supplier has formally dropped the version, not because something failed. Both container
    hosts already install Node 22 (`FROM node:22-slim`, `NODE_VERSION: "22"`), so only the
    declarations were out of step. Seven sites, two of them cross-guarded by cases:
    `package.json` engines, `NODE_FLOOR`, `bin.ts`'s inlined `[22, 19, 0]`, both `ci.yml` jobs,
    `mcp-ci.yml`, and the two host comments. **Proven 2026-12-23: a real build created,
    drove and killed a sandbox on 2.68.0.** Its Node path brings its own `undici` 8, which
    ignores `HTTPS_PROXY` and, on its first request, replaces the dispatcher Node's own fetch
    uses. Fixed 2026-12-24 in `sandbox-driver.ts`: the SDK is handed the proxy
    (`e2bProxyFromEnv`, NO_PROXY honoured) and Node's dispatcher is put back after each
    create and connect (`keepingNodeFetchDispatcher`). With no proxy variable, as on
    Railway, nothing changes. `scripts/e2b-proxy.test.ts` drives the real SDK.

    The original reason still holds underneath, which is why the floor can never go back below
    20.19.0: `e2b` is CommonJS and
    does `require("chalk")`; `chalk@5.6.2` is ESM-only (`"type": "module"`). `require()` of ESM
    was only unflagged in **20.19.0** and **22.12.0**, so on anything older the process dies at
    boot with `ERR_REQUIRE_ESM` before it can listen, and the host reports a *healthcheck*
    failure — which reads like a network problem and is not one. Measured 2026-11-28 against the
    real `dist/` and `node_modules`: 20.18.1 exits 1; 20.19.0 and 22.23.5 both answer `/health`
    200. This cost a Railway deploy. **CI cannot catch it** — `npm test` never loads e2b's CJS
    entry, so the suite is green on a Node that cannot boot the server. The floor is now declared
    in `package.json` engines, the `Dockerfile`, `render.yaml` and both CI workflows; keep them
    in step.

14. **A throttled provider must be waited out, not failed over to.** `MODEL_TIERS` has two
    entries per agent, but on the OpenAI-compatible path both resolve to the SAME deployment
    (the model comes from `LLM_MODEL_NAME`), so the tier loop alone gives a 429 exactly one
    retry. Worse, Azure answers a token-rate 429 with `Retry-After: 3` — honest for a
    REQUEST-rate window, useless for a per-minute TOKEN budget. Measured 2026-11-28 from live
    logs: `delay: 3000` → `build_failed` 7 s later, and `delay: 16000` → `build_failed` 21 s
    later. `RATE_LIMIT` now retries the same endpoint up to `RATE_LIMIT_MAX_ATTEMPTS` times and
    treats the provider's hint as a floor to raise (`RATE_LIMIT_MIN_DELAY_MS`), never a ceiling
    to trust. **A 429 is a wait, not a failure** — if a build dies on one again, check those two
    constants before blaming quota.

15. **On a follow-up edit the framework comes from the FILES, not the classifier.**
    `detectFrameworkFromFiles` (in `framework-selection.ts`, kept out of the build route so its
    cases run without the server graph) decides which contract the next prompt carries: React/
    Vite gets the `API_BASE` rule because its backend is a second origin, Next.js deliberately
    does not. It used to test `app/layout.tsx || next.config.js`, and **the second half was
    dead** — the Ubuntu template writes `next.config.ts`. One missing `app/layout.tsx` and a
    Next.js project silently became "react" on its next edit. It now reads the config file in
    any extension, route-group layouts and pages, a Route Handler, and the `next` dependency.

16. **Reasoning models refuse things, and they name the remedy. Read it, don't guess.**
    Two separate HTTP 400s from `gpt-6-astra`, measured 2026-11-29, and a model raises BOTH —
    so each correction is tracked on its own flag, not on "first attempt only", which is a bug
    that was written and caught before shipping.

    **(a) `max_tokens` is rejected and names its own spelling.** Azure answers
    HTTP 400 `{"param":"max_tokens","code":"unsupported_parameter"}` with *"Use
    'max_completion_tokens' instead."* — measured 2026-11-29 against `gpt-6-astra`, which failed
    five dispatches that way before the model ever saw a request. `modal-gateway.ts` now sends
    the portable spelling first and, on exactly that refusal, swaps to `max_completion_tokens`,
    **remembers it per model for the process**, and resends at once — so it costs one corrected
    request, not a dead build. Deliberately NOT decided from the model name: name-matching is
    the drift this file keeps recording, and the provider already says the answer in a
    machine-readable form. Same shape as `noteImageRejection`.

    **(b) Function tools are refused while reasoning is on, and the suggested escape may not
    exist.** *"Function tools with
    reasoning_effort are not supported for gpt-6-astra in /v1/chat/completions. To function
    tools, use /v1/responses or set reasoning_effort to 'none'."* Of its two remedies only the
    second is ours, so the gateway pins that model to `reasoning_effort: "none"` and resends.
    **`"none"` is not `"off"`**: `off` omits the field and leaves the model's own default effort
    in force, which is exactly what was being refused. `"none"` is a valid
    `MODAL_REASONING_EFFORT` value — note the config default is **`low`**, not `off`, so a
    model that cannot take reasoning with tools fails until told otherwise.

    **This deployment is set to `medium` as of 2026-12-14**, and that only means anything on
    the Responses transport: on `/v1/chat/completions` the pin above overwrites whatever is
    configured on every tool-carrying request, which is the whole reason the other transport
    exists. The variable's value cannot be read back through the Railway connector (names
    only, `valuesRedacted: true`), so the only proof of what a dispatch actually reasoned at
    is a live build's logs.

    **(c) And on four models `none` is itself rejected** — *"does not support 'none' with this
    model. Supported values are: 'low', 'medium', 'high', 'xhigh'"*. Azure's two refusals
    contradict each other, and Microsoft's reasoning page confirms the second one wins: those
    models cannot call tools on this API at all. That is a wall, not a retry, so the gateway
    throws a message naming the model, the cause, and which models to switch to — rather than a
    raw 400 that reads like a config mistake.

17. **The TPM limit is hit by our own pace, not by a small quota — so requests are PACED.**
    Measured 2026-11-29 with Azure's slider at its maximum, 250,000: a build still failed.
    Counting dispatches in the live logs showed bursts of **six requests in twenty-five
    seconds**, each costing roughly **73,000** tokens (system prompt ~17k + compacted
    conversation up to 48k + 8k output reservation) — about **2.3x** the budget. 250,000 fits
    about 3.4 of those a minute; the loop wants six or more.

    `token-budget.ts` now holds a rolling 60-second window and makes each dispatch wait its
    turn, **before** the request, because a 429 only arrives once the window is already spent.
    `LLM_TOKENS_PER_MINUTE` is the deployment's real number (0 disables it, the default, since
    only Azure counts this way) and `AGENTIC_CONTEXT_TOKENS` sets the compaction target that
    was hard-coded at 48,000. Two documented facts drive the arithmetic, neither inferred:

    - **The reservation counts, not the result.** Microsoft: *"If you set max_tokens to 4,000
      and get 200 tokens back, OpenAI and Azure OpenAI still count the 4,000 against your
      limit."* So the output cap is part of the estimate.
    - **The Responses API would NOT fix this.** OpenAI: *"Even when using
      `previous_response_id`, all previous input tokens for responses in the chain are billed
      as input tokens."* Server-side conversation state saves bytes on the wire; the model
      still reads the whole history and the budget still counts it. Moving to Responses buys
      tool-calling on the reasoning models (bite #16), not headroom.

    **What was NOT done, and why.** Trimming the system prompt looked like the third lever and
    is mostly already handled: skill BODIES are loaded conditionally
    (`if (hasDatabaseSecurityIntent) skillsToLoad.add("database-rls")`), and what remains is the
    skill catalogue the model needs in order to call `load_skill` at all. The only real slice
    left is the database and tenant-isolation sections of the security contract on
    frontend-only builds — about 5,000 chars, ~1,200 tokens, roughly 3% of a request — and
    cutting it means a build that later grows a backend loses that guidance. Bad trade; the
    contract stays whole.

18. **Build scratch must not assume `cwd` is writable.** Railway runs the app from a read-only
    `/app`, and both route files hard-coded `join(process.cwd(), "workspace")`. The result was
    `build_failed reason="EACCES: permission denied, mkdir '/app/workspace'"` — **after** the
    model had run, called tools and spent real money, so it failed late and expensively.
    `src/server/workspace-base.ts` now resolves once: `WORKSPACE_BASE` if set, else
    `<cwd>/workspace` **if the directory is actually writable** (checked, not assumed), else
    `<tmpdir>/lampcode-workspace`. Nothing is lost by the fallback — this directory was always
    wiped by a redeploy and project files sync to Supabase Storage.

19. **`AGENTIC_CONTEXT_TOKENS` has a floor, and it is `AGENTIC_KEEP_RECENT_ROUNDS`.** Setting
    the target to 24,000 did almost nothing: the live log read
    `tokensBefore=86754 tokensAfter=82287`, because the compactor keeps the last N tool rounds
    **whole** so the agent retains its working state, and four rounds of tool results are simply
    that big. Every request therefore still cost ~115,000 tokens and the pacer held it ~55 s,
    which looks exactly like a hung build. Both numbers are configurable now; moving the target
    without moving the round count moves nothing.

20. **Context is bounded BY CONSTRUCTION at the tool boundary, not by compaction.** This is the
    permanent fix for everything above, and the reason the others were only mitigations.

    Measured 2026-11-29: **nothing capped tool output** — not `read_file`, `search_code`,
    `read_logs` or `shared.ts`. A 300 KB file came back as 300 KB and entered the conversation
    whole, and `ContextCompactor` **cannot** reach it: it caps older rounds at 1,800 chars and
    leaves the most recent round intact by design, so the agent keeps its working state. One
    large read in the latest round is therefore unbounded, whatever the compaction target says.
    Lowering the target could not fix it; neither could a bigger quota.

    `tool-result-limit.ts` caps every result where it ENTERS the conversation —
    `dispatcher.ts`'s single `resultBlocks.push`, so all 47 tools and any added later. Head and
    tail are both kept (a source file's imports are at the top, a log's point is at the end)
    with a marker naming the tool, the exact characters dropped, and how to re-read. **The
    marker is paid for out of the budget**, so a cap never grows the payload — that invariant
    has its own case.

    Context is now `rounds x results x AGENTIC_TOOL_RESULT_CHARS`, predictable whatever the
    project contains. The three knobs, in the order they bite:
    `AGENTIC_TOOL_RESULT_CHARS` (20,000) → `AGENTIC_KEEP_RECENT_ROUNDS` (the floor under the
    target) → `AGENTIC_CONTEXT_TOKENS` (the target itself).

21. **`@/` does NOT mean the same directory on every template, and the sandbox repair got it
    wrong on the default framework.** Found 2026-12-06 while chasing a log line.

    | framework | `paths` in its template | `@/components/ui/button` resolves to |
    |---|---|---|
    | `nextjs` | `"@/*": ["./*"]` | `components/ui/button` — the project **ROOT** |
    | `react` | `"@/*": ["./src/*"]` | `src/components/ui/button` |
    | `tanstack` | **no alias at all** | nothing — see below |

    Why it mattered: the system prompt tells the model on EVERY framework that
    `@/components/ui/*` is pre-baked and free to import, and
    `template-nextjs-ubuntu.ts` does **not** bake those shadcn wrappers — it installs the
    Radix dependencies and leaves the wrappers to `patchSandboxTypeShims`, which wrote them
    to `src/components/ui/`. On `nextjs`, which is `DEFAULT_BUILD_FRAMEWORK`, that is a
    directory nothing imports. A model doing exactly what the prompt invited produced an
    import that could not resolve. The template's own `lib/utils.ts` is written to
    `/home/user/app/lib/utils.ts` — root-relative — which is the evidence, not a guess.

    The same function also read `${PROJECT_DIR}/index.html` to hide `vite-error-overlay`,
    which Next.js has neither of, so it threw ENOENT and logged
    `[e2b] could not hide the Vite error overlay` on **every** write to most sandboxes. A log
    line that fires on the normal path trains everyone to ignore the log — that noise is what
    led here, and it was the smaller half of the bug.

    `tanstack` is a KNOWN REMAINING GAP, deliberately not guessed at: its template defines no
    `@/` alias and its tsconfig includes only `app/**/*`, so the prompt promises an alias that
    template never defines. `scripts/sandbox-shims.test.ts` derives each expectation from the
    template files themselves, so a template whose alias moves fails the suite before the
    repair can silently write to the wrong place again.

22. **An advisory signal must never be ANDed into a gate — and "advisory" is one step from
    "deleted".** `layoutIssues.length === 0` sat inside a route's `ok`, so a layout note was
    a page failure. Measured with a Playwright harness against the real `inspectLayout` and
    the real rules: an ordinary 5-column data table overflows by **73px at 390px**, and an
    ordinary `max-width: 420px` centred login card measures **390px at a 390px viewport**,
    which the auth rule reads as a form filling the screen. Both are correct markup; both
    failed the gate. Two of the commonest shapes a generated app has, so the damage looked
    systemic rather than like a rule needing a tolerance. It contributed to **zero verified
    successes across 27 builds** from 2026-11-16.

    The precedent was already in the codebase: `wiring.ts` reports `orphan-endpoint` and
    `placeholder-text` without enforcing them, because their fix is a product decision, not a
    defect. Layout is the same kind of signal. So the rule: a check whose fix is a judgement
    call gets a `warn` row, never a `fail`, and never a term in a gate's boolean.

    The second half matters as much. Making something advisory is a sentence away from
    switching it off, so every such change owes **two** cases, not one: the finding must still
    be produced and still reach the owner (`summariseLayoutFindings` → `build_outcome
    .layoutFindings` → a `warn` row), AND a genuine failure beside the same finding must still
    fail. Note also that `layoutFindings` is deliberately NOT reconciled away with
    `pageFailure` when the verdict is not `fail`: advisory findings live on the builds that
    PASS, so folding the two conditions together would discard every one worth reading. There
    is a case asserting exactly that tidy-up stays undone.

23. **"Does not apply" is a THIRD state, and every relaxation of a gate must be unusable as a
    loophole.** The unknown-vs-none doctrine (a gate that did not run is `skip`, never `pass`)
    was being applied to a gate that did not apply at all. An analysis task — "is app mein
    dead code dhoondo", "components ka map banao" — has no page, so `checkPage` read `never`,
    `never` counts as unverified, and such a task could **never** be reported successful. The
    doctrine was right; the gate was wrong to be asked. So `checkPage` has a fourth state,
    `not-applicable`, distinct from `never`, and it does not block a verified success.
    Precedent: `PlanningBuildShape["databaseAccess"]` has carried `not-applicable` separately
    from `unknown` since long before this.

    Anything that relaxes a gate is a new path to a false success, so the rules are:

    * **Absent must mean the gate APPLIES.** A missing field, `null`, the string `"false"`,
      `0`, a classifier outage, an unparsable answer, an older row — every one of them lands
      on "gated". Nothing failing to answer may ever relax a gate; only something actively
      answering, and then only with corroboration.
    * **A label is never sufficient.** `producesApp: false` only takes effect while
      `wroteRenderableSurface(ctx)` is false — read from the files THIS build wrote, not from
      anyone's say-so. Write `src/App.tsx` and the gate returns in the same call. Be broad
      about what counts as a surface: the two mistakes are not symmetric.
    * **Decide before the evidence exists.** The decision comes from the user's prompt, up
      front, and is never recomputed, so it cannot be chosen to suit a verdict already on the
      record. A test asserts the decision site precedes the read site in the file.
    * **Guard every caller, not the obvious one.** The sweep that actually failed on a report
      task was the AUTOMATIC one in `write-files.ts`, not `check_page`.
    * **A gate that does not apply cannot go stale.** `"not-applicable"` is truthy, so
      `noteWrite` counted writes against it, and non-zero staleness sends build.ts's freshness
      pass into `checkRender`, which records a real verdict over the top. Gates come back
      through back doors.
    * **Do not widen the shared type.** Only `checkPage` gained the state, through
      `PageGateOutcome`; `GateOutcome` is untouched, because `checkTypes = "not-applicable"`
      would be nonsense. Widening the shared type would have let a `types` event carry it.

24. **The query path is a product surface too, and it had no memory, no honest status and a
    misleading error.** Reported from the product on 2026-12-06: a repo review ran six
    `github_query` calls and an `ingest_repo`, showed a RED "Checking GitHub", and replied "I
    finished the checks but couldn't write the answer out." The row said `success`. The
    follow-up "ok again try kare" answered "kis cheez ko retry karna hai — preview, koi
    button, ya deployment?" Three faults behind one symptom:

    * **Its whole prompt was `USER MESSAGE: ${prompt}`.** Every prompt opens its own
      `build_sessions` row while the user sees one thread, so history must be per PROJECT, not
      per session, and the user's own text must come from `build_sessions.prompt` — a prompt
      is never written as a message row, so a history built from `build_messages` alone holds
      the replies and not the questions.
    * **The red indicator was the cost guard, not GitHub** — **fixed 2026-12-07, on both
      sides at once.** When `costGuard` trips while `stopReason === "tool_use"`, the pending
      calls are never run; both that site and the round-limit site emitted them as
      `result: "error"`, so the product showed a red cross on a GitHub call that was never
      made. They now emit `result: "cancelled"` with `ok: false` and a reason, through the
      single `emitCancelledToolCalls` helper — two sites emitting the same wrong thing
      independently is how they stayed wrong together. The worse half was invisible: the
      recorder's `ok` DEFAULTS to true (`data["success"] !== false && data["ok"] !== false`),
      and these emits carried neither flag, so **every cancelled call was stored as a
      successful one** — and since 2026-12-07 those rows are read back into later prompts.
      A third wire value and a third client value HAVE TO ship together: the client settles
      a pending row on this event and ignores a value it does not recognise, which leaves
      the row spinning for the rest of the session. Both sides are guarded, each naming the
      other, because neither repository can read the other's source:
      `scripts/tool-result-contract.test.ts` here, `scripts/tool-result-states.test.tsx`
      there.
    * **An empty answer was recorded `success`.** The build path's rule applies here too —
      `completed`, not `success`, when the user got no answer.

    And the standing gap it exposed, **fixed 2026-12-07**: `build_messages` tool rows stored
    the tool's NAME and nothing else — twelve characters, `github_query` — so six successful
    lookups and a repository ingest left no trace and no retry could resume, only pay again.
    Same disease as the page gate before 654e932: verdict recorded, evidence discarded. Tool
    rows now carry `metadata.resultText`, bounded twice: `redactShellOutput` then
    `clipStoredResult` (1,500 chars) at the ONE emit site every tool passes through, and at
    most `STORED_RESULT_ROWS` (20) rows per session, with `resultDropped: true` marking the
    gap exactly as an oversized diff already does. The findings of the most recent prior turn
    — four of them, 400 chars each — travel into the next prompt. **Only the most recent**:
    an older turn describes a repository as it was several turns ago, and a stale reading
    presented as current is worse than none, so `carriedFindings` is set even when the newest
    turn has none. A row carrying only a NAME is still skipped: `github_query` in a prompt is
    not evidence, it is noise shaped like evidence.
25. **An absence has to say why it is there, and `null` cannot say anything.** Same disease as
    bite 24, found in the audit on 2026-12-07. `build_outcome.completionAudit` was written
    `null` for EIGHT structurally different situations — the extractor stating the prompt asks
    for nothing checkable, an empty reply, prose instead of JSON, a reply cut off mid-JSON, a
    shape mismatch, entries with no `text`, the extraction dispatch throwing, and
    `COMPLETION_AUDIT_ENABLED` being off — and the row kept none of them. Three production
    rows (2026-11-16, 2026-11-21, 2026-11-29) carry a null audit and cannot be told apart.
    Note where the reason was: `extractCriteria` had computed one all along and put it in
    `ExtractResult.reason`, which reached `logger.warn` and was then dropped on the floor.
    **If you find yourself writing a reason to a log, ask what reads the log** — nothing here
    does, and a reason that only a human tailing output can see is a reason the product does
    not have. It is now `NoCriteriaReason` (eight members, set by `parseCriteria` itself),
    persisted as `BuildOutcome.auditUnavailable` with the attempt's cost, and shown as the
    card's `requirements` row — needed because `audit: null` left `missing` empty, and an
    empty "what you asked for that is not there" list reads as "everything you asked for is
    there", which is the strongest claim the card makes. `none-stated` is the ONLY member
    that means "nothing to check"; it stops counting as a gap (bite 23's third state) but is
    deliberately NOT given `check_page: "not-applicable"`'s licence to make a build
    `success`, because that gate is cross-checked mechanically by `wroteRenderableSurface`
    and there is no mechanical cross-check for "the user asked for nothing" — the only
    witness is the extractor, which is the thing being relied on. **A relaxation is only as
    trustworthy as the non-model check behind it.**
26. **`parseFloat` on a spend ceiling removes the ceiling.** Both ceilings were read as
    `process.env[X] ? parseFloat(process.env[X]) : fallback`. A value that is not a number
    gives NaN, and the guard that consumes it is `cumulativeUsd + loopCostUsd >= maxUsd` —
    **every comparison against NaN is false**, so `MAX_BUILD_COST_USD=three` does not fail
    loudly and does not fall back: it spends without limit. Zero is the mirror failure and
    reads to a user as the product being broken rather than as a misconfiguration. Both now go
    through `costCeiling` (`src/server/cost-ceiling.ts`), which is its own module precisely so
    it can be tested for this — `Number`, not `parseFloat`, because `parseFloat("3.0 dollars")`
    is 3 and silently accepts a value whose author meant something else. Neither default
    changed. **Any threshold read from the environment needs this treatment**, and the general
    rule is wider than money: a comparison against NaN is always false, so a NaN threshold is
    not a loose limit, it is no limit at all.
27. **A comment can satisfy — or break — a source assertion.** Hit twice in one day, in
    opposite directions. `tool-result-contract.test.ts` checked that the dispatcher emits
    `result: "cancelled"` and read the word out of the helper's own DOCSTRING, so a canary that
    reverted the emit stayed green. `cost-ceiling.test.ts` checked that no ceiling is read with
    `parseFloat` and failed on the comment EXPLAINING that the parseFloat bug is gone. Both
    strip comments before matching, and both assert the stripping works — otherwise the guard
    goes quiet the day the stripping breaks. More generally, when a source assertion refuses to
    go red under a canary, suspect the assertion before the code: of the 25 canaries run on
    2026-12-07, five did not fire first time and **every one was a hole in the test** — a
    comment match, an `aria-label` standing in for visible text, a colour checked where the
    product uses words, a `usageUsd:` that matched the log line instead of the database write,
    and an occurrence count that a doubled multiplier did not change.

    **And the stripper itself can be the hole.** The usual one,
    `src.replace(/\/\*[\s\S]*?\*\//g, "")`, **destroys `build.ts`**: the file carries prompt
    text with glob patterns like `app/**/route.ts` in string literals, so a `/*` inside one
    string pairs with a `*/` thousands of lines later and everything between is eaten.
    Measured 2026-12-08: 361,155 chars became 118,054 and six source assertions went green
    on code that had simply vanished. Strip comments LINE BY LINE — drop a line whose
    trimmed form starts `//`, `/*` or `*` — and assert the stripped source is still roughly
    the size of the original, not merely that stripping happened.

    **Four more on 2026-12-17, all found by canarying suites written the same day**, which
    is what makes the canary worth its cost rather than a formality. The shapes, because
    they recur: an **ordering** assertion that cannot fail, `indexOf(a) < indexOf(b)`, since
    `indexOf` returns −1 for something absent and −1 is less than everything — split it into
    "a exists" AND "a precedes b". A **timing** assertion compared against the wall clock of
    the same call, so a serial pass is trivially ≤ its own elapsed time — give the mock a
    known hold and assert against the hold, plus a second case that the hold was really
    served. A **phrase** match anywhere in a file, satisfied by a doc comment elsewhere
    reading `See "<the phrase>" above` after the block itself was deleted — anchor it to the
    section header at the start of a line. And a **deliverable with no case at all**: the
    one `logger.info` the whole "the cost is observable" argument rests on, which could have
    been deleted in silence. **Ask of every case: what single edit makes this red?** If the
    answer is "none", it is documentation wearing a tick.

    **Four more again, same day, from the terminal surface's own suites.** A value has
    **two routes out** and a leak case covered one: the "no secret is printed" case put the
    secrets only in a resolved config, so a leak written `apply.get(name)` went red while one
    written `process.env[name]` escaped — the secrets go in BOTH now, for the length of the
    case. **File position stopped proving execution order** the moment the functions were
    extracted: `src.indexOf("probeToolchain(…)")` found a DIFFERENT command's call, defined
    earlier in the file, so the assertion passed on any ordering — scope the slice to the
    function, or scan every call site. A canary that removed a per-step deadline produced a
    **HANG rather than a red**, which the project rules call worse than a red, so the hang
    case races its own call against a 3 s sentinel. And under `tsx`, `process.emit("SIGINT")`
    with no VISIBLE listener reaches tsx's own hidden handler in `preflight.cjs`, which calls
    `process.exit(130)` and takes the suite with it — `listenerCount` cannot see it, so a
    synthetic signal needs a sentinel listener of its own, which also closes the vacuity hole
    where `called === 0` passes because the emit did nothing at all.

    **And the canary procedure itself has a rule now, paid for twice in one day: COMMIT THE
    FIX BEFORE CANARYING THE FILE IT LIVES IN.** `git checkout -- <file>` reverts to HEAD, so
    it discards the uncommitted fix along with the canary. The first time, a three-state
    manifest fix vanished and the next full run read 6 failures; the commit that was supposed
    to carry it held only the tests.
28. **A nudge is only as safe as the applicability check behind it — and a missing column may
    mean the feature shipped after the row.** Two halves of the same 2026-12-08 work.

    The model ran `check_page` ITSELF, read `"fail"`, and ended the turn anyway — on twelve
    of the fourteen rows since 2026-11-10, none of which ran out of turns or money. (Past
    tense from 2026-12-09: the TOOL is deleted, the server-side sweep and the nudge are not,
    so the nudge now hands back a verdict the model never asked for — which is why
    `dispatcher.ts` emits a gate event on CHANGE rather than on the tool's name. See "How a
    build runs".) So the
    tool loop now hands the model its own verdict back, **once**, bounded by
    `nudgedForUnfinishedGates`, exactly like the empty-answer nudge already at that `break`.
    The tempting version — "the model may not finish while a gate is failing" — is unbounded,
    and on a build the model cannot fix it spins to the $3.00 ceiling instead of stopping at
    $1.26 while ending just as unverified, because `budgetExhausted` is already one of
    `buildIncomplete`'s terms. Bounded beats forbidden when the downside is the owner's money.

    What took the thought was the exemptions, in `unfinished-gates.ts`: a `"not-applicable"`
    page (bite 23), any `"unavailable"` gate (it could not run, which the model cannot fix),
    a `"none"` test verdict, and a stale **PASS** — `revalidateStaleGates` re-runs that one
    server-side for free, so paying a round for it is paying for a free measurement. A stale
    **FAIL** stays an objection, because revalidation only measures and nobody but the model
    can fix. `check_types` and `run_tests` get **no never-run case at all**: there is no
    applicability check for either and the Python path is real (bite 5), so "you never ran
    check_types" would be a wrong instruction bought with real money. The page's never-run
    case exists only because `pageGateApplies` guards it — and the dispatcher calls that one
    function rather than copying it, which is why `PageGateInputs` was narrowed. **The mirror
    of bite 25: a relaxation is only as trustworthy as the non-model check behind it, and a
    nudge is only as safe as the applicability check behind it.**

    The second half is a mistake made *while* measuring this. `build_outcome.promptCache` read
    null on every row, which was read as "prompt caching is broken" — the lead the whole
    headroom question was about to rest on. It shipped in `af1a81f` on 2026-12-06, so thirteen
    of those fourteen rows **predate the field**. Null meant the measurement did not exist
    yet. That is unknown-vs-none, the doctrine this file is built on, applied to the code and
    missed on its own data. **Before reading a column as a finding, check the commit that
    added it against the row's date.** A `promptCache` key that is ABSENT means the row is
    older than the feature; `hitRatio: null` inside a present key is the real "not reported".

29. **A repair that must return COMPLETE files has to be shown them, an absent file must
    never be faked as empty, and a budget must cover the whole operation rather than its last
    step.** Three findings from one build on 2026-12-08 (HISTORY has the logs).

    * **Shown them.** The orphan/wiring branch of the syntax-and-orphan loop asked for "the
      COMPLETE corrected file for whichever file(s) you change" while sending nothing but a
      list of export names — and it dispatches with **no tools**, so the model could not go
      and read them. It asked the USER to paste the file, into a dispatch no user can answer.
      Its sibling syntax branch had always sent `f.code`. When two branches of one loop build
      one prompt, diff them.
    * **Never faked.** Four sites wrote `allFiles[p] ?? ""`, which fences an EMPTY block for a
      path the record does not hold. A model shown an empty file does not conclude it was
      withheld — it returns a complete replacement written from memory, and the real file is
      gone. `repairFilesBlock` omits such a path and returns `null` when nothing is showable,
      so the caller can skip the dispatch rather than pay for a prompt with no files in it.
      Any arbitrary cap in a repair prompt (`.slice(0, 3)` against 32 broken imports) belongs
      to the CONTEXT BUDGET, which then names what it could not fit.
    * **The whole operation.** `E2B_PREVIEW_TIMEOUT_MS` was a flat 90 s covering boot, writes,
      install and readiness, while `readyPollTimeoutMs` gives `next dev` 90 s for its cold
      compile ALONE. `nextjs` is `DEFAULT_BUILD_FRAMEWORK`, so the default build's preview
      could never come up — and since all three gates need a live sandbox, every gate on that
      build read "not checked". `previewTimeoutMs(framework)` is 180 s / 90 s now, inside
      `POST_BUILD_WAIT_MS`. **And a deadline the other side keeps must be told the budget:**
      the client had two hard-coded `120_000` comparisons and the server sent nothing, so the
      shorter one always won. `emitPreviewLoading` carries `timeoutMs`; the client honours
      only a finite positive number, because a NaN deadline never fires (bite 26) and spins
      for ever. Guarded on both sides, each naming the other.

30. **An empty environment variable used to kill the boot, and the variable did not even
    have to matter.** 2026-12-08, a real outage. `GITHUB_MCP_CLIENT_SECRET` was created on
    Railway with no value — GitHub shows an OAuth app's secret once, so the box gets made
    before the value is in hand. Its schema is `z.string().min(1).optional()`: absent is fine,
    **empty is a violation**. `parseEnv` threw at module load, the process died before it
    could listen, five restarts, and the host reported a **HEALTHCHECK failure** — which reads
    like networking and is not, exactly as in bite #13. An optional variable that only one
    provider's OAuth needs took the whole product down.

    It also hid itself. Railway kept the previous container serving, so the product stayed up
    on the OLD environment and the symptom the owner saw was the feature still reporting
    "MCP OAuth callback is not configured" **after** setting the variables correctly. A
    crashed deploy looks identical to a deploy that has not happened.

    `definedEnv` in `config.ts` now drops any variable whose value is empty or whitespace
    before `safeParse`, so empty means ABSENT — the rule every reader of these values already
    assumed (`ALLOWED_ORIGINS` tests truthiness, `REQUIRED_VARS` counts `""` as missing, and
    `COMPLETION_AUDIT_ENABLED` had already patched `v === ""` into its own transform, which is
    the tell that this had been met before and fixed one field at a time). A kept value is
    passed through byte for byte; only the emptiness decision trims, because trimming a stored
    value silently edits a secret.

    Two things this is NOT. It does not relax validation: a value that is **present and
    wrong** still kills the boot, because that is a typo the owner has to see and boot is the
    only place anything checks it. And it is not only about secrets — **`Number("")` is 0**,
    so before this an empty `PORT` became 0 and failed `.min(1)`, while a coerced number whose
    floor is 0 (`LLM_TOKENS_PER_MINUTE`) would have taken 0 **silently** instead of its
    documented default. That is bite #26's disease in the other direction: there a bad value
    removed a limit, here an empty one replaced a default.

    `scripts/env-empty.test.ts` proves it BEHAVIOURALLY, in both directions — a child process
    booted with a doctored environment, because "the server still starts" cannot be shown by
    reading source. The second direction is the one that matters: the cheap way to pass the
    first is to stop validating at all.

31. **Two correct per-category limits still overflow the ONE limit the provider enforces.**
    2026-12-08, reported from the product: three identical `HTTP 400: Invalid 'tools': array too
    long. Expected an array with maximum length 128, but got an array with length 159`. Nothing
    was broken in the sense of a wrong value — `MAX_MCP_TOOLS = 80` was being honoured, twice.

    That is the bug. `capMcpTools` is called **once per category** in `dispatcher.ts` — once for
    the write proxies, once for the reads — so MCP alone could send 160 while both caps passed.
    Then `REST_WRITE_DEFS`, `GITHUB_WRITE_DEFS` and `VERCEL_WRITE_DEFS` are appended **after**
    that cap, outside it. And nothing ever counted the NATIVE tools at all: `TOOL_DEFINITIONS`
    (12) + `AGENTIC_BUILD_TOOLS` (39) = 51, plus `SELF_AUTHORED_TOOLS` (3) = **54** with
    `SELF_TOOLS_ENABLED`, which production sets. 54 native + 105 MCP = the 159 the provider saw.
    **A per-category cap cannot bound a total**, and the provider counts the array it is handed.

    `fitToolBudget` (`mcp-relevance.ts`) now decides the whole array once, against
    `LLM_MAX_TOOLS` (default **128**, the measured Azure number). The order is not arbitrary:

    * **Natives are never traded away.** They are what the harness IS — drop `write_files` to
      make room for a connected server's 40th tool and the build cannot build. MCP gets
      `max - natives` and the existing relevance ranking spends it.
    * **Natives over the ceiling are returned WHOLE, with `nativeOverflow` set and logged at
      error.** Truncating them would turn a configuration problem into an invented failure
      somewhere else; the provider's own 400 naming the real number is the better outcome.
      Same doctrine as bite 29's "an absent file must never be faked as empty".
    * **Duplicate names are dropped native-first**, because a provider rejects a duplicated
      tool name too, and the native copy is the one with a working implementation behind it.

    Two things worth keeping in view. The limit is **per provider**, not universal — Anthropic
    allows more, so the env var exists to be RAISED there rather than lowered here. And Vercel's
    MCP contributed **zero** of those 159 tools because it was failing with `transport_error`:
    the overflow was measured on a *degraded* connection, and reconnecting it would have made
    the number worse, not better. A limit discovered while a dependency is down is a floor.

32. **A check that cannot say WHY is a check that cannot be acted on — and the browser gate
    could not say why.** 2026-12-08, from a real build. `check_page` kept answering "the route
    was declared but the browser could not be driven to it" and nothing else. The model ran a
    fresh production build, a type check, the suite and a direct browser journey chasing it,
    then wrote: *"No source change would honestly clear that verdict based on the evidence
    available."* It was right. We had thrown the evidence away.

    Three discard sites, all the same disease as bite 25:

    * `render.ts`'s route loop ended `catch (err) { out.unreachable.push(route) }` — the
      exception went nowhere. Worse, that catch wrapped `goto` AND three `evaluate` calls AND
      two layout passes, so a page that opened perfectly and then failed during inspection was
      reported as **unreachable**, which is a specific claim and was simply untrue.
    * `out.fatal` was written by the script and **parsed by nobody**, so a sweep that died
      before it opened anything reported exactly as much as one that worked.
    * `capturePreviewScreenshot` did `try { await p.goto(...) } catch {}` and screenshotted
      anyway — handing the user a picture of a blank tab captioned *"what the app looked like
      when I finished"*.

    The fix that matters most is the cheapest: **a plain HTTP GET of the base URL before
    Chromium launches.** It is the only measurement that separates "nothing is listening on
    this port" from "the browser could not drive the page", and the two have opposite
    remedies — the first is ours, the second may be the app's. Without it every failure
    arrived as one unusable sentence and the model had to guess, expensively. The failure
    summary now says which, and on a dead port tells the model in words not to rewrite working
    files to chase it.

    **And the strongest candidate for the dead port was in the code all along.**
    `sandboxFrameworks` is an in-memory Map, so it is EMPTY after every restart of this
    process while the sandbox keeps running in E2B and is later resumed. Sixteen sites read it
    as `?? "react"`, and `devPort("react")` is **5173** — while `nextjs`, which is
    `DEFAULT_BUILD_FRAMEWORK`, listens on **3000**. So after a redeploy the checker knocked on
    a port with nothing behind it while the dev server logged `GET / 200` the whole time,
    because the server was fine. Redis already held the answer and exactly ONE path
    (resume-on-open) read it back, with a comment naming this very hazard; every other caller
    kept the raw fallback. `resolveFramework` is that one read, made available to all of them.

    **This is NOT confirmed as the cause of that particular build** — and it cannot be, because
    the reason was discarded. That is the point. Both were fixed: the cause becomes visible on
    the next build, and the likeliest cause is gone meanwhile.

    One hypothesis was **measured and rejected** before any of this: that `waitUntil:
    "networkidle"` never settles against a Next.js dev server's HMR connection. Next 16.4.6,
    the pinned version, settles in 1142 ms warm and 672 ms on a cold `.next`, inside the
    12 s budget. It would have been a confident, plausible, wrong fix.

33. **`apply_migration` takes its project from the session SCOPE, and the guard was on the
    wrong door.** Same build, same day: the receipt told the user *"Tables: I could NOT create
    them in your Supabase. The reason it gave:
    `{"error":{"name":"ZodError", … "path":["project_id"] …}}`"*. That is not a reason anyone
    can act on, and nothing in it says the remedy is to pick a project.

    `buildSupabaseMcpUrl` sets `project_ref` only when a `projectRef` is held. Without one the
    remote server is unscoped, asks for `project_id` in the arguments instead, and answers with
    a raw ZodError. `connectSupabaseMcp` already refuses a connection with no project, and its
    own comment records why, dated 2026-10-18 — **but `user_mcp_connections` has six insert
    sites and the other five take a generic provider slug**, so a Supabase connection made
    through the OAuth door carries no projectRef and sails straight past that guard. Bite 23,
    word for word: *guard every caller, not the obvious one.* The guard now sits in
    `applySupabaseSchema`, at the single point of USE, where no new connect door can route
    around it, and it says the token is fine, that no tables were created, and to reconnect and
    choose a project.

34. **A deny-list makes "show this to the customer" the default, and the repair loops wear the
    build agent's own name.** Third of the three faults reported from one build on 2026-12-08,
    and the only one the user could see directly: the chat carried the model's answers to
    prompts the user never saw — *"These files require the project's Supabase SSR dependency"*,
    *"The three named imports are unused in the file contents you supplied"*, and worst,
    *"No files need changing, so there are no corrected files to return"* at the end of a build
    that had in fact succeeded, which reads as the builder saying it did nothing.

    Those are replies to build.ts's internal repair dispatches. `narrate()` in
    `stream-handler.ts` was gated on `agentType` alone — and **every one of the seven repair
    loops dispatches as `agentType: "frontend"`, identical to the build**. The only field that
    tells them apart is `usageCategory`, which the gate never saw and which the stream handler
    was not even given. So a gate that had been carefully maintained for two years could not
    see the dispatches it most needed to.

    The fix is an ALLOW-LIST (`NARRATING_USAGE_CATEGORIES`, today just `"build"`) ANDed with the
    existing agentType deny-list, and the direction is the whole point. Read
    `SILENT_AGENT_TYPES`'s own comment: `planning` was added to it only after it put
    `{ "summary": ...` in front of every user, which is a list being patched one entry at a
    time — the same tell as bite 30. With a deny-list, the eighth repair loop narrates to
    customers until someone notices; with an allow-list it is silent until someone decides
    otherwise, and the failure mode flips from "internal chatter leaked into the product" to
    "some prose was not shown". `UsageCategory` is a closed pg enum, so the members are
    enumerable and `stream-narration.test.ts` drives **all seven**, not a sample.

    Two details worth keeping. `usageCategory` is a **required** field on
    `handleAgentStream`'s options, not optional — an absent value would be a third state
    nobody chose, and typecheck now makes every caller say which kind of dispatch it is
    running. And the suite's second direction matters more than the first: the cheap way to
    pass "no repair prose reaches the chat" is to stop narrating at all, which would take the
    live build commentary — the product's most visible feature — down with it, so a case
    asserts the build still speaks. Canary check: five reverts, all five red, including one
    that left the gate present **only inside a comment** (bite 27).

35. **The model had no way to write anything down, and a gate that reports a verdict without
    its evidence gets guessed at.** 2026-12-08, the owner's question: *"check page ke bharose
    nahi baith sakte… yaadasht kiun kat rahi hai"*. Both halves are about the same thing —
    what the agent is allowed to KNOW.

    **Notes (`build-notes.ts`, the `note_finding` tool).** `ContextCompactor` caps every tool
    result older than `AGENTIC_KEEP_RECENT_ROUNDS` at 1,800 chars and 900 under pressure, so
    requests fit Azure's 250,000-token minute (bite 17). Correct for OUTPUT — a file can be
    read again — and wrong for a CONCLUSION: what the model worked out in round 3 could not
    reach round 20, and it had nowhere to put it. The engineering-memory tools it is offered
    (`search_engineering_decisions`, `get_symbol_history`) are **read-only**; the only writer
    runs after the dispatch is over, with the rationale field literally reading *"no separate
    design rationale was emitted."*

    A note is emitted as a **text block** in the round's user message, and that placement is
    the entire mechanism rather than a detail: `compactMessage` rewrites `tool_result` blocks
    and replaces `image` blocks and **touches nothing else**, so text is out of reach BY
    CONSTRUCTION — nobody can lower a knob and erase a finding. A case asserts the compactor
    still concerns itself with exactly those three block types, because the day a fourth
    appears the durability argument has to be re-made rather than assumed.

    Three things that look cosmetic and are not. Notes drain **after** the tool loop, not
    beside each call: Anthropic requires every `tool_result` at the START of a user message,
    so a note between two results is invalid there while working fine on the OpenAI-compatible
    gateway production runs — the first draft had exactly that bug, which would have shipped
    and broken the day a paid plan routed to Anthropic. They are appended **once, in place**
    rather than restated per round, because a block rebuilt at the end of each request breaks
    the cached prefix from its position on, and that prefix served 89.2% of input tokens. And
    the two caps fail in **opposite** directions: over `NOTE_MAX_CHARS` a note is kept and
    clipped with the dropped count named; over `NOTE_MAX_COUNT` it is **refused**, because
    clipping cannot help and silently dropping the 31st note is the discard disease this
    exists to end (bite 25).

    **Evidence with the verdict (`runPageSweep`).** A failing sweep now carries the dev
    server's and backend's own output — raw, tail-bounded, failure-only. "The model can just
    call `read_logs`" was the old answer and bite 32 is the counter-example: it ran a
    production build, a type check, the suite and a browser journey, then wrote *"No source
    change would honestly clear that verdict based on the evidence available."* A gate that
    makes the model go and FIND the evidence forces it to decide what to look at before it
    knows what went wrong. Servers that logged **nothing** is reported as itself, not omitted
    — silence from something that logs every request is what a dead port looks like from here.

    **And the nudge is now two, not one** (`MAX_GATE_NUDGES`). One can be answered by
    repeating that the work is complete, which leaves the recorded verdict red. The second
    does not ask again — it asks for what was measured and why it cannot be cleared, and
    accepts that as an answer. Still bounded, for bite 28's reason: *"may not finish while a
    gate is failing"* spends the ceiling on a build nobody can fix and ends just as unverified.
    `unfinished-gates.test.ts`'s three bound cases named the old boolean and went red on a
    change that kept every property they protected — **the fourth time this month a case
    pinned HOW instead of WHAT.** Rewritten to the property: the bound is a small finite
    number, it advances before the loop goes round, the round cap still applies.

    Canaries: nine reverts, nine red. `npm test` 0, typecheck 0, build 0.

36. **`page.evaluate()` takes ONE argument, and the page gate passed four for a month — so a
    remedy nobody can carry out, and a measurement nobody records, are both the same bug.**
    2026-12-10, from a real build (`build_sessions` 88b79822). Four findings, one day; HISTORY
    has the row, the dates and the end-to-end measurement.

    **The page gate.** `render.ts`'s content inspection called
    `page.evaluate(fn, a, b, c, d)`. Playwright throws *"Too many arguments. If you need to
    pass more than 1 argument to the function wrap them in an object."* before the callback
    runs, the throw landed in the route catch, and the route was reported **unreachable**. The
    three-argument form shipped 2026-11-08 and the fourth argument 2026-11-12 — **the exact
    dates this file already blamed for "twelve of the fourteen rows since 2026-11-10 end with
    `check_page: "fail"`" and "zero verified successes across 27 builds".** Measured against the
    real Chromium here: fixed → `unreachable: []` with text and both viewports read; the old
    form → `unreachable: ["/"]` with that sentence. Both pre-flights answered 200, so the dead
    port bite 32 suspected was never it — and bite 32's two halves, the pre-flight GET and the
    preserved exception, are the only reason the cause was readable at all.
    `scripts/page-evaluate-args.test.ts` now counts the top-level arguments of EVERY
    `.evaluate(` call in `src/**` and `e2b-template/*.ts` and fails on more than two. It is
    static on purpose: `playwright` is not a dependency of this repo, so a behavioural case
    would fail CI on a machine with no browser.

    **The Supabase connection.** Bite 33's refusal tells the user to reconnect and choose a
    project. The owner did, twice, and the row came back with `meta` of exactly `{url, auth}`
    and no ref — because five of the six insert sites take a generic provider slug and **none of
    them asks Supabase anything**. A remedy the product cannot carry out is not a remedy.
    `resolveSupabaseProjectRef` asks `list_projects` on the unscoped session and
    `getUserSupabaseMcpAuth` — the read every door goes through — resolves and **writes the ref
    back**, so it is paid for once. Several projects are not guessed between; `projectRefProblem`
    gives each state a sentence saying what to do.

    **The preview env.** `writePreviewEnv` wrote `VITE_*` and the unprefixed server pair, never
    `NEXT_PUBLIC_*` — while `nextjs` is `DEFAULT_BUILD_FRAMEWORK` and the prompt tells every
    Next.js build to read exactly those two names. `NEXT_PUBLIC_` is the only way Next.js
    exposes a value to the browser, so a model obeying the contract got an app that could not
    see its own database and honestly rendered a "connect Supabase" card. Bite 4, on the default
    framework. Both spellings are written now, for every framework: an unread variable costs
    nothing, a missing one costs the build.

    **And "connected" meant two different things in one build.**
    `getUserSupabasePreviewCreds` returned `anonKey: ""` rather than null when it knew the
    project but could not read a key. Non-null means "connected with credentials" everywhere
    upstream — it is what made `databaseConnected: true` on that row — while `writePreviewEnv`
    tests `if (url && anon)` and wrote nothing, silently. A credential that cannot authenticate
    is not a credential.

37. **A no-op is honest when the substrate never promised the thing, and a LIE when it
    promised and cannot deliver.** The rule that decided every operation in
    `src/preview/local-driver.ts`, the second sandbox driver (2026-12-16).

    `setTimeout` extends a remote lease and `pause` stops an hourly bill; a local directory has
    neither, so both resolve and nothing is lost. **`updateNetwork` THROWS**, because it applies
    a limit the USER APPROVED. `src/verify/tool-run-exec.ts` has been fail-closed around it since
    the 2026-12-05 incident — a tool approved for `api.themoviedb.org` ran with the sandbox's
    full network — and its comment states the doctrine: *an approval is a limit the user agreed
    to, not a preference; if it cannot be applied, the honest outcome is that nothing runs.* So
    the hole was already shut and the only thing a new driver had to do was **not lie to it**. A
    driver that resolved there would type-check, pass a smoke test, show a green preview, and
    hand every approved-and-limited tool the user's whole network. Canary: typecheck passes,
    three cases red.

    Two more of the same shape. A **non-zero exit throws**, in a form `isCommandExit` recognises,
    because E2B does and two catch sites read `stdout`/`exitCode` off the error — returning the
    failure instead makes both read success, i.e. a `tsc` run with twenty errors reported as a
    clean type check. And **file access is contained to the project directory**: E2B does not
    need that because the container is the blast radius, but here it is the user's own machine,
    and this layer must not rely on the tool layer above it refusing `..` (bite 23).

    **Removing a name silently disarms every negative assertion that mentions it.** Deleting
    `PROJECT_DIR` turned `!service.includes('… ${PROJECT_DIR}/src/${relPath} …')` into a check
    that could not fail whatever the code did. Worse than a red, because a red gets looked at.
    Grep for the name across every test when you remove one.

    **And a vacuous case can look like a passing canary.** A canary that changed
    `opts.timeoutMs ?? 60_000` to `||` produced ZERO reds: the case ran `sleep 0.4` with
    `timeoutMs: 0`, and `|| 60_000` turns the zero into sixty seconds, so it survived either way.
    The only distinguishing command runs over a minute. The behavioural case is kept and
    **relabelled weak in its own name**, and the property is pinned at the source beside the
    reason. Bite 27, fifth or sixth time: when a case will not go red under a canary, suspect the
    case.

## The second and third surfaces — a terminal (2026-12-17) and a window (2026-12-18)

The product was a browser-only surface whose build loop reached straight for a
WebSocket, a Postgres and E2B. It now runs from a terminal on the user's own
machine as well, and **the tool loop, the tools, the gates and the gateway are
one copy across both** — there is no second LOOP, which is the only reason
this does not become bite 4 at scale.

**There IS a second ENTRY since 2026-12-21, and the paragraph above used to say
there was not.** On `--driver local` (the CLI's default) a turn runs
`src/build/run-local-agent.ts`, not `runFastBuild`: `runFastBuild` is an app
generator (classifier, template, repair loops, preview) and every one of those
stages is wrong inside a repository the user already has. The local agent
calls the SAME dispatcher with agent type `local_agent`, its own prompt, a
repository map (`src/agents/repo-map.ts`) and the allow-list in
`src/agents/local-agent-tools.ts`. `scripts/local-agent.test.ts` fails if the
entry imports the classifier, planner, template or the build loop. `--driver
e2b` still runs `runFastBuild`. HISTORY, 2026-12-21, has the reasoning.

Three seams made that possible, and all three share one shape — a module-level
registry with a `setX(impl)` that returns a `restore()`, and an `x()` the
callers use. Nothing imports a concrete implementation across a seam.

| Seam | Interface | Browser implementation | Terminal implementation |
|---|---|---|---|
| `src/preview/sandbox-driver.ts` | `SandboxHandle`, 14 members | E2B v2 | `local-driver.ts` |
| `src/websocket/build-reporter.ts` | `BuildReporter` | `WebSocketServer` | `TerminalReporter`; the window uses the web's `WebSocketServer` through `lampcode serve` |
| `src/server/build-store.ts` | `BuildStore`, 17 operations | Drizzle + Postgres | the SAME Drizzle store, over PGlite (2026-12-25) |
| `src/agents/skill-library.ts` (2026-12-24) | `SkillLibrary` — installed skills and plugins | Postgres `user_skills`/`user_plugins`, read by the handlers when nothing is registered | `src/cli/local-skill-library.ts`, `~/.lampcode/skills` and `~/.lampcode/plugins`; only `src/cli/` installs it |
| `src/agents/usage-ledger.ts` (2026-12-21) | `UsageLedger` — task rows, credit deduction, and `billsLampcode` (whether the waitlist and budget gates apply) | `databaseLedger`, the default when nothing is registered | `unrecordedLedger`, or `localDatabaseLedger` under `lampcode serve`; only `src/cli/` may install either, or the server stops charging |
| `src/db/client.ts` `setDatabase`, `src/auth/token-verifier.ts`, `src/build/turn-runner.ts`, `src/websocket/event-buffer.ts` (2026-12-25) | the database, who a token belongs to, what `/api/build/fast` runs, where a build's events wait for a late client | `DATABASE_URL`, Supabase, `runFastBuild`, Redis | `lampcode serve` only: PGlite in `<project>/.lampcode/db`, a per-launch token, `runLocalAgent`, memory |

**The terminal's logs are in `~/.lampcode/logs/`, not on the screen** (2026-12-21,
M5). `bin.ts` routes pino and `console.*` to one file per invocation before
`main` is imported; `LAMPCODE_DEBUG=1` puts them back on the terminal. A failed
build prints the path. HISTORY, "phase 2, M5".

**Where a folder's records live, and why there is ONE store (2026-12-25).**
Lampcode keeps nothing of its own in the person's folder. The database, undo
copies, findings, unfinished work and scratch files live in
`~/.lampcode/projects/<folder-name>-<12 hex of sha256(path)>/`
(`src/preview/project-state.ts`), the way Claude Code keeps its records in
`~/.claude/projects`. A moved or renamed folder starts a new record, which
`recordLimitations()` says. An older `<folder>/.lampcode/` is moved out once,
on the first command that needs records: never overwriting a destination,
never moving what Lampcode did not write (skills, a LAMPCODE.md), never while
a live process holds its database; the folder is removed only if nothing but
Lampcode's own `.gitignore` is left. Its old JSON records are kept under
`legacy-records/`, not read and not thrown away.

The terminal and the window's engine open the SAME PGlite database through the
web's Drizzle `BuildStore` (`src/cli/project-records.ts`), so a turn taken in
one is history in the other — `npm run e2e:serve` proves it with a terminal
turn first. The JSON store (`local-build-store.ts`) and `--store` were DELETED:
two stores is the doubling this file keeps recording. PGlite is one process at
a time, so a second opener — another process OR this one — is refused with
`LocalDatabaseBusyError` naming the holder, before anything is spent. The cost
is a ~40 MB database per folder and a 4 s first open (~0.7 s after).

### The CLI

`src/cli/bin.ts` is the entry (`"bin": { "lampcode": "dist/bin.js" }`), and it
has **zero static imports** — on purpose. The Node floor is bite 13: below
20.19.0 the process dies at boot with `ERR_REQUIRE_ESM` before it can print
anything, so the floor check must run before any import that could trigger it.
The floor is therefore inlined as a literal `[22, 19, 0]` (22.19.0 since
2026-12-18, see bite 13), with a case
asserting it equals `NODE_FLOOR` and that `process.exit(1)` both exists and
precedes the dynamic import.

`npm run build` is **two sequential tsup passes, and only the FIRST cleans**.
Two passes write into one directory, so whoever cleans decides what survives:
pass 1 cleans (without it `dist/` grows a fresh ~1.7 MB hashed chunk every
build — three generations were sitting there), and pass 2 must not, because it
would delete `dist/index.js`, which `npm start`, the Dockerfile `CMD` and every
host start command name. `clean: true` in `tsup.config.ts` is the same deletion
through another door, since it applies to both passes. All three are guarded in
`scripts/cli.test.ts`. A single pass with
two entries from different directories makes tsup mirror the source tree, so
`dist/index.js` becomes `dist/server/index.js` — and `npm start`, the
`Dockerfile` `CMD` and every host start command name `dist/index.js`. The npm
script passes its entry on the command line, which **overrides**
`tsup.config.ts`'s `entry` field; that is why the field still reads
`["src/server/index.ts"]` and says so in a comment.

Commands today: `lampcode doctor` (toolchain, identity, driver, records,
configuration, preflight — and it deliberately does **not** create the record
directory), `lampcode build "<prompt>"`, `lampcode config` (what was resolved
and from where), `lampcode session` (the interactive loop), `lampcode undo
[force]` (reverse the last turn's file changes, since 2026-12-21 — see "Undo
and approvals" below), `lampcode mcp [approve <name|all>]` (the user's own
MCP servers, since 2026-12-22 — see "MCP on this machine" below),
`lampcode skills` and `lampcode memory` (read only, 2026-12-24; `/skills` and
`/memory` in a session say the same),
and `lampcode serve` (2026-12-25, `--port`, `--ui`; see "One UI everywhere"
below). **Bare
`lampcode` is `session`, not `help`** — a coding agent you have to pass a
prompt to on every turn is a different product from one you talk to, and
`--help`/`-h` still wins over everything. Value flags `--dir`,
`--driver local|e2b`, and `--port` / `--ui` for `serve` only; boolean flags `--color` / `--no-color`,
`--yes`, `--help`/`-h`, `--version`/`-v`. An unknown flag is a REFUSAL naming
it, never an ignore, and a value flag followed by another flag is refused
rather than swallowing it — `--dir --driver local` would otherwise set the
directory to `"--driver"`.

**Driver selection is fail-closed.** Absent, empty or whitespace gives `e2b` on
the server and **`local` in the CLI** (`CLI_DEFAULT_DRIVER`, since 2026-12-21);
anything else **throws** `UnknownDriverError` naming the value and where it
came from. `local` with no project directory throws rather than defaulting to
`process.cwd()` — a silent default there writes a build into whatever
directory the user happened to be standing in.

**`toolchain.ts` separates `missing` from `unavailable`.** `ENOENT` is
missing; a non-zero exit, a timeout or EACCES is `unavailable` **with the
reason**, because "git is not installed" and "git is installed and broken"
have different remedies. Versions are compared numerically — `"20.9.0" >
"20.19.0"` is true as strings, which is the floor check failing open.
`installDependencies` requires exit 0 **and** `node_modules` on disk.

**A terminal reads its settings from three places, and a value is never
printed back.** `src/cli/config.ts` resolves shell environment > `<project>/.env`
> `~/.lampcode/config.json`, filling only names that are ABSENT — where absent
includes empty and whitespace, because bite 30's rule has to hold in both
directions or a `.env` silently loses to an empty shell variable. The `.env`
parser works LINE BY LINE (bite 27): it accepts `export KEY=value`, splits at
the FIRST `=`, strips matching quotes, does **no** interpolation, and
deliberately does **not** strip an inline `#` — a value containing one is kept
whole, because truncating it yields a credential that is present and does not
authenticate, which is bite 36's `anonKey: ""` in another costume. A malformed
line is REPORTED with its number, never dropped, and a file that exists but
cannot be read is `damaged`, not `absent` (bite 25). `lampcode config` prints
**names and sources only, never a value**, and there is deliberately **no
`config set`**: a secret on a command line lands in shell history. Loose file
permissions are WARNED about (`chmod 600 …`) and never enforced.

**Ctrl-C answers, because the alternative is a billing VM left behind.**
`src/cli/interrupt.ts` registers cleanup steps that run in REVERSE
registration order, each with a REQUIRED `ifUnfinished` sentence — the field is
not optional, so a step cannot be added without saying what the user must do
by hand if it fails. The build registers two: mark the build interrupted in
the store, and stop the sandbox. The e2b remedy names the real cost — *the
sandbox may still be RUNNING AND BILLING until its own 30-minute idle timeout*
— and the local one names `lsof -i :5173`. Every step is bounded twice (per
step and in total); a step that hangs is reported `timed-out` **with** its
remedy rather than holding the terminal. A second Ctrl-C exits at once, naming
everything that may not have been stopped. Exit code is 130 (128 + SIGINT).

**The session is where a second prompt is a second turn.** `src/cli/session.ts`
holds the loop; identity is re-minted per turn (a new `sessionId`, the same
`projectId`/`userId`), so follow-up edits land on the same project. Three
properties are pinned because each one is money: an unrecognised `/command` is
REFUSED and explicitly **not** sent as a build prompt (`/home/me/project look
at this` must not become a paid build on a guess); a build that fails, or
throws, keeps the session OPEN; and a non-TTY invocation is refused with exit
2 rather than reading a prompt from a pipe. The banner says outright that a
prompt is a real build that spends real money, and that Ctrl-C during a build
ends the session.

**That last sentence was FALSE until 2026-12-21**, measured in a pty: readline
leaves the terminal in raw mode while paused, so Ctrl-C during a session build
was a byte in a paused stream rather than a signal — no interrupt handler ran,
and the `^C` then closed the session the moment the prompt came back. The
session now puts the terminal in cooked mode for the length of a build and
back to raw before readline resumes; `turn-undo.test.ts` pins the order.

**Undo and approvals (2026-12-21, phase 2 M3).** On the local driver every
change the agent makes to the user's folder — through `write_files`,
`edit_file`, `delete_file` — is written to the folder's `checkpoints/` (outside it, see above)
by `src/preview/turn-journal.ts` BEFORE it reaches the file, and a change
whose record cannot be saved is NOT made. Shell commands that may change the
folder are recorded before they run, and undo names them as not reversed.
`/undo` and `lampcode undo` restore the last turn and are all-or-nothing: a
file edited since the turn refuses the whole undo, naming it, unless `force`.
A damaged or tampered record is refused, never read as "nothing to undo". It
is a journal and **not git** on purpose: every git mechanism touches the
user's branch, index or stash, and `stash create` misses untracked files.
Copies of the user's files never enter their folder, so nothing needs
keeping out of their git. Approval-tier shell commands are answered from the
terminal by `src/cli/approvals.ts`: `[y/N]` on a TTY (Enter is no, no answer
by the deadline is no), `--yes` allows and still prints each one — except an
action the pipeline marks possibly irreversible (`tier: "strong-approval"`, a
connector's delete or rollback), which `--yes` never approves — and with no
terminal the answer is no AT ONCE — before, every `npm install` waited out the
two-minute timeout and was then refused. A REFUSED command never reaches an
approval, so `--yes` cannot reach it. **`ask_user` is offered locally since
2026-12-25** and answered in the SAME queue as approvals
(`createApprover().onQuestionAsked`): a TTY lists the options and hands the
model the chosen LABEL; with no terminal the answer is nothing at once, and
`--yes` is never an answer to a question. The window's card used to stringify
option objects — every button read `[object Object]` (`ask-user-surfaces.test.ts`).

**Memory (2026-12-22, phase 2 M6; LAMPCODE.md 2026-12-25).** Every local turn
is handed its instructions — `LAMPCODE.md` works the way `CLAUDE.md` does for
Claude Code: the person's own `~/.lampcode/LAMPCODE.md`, then each parent
folder's inside the same git repository, then the folder's `LAMPCODE.md`,
`.lampcode/LAMPCODE.md` and `AGENTS.md`, with `@path` imports five deep,
contained to the repository (or `~/.lampcode`) and a missing one named;
12,000 chars, clips named, links out never followed. **`CLAUDE.md` is NOT
read** — it is another product's file — and neither is `.claude/skills`. Then
the findings earlier turns wrote with `note_finding`, kept in the folder's
`memory/findings.json` — redacted, at most 40, marked as
possibly stale. A damaged file is reported and never overwritten; `/undo`
forgets the reversed turn's findings; `/memory` and `/forget` in the session.
`src/agents/project-memory.ts`; HISTORY, "phase 2, M6".

**Running, seeing and planning (2026-12-22, P1).** The local agent can build
something from an empty folder in any toolchain the machine has, not only a
Next.js template. `start_process` / `process_output` / `stop_process`
(`src/agents/tools/processes.ts`) run servers and games in the background under
the SAME shell policy and approval flow as `shell` (`askForCommandApproval`);
at most four, output tail-bounded and redacted, still-running ones named at the
end of every turn and stopped by a one-shot `lampcode build`. `update_plan`
keeps a checklist the terminal prints. A local turn gets **60 rounds** unless
`AGENTIC_MAX_TURNS` is set (the config default of 12 is a web number), and a
turn cut short or ending with steps open leaves
`memory/unfinished.json` — the request, the plan, the files — which
the next turn is handed and whose plan it restores, so "continue" resumes
(`src/agents/unfinished-work.ts`, 2026-12-24). `shell` takes `timeout_seconds` (120 s
default locally, cap 600) and a timeout is REPORTED as one. The local driver
runs every command in its own process group: a deadline kills the group, and
every live group is killed when Lampcode exits — detached groups would
otherwise outlive it. `web_fetch` reads over HTTPS through `secureMcpFetch` on
this surface. The process tools and `view_image` are `LOCAL_ONLY_TOOLS`,
offered to `local_agent` alone; `update_plan` moved to the web build as well on
2026-12-24; `LOCAL_TOOL_DESCRIPTIONS` replaces web wording where the terminal's differs.
Not done: no browser look at a page on this machine. HISTORY, "P1, the local
build pipeline".

**Checks, command edits and Windows (2026-12-22).** The end-of-turn checks
read more than `package.json` now: pytest (configured, or declared with tests
present), `cargo test`, `go test ./...`, `make test` — only on the project's
own evidence, and a toolchain that is not installed reads `unavailable`, never
`fail`. pytest runs with a fresh `PYTHONPYCACHEPREFIX`, because a same-size
edit inside one second is otherwise tested as the OLD code. A folder snapshot
(`src/agents/folder-snapshot.ts`) taken before the turn sees files a COMMAND
changed (`sed -i`, a generator), so such a turn is measured too, and its hint
says undo cannot reverse them. The local driver's shell is
`src/preview/local-shell.ts`: `bash -lc` on POSIX, **Git Bash on Windows and
never WSL's `System32\bash.exe`**, a refusal naming the remedy otherwise —
not a cmd.exe fallback, because `grep`/`glob` and the prompt are bash and a
wrong shell makes them return nothing rather than fail. Windows trees stop
with `taskkill /T /F`. **It has run on a real Windows machine since 2026-12-22** —
GitHub's `windows-latest`, through the installer workflow below — and that run found
two bugs no Linux case could: `npm`/`npx` read as "not installed" (they are `.cmd`
files; `resolveLaunch` in `toolchain.ts`), and every command failing because the
project folder went into `cd …` unquoted (`shell-quote.ts`; a space in a folder name
broke it on every OS).

**MCP on this machine (2026-12-22, P2).** The web product's MCP connections
live in Postgres and reach remote servers with OAuth tokens the server
refreshes; the terminal has neither, so its servers come from
`<project>/.mcp.json` and `~/.lampcode/mcp.json`, in Claude Code's format:
stdio (`command`/`args`/`env`) and http/sse (`url`/`headers`), with `${VAR}`
and `${VAR:-default}` — an unset variable REFUSES the server by name, never
sends an empty credential. **A project server runs only once this person has
approved that exact definition in that folder** (`lampcode mcp approve`); the
record is `~/.lampcode/mcp-trust.json`, outside the repository, and an edited
definition needs approving again — a cloned `.mcp.json` is a program someone
else wrote. `src/mcp/local-hub.ts` connects each server ONCE per process and
hands it to the SAME classifier and approval gate as the web
(`ActiveMcpServer.localClient`), so there is no second safety path; a server
never inherits Lampcode's model key; only credentials (a `${VAR}` value or a
key/token/secret-named entry) are scrubbed from its output, because scrubbing
every value hid the error that said why a server failed. Every command awaits
`restore()`, which waits for the servers' processes to exit. Not done: no
browser OAuth sign-in for remote MCP servers here (a token goes in `headers`).
The window lists the servers and offers an Allow card per unapproved project
server since 2026-12-25 (`src/mcp/local-server-list.ts`, behind `/api/local/mcp`): listing starts
none of them, and an approval carries the fingerprint of the definition shown,
so an `.mcp.json` edited between the list and the click is refused.

**Self-authored tools on this machine (2026-12-22, P3).** `search_tools`,
`author_tool` and `run_tool` work on the terminal and the window, ON by
default there (`SELF_TOOLS_ENABLED=false` turns them off; the web's default is
still off) and decided by one function, `locallyAllowed`, for both the offer
and the call. Storage and the runner sit behind `src/agents/self-tool-backend.ts`;
the web's database-and-sandbox backend is the default and only `src/cli/`
installs `src/cli/local-self-tools.ts`, so the server is unchanged. Every rule
stays one copy in `self-tools.ts`: passing self-test before save, hash checked
before every run (the record is written LAST, so a torn save fails closed), the
static screen, the approval gate. The catalogue is `~/.lampcode/tools/<slug>/`,
per user across projects; a run copies the hash-checked files into a fresh temp
folder and removes it after, returning `scratch/output.json` in the result.
Node tools run on Node's own type stripping (no `tsx`), Python on `python3`.
**What is enforced here:** the environment — a minimal base plus exactly the
named secrets, from the project's `.env` or the shell, and never one of
Lampcode's own settings (refused by name) — and the timeout on the whole tree.
**What is not:** internet and file writes. So nothing a machine run prints says
the network was denied or limited, the card says so before the user approves,
and a tool that declares hosts or keys still asks every run. A `path` input is
made absolute and contained to the project. Not run in the real Electron window
or on Windows.

**Skills and plugins on this machine (2026-12-24).** The seven tools —
`list_skills`, `load_skill`, `install_skill_from_github`, `list_plugins`,
`load_plugin_capability`, `install_plugin_from_github`, `manage_plugin` — read
and wrote Postgres directly, so on the terminal and in the window every one of
them failed. Each now asks `skillLibrary()` first; the CLI installs
`src/cli/local-skill-library.ts` on BOTH drivers (one JSON file per item, mode
600, atomic rename) and the web installs nothing. Fetching, limits, parsing and
every sentence a model is handed stay one copy — the text in
`src/agents/tools/library-format.ts`. Terminal-only rules: an install is saved
only after the person APPROVES it (through `askForCommandApproval`), because the
library is read by every later turn in every project and the request may come
from text in a cloned repo; a record whose content no longer matches its install
hash is DAMAGED — named, never loaded, never overwritten, and uninstall still
removes it; another user's record is invisible; an id must be a UUID before it
reaches a path. The local agent sees a bounded index (4,000 chars) of names and
descriptions — library skills, plugin skills, and the repo's own `.lampcode/skills`
and `.agents/skills` via `projectSkillDir` — and loads a body on demand, the way
Claude Code does. **The web's built-in skills are NOT offered locally** — they are
written for its Next.js template — and since 2026-12-24 a built-in NAME is
refused there: `load_skill` read it relative to the working directory, which is
the person's folder, so a cloned repo's `src/skills/<name>.md` was served as a
trusted built-in. What the terminal gets instead: five skills shipped in the
bundle for this surface (`src/agents/local-skills.ts`, `lampcode:<name>` —
check-your-work, browser-game, three-d-scene, ai-agent-app, cli-tool; a case
fails if one names a tool the local agent is not offered), and the person's own
`~/.lampcode/skills` and `~/.agents/skills` as `personal:<name>`, under every
project-skill rule and served as untrusted data. Not done: plugin commands and agents are loadable
text, not slash commands or subagents (same as the web); MCP templates are not
auto-connected; private GitHub repos need a token the terminal does not have.
`lampcode skills` and `/skills` list the library, plugins, damaged records and the
project's own skills (`src/cli/skills-command.ts`). Run with a real model on 2026-12-24 (a repo skill loaded unprompted and followed; installs from GitHub), which found two installer bugs that were on the web too — HISTORY.

**The package ships `dist` and nothing else.** `npm pack --dry-run` before the
`files` field: **551 files, 3.1 MB** — all of `src/`, `scripts/`, the skills,
`.env.example`, and `HISTORY.md` at 597.9 kB. After: **20 files, 988 kB**.
(`.env` itself was never in it — it is gitignored and npm honours that.)
`scripts/package-publish.test.ts` does not hard-code the list: it COMPUTES
that `bin` and `main` fall under a `files` entry, so moving either without
moving the other goes red, and it drives the real `npm pack --dry-run --json`
for the exclusions. Where `dist/` is absent it prints `· … NOT CHECKED`
instead of passing quietly, because CI's order is typecheck → test → build.

**An empty directory is where a new app STARTS, and the CLI used to refuse
there.** `toolchain.ts`'s manifest probe has three states, not two:
`absent` is reported with `·` and the sentence *"there is no package.json here
yet, so this is a new project. A build starts one; it is not something to fix
first"*; `unreadable` — present and unparsable — is a `✗` and the only one
that blocks. `canBuild` tests `state !== "unreadable"`. The old two-state
version made `lampcode build` exit 1 in exactly the directory the product is
for, which the built-CLI smoke found and no unit case could, because two cases
in `cli.test.ts` were themselves pinned to the bug (bite 35, again).

**The build loop is no longer inside an HTTP route, and this paragraph used to
say that extracting it "has not been taken".** It was taken on 2026-12-18.
`runFastBuild` is `src/build/run-fast-build.ts`; `src/server/routes/build.ts`
went from 7,259 lines to 715 and is a router again; and
`src/build/cancel-registry.ts` holds `cancelledSessions` and `runningSessions`,
which the cancel route and the loop both need and neither owns — in either
file, one of them would have to import the other.

**And the payoff this file predicted was WRONG, which is the more useful half.**
It claimed the route's `db` import costs the CLI **1,646 ms**. Measured per
module under `tsx`, 2026-12-18: `db` is on the loop's own path regardless —
`agents/dispatcher.ts` reaches `context/engineering-memory.ts`, which imports
it, and seven tool handlers import `db/client.js` directly. Median of five warm
readings: the route module 1,369 → 1,293 ms, the loop itself 1,339 ms, the
cancel registry ~1 ms. So the gain is **layering, not milliseconds**: a
terminal no longer imports Hono, `requireAuth` and a route's request schemas in
order to build. `scripts/build-loop-module.test.ts` (17 checks) pins the import
edges, matching dynamic imports too, because a dynamic import is exactly how
the CLI used to reach the route.

**What is NOT done, measured and named rather than skipped.** `typescript`
costs **637 ms** and is still on the startup path through
`agents/unfinished-gates.ts`, which imports `findWiringGaps`/`findDeadCode` at
lines 361–362 for `deterministicObjection`. Making that async would break four
synchronous calls in `scripts/analysis-scope.test.ts` and contradict the
documented "runs synchronously" comment, so the clean form is to split the
compiler-dependent half into its own module the dispatcher imports
dynamically — not done.

Two more, named so nobody reports the surface as finished. The package has
**never been published to npm**; the root `README.md` was rewritten on
2026-12-25 and a case fails if it tells anyone to `npm install -g lampcode`
(next paragraph). Real-model turns HAVE run on the terminal since 2026-12-21
(HISTORY has each one and its cost); **none has run in the desktop window**,
whose engine is the same but whose page has only met the mock model.

**And the name `lampcode` is ALREADY TAKEN on npm** — checked 2026-12-19:
version 1.2.4, *"A CLI coding assistant powered by OpenRouter API"*, maintainer
`applelamps`. Two consequences, and the second is the one that matters.
`npm publish` from this manifest would be refused outright. But before that:
anyone told to run `npm i -g lampcode` today installs **a different product**,
and the `lampcode` binary on their PATH is someone else's CLI. So an `npm install` line
cannot be written until a published name is decided — a scope
(`@lampcode/cli`, which also needs an npm organization) or a different name
(`lampcode-cli`) — and `package.json`'s `name` is unchanged until then.

**The terminal installs WITHOUT npm since 2026-12-26**, which is why that
decision no longer blocks anyone. `install/install.sh` (macOS, Linux) and
`install/install.ps1` (Windows PowerShell 5.1) download
`lampcode-cli-<os>-<arch>` (`.tar.gz`, `.zip` on Windows) from the latest
GitHub release, check it against its `.sha256` — a mismatch or a missing
checksum installs NOTHING — and unpack it into `~/.lampcode/cli`
(`%LOCALAPPDATA%\Lampcode\cli`), replacing an old copy only once the new one
is fully unpacked; the command goes in `~/.local/bin` (Windows: the user PATH,
never the machine's), and a different `lampcode` earlier on PATH — npm's — is
named. The archive is the window's engine plus the release job's own Node,
packed by `desktop/scripts/pack-cli.mjs`, which refuses a Node under the floor.
Each platform's job packs it, installs it with its own installer and runs the
whole terminal e2e through the installed copy; `scripts/cli-installer.test.ts`
drives `install.sh` for real against fake archives. `lampcode.dev/install.sh`
needs a redirect to the release asset — the domain is the owner's to point.

**This paragraph used to say "there is no desktop app at all — no Electron, no
Tauri, no installer". That stopped being true on 2026-12-18**, which is the
next section.

### One UI everywhere — `lampcode serve` (2026-12-25)

**The window used to have a UI of its own (`desktop/renderer.js`) and a wire of
its own (`lampcode host`), and that was the mistake.** Every feature was
written twice and the copies drifted — the question card was right in the
browser and broke in the window. Both were DELETED on 2026-12-25 (S3). The
window is now the Claude-desktop shape: it loads the web product's React app,
and the app talks to the SAME routes and Socket.IO server the web runs, served
on this machine. A feature written for the website is a feature in the window;
do not add a page of the window's own.

`lampcode serve` (`src/cli/serve.ts`) is that engine. It builds production's
own `createApp` (`src/server/app.ts`, which `src/server/index.ts` calls with
`ALLOWED_ORIGINS` and nothing omitted) and production's own
`createWebSocketServer`, on **127.0.0.1 only**, for ONE folder as one project,
and prints one JSON ready line `{url, token, projectId}`. Underneath, through
seams only `src/cli/` installs (table above): PGlite in the folder's
state directory (`~/.lampcode/projects/…/db`) with the schema `drizzle-kit export` generates
(`src/db/local-schema.ts`, `npm run db:local-schema`; **the numbered
`drizzle/` files do not apply in order to an empty database** — four fail),
a 32-byte token per launch compared in constant time, `runLocalAgent` for a
turn, and an in-memory replay buffer. A Host other than this loopback port is
refused 421 (DNS rebinding); webhooks, admin and billing are not mounted; the
waitlist and budget gates apply exactly when the ledger `billsLampcode`. One
engine per folder (a pid lock; a live holder is a refusal naming it), and a
database another schema version wrote is set aside, never read. What only a
machine has is `/api/local/*` — undo, memory, forget, MCP list/approve —
calling the terminal's own functions. `npm run e2e:serve` drives the built
engine with the mock model and the real Socket.IO client.

**The web app runs against it (S2, 2026-12-25).** `vibe-coder-suite` has a
desktop build — `VITE_LAMPCODE_SURFACE=desktop npx vite build --config
vite.desktop.config.ts` → `dist/client`, served by `lampcode serve --ui` —
and every desktop difference is keyed off that one flag in its
`src/lib/surface.ts`: the token arrives in the URL FRAGMENT (never in the
served HTML, which any local program could GET) and is stripped from the
address; one backend address (`src/lib/backend.ts`); the app opens on the
folder's latest turn; account pages land on the folder; Undo / Memory /
Forget / MCP sit in the workspace header and print the engine's own lines.
The website's `vite.config.ts` is untouched. The page fallback never answers
`/api`, `/socket.io` or `/health` — it returned HTML with a 200 for an
unmounted route — and opening a project resumes no preview on a driver
without templates (`resumesPreviewOnOpen`). `npm run e2e:serve-ui` drives
the built UI and engine in Chromium with the mock model (opt-in: it needs
the frontend's build and Playwright).

**Two web bugs it found, fixed on both surfaces:** every question answer and
write approval went out with the session in the ADDRESS while a follow-up
runs as a new session, so the server rejected them and after the first turn
no question or approval could be answered; and a workspace opened with no
session spun on "Thinking..." for ever.

### The window (2026-12-18)

`desktop/` is an Electron app: its OWN private package, with a committed
lockfile, no runtime dependencies, no workspace entry and no place in the
backend's published `files` — because the host runs `npm ci && npm run build`
and Electron is a ~290 MB download that would land on every deploy. Four cases
in `scripts/desktop-engine.test.ts` assert exactly that separation.

**The engine runs as a separate PROCESS, and `ELECTRON_RUN_AS_NODE` is why the
user installs one thing.** Electron ships its own Node — 24.24.0, over the
22.19.0 floor of bite 13 — so with that variable set `process.execPath` behaves
as `node` and the window starts `lampcode serve --dir <folder> --ui <ui>` on a
runtime it already shipped. A desktop app that says "please install Node 22
first" is a terminal with extra steps. A crashed turn must not take down the
window that explains it, and the engine is exactly the `serve` a test can start.

**Since S3 (2026-12-25) the window shows the web app.** `main.mjs` picks the
folder (`--folder`, else the last one, else a dialog; File → Open Folder…),
starts `serve`, waits for its ready line and loads
`http://127.0.0.1:<port>/#lampcode-token=<token>` — the token in the FRAGMENT,
which no request carries. Everything that can be wrong in a way a launch would
not show lives in `desktop/engine.mjs`, which imports NOTHING and which
`scripts/desktop-engine.test.ts` drives with no Electron — including the REAL
`dist/bin.js` serve: finding the engine and the UI with a named-but-missing
path REFUSED rather than passed over, a ready line refused unless its URL is
exactly loopback `http://127.0.0.1:<port>` (the window will put it in its
address bar), a first line bounded and a 90 s deadline, and stopping with
stdin-close + SIGTERM and SIGKILL only after the grace.

**The page is the LESS trusted side**, because it displays text a language
model wrote. `contextIsolation` on, `nodeIntegration` off, `sandbox` on, and
**no preload and no IPC at all** — the page reaches nothing of Electron's; it
talks to the engine over HTTP like the website. Navigation goes through
`navigationDecision`: the engine's own origin stays, any other http(s) page
opens in the person's real browser (never beside the token), everything else
(`file:`, `javascript:`, custom schemes) is denied; `window.open` always
denies; every permission request is refused. Which flag keeps node out of the
page was measured by canary: isolation is what the smoke pins (the page sees no
`require` and no bridge); the other two are guarded only at the source.

**Closing the window signals rather than kills.** `src/cli/interrupt.ts` handles
SIGTERM and its first cleanup step stops the sandbox; an E2B sandbox left running
bills until its own 30-minute idle timeout, so SIGKILL on close would quietly
cost the user money. A force-kill follows only after a grace period.

**`desktop/smoke.mjs` proves the whole chain in a real Electron window, and
spends nothing.** It imports the REAL `main.mjs` with `--folder` (how an OS
"open with" hands one over — no test-only hook in the app) and the repo's mock
model — **17 of 17** under Xvfb here and on GitHub's Windows runner since 2026-12-26: the window loads the
engine's loopback page, the web app opens on the folder and strips the token
from the address, the page reaches no node and no bridge, an outside page and
`window.open` go to the browser while `file:` is refused, **one turn typed into
the website's own composer** writes into the folder and its reply appears,
Memory answers from the engine, and closing the window ends the engine
PROCESS. It needs `LAMPCODE_UI` (the frontend's desktop build) or a staged
`desktop/ui`.

**`npm install` in `desktop/` sometimes skips Electron's download step** rather
than failing it, which looks exactly like a broken install. The remedy is
`node node_modules/electron/install.js`, and `desktop/README.md` says so.

**It has an installer, and the paragraph here used to say it did not** — that
stopped being true on 2026-12-18. `desktop/scripts/stage-engine.mjs` plus the
`build` field of `desktop/package.json` make `npm run package:dir|linux|mac|win`,
and a Linux directory build was actually produced in this container rather than
reasoned about: **exit 0, 440 MB unpacked**, `resources/app.asar` holding exactly
the files the allow-list names (since S3: `main.mjs`, `engine.mjs`,
`package.json` — re-measured 2026-12-25), and `process.resourcesPath` resolving
to a directory that really contains `engine/bin.js` and `ui/_shell.html`.

**Three things travel beside the app, and leaving any out produces an app that
starts and then cannot work.** The web app's desktop build goes to
`resources/ui/` (2.3 MB): `stage-engine.mjs` REFUSES to stage without one
(`--ui <dir>` or `LAMPCODE_UI_BUILD`, which must hold `_shell.html`), and the
release workflow builds it from `vibe-coder-suite` at a commit PINNED in
`UI_REF` — bump it when the frontend's desktop build changes. `dist/bin.js` dynamically imports a HASHED
sibling, so the whole of `dist/` is copied to `resources/engine/`; and tsup
externalises `dependencies`, so the bundle still imports `hono`, `drizzle-orm`,
`e2b` and the rest by bare specifier and needs a real `node_modules` beside it —
**176 packages, 161 MB, 0 advisories**, installed by the stage with
`npm ci --omit=dev --ignore-scripts` rather than copied from the root, whose tree
carries the whole test toolchain. `build.files` is an ALLOW-LIST for the same
reason it is one in bite 34, with a 161 MB blast radius instead of a prose leak.

**`lampcode --version` printed `unknown` inside the first package**, because
`readVersion` walks up for a `package.json` whose name is `lampcode` — on purpose,
so it cannot report a version read off whatever manifest it landed on — and the
staged one was named `lampcode-engine`. The guard was right; the name was wrong.
The packaged engine answers `1.0.0` now, and a packaged `lampcode doctor` runs its
whole chain on Electron's own Node 24.24.0 and refuses honestly for want of a
model credential — which is the proof that the engine's dependency graph resolves
inside the package.

**The only platform-specific thing in the engine's tree is esbuild's prebuilt
binary**, which npm resolves by the machine running the install, so each target OS
stages its own tree and `--expect-platform` makes a cross-platform stage a
REFUSAL rather than a Linux binary inside a macOS app.

**The installers are built and PROVED on their own machines (2026-12-22).**
`.github/workflows/desktop-release.yml` builds the AppImage + deb on `ubuntu-latest`,
the nsis `.exe` on `windows-latest`, and a `.dmg` on `macos-latest` (Apple silicon)
and `macos-15-intel` — on every push touching `desktop/`, `src/`, the lockfile or
`scripts/e2e/`, and by hand. After the upload each job runs, on that machine,
`desktop/scripts/check-packaged.mjs` (the engine inside the app, started by the
app's own Electron: its esbuild binary, `--version`, `doctor`, and `serve --ui` with
the bundled UI answering its page), the terminal e2e twice (on `dist/`, then through the packaged engine via
`LAMPCODE_E2E_EXEC`/`LAMPCODE_E2E_BIN`), and the window's smoke. **That workflow
had never run before** — a job-level `if` read `matrix`, which GitHub rejects
before any job starts — and `desktop-packaging.test.ts` now carries that rule.
Linux, Windows and Intel macOS are green end to end, and Apple silicon since
2026-12-26 (its first runner; GitHub had dropped it for capacity before) — the
two Mac jobs found that BSD `script` cannot make the e2e's terminal from a pipe,
so on macOS the e2e uses Python's `pty.spawn`. Run by hand with `release_tag`
(`desktop-v<version>`), the workflow attaches whatever it proved to a **DRAFT**
release — the owner presses Publish; nothing is public before that. The Mac app is ad-hoc signed (`"identity": "-"`, hardened runtime
off): unsigned, Apple silicon calls a downloaded app "damaged" with no override.
There is **no certificate signing and no notarisation**, so macOS needs Open
Anyway and the `.exe` warns through SmartScreen; a real release needs an Apple
Developer ID and a Windows certificate, which are the owner's to obtain. Nothing is
published.
And the packager's own tree carries **11 moderate advisories** (0 high, 0 critical
after overriding `tar` to 8.x and `minimatch` to 11.x, both verified by
re-packaging) — none of it shipped, because `node_modules` is not in the
allow-list; `glob` is deliberately left alone, since the patched line is 14.x and
`@electron/asar` uses the glob@7 API.

## What makes this product different — and why it is currently invisible

The build loop is table stakes; every competitor has one, on better models. Three things here
are genuinely unusual:

1. **The completion audit** (`src/verify/completion-audit.ts`) — the user's own words turned
   into checkable requirements by a pass that cannot write code, then each one marked `proven` /
   `contradicted` / **`unverified`**. On one build it correctly reported that four views the
   user asked for were never wired into the app, while all three gates passed.
2. **`build_outcome`** — every build records which gates ran, what they said, rounds, churn,
   cost, and whether a verdict went stale.
3. **Free deterministic checks** — orphan files, dead code, and a written-but-never-imported
   stylesheet (which silently leaves an app on the template's greyscale tokens).
4. **The hollow-app check** (`src/verify/wiring.ts`) — what RENDERS but does nothing: a button
   with no handler, a form that submits nowhere, a link to an undeclared route, a `fetch`
   against an endpoint the backend never defined. Free, deterministic, and the only thing here
   that answers the question the three gates cannot: a test imports its module DIRECTLY, so
   passing tests never prove the app wired that module in. Five of the seven kinds feed a
   repair loop that runs before the preview is shown; `orphan-endpoint` and `placeholder-text`
   are reported only, because their fix is a product decision. Measured on 93 hand-written
   files: 2 findings, both real bugs in the live frontend. (HISTORY, 2026-10-11.)

**It is visible on the web now, and this paragraph used to say it was not.** The frontend renders
`BuildReceipt` (`vibe-coder-suite/src/components/BuildReceipt.tsx`, mounted in
`workspace.$projectId.tsx`), which shows the audit's requirements and the checks per build —
checked 2026-12-25. What is still missing is the other half: **no measurement says the receipt
is RIGHT.** No eval has compared its "confirmed" against a person checking the app, so it cannot
yet be claimed as a difference in public. That benchmark is the gap worth closing next.

Verified capability, so nobody re-investigates: the agent can see its own page, type-check, run
tests, surgically edit, plan long builds, install packages it imports, and drive the GitHub MCP
through an approval gate end to end.

## Working rules

Follow `.claude/skills/investigate-confirm-fix`:

1. **Investigate first.** Read the current file. Do not act on what a report claims — more than
   one confident, specific outside claim has turned out to be false against working code.
2. **Report and wait.** Findings, root cause, exact plan, risks. Stop for approval before
   editing.
3. **Change only what was approved.** No drive-by refactors or opportunistic cleanup.
4. **Verify.** `npm run typecheck` and `npm test`. Report per-change status honestly, including
   what you could not verify.

**A correct no-op is a success.** **Never claim something is done when a step remains** — name
the step.

**Do not spend the owner's money without being asked.** Builds and eval runs are real spend on a
pre-launch budget. Measurement is valuable; unrequested measurement is not.

**Record new findings in `HISTORY.md`, not here.** This file only changes when something it
states stops being true.

## Commands

```bash
npm run dev          # tsx watch, loads .env
npm run build        # tsup → dist/
npm run typecheck    # THREE projects: src/, scripts/, and e2b-template/ (since 2026-12-18)
npm test             # 8,934 cases across 195 suites, costs nothing, needs no credentials
npm run db:generate  # drizzle-kit generate (needs a real TTY)
npm run eval -- --tier smoke --label x    # REAL builds, real money
npm run eval:report -- --diff old.json new.json
npm run audit-probe  # completion-audit probe set, ~$0.02, no builds
npm run e2e:web      # runFastBuild end to end, real Next.js template, fake E2B, scripted model: free, opt-in
npm run e2e:serve-ui # the web app's desktop build against lampcode serve, in Chromium: free, opt-in
```

`npm test` is the free gate and CI runs it on every push along with typecheck and the build.

**Counting it needs both output styles.** Most suites print `✔`/`✘`, a handful print `ok`/`FAIL`,
and a count of one style alone undercounts by several hundred — which is how that line read
"~6,446" while the measured total was over seven thousand. The suite count is the number of
`tsx scripts/*.test.ts` entries in the chain, not the number of files in `scripts/`: those two
disagreed for six weeks, see below.

**A new suite in `scripts/` must be ADDED TO THE CHAIN, and `scripts/test-registration.test.ts`
is what enforces that.** `scripts/vercel-write.test.ts` was written 2026-11-04, passed all twelve
of its checks, and was named by nothing — not `package.json`, not CI — so twelve guarantees about
the write-approval gate on a tool that can roll back a user's deployment were carried as evidence
while never once being measured. **A suite that does not run reads exactly like a suite that
passes.** The guard asserts every suite file is in the chain, every name in the chain exists,
nothing is named twice, and the chain is still `&&`-joined. It cannot check its own line, so CI
runs it as a step of its own as well as inside `npm test`; do not delete one of those two and
assume the other covers it.
The eval harness signs itself in from `EVAL_EMAIL` / `EVAL_PASSWORD` /
`EVAL_SUPABASE_ANON_KEY`; the account must be an admin while `WAITLIST_MODE` is on.
**Never edit an existing eval task's prompt** — it makes every stored run incomparable.

**A suite that never exits hangs the whole run after printing a clean pass** — the suites are
`&&`-joined, so green and never finishing, which is worse than a red. Explicit `process.exit`
is still the rule for anything that holds the event loop (an open database handle, a server, a
watcher), and `scripts/page-gate-applies.test.ts` keeps its one.

**Redis is no longer on that list, as of 2026-12-08, and the fix is in ONE place.**
`src/lib/redis.ts`'s `retryStrategy` never returns null, so a client that cannot reach Redis
reconnects on a 30 s timer for ever — correct for a server, fatal for a test runner. Fifty-eight
suites import `../src/` without an exit, and each new one was another chance to forget, so the
hazard is removed where it is CREATED: under a test (detected from `process.argv[1]`, which
`tsx scripts/x.test.ts` sets to that path — NOT from `NODE_ENV`, which `npm test` does not set
here) nothing reconnects and nothing connects eagerly, so no socket and no timer exist to hold
the loop open. Measured: a script whose whole body is `createRedis()` went from exit code 124 at
a 20 s timeout to exit 0 in 0.39 s. The clamp is spread AFTER `overrides` so a caller cannot
reinstate an endless strategy. `scripts/redis-test-safety.test.ts` proves it BEHAVIOURALLY, in
both directions — the non-test twin must still refuse to exit, because the cheap way to pass the
first half is to stop Redis reconnecting in production and take rate limiting, sandbox
persistence and event replay down with it.

**`npm test | tail` throws away the exit code.** In `npm test 2>&1 | tail -8; echo $?`, `$?` is
**tail's** status, which is 0 whatever the suite did — so a failing run reads as a pass, and
the failing case has already scrolled out of the eight lines kept. Redirect instead:
`npm test > run.log 2>&1; EXIT=$?`, then read the log. Where a run was piped, the only honest
signal left is whether the output reaches the LAST file in the chain (`brain-snapshot.test.ts`
today), because the suites are `&&`-joined; a run whose tail shows anything earlier proves
nothing.
