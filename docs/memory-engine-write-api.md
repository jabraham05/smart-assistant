# Memory Engine write API (WP2, WP3)

> The model proposes knowledge. The Memory Engine validates it. Postgres
> commits it. Obsidian presents it.

This is the single write path for the knowledge model: `entities`
(resolution and aliases), `memory_relations` and `memory_relation_sources`,
using the schema from migrations 37 and 38.

- **Code:** `memory-engine/src/memory/`
  - `auth.ts`: callers and their permissions
  - `provenance.ts`: server-side source verification
  - `proposal.ts`: validation and trust policy
  - `service.ts`: transactional writes
  - `routes.ts`: HTTP
- **Status:** no caller uses it yet. Callers move onto it in WP7, and Graphiti
  stays running until WP9.

## Ownership
- memory-engine opens a second pool to the `research` database
  (`RESEARCH_DB_NAME`, default `research`), which is where `entities` lives.
- Ownership is a **service boundary**: no other service writes these tables.
  Today that's enforced by convention plus WP7, because every service shares
  the `assistant` login. Per-service database roles are a possible later
  hardening step.
- **One proposal = one transaction on one connection.** Entity resolution and
  creation, relation changes, provenance, the audit row and the outbox rows
  commit together or not at all.

## Trust boundary: who is calling, for whom, on what evidence

A model can put anything it likes in a JSON body. So **nothing in the body
can raise its own authority**. Caller, user and evidence strength are all
established server-side.

### Callers (`auth.ts`)
- Every `/memory/*` route, including the reads, requires
  `Authorization: Bearer <token>`.
- Tokens come from `MEMORY_API_TOKENS="agent-service:<secret>,..."`, with
  secrets of at least 16 characters.
- If no tokens are configured, the API **fails closed** with 503.
- Callers and their permissions are a fixed table in code. Adding one is a
  reviewed change, not an environment variable.

| Caller | May submit sources | May act for a user | Human UI |
|---|---|---|---|
| `agent-service` (chat and growth) | conversation, human_correction, tool_observation, model_inference | yes | no |
| `knowledge-engine` | document, external, model_inference | no | no |
| `chat-ui` (logged-in Amy Lab, future "correct this fact") | human_correction | yes | **yes** |

- A source type outside the caller's list gets **403**.

### User identity: authentication *and* authorization
The rule:
1. **Caller identity** comes from its token.
2. **User identity** comes from the authenticated request context, the
   `X-Amy-User-Id` header. A `userId` or `caller` field in the body is refused
   with **400**, so the body can never override either identity.
3. **The caller must be authorized to act for that user.** Two checks:
   - The caller must be one that is allowed to act for users at all (see the
     table above). Otherwise it gets 403.
   - The user must be on `MEMORY_ACTING_USERS`. Otherwise it gets **403**.
     If the list is empty, no caller can act for anyone.

Amy is single-user, so this is deliberately a single allow-list (one entry
today), not a per-caller or per-tenant ACL framework. `"me"` resolves to that
user's self entity and nobody else's.

### Source verification (`provenance.ts`)
| Declared source | What the engine checks | Result |
|---|---|---|
| `conversation` | `messageRef` must be a `memory_entries.id` (memory-engine's own table). The message must belong to the acting user and to the claimed session (`source.ref`). Any `excerpt` must actually appear in it, ignoring whitespace and case. | User-authored message: **verified_user**, human authority, and the server-confirmed text becomes the recorded excerpt. Amy's own reply: **verified_assistant**, inference authority. Anything that can't be verified: **unverified**, inference authority, and **no excerpt is recorded**. A fabricated quote never becomes evidence. |
| `human_correction` | The same message checks, and it **must be a user-authored message**. A logged-in human-UI caller (`chat-ui`) is accepted on the strength of the caller instead. | Verified: human authority. **Otherwise refused with 403 and audited.** Claiming human authority you can't back up is refused, not downgraded. |
| `document`, `external`, `tool_observation` | Caller-attested; only the caller check applies. | `caller_attested`, attested authority. |
| `model_inference` | — | `caller_attested`, inference authority. |

### What "verified" means, and what it doesn't
`verified_user` is **source verification**, not semantic proof. It
establishes three things deterministically:
- the cited message exists;
- it belongs to the acting user and the claimed session, and was written by
  the user;
- it contains the quoted text.

It does **not** establish that the message actually supports the proposed
relation. A caller could cite the real message "I like tea" for
`works_at → Fabrikam`. Whether a source *supports* a claim is a separate
evaluation problem that WP2 does not attempt. So:
- `verified_user` buys authority over **whose** words they are, not over
  **what they mean**;
- the recorded excerpt lets a human (or a later evaluator) check the claim
  against its evidence;
- nothing in the API, the response or the docs should be read as "the quote
  proves the fact".

### Trust policy
| Authority | New facts | `end` / `replace` an active fact | `retract` |
|---|---|---|---|
| human (verified user message, human UI) | active if confidence ≥ 0.6 | yes | **yes, and only this level** |
| attested (document, tool, external) | active if confidence ≥ 0.6 | yes | no |
| inference (model inference, unverified, Amy's words) | **proposed only** | no (`replace` is held as proposed) | no |

- **Retraction** needs a `human_correction` source (checked during validation)
  **and** verified human authority (checked during apply). Ordinary
  conversation can't retract anything.
- **Status is always explicit:**
  - every relation outcome in a response carries `status`
    (`active` / `proposed` / `superseded` / `rejected`, or `null` if nothing
    was stored);
  - every relation returned by a read carries its `status`;
  - every response carries `sourceVerification`.
- Proposed facts never appear in the default read view.

## `POST /memory/proposals`

```http
POST /memory/proposals
Authorization: Bearer <agent-service token>
X-Amy-User-Id: admin
```
```jsonc
{
  "idempotencyKey": "amy-main:1791:facts",  // optional; scoped to this caller
  "source": {
    "type": "conversation",
    "ref": "amy-main",                       // the session id
    "messageRef": "1791",                    // memory_entries.id of the cited message
    "excerpt": "starting at Fabrikam"        // optional; must appear in that message
  },
  "entities": [ { "name": "Fabrikam", "type": "organization", "aliases": ["Fab"] } ],
  "relations": [
    {
      "subject": "me",                       // "me" | {self:true} | {id} | {name, type?} | "Name"
      "predicate": "works_at",               // normalized to snake_case
      "object": { "name": "Fabrikam", "type": "organization" },
      "properties": { "role": "Engineer" },
      "validFrom": "2026-12-01", "validUntil": null,
      "confidence": 0.95,                    // default 0.8
      "mode": "add",                         // add | replace | end | retract | correct
      "relationId": null,                    // optional: target one exact row (must be this triple)
      "expectedVersion": null                // optional: optimistic concurrency (see below)
    }
  ]
}
```

**Responses:**
- **200** returns `{proposalId, status: applied|partial|rejected, replayed, rolledBack, sourceVerification, sourceNote?, entities[], relations[]}`.
- **400** means a malformed envelope (including `userId` or `caller` in the body).
- **401** means a missing or unknown token.
- **403** means one of:
  - the caller may not act for a user;
  - the source type isn't allowed for this caller;
  - provenance was refused.
- **409** means the idempotency key was reused with a different request, **or**
  a stale `expectedVersion` (the whole proposal was rolled back and audited;
  body is the response with `errorCode: "version_conflict"`).
- **422** means a constraint or date inconsistency rolled the proposal back
  (`errorCode: "constraint"`).
- Retrying a rolled-back proposal with the same idempotency key replays the
  same 409/422 (with `replayed: true`); it never re-runs and never turns into a 200.
- **503** means the API is not configured.

### Audit guarantees (`memory_write_log`)
A rolled-back transaction can't carry its own audit row. So a rejected
proposal is undone to a **savepoint** taken just after the idempotency check.
Every knowledge change is discarded, and the rejection is written in the same
*outer* transaction, which then commits. Atomic knowledge writes are
preserved, and the rejection is recorded while the idempotency lock is still
held.

| Outcome | Audited? | How |
|---|---|---|
| 200 applied / partial / rejected (per-item rejections) | **Always** | Same transaction as the changes. The audit row exists if and only if the changes committed. |
| 422 rolled back by a constraint or date conflict | **Best effort** (normally yes) | Primary path: roll back to the savepoint, write the rejection (`rolled_back = true`), commit. If that fails, for example because the connection broke, the fallback is a fresh transaction on another connection. **If both fail, the rejection is not recorded.** The 422 is still returned, and the original error is never masked. That failure is made observable: a structured log line `{"event":"memory_audit_write_failed", proposalId, caller, userId, idempotencyKey, rejection, primaryError, fallbackError, auditFailuresTotal}` plus a counter at `GET /memory/health` (`auditFailures`, since process start). |
| 403 refused `human_correction` provenance | Best effort | A single-statement write; nothing else was attempted. If it fails, the request returns 500 instead of 403, so the failure is still visible. |
| 400 / 401 / 403 (caller, user or source-type check) / 409 / 503 | No | Rejected before the proposal is accepted for processing: unauthenticated, malformed, or not permitted. |
| 500 (unexpected error) | No | Rolled back; logged to stderr. |

### Idempotency
- **Scope:** per caller. `UNIQUE (caller, idempotency_key)`, so two services
  can never collide on a key.
- **Hash:** SHA-256 of canonical JSON (keys sorted recursively) of
  `{body, userId}`, which includes the acting user from the header.
- **Same key, same hash:** returns the stored response with `replayed: true`.
  This also applies to a recorded 422 rollback, which is replayed rather than
  retried.
- **Same key, different hash:** 409.
- **Concurrent duplicates serialize before any mutation.** The first
  statement of the transaction takes an advisory lock on
  `idem:<caller>:<key>`. That lock is held until COMMIT, so a duplicate
  can't read the log, let alone write, until the first has committed its
  result: either the applied response, or the recorded rejection (see the
  savepoint above). The duplicate then reads that row and replays it. It never
  re-executes the mutation.
  - Tested with 8 concurrent duplicates of a successful proposal: one
    application, one log row, one source.
  - Tested with 6 concurrent duplicates of a proposal that **rolls back**: one
    execution, five replays of the recorded rejection.
- **Retries return the original stored outcome.** A replay returns the
  `response` stored at the time. It is never recomputed against newer state.
  Tested by ending a fact and then retrying the request that created it: the
  original "created" response comes back, and the ended fact is not
  re-created.
- Refused-provenance attempts are audited **without** taking the key, so a
  caller can retry the same key once it cites a verifiable message.

### Entity resolution (deterministic; WP3)
| Reference | Behavior |
|---|---|
| `"me"` / `{self:true}` | The person entity tagged `metadata.selfUserId = <acting user>`, created as "Me" the first time. If there is no acting user, it is `rejected`. |
| `{id}` | Must exist. A merged entity's id follows its redirect to the survivor (`redirectedFrom` + a warning). |
| `{name, type?}` | Classified as below. Only **no plausible match** creates an entity. |
| `{name, type?, resolution: {requestId, choose}}` | A selection answering an earlier `ambiguous` / `needs_resolution` (see below). |

A name is matched against live (not merged) entities of the same type,
excluding knowledge records (`fact`, `preference`, `decision`, `learning`,
`mastery_topic`) and other users' self entities. The acting user's own self
entity **is** matchable (by its aliases). Match classes:

| Class | Rule | Outcome |
|---|---|---|
| exact | `memory_name_key(name)` = `name_key` (one entity) | `resolved`, `matchedBy: "name"` |
| alias | the key is one of `aliases` (one entity) | `resolved`, `matchedBy: "alias"` |
| several exact/alias | | **`ambiguous`**: candidates, never guessed |
| possible | token containment either way (`"Jordan"` ⊂ `"Jordan Avery"`, `"Priya Natarajan"` ⊃ `"Priya"`, legal suffixes ignored), or a narrow typo (`memory_typo_match`) | **`needs_resolution`**: candidates; nothing created |
| none | | type given: `created`; no type: `not_found` |

Tokens (`memory_name_tokens`, migration 39) are the normalized name split on
non-alphanumerics, minus filler and legal-suffix words (the, of, inc, ltd,
llc, corp, company, group, gmbh, …, me) and minus single **letters**; digits
are kept, so "Car 1" and "Car 2" stay distinct and a name that is only
filler ("The Inc") matches nothing. The typo rule needs the same number of
words with exactly one differing word, that word ≥ 5 characters with no
digits, edit distance ≤ 1 (≤ 2 at ≥ 10 characters). Tested false positives
that are **not** matches: Northwind/Northwood-style names, "Zeta City"/"Delta
City", "Apollo 11"/"Apollo 13", "Mark"/"Mary", cross-type names. Possible
candidates are capped at 10.

**Selections are validated, not trusted (no LLM call in the engine).** An
`ambiguous` or `needs_resolution` outcome carries
`resolution: {requestId, kind, expiresAt, candidates[]}`; each candidate has
`id, type, name, aliases, description, matchedBy, isSelf` and up to 5 active
relations as context, so the caller's model can tell them apart. The engine
stores the exact candidate set it offered (`memory_resolution_requests`, 24 h).
The caller re-submits the reference with `resolution: {requestId, choose}`:

- `choose` must be one of the offered ids, or `"new"`. Anything else is
  refused: an arbitrary id, a request from a different caller or acting user,
  a different name or type, an unknown or expired request.
- `"new"` creates only if no candidate has appeared since the request;
  otherwise a fresh request is returned.
- A chosen entity that was merged meanwhile follows its redirect.

Concurrent creates of overlapping names ("Skyler" and "Skyler Grant") are
serialized by per-token advisory locks, so they can't both create.
Typo-only near-matches share no token and aren't serialized; that narrow race
is accepted.

**Aliases are identity claims; who may add them is policy:**
- the user's **self** entity: only verified human authority (the user's own
  verified words, or a logged-in human UI). Inference, tool output,
  documents and fabricated quotes are refused with a warning;
- an entity that existed before the proposal: not from inference;
- an entity created by the same proposal: any authority;
- an alias another live entity of the same type already answers to is
  skipped, with a warning suggesting a merge.

`MEMORY_ACTING_USERS` stays empty until the real authenticated chat identity
is established; the self-alias tests use placeholder users.

### Relation modes
| Mode | Existing active (same subject, predicate, object) | Otherwise |
|---|---|---|
| `add` | Same properties: **confirmed** (adds a source, may raise confidence). Only new keys: **enriched**. A changed value: stored as **proposed** and the active fact is untouched. | **created**. A `validUntil` in the past gives **recorded_historical** (stored as superseded). Another active value for the same subject and predicate: a **single-valued** predicate holds the new one as **proposed** (see below); any other predicate creates it and warns. |
| `replace` | Closes every **active** value for the subject and predicate at `validFrom` (default now), inserts the new value, and links `superseded_by`. **Already-ended history is never touched.** A replace that starts before a current value started is **422, fully rolled back**. The chain can only move forward in valid time. | Same. |
| `end` | Sets superseded with `valid_until` (default now). | **rejected** (nothing to end). |
| `retract` | Sets **rejected** (a correction); the row and its sources are kept. Verified human authority only. | Retracts a matching proposal if there is one, otherwise **rejected**. |
| `correct` | **corrected**: the active row was *wrong*. It becomes `rejected` with `corrected_by` → a new row holding `correction` (`object`, `properties` (null deletes a key), `validFrom`, `validUntil`; unspecified fields carry over). Verified human authority only. | With `relationId`, a standalone historical record can be corrected (stays history). Otherwise **rejected**. |

**Single-valued predicates.** A short, code-reviewed list
(`SINGLE_VALUED_PREDICATES` in `proposal.ts`: `born_in`, `lives_in`,
`married_to`, `reports_to`) names predicates that can have only one
**current** value per subject. An `add` of a second current value is held as
`proposed`, continues the version lineage, and its reason tells the caller
to say what it means: `replace` (it changed) or `correct` (the current value
is wrong). History (`validUntil` in the past) is never constrained, and
concurrent adds are serialized by the `(subject, predicate)` lock, so only
one becomes current. The list is deliberately conservative: anything not
listed (`works_at`, `owns`, `uses`, `knows`, `member_of`, ...) stays
multi-valued, because two current values are legitimate there. It is not an
ontology and not model-editable; adding a predicate is a reviewed code
change. A merge that would leave the survivor with two current values of a
listed predicate is refused as a transfer conflict.

**`correct` vs `replace`.** `replace` (and `end`) record a **change in the
world**: the old fact *was* true until `valid_until`, then it is `superseded`.
`correct` records that **Amy's belief was wrong**: the old row keeps its
original values and sources (plus the correction's source), gets no
`valid_until`, and is marked `rejected` + `corrected_by`. Valid-time reads
(`asOf`) then show the corrected value for the whole period; `knownAt` before
the correction still shows what Amy believed. A row inside a supersession
chain can't be corrected (that would rewrite neighbouring history; use
`retract` + `replace`); identical "corrections" are refused. The database
enforces the link (guard v2, migration 39): `corrected_by` only on rejected
rows, set once, pointing at an accepted row with the same subject and
predicate; history may become `rejected` only in the same update that sets
`corrected_by`.

Transaction time is never rewritten by a correction. Migration 39 replaces
38's `memory_relations_times` with one change: a superseded (history) row
that is later rejected keeps its `closed_at`. Without it, correcting a
history row would move `closed_at` to the correction time and make
`knownAt` reads claim that history was "believed current" in between, which
it never was. Tests cover successive corrections of a current fact (each
`knownAt` window shows the belief of its time, `asOf` always shows the final
value, earlier rows' times are untouched) and of a historical record. This
is still **not** a full bitemporal model: "what did Amy believe *about the
past* at time K" is not a supported read.

### Optimistic concurrency (`expectedVersion`)
Every relation outcome and read carries the row's `version`. Pass it back as
`expectedVersion` to say "apply this only if the fact is still what I saw":

- it is checked against the targeted row (the `relationId`, or the active
  row of the triple; for `replace`, the single current value of the subject
  and predicate);
- a mismatch, a missing row, or several current values for a `replace` is a
  **version conflict**: the WHOLE proposal is rolled back to the savepoint
  (no partial writes, including entities it created), audited with
  `errorCode: "version_conflict"`, and returned as **409**;
- every row that replaces or would replace another continues its version
  lineage (`max + 1`): `replace`, `correct`, and also the *proposed* rows
  from a low-trust `replace` or a conflicting `add`, so a writer holding the
  pre-change version can't match the new row, even if a proposal is accepted
  later. (`end`, `retract`, enrichment and merge transfers update the row in
  place and bump its version.) Tested with four concurrent corrections at the same
  version: exactly one wins.

### Concurrency
- Each proposal runs on its **own pooled connection in its own transaction**.
- Advisory transaction locks are taken in two sorted phases: all entity-name
  keys, name tokens (`tok:`), `self:<user>` and every id-referenced entity
  (`merge:<id>`), then all `(subject, predicate)` pairs. Merges take the same
  key families in the same two sorted phases (after the same per-caller
  idempotency key), and row locks in id order, so proposals and merges can't
  deadlock with each other. Proposals can't both create the same (or an
  overlapping) entity, and can't attach a fact to an entity mid-merge. A
  test races opposing and chained merges (A→B and B→A, C→A, C→B, B→C)
  against id- and name-based proposals over several rounds: no deadlocks, and
  only clean refusals.
- `replace` reads the active set **under the `(subject, predicate)` lock** and
  `FOR UPDATE`, so concurrent replaces are serialized. Each sees the previous
  one's result. Undated replaces chain in commit order. Out-of-order dated
  replaces whose start is earlier than the current value are refused, so every
  link satisfies `old.valid_until = new.valid_from` and
  `new.valid_from ≥ old.valid_from`.
- **The database, not just the service, protects the chain.** The service's
  date check only gives a friendlier error first. A test bypasses the service
  and writes SQL directly, and the database refuses each of these:
  - closing a relation before it started (CHECK, 23514);
  - a successor that starts before its predecessor (guard trigger, 23514);
  - a successor with a different predicate (guard trigger, 23514);
  - a second active copy of the same edge (unique index, 23505);
  - forging `accepted_at`/`closed_at` (the trigger overwrites them).
  Cycles, and a `superseded_by` link that is changed or set twice, are refused
  by the same migration 37 guard trigger.
- **Tests** run on separate pool connections:
  - 12 parallel creates: 1 entity, 1 edge, 12 sources;
  - 6 parallel undated replaces: 1 current value, 5 links;
  - 6 parallel out-of-order dated replaces: refused or applied, never a broken
    chain, and the current value is the latest-starting one.

## Time: valid time vs transaction time
- `valid_from` / `valid_until` are **valid time**: when the fact was true in
  the modelled world, as stated by the source.
- `accepted_at` / `closed_at` (migration 38) are **transaction time**: when
  Amy started and stopped treating the relation as a current, accepted fact.
  A trigger sets them; callers can't.
- **How the instant is chosen.** The trigger does **not** use `now()`, which is
  the transaction's *start* time. A transaction that started, then queued on a
  lock while another accepted a row, would stamp that row closed *before* it
  was accepted. A deterministic test reproduced this with the old trigger
  (`closed_at` 32 ms before `accepted_at`). Instead:
  - The service pins one instant per proposal **after acquiring all its
    locks** (`set_config('memory.tx_time', clock_timestamp())`), so instants
    follow lock order.
  - A replace's "old closed" and "new accepted" share that instant, so there
    is no gap and no overlap.
  - Writers that don't pin an instant fall back to the write's own
    `clock_timestamp()`.
  - `closed_at` is clamped to at least `accepted_at`, and a CHECK
    (`memory_relations_belief_order`) makes the inverse impossible.
- **Residual imprecision.** The instant is taken at write time, not commit
  time, so `knownAt` can be off by the few milliseconds a transaction takes to
  commit.

| Read | Meaning |
|---|---|
| default | **Current**: what Amy holds as true now (`status = active`). `includeProposed=true` adds proposals, each labelled with its status. |
| `asOf=T` | **Valid time**: what we *now* believe was true in the world at T (accepted facts, active or ended, whose validity covers T). |
| `knownAt=T` | **Transaction time**: what Amy believed was current at T (`accepted_at ≤ T < closed_at`). This includes facts later retracted, because that is what she believed then. |

Tested: a fact accepted now but valid from last month does **not** appear in
`knownAt` before its acceptance, but does appear in `asOf` last month. After a
replace, `knownAt` from before the replace still shows the old value. A later
correction (retract) does **not** change what an earlier `knownAt` returns.

This is **not a full bitemporal model**. Earlier versions of a row's
`valid_until` and properties are not kept. Enrichment changes properties in
place and is recorded through `version` plus the audit log, so
`asOf`/`knownAt` returns the row's current properties. If true
"as-of-as-known" queries are needed, the step is a version history table. That
is deliberately not built now.

## Outbox (`memory_outbox`) → Obsidian exporter (WP6)
- **Written in the same transaction** as the change: one row per
  `(proposal, entity touched)`, with `UNIQUE (write_log_id, entity_id)`. A
  committed change can't be missed, and a rolled-back one leaves nothing.
- **State-based export.** Several changes to one entity can pile up before an
  export runs. The exporter renders the entity's **current state** once and
  marks all of that entity's pending rows processed. It doesn't replay deltas,
  so order and duplicates don't matter.
- **Retry.** A failed render increments `attempts`, sets `last_error`, and
  leaves the row pending. Re-rendering is idempotent, so at-least-once delivery
  is safe.

## `POST /memory/entities/merge` (WP3; human approval only)
```jsonc
{
  "sourceEntityId": "<duplicate>",           // merged away (row kept, redirected)
  "targetEntityId": "<survivor>",
  "source": { "type": "human_correction", "ref": "amy-main", "messageRef": "1802" },
  "idempotencyKey": "optional"
}
```
A merge is an identity decision, so it is **never automatic**, and its
authority comes from the **authenticated caller**, never the body: only a
token whose policy is a logged-in human UI (`chat-ui`, i.e. Amy Lab) may
merge. The body's `human_correction` source is recorded as provenance and
grants nothing; `agent-service` is refused (403, audited) even when it cites
a verified user message asking for the merge, and so is a body that merely
claims to come from the UI. In one transaction the engine:

1. locks both entities: the same advisory keys proposals use (names,
   aliases, tokens, self, `merge:<id>`), taken as one sorted batch, then row
   locks in id order, then the `(subject, predicate)` keys of every affected
   relation (one sorted batch) and their rows in id order. The keys come
   from a pre-read of the entities; if their names changed before the locks
   were granted, the attempt restarts (up to 3 times, then 409) rather than
   taking an extra lock out of order;
2. validates the entities (same type, not a knowledge record, neither
   already merged; the user's own entity can be a target but is never merged
   away; another user's own entity is never involved);
3. validates **every** relation transfer before writing: a relation between
   the two entities (would become a self-relation), an active fact the
   target already has, or a second current value of a single-valued
   predicate refuses the whole merge with all conflicts listed;
4. re-points every relation (history included) from source to target, through
   the guard's merge exception (transaction-local `memory.merge_from` /
   `memory.merge_into`; any other re-pointing is refused by the database);
5. adds the source's name and aliases to the target as aliases (skipping any
   another live entity uses), sets the source's `merged_into` / `merged_at`,
   and re-points anything previously merged into the source (redirects stay
   one hop);
6. writes `memory_entity_merges` (moved relation ids, moved aliases, a
   snapshot of the source), the `memory_write_log` audit row and outbox rows
   for every affected entity.

All six steps commit together. A conflict found in step 3 writes nothing;
any database error after the entity checks rolls back to a savepoint, so no
transfer, alias, redirect, merge record or outbox row survives, and the
failure is audited (`rolled_back = true`, 409). A test injects a failure on
the merge's last write and checks every table.

The source row keeps its id, name, aliases and metadata. Afterwards, lookups
by its names land on the target and `{id}` references follow the redirect,
including a stale resolution selection that chose the merged entity (it
resolves to the survivor; selections still can't cross callers or users).
The database is the backstop: the guard refuses any relation insert or
re-point whose subject or object has been merged away.

**Responses:** **200** `{mergeId, writeLogId, status: "merged", movedRelationIds, movedAliases, warnings?}`;
**400** malformed (including a non-`human_correction` source); **403** the
caller isn't an authenticated human UI, or may not send `human_correction`;
**404** entity missing; **409** transfer conflicts (`conflicts[]`), already
merged, rolled back by the database, names changed during the merge, or
idempotency key reused with a different request; **422** invalid merge. Every refusal after authentication is audited in `memory_write_log`.
An unmerge is not implemented; `memory_entity_merges` records what it would
need.

## Reads
- `GET /memory/entities/resolve?name=&type=`: the same deterministic lookup,
  read-only: `{candidates, possible}` (exact/alias matches, then possible
  matches with context).
- `GET /memory/entities/:id/context?asOf=|knownAt=&includeProposed=&limit=`:
  the entity plus its one-hop relations in both directions. Each relation
  carries `status`, valid and transaction times, `version`, `supersededBy`,
  `correctedBy` and `sourceCount`. The
  response names its `view`.

## Tests
- `cd memory-engine && npm test` runs 27 unit tests (validation, trust policy,
  auth, provenance verification). The integration suite skips itself without a
  database.
- `bash scripts/test-memory-service.sh` starts a throwaway pgvector container.
  It applies migrations 23, 37, 38 and 39, checks that 38 and 39 can be
  re-applied, rolled back (39's rollback restores 37's guard and 38's
  trigger verbatim, and keeps a pre-existing `fuzzystrmatch`) and
  re-applied, clones the migrated database once per integration suite, then
  runs **90 tests** (27 unit + 63 integration: 24 write path, 11 resolution,
  15 correction/versions/single-valued, 13 merge). They cover:
  - everything above;
  - fabricated quotes, cross-user messages and Amy-authored "evidence";
  - refused `human_correction`;
  - per-caller source types and keys;
  - auth (401/403/503);
  - concurrent duplicates;
  - out-of-order replaces;
  - history protection;
  - WP3: partial names can't silently duplicate, false-positive guards,
    selections limited to the offered set, self-alias authority, merges
    impossible without human authority and atomic under conflicts and
    concurrent writers, corrections preserving history, stale versions
    unable to overwrite concurrent updates.

## Deploying (not done in this PR)
1. Set `MEMORY_API_TOKENS` and `MEMORY_ACTING_USERS` in `.env`. Without
   tokens the API stays disabled (503). Without acting users, no
   user-scoped write is authorized.
2. Apply migration 38:
   `docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d postgres < postgres/init/38-create-memory-write-log-and-outbox.sql`
3. Rebuild memory-engine only:
   `docker compose up -d --build --no-deps memory-engine`

The existing memory-engine endpoints are unchanged and unauthenticated as
before. Only `/memory/*` requires a token.

## Deploying WP3 (not done in this PR)
1. Back up `research`, then apply migration 39:
   `docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d postgres < postgres/init/39-memory-entity-resolution.sql`
   It records in `memory_migration_notes` whether `fuzzystrmatch` already
   existed (first apply wins), creates it only if missing, and calls
   `levenshtein` schema-qualified, so a pre-existing install in any schema
   is used where it is. Rollback:
   `postgres/rollback/39-memory-entity-resolution.down.sql` restores 37's
   guard and 38's times trigger verbatim, drops `fuzzystrmatch` **only if 39
   created it** (and without CASCADE), and refuses once merges or corrections
   exist. Both cases (pre-existing in a schema off the search_path, and
   absent) are exercised by the test script. Creating the extension needs a
   role that may create trusted extensions; the live `assistant` role does.
2. Rebuild memory-engine only: `docker compose up -d --build --no-deps memory-engine`.
3. `MEMORY_ACTING_USERS` stays empty until the authenticated chat identity
   is settled.

## Deliberately not in WP3
- Caller migration (agent-service still doesn't call `/memory/*`)
- An LLM call inside the engine (the caller's model chooses; the engine validates)
- Automatic merges, near-match merges, unmerge
- Evidence Registry changes, Graphiti retirement, the Obsidian exporter

## Deliberately not in WP2
- Model-assisted resolution of ambiguous names (done in WP3)
- Callers (WP7). agent-service will need to pass the stored `memory_entries`
  id of the user turn it cites.
- Retrieval expansion (WP5)
- The exporter (WP6)
- Per-service database roles
- Full bitemporal history
- Merging entities (done in WP3, human-approved only)
