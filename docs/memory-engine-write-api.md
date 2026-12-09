# Memory Engine write API (WP2)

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
      "mode": "add"                          // add | replace | end | retract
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
- **409** means the idempotency key was reused with a different request.
- **422** means a constraint or date inconsistency rolled the proposal back.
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

### Entity resolution (deterministic; the model never picks an id)
| Reference | Behavior |
|---|---|
| `"me"` / `{self:true}` | The person entity tagged `metadata.selfUserId = <acting user>`, created as "Me" the first time. If there is no acting user, it is `rejected`. |
| `{id}` | Must exist. Passing an id is how a caller resolves an earlier ambiguity, using a candidate the engine returned. |
| `{name, type?}` | `memory_name_key(name)` matched against `name_key` **or** `aliases`, excluding knowledge records (`fact`, `preference`, `decision`, `learning`, `mastery_topic`) and self entities. One match: resolved. **Several: `ambiguous` with candidates, never guessed.** None with a type: created. None without a type: `not_found`. |

- Entities are never merged.
- An alias that another entity of the same type already answers to is skipped
  with a warning.

### Relation modes
| Mode | Existing active (same subject, predicate, object) | Otherwise |
|---|---|---|
| `add` | Same properties: **confirmed** (adds a source, may raise confidence). Only new keys: **enriched**. A changed value: stored as **proposed** and the active fact is untouched. | **created**. A `validUntil` in the past gives **recorded_historical** (stored as superseded). Warns when another active value exists for the same subject and predicate. |
| `replace` | Closes every **active** value for the subject and predicate at `validFrom` (default now), inserts the new value, and links `superseded_by`. **Already-ended history is never touched.** A replace that starts before a current value started is **422, fully rolled back**. The chain can only move forward in valid time. | Same. |
| `end` | Sets superseded with `valid_until` (default now). | **rejected** (nothing to end). |
| `retract` | Sets **rejected** (a correction); the row and its sources are kept. Verified human authority only. | Retracts a matching proposal if there is one, otherwise **rejected**. |

### Concurrency
- Each proposal runs on its **own pooled connection in its own transaction**.
- Advisory transaction locks are taken in two sorted phases: all entity-name
  keys (plus `self:<user>`), then all `(subject, predicate)` pairs. Proposals
  can't deadlock and can't both create the same entity.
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

## Reads
- `GET /memory/entities/resolve?name=&type=`: the same deterministic lookup,
  read-only.
- `GET /memory/entities/:id/context?asOf=|knownAt=&includeProposed=&limit=`:
  the entity plus its one-hop relations in both directions. Each relation
  carries `status`, valid and transaction times, and `sourceCount`. The
  response names its `view`.

## Tests
- `cd memory-engine && npm test` runs 22 unit tests (validation, trust policy,
  auth, provenance verification). The integration suite skips itself without a
  database.
- `bash scripts/test-memory-service.sh` starts a throwaway pgvector container.
  It applies migrations 23, 37 and 38, checks that 38 can be re-applied, rolled
  back and re-applied, then runs **46 tests** (22 unit + 24 integration). They cover:
  - everything above;
  - fabricated quotes, cross-user messages and Amy-authored "evidence";
  - refused `human_correction`;
  - per-caller source types and keys;
  - auth (401/403/503);
  - concurrent duplicates;
  - out-of-order replaces;
  - history protection.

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

## Deliberately not in WP2
- Model-assisted resolution of ambiguous names
- Callers (WP7). agent-service will need to pass the stored `memory_entries`
  id of the user turn it cites.
- Retrieval expansion (WP5)
- The exporter (WP6)
- Per-service database roles
- Full bitemporal history
- Merging entities
