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

### User identity
- The acting user comes **only** from the `X-Amy-User-Id` header, and only
  from callers allowed to act for users. Any other caller sending it gets 403.
- A `userId` or `caller` field in the body is refused with **400**.
- `"me"` resolves to the self entity of that header's user and nobody
  else's.

### Source verification (`provenance.ts`)
| Declared source | What the engine checks | Result |
|---|---|---|
| `conversation` | `messageRef` must be a `memory_entries.id` (memory-engine's own table). The message must belong to the acting user and to the claimed session (`source.ref`). Any `excerpt` must actually appear in it, ignoring whitespace and case. | User-authored message: **verified_user**, human authority, and the server-confirmed text becomes the recorded excerpt. Amy's own reply: **verified_assistant**, inference authority. Anything that can't be verified: **unverified**, inference authority, and **no excerpt is recorded**. A fabricated quote never becomes evidence. |
| `human_correction` | The same message checks, and it **must be a user-authored message**. A logged-in human-UI caller (`chat-ui`) is accepted on the strength of the caller instead. | Verified: human authority. **Otherwise refused with 403 and audited.** Claiming human authority you can't back up is refused, not downgraded. |
| `document`, `external`, `tool_observation` | Caller-attested; only the caller check applies. | `caller_attested`, attested authority. |
| `model_inference` | — | `caller_attested`, inference authority. |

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
The proposal's transaction and the audit of a *failed* proposal are
deliberately separate. A rolled-back transaction can't carry its own audit
row.

| Outcome | Audited? | How |
|---|---|---|
| 200 applied / partial / rejected (per-item rejections) | **Always** | Same transaction as the changes. The audit row exists if and only if the changes committed. |
| 422 rolled back by a constraint or date conflict | **Yes, best effort** | All knowledge changes are rolled back first. The rejection is then written in a **separate transaction** (`rolled_back = true`). If that second write fails (for example, the database is unreachable), the 422 is still returned and the failure is logged to stderr. The original error is never masked. |
| 403 refused `human_correction` provenance | **Yes** | A separate single-statement write; nothing else was attempted. |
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
- **Concurrent duplicates:** an advisory lock on `idem:<caller>:<key>`
  serializes them. The first applies; the rest wait, then replay its result.
  Tested with 8 concurrent duplicates: one application, one log row, one
  source.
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
- The migration 37 unique index and guard trigger (no cycles, same
  subject and predicate, successor not earlier) remain the backstop.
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

| Read | Meaning |
|---|---|
| default | **Current**: what Amy holds as true now (`status = active`). `includeProposed=true` adds proposals, each labelled with its status. |
| `asOf=T` | **Valid time**: what we *now* believe was true in the world at T (accepted facts, active or ended, whose validity covers T). |
| `knownAt=T` | **Transaction time**: what Amy believed was current at T (`accepted_at ≤ T < closed_at`). This includes facts later retracted, because that is what she believed then. |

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
- `cd memory-engine && npm test` runs 21 unit tests (validation, trust policy,
  auth, provenance verification). The integration suite skips itself without a
  database.
- `bash scripts/test-memory-service.sh` starts a throwaway pgvector container.
  It applies migrations 23, 37 and 38, checks that 38 can be re-applied, rolled
  back and re-applied, then runs **38 tests**. They cover:
  - everything above;
  - fabricated quotes, cross-user messages and Amy-authored "evidence";
  - refused `human_correction`;
  - per-caller source types and keys;
  - auth (401/403/503);
  - concurrent duplicates;
  - out-of-order replaces;
  - history protection.

## Deploying (not done in this PR)
1. Set `MEMORY_API_TOKENS` in `.env`. Without it the API stays disabled (503).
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
