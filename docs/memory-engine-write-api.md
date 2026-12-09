# Memory Engine write API (WP2)

> The model proposes knowledge. The Memory Engine validates it. Postgres
> commits it. Obsidian presents it.

This is the single write path for the knowledge model: `entities` (resolution
and aliases), `memory_relations` and `memory_relation_sources`, with the
schema from migrations 37 and 38.

- **Code:** `memory-engine/src/memory/`
  - `proposal.ts`: pure validation and trust policy
  - `service.ts`: the transactional writes
  - `routes.ts`: HTTP
- **Status:** no caller uses it yet. Callers move onto it in WP7, and Graphiti
  stays running until WP9.

## Ownership
- memory-engine opens a second pool to the `research` database
  (`RESEARCH_DB_NAME`, default `research`, with the same server and
  credentials). That database is where `entities` lives.
- Ownership is a **service boundary**. No other service should write these
  tables. This is enforced by convention plus WP7, not by database roles, since
  every service shares the `assistant` login. Per-service roles are a possible
  later hardening step.
- **One proposal = one transaction on one connection.** Entity
  resolution and creation, relation changes, provenance, the audit row and the
  outbox rows commit together or not at all.

## `POST /memory/proposals`

```jsonc
{
  "idempotencyKey": "amy-main:turn-1234",   // optional; strongly recommended
  "userId": "admin",                         // needed to resolve "me"/"user"
  "caller": "agent-service:chat",            // free text, audit only
  "source": {                                // required: the evidence
    "type": "conversation",                  // conversation | document | tool_observation |
                                             // external | human_correction | model_inference
    "table": "chat", "ref": "amy-main", "messageRef": "turn-1234",
    "excerpt": "I'm starting at Fabrikam as an engineer."   // capped at 2000 chars
  },
  "entities": [                              // optional: aliases/description for entities
    { "name": "Fabrikam", "type": "organization", "aliases": ["Fab"] }
  ],
  "relations": [
    {
      "subject": "me",                       // "me" | {self:true} | {id} | {name, type?} | "Name"
      "predicate": "works_at",               // normalized to snake_case
      "object": { "name": "Fabrikam", "type": "organization" },
      "properties": { "role": "Engineer" },  // attributes of the edge, not its identity
      "validFrom": "2026-12-01", "validUntil": null,
      "confidence": 0.95,                    // default 0.8
      "mode": "add"                          // add | replace | end | retract
    }
  ]
}
```

**Responses**
- **200** returns `{proposalId, status: applied|partial|rejected, replayed, entities[], relations[]}`,
  with an outcome and reason for every item.
- **400** means the envelope is malformed.
- **409** means the `idempotencyKey` was already used with a different body.
- **422** means a database constraint or date inconsistency rolled back the
  whole proposal. The rejection is recorded in `memory_write_log`.

### Entity resolution (deterministic; the model never picks an id)
| Reference | Behavior |
|---|---|
| `"me"`, `"user"`, `"I"`, `{self:true}` | The person entity tagged `metadata.selfUserId = userId`. Created as "Me" (alias `me`) the first time. One per user. |
| `{id}` | Must exist. |
| `{name, type?}` | `memory_name_key(name)` against `name_key` **or** `aliases`, excluding knowledge records (`fact`, `preference`, `decision`, `learning`, `mastery_topic`) and self entities. One match: resolved. **Several: `ambiguous`, never guessed.** None with a type: created. None without a type: `not_found`. |

- Existing entities are **never merged**.
- An alias that another entity of the same type already answers to is skipped
  with a warning.
- A new entity's description is set only when it is created. Existing
  descriptions are never overwritten.

### Trust policy
- `model_inference` sources, and anything with `confidence < 0.6`, are stored
  as **`proposed`**. They are kept with their sources but are not treated as
  fact, and they can't end or replace an active fact.
- Identical proposals collapse onto one row, which gains more sources.

### Relation modes
| Mode | Existing active (same subject, predicate, object) | Otherwise |
|---|---|---|
| `add` | Same properties: **confirmed** (adds the source, raises confidence). Only new keys: **enriched** (merged, `version`+1). A changed value: stored as **proposed** and the active fact is untouched. | **created**. If `validUntil` is in the past, **recorded_historical** (stored as superseded). Warns when another active value exists for the same subject and predicate. |
| `replace` | Closes **every** active value for the subject and predicate at `validFrom` (default now), inserts the new value from that time, and links `superseded_by`, all in one transaction. A start date before a current fact's start: 422, rolled back. | Same. |
| `end` | Sets superseded with `valid_until = validUntil` (default now). History stays. | **rejected** (nothing to end). |
| `retract` | Sets **rejected**, which is a correction. Requires a `human_correction` or `conversation` source. The row and its sources are kept. | Retracts a matching proposal if there is one, otherwise **rejected**. |

### Concurrency and idempotency
- Advisory transaction locks are taken in two sorted phases: every entity name
  key first, then every (subject, predicate). Two proposals can't deadlock and
  can't both create the same entity.
  - Tested with 12 parallel proposals creating one entity and one edge.
  - Tested with 6 parallel replaces, leaving one current value and a
    5-link chain.
- The migration 37 unique index and guard trigger remain the backstop.
- **Idempotency:** the same `idempotencyKey` with the same body (canonical
  JSON, SHA-256) returns the stored response with `replayed: true`. A
  different body returns 409.
- Every proposal, accepted or rejected, gets a `memory_write_log` row. That is
  the audit trail.

### Outbox
- Each entity touched by a committed proposal gets a `memory_outbox` row
  (`processed_at` NULL) **in the same transaction**.
- The Obsidian exporter (WP6) consumes it, so a committed change can't be
  missed.

## Reads
- `GET /memory/entities/resolve?name=&type=`: the same deterministic
  lookup, read-only.
- `GET /memory/entities/:id/context?asOf=&includeProposed=&limit=`: the entity
  plus its one-hop relations in both directions.
  - The default is the current (`active`) view.
  - `asOf` gives a point-in-time view over accepted facts.

## Tests
- `cd memory-engine && npm test` runs the unit tests (validation, trust policy,
  property comparison). The integration suite skips itself without a database.
- `bash scripts/test-memory-service.sh` starts a throwaway pgvector container,
  applies migrations 23, 37 and 38, then runs everything: 27 tests, covering
  resolution, ambiguity, aliases, confirm/enrich/conflict, replace chains,
  point-in-time reads, end/retract, historical facts, the trust policy,
  idempotency, rollback-on-constraint with audit, concurrency races, and HTTP
  status mapping.

## Deploying (not done in this PR)
1. Apply migration 38:
   `docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d postgres < postgres/init/38-create-memory-write-log-and-outbox.sql`
2. Rebuild memory-engine only:
   `docker compose up -d --build --no-deps memory-engine`

The existing memory-engine endpoints are unchanged.

## Deliberately not in WP2
- Model-assisted resolution of ambiguous names
- Calling this from chat or growth (WP7)
- Retrieval expansion (WP5)
- The exporter (WP6)
- Removing Graphiti (WP9)
- A predicate vocabulary
- Merging entities
