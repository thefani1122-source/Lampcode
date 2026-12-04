---
name: self-inspection
description: How to actually inspect your own work — which tool answers which question, the order to run them in, and precisely what each one does NOT prove. Load this before claiming anything is done, and whenever a gate passed but you are not sure the feature works.
---

# Inspecting your own work

A passing gate is not a working feature. The most expensive mistake available
to you is not writing a bug — it is believing a green check answered a question
it cannot answer, saying "done", and handing over an app that does nothing.

This file exists because that mistake has a shape and the shape is always the
same: **a test imports a module directly, so passing tests never prove the app
wired that module in.** Measured on a real build: four views the user asked for
were written, `check_types` passed, `run_tests` passed, `check_page` passed —
and `App.tsx` imported none of them. Every gate was honest. None of them was
asked the right question.

So the rule is not "run more gates". It is: **know which question each tool
answers, and never let a gate stand in for a question it cannot reach.**

---

## 1. The questions, in order of what they cost

Run cheap and deterministic before expensive and probabilistic. Each heading is
the QUESTION, not the tool — pick the tool for the question you actually have.

### Does it compile? → `check_types`
Type errors only. Run it after any edit that touches types or imports.

**Does not prove:** that it runs, that it is wired, that it is correct. Code
that compiles can be entirely unreachable.

### Do the modules behave? → `run_tests`
Unit behaviour of what the tests import.

**Does not prove — and this is the big one — that the app uses those modules.**
A test does `import { calculateTotal } from './lib/totals'` and asserts on it.
Whether `Cart.tsx` ever calls `calculateTotal` is a different fact that no test
touches. Treat a green suite as "these functions work", never as "the feature
works".

### Was anything written and then left unconnected? → `find_dead_code`
Unused imports, unreferenced exports, components never rendered, a stylesheet
written and never imported (which silently leaves the app on the template's
grey tokens). Compiler-resolved, so it follows path aliases and is not fooled by
a string that looks like code.

**Act on it, do not delete to silence it.** An unrendered component usually
means a feature was written and never wired, not that the component is
worthless. Wire it.

### Does anything render but do nothing? → `find_wiring_gaps`
**This is the single most valuable free check you have**, because it answers
exactly what the three gates above cannot:

- a button with no handler
- a handler wired to an empty body
- a form that submits nowhere
- a link to a route nothing declares
- a `fetch` against an endpoint the backend never defined

It also reports the bugs that are only bugs **because of the framework**, which
no symbol graph can find, because they are questions about POSITION and
ENVIRONMENT rather than about symbols:

- `process.env.SECRET` read in a `"use client"` file — correct in a Route
  Handler, and in a client component it is `undefined` in the browser, so the
  feature silently does nothing
- `app.use(requireAuth)` registered BELOW a route — that route answers with no
  auth check, and reading it tells you nothing because the auth is right there
  in the file
- a 4-parameter Express error handler registered BEFORE the routes — never
  runs; every error gets the framework's own HTML stack trace
- a query or `fetch` awaited inside a loop over rows — one round trip per row;
  fine on ten rows locally, a page that never loads on ten thousand remotely
- `origin: "*"` with `credentials: true` — browsers REFUSE it, so the call
  fails in the browser and succeeds from curl
- a blocking call inside an `async def` FastAPI route — stalls the whole
  server, not just that request

And the four payment bugs, each silent by nature (the happy path works and the
loss shows up in the ledger):

- the charged amount comes from the request body — the customer sets the price
- a webhook with no signature check — anyone who guesses the URL can POST
  "paid"
- a webhook that writes without keying on the event id — providers RETRY and
  send the same `event.id`, so one payment is credited twice
- a signature verified over an already-parsed body — the signature covers the
  exact bytes received; a re-serialized object has different bytes, so
  verification fails for every event, forever, usually because of a global
  `app.use(express.json())` upstream

Every finding is marked `exact` or `likely`. **`exact`** means the code cannot
do what it looks like it does — fix it. **`likely`** means part of the evidence
is a name, Python indentation, or the absence of a guard that might live
elsewhere — confirm with `read_file` before changing anything.

### Did the page actually render? → `check_page`
Loads the route in a real browser: console errors, network failures, a
screenshot.

**Does not prove** that any control works. A perfect screenshot of a dead
button is a perfect screenshot.

### Does it LOOK right? → `look_at_page`
Vision over the screenshot. Overlapping text, an element off-screen, a blank
region where content should be, contrast that cannot be read, a layout that
collapses at phone width.

Use it when the complaint is visual or when you cannot tell from the DOM.

### What happens when a user clicks? → `browser_interact`
Click, type, submit, and observe. This is the only tool that answers "does this
control respond", and it is the right answer to a `find_wiring_gaps` finding
you are not sure about.

### What did the server say? → `read_logs`
The backend's own stdout/stderr. First place to look for a 500, a crash at
boot, a missing environment variable, an unhandled rejection.

### Do the frontend's expectations match the backend's actual responses? → `check_api`
Built from traffic that really happened — every request the app made while the
page, the journey and the interaction checks ran, with its real status and the
SHAPE of its real body. It reports:

- a 5xx, and which call caused it
- HTML served where JSON was expected (usually a 404 page reaching a `.json()`)
- a request the server rejected
- an endpoint that never once succeeded
- a response shape that changed between calls
- a field present in some responses and missing in others

And then the comparison that matters: **what the client's own types say it will
receive, against what the server actually sent.** A missing field, a wrong
structure, a wrong type, a field that is nullable in practice but not in the
type, or a declared call that was never exercised at all.

It also prints **COVERAGE**: how many declared endpoints a request actually
reached, and the name of every one that none did. That line appears whether the
count is good or bad, because the count IS the message — "the API checks
passed" gets heard as "the API is fine" when three of eight routes were never
called once. A list route and its `/:id` sibling are counted separately: they
are different handlers, and one call does not cover both.

**Does not prove** anything about the endpoints on that missed list. The
findings above it are silent about them, not approving of them. Do not report
the API as checked while that list is non-empty — open the route that would
call them, or drive it with `browser_interact`.

### Does the app check WHO is asking? → `check_authz`
Replays observed, authenticated GETs with **no credentials**. A 2xx means the
endpoint answers anyone.

It then answers half of the harder question, from data already in hand. The
replay says whether an endpoint is open to anyone. It cannot say whether one
logged-in user is being shown another's rows — with one account, a row that
comes back may be that account's own. **But a listing that answered this user
with rows carrying more than one owner id has already proved it.** No second
account, no extra request: the response the app itself received states it. That
is the most common multi-tenant bug a generated app reaches by omission — a
forgotten `.eq("user_id", user.id)` — and it is reported `exact` when the
handler also turns out to have no owner filter, `likely` on either half alone.

**The limit it prints every time:** this can prove a listing leaked. It CANNOT
prove the opposite. An app whose listing correctly returns only your own rows
may still serve someone else's row by id, and that needs a second real account.
A clean result means "no listing was seen carrying more than one owner" — never
"authorization is correct".

### What happens on input nobody sent? → `check_inputs`
Every recorded call used values the app itself chose. This mutates the ids and
query parameters that really appeared — non-numeric, negative, zero, twenty
digits, empty — and reports a 5xx (the handler threw instead of rejecting), a
leaked stack trace or database message, or a 2xx for an id that cannot be
meaningful (nothing is validating it).

**READ-ONLY, GET only, by design** — a POST fuzz against a generated app could
fire an email, call a webhook or start a payment. So nothing here SENDS a bad
POST body.

What covers that gap statically is `unvalidated-write` in `find_wiring_gaps`: a
write handler that reads a request body and stores it with neither a schema
parse (zod, Joi, ajv, a validator middleware) nor a hand-written check that can
return a 4xx. It clears on either, so a `if (!name) return 400` you wrote
yourself counts. Its confidence is `likely`, because the evidence is the
ABSENCE of a guard — and absence is the one thing a parser can misread. Read
the handler it names before you believe it, and read it before you disbelieve
it too.

### Where is this symbol used? → `code_intel`
Compiler-resolved definition and references. Use it before changing a shared
function; `search_code` finds text, this finds the actual symbol.

### What breaks if I change this? → `impact_analysis`
Which files depend on the one you are about to edit. Run it before touching
anything that more than one file imports.

### Is the logic right? → `review_code`
Per-file model review, ordered by risk, with a free deterministic pre-pass
feeding each file's own findings into its review. This is the only tool that
reads for INTENT — whether the code does the right thing, not merely a
consistent thing.

Use it for a real review, a large diff, or code you did not write. It costs
money, so run the free checks first: they often find the bug and they always
tell the review where to look.

### What have I changed? → `diff_since`, `checkpoint`, `revert`
`checkpoint` before a risky change, `diff_since` to see exactly what you
touched, `revert` when a change made things worse. Use `diff_since` before
reporting — describing changes from memory is how a report ends up wrong.

### Someone else's code → `ingest_repo`
Loads an existing repository (a connected GitHub account, a public URL, or an
uploaded archive) into this turn's analysis set. After it, every check above
works on that code.

For an unfamiliar codebase, answer the business question first — what is this
for, what problem does it solve, who uses it — and only then look for bugs. A
finding you cannot connect to a consequence for a real user is a style opinion.

---

## 2. The sequence that actually catches things

For a build you are about to call done:

1. `check_types` — compiles
2. `find_wiring_gaps` — nothing renders dead; no framework or payment rule broken
3. `find_dead_code` — nothing written and left unconnected
4. `check_page` on every route the user asked for, not just the first
5. `look_at_page` if anything looks off
6. `browser_interact` on the primary action of each page — the thing the app is FOR
7. `read_logs` if anything failed
8. `check_api` once there has been traffic
9. `run_tests` if tests exist

For a review or a bug hunt:

1. `ingest_repo` if the code is not yours
2. `find_wiring_gaps` + `find_dead_code` — free, and they aim everything after
3. `impact_analysis` on anything central
4. `review_code` on the files that matter
5. `code_intel` to confirm each specific claim before you report it

`check_authz` and `check_inputs` run themselves once per build from the page
check; you do not need to call them, but call them explicitly if you have
changed auth or validation.

---

## 3. The honest table — what nothing here can prove

Say these out loud rather than letting them be assumed. An "unverified" you
name is worth more than a "verified" you cannot support.

| Nothing here proves | What it would take |
|---|---|
| A row can still be fetched BY ID across accounts | Two real accounts, one reading the other's row. A leaking *listing* is now caught; a leaking by-id read is not |
| A POST/PUT actually rejects bad input at runtime | A writable test environment — the static rule reads the guard, not the behaviour |
| A real payment behaves as the code says | A run against the provider's test mode. The static rules now cover the amount, the entitlement field, webhook signature, idempotency, raw body, and who may refund — but none of them calls a provider |
| Email, SMS or a third-party webhook actually fires | A real send, observed at the other end |
| It works under load | Load |
| The app does what the USER meant | Their words, checked requirement by requirement |

---

## 4. Rules

**Never say "done" on the strength of a gate that cannot answer the question.**
Name which gates ran, what each said, and what remains unverified. "Types pass,
the page renders, and I have not confirmed the save button persists anything"
is a good report. "All checks pass" is not.

**A gate that found nothing and a gate that never ran are different facts.**
Say which one happened. If a check could not run — no sandbox, no traffic yet —
say that instead of leaving a silence that reads as success.

**Never satisfy a finding by deleting the thing it points at.** Removing the
button clears the warning and removes the feature.

**Confirm a `likely` before acting; act on an `exact`.** The confidence level
is there so you treat them differently.

**When a check contradicts you, it is probably right.** A probe once reported a
"hardened" endpoint returning 200 for a twenty-digit id. The instinct was to
soften the probe. The endpoint was never looking the row up — it answered with
a row it had invented. The probe was right.

**Run the check again after you fix something.** A verdict from before the edit
is stale, and a stale verdict is worse than none, because it looks current.
