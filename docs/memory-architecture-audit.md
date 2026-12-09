# Memory architecture audit (WP0) and relations schema (WP1)

Status: 2026-12-08. First PR of the memory architecture plan. Schema and
documentation only. No runtime, retry, or Evidence Registry changes, and every
Graphiti writer is still running.

**Target architecture**

- **Postgres** is canonical.
- The **Memory Engine** is the single write authority. The model proposes, the
  Memory Engine validates, Postgres commits.
- **pgvector + full-text search** handle retrieval.
- **Obsidian** is a vault generated from Postgres.
- **Graphiti/FalkorDB** are retired in WP9.

## 1. What exists today

Live row counts were taken read-only from the running stack on 2026-12-08.

| Store | Where | Owner (writes) | Shape | Live rows |
|---|---|---|---|---|
| `memory_entries` | `memory` DB | memory-engine | One row per chat message. `embedding VECTOR(768)` (nomic-embed-text, HNSW cosine), generated `content_tsv` (GIN), `domain`, `task_context_id`, `grounding` (`tool_verified`/`user_stated`/`ungrounded`), `user_id` | **0** (see 1.4) |
| `documents` / `chunks` / `findings` / `citations` | `research` DB | knowledge-engine | World knowledge. `chunks.embedding VECTOR(768)` (HNSW) + `content_tsv` | 0 documents |
| `entities` | `research` DB | knowledge-engine (`POST /entities`, `engine/entities.ts`) | `id uuid, type, name, description, status, source_table, source_id, source_path, graphiti_id, metadata, created_at, updated_at`. Each row mirrored to `knowledge-store/{type}/{id}.md` | **7** (3 fact, 3 preference, 1 decision; all from 2026-12-01; `graphiti_id` set on 0) |
| Honcho | hosted | Honcho | Peer cards (`get_user_card`, `get_user_card_for_amy`) and stored turns (`store_turn`). Its dialectic API was already replaced by memory-engine search | n/a |
| Graphiti / FalkorDB | `falkordb` container | graphiti-service | Episodes → LLM-extracted graph | **354 nodes** in graph `smart-assistant` |
| Session memory | Redis | agent-service `session_memory.py` | Recent turns only, no LLM | n/a |

### 1.1 Retrieval today
- **memory-engine `/search`.** Hybrid reciprocal-rank fusion (RRF, k=60) of pgvector
  cosine and Postgres full-text search, with an optional `domain`/`task_context_id`
  filter. `ungrounded` assistant rows are filtered out after `memory_forget`. It is
  called on every turn by `context_builder.build_context` and by the `memory_recall`
  MCP tool.
- **knowledge-engine `/search`.** The same hybrid pattern over `chunks`. It is
  called on every turn and by the `knowledge_lookup`/`knowledge_search` tools.
- **Context assembly** (`context_builder._select_pool` + `context_budget.py`).
  Memory, knowledge, task and goal candidates go into one ranked pool, which is
  filled greedily up to a character budget (`fast` 3000 / `tool` 6000 /
  `planning` 12000).
- **No relationship-aware retrieval exists anywhere.** Nothing reads Graphiti's
  `/search`.

### 1.2 Who writes `entities` today
| Caller | Path | Types written |
|---|---|---|
| Per-turn classifier `memorableItems` | `agent-service/src/main.py:545` → `knowledge_client.create_entity_from_chat` → `POST /entities` | fact, preference, decision, learning. `name` = first 80 chars of a sentence |
| Behavior feedback | `main.py:504-543` | learning |
| Project consolidation | `knowledge-engine/src/engine/consolidate.ts` | project |
| Mastery documents | `knowledge-engine/src/engine/mastery.ts` (rewrites its own file) | mastery doc |

All of these skip the test user (`is_test_user`).

### 1.3 Consolidation and deduplication
- **`entities`: none.** The `knowledge_client.create_entity_from_chat` docstring
  says knowledge-engine dedupes, but `POST /entities` only checks that `type` and
  `name` are present. There is also no lookup by name. WP1 adds `name_key` and
  `aliases` for this.
- **`memory_entries`: none.** Every message is stored, and the retrieval-side
  filters do the work.
- **Research queue:** deduplicates by title-word overlap.

### 1.4 Anomalies found (not fixed in this PR)
- **`memory_entries` is empty**, and so are `documents`, while 7 admin entities
  exist from 2026-12-01. Either the memory and research DBs were reset after
  12-01, or admin-user ingest isn't landing. This must be explained **before**
  WP2's baseline evaluation. Otherwise there is nothing real to compare against.
  The recent agent-service traffic in the logs is test-user traffic (`req-test-1`),
  which ingest skips on purpose.
- **The existing `entities` rows are notes, not world entities.** Each one is a
  `fact`/`preference`/`decision` row whose `name` is the first 80 characters of a
  sentence (for example, "User received a job offer from <company>…"). The
  facts the graph needs (user → works_at → company) are buried in prose.
  WP2 should treat these as note-type records that can link to real entities
  (for example with a `mentions` relation). They should not be resolved as
  entities themselves.

## 2. Graphiti dependency inventory (for WP9; nothing removed yet)

**Writers.** All are fire-and-forget POSTs to `/episodes` with body
`{name, episodeBody, sourceDescription}`.

| Location | Episode |
|---|---|
| `agent-service/src/growth_graphiti.py` (helper) ← `growth_db.py:316` | `growth-proposal-{id}` |
| `growth_graphiti.py` ← `growth_consolidate.py:372` | `growth-consolidated-{id}` |
| `knowledge-engine/src/engine/consolidate.ts:23` (+ `backfillGraphitiId`) | `project-consolidated-{id}` |
| `knowledge-engine/src/index.ts:~534` | `project-approved-{id}` |
| `event-bus/src/index.ts:~132` | `goal-created-{id}` |

**Readers.**
- chat-ui only: `lib/graphiti-client.ts` → `app/api/knowledge-graph/route.ts` →
  `components/amy-lab/KnowledgeGraphView.tsx`.
- The data shape is `{nodes:[{id,label,summary?,kind}], edges:[{source,target,type,fact?}]}`.
  WP8 should keep this shape so the view can be re-pointed rather than rewritten.
- `graphiti_id` is used by `AmyLab.tsx` and `EntitiesView.tsx` for "view in graph",
  and by `chat-ui/src/lib/knowledge-engine-client.ts`.

**Config and infrastructure.**
- `GRAPHITI_SERVICE_URL` in `agent-service/src/config.py`,
  `knowledge-engine/src/config.ts` and `event-bus/src/config.ts`.
- docker-compose: the `graphiti-service` and `falkordb` services, the
  `falkordb-data` volume, and `depends_on` entries in knowledge-engine and
  agent-service.
- `scripts/reset-everything.mjs` (removes the volume).
- Docs: `architecture.md`, `growth-engine.md`, `knowledge-engine.md`,
  `event-bus-and-goals.md`, `agent-service.md`.

**Before WP9:** back up the 354-node graph and keep it for the rollback period.
For example, run `docker exec assistant-falkordb-1 redis-cli SAVE` and copy
`/data/dump.rdb` out of the container. None of these writers has a side effect
besides the episode write and the `graphiti_id` backfill, so the removal is
mechanical.

## 3. Ownership

| Responsibility | Owner |
|---|---|
| Memory writes, entity resolution, relation validation, temporal logic | Memory Engine (WP2/WP3) |
| Semantic + keyword retrieval | Memory Engine (memory) / knowledge-engine (documents); unchanged |
| Relationship expansion | Memory Engine retrieval layer (WP5) |
| Document and research knowledge, project consolidation | knowledge-engine, writing entities/relations **through** the Memory Engine API (WP7) |
| Peer cards / interaction modeling | Honcho (unchanged) |
| Context assembly | agent-service `context_builder` |
| Human-readable graph | Obsidian exporter (WP6) |

**Open decision for WP2: where the entity and relation tables live.**
`entities` sits in the `research` DB, and foreign keys can't cross databases, so
this PR puts the relation tables next to it. "Memory Engine is the authority"
then means one of two things:

- **(A) Recommended for now.** memory-engine gets a second connection pool to
  `research` and becomes the only writer of `entities` and `memory_relations`.
  knowledge-engine's `POST /entities` becomes a thin proxy to it in WP7. This
  needs no data move.
- **(B)** Move `entities` and the relation tables into the `memory` DB. This is
  cleaner ownership, and with only 7 rows the move is cheap today. But
  knowledge-engine's `source_path` files, chat-ui's Entities view and the mastery
  documents would all have to follow.

This is a logical-authority question, not a storage one. Both options keep one
write path.

## 4. WP1: the relations schema

**Files**
- Migration: `postgres/init/37-create-memory-relations.sql`
- Rollback: `postgres/rollback/37-create-memory-relations.down.sql`
- Tests: `postgres/tests/37-create-memory-relations.test.sql`, run by
  `bash scripts/test-migration-37.sh`

The test script uses a throwaway `pgvector/pgvector:pg16` container. It applies
23, then 37 twice (to check idempotency), runs 27 assertions, rolls back, checks
that the original `entities` shape and rows are intact, then rolls forward and
re-tests.

### What it adds
- **`entities.name_key`**: a generated column (lowercased, trimmed,
  whitespace-collapsed), so it can't drift from `name`. It is indexed with and
  without `type`. It is **not unique**: two people can share a name, and the 7
  existing rows were never deduped. Uniqueness is decided by the Memory Engine's
  resolution logic, not by a storage constraint.
- **`entities.aliases text[]`**: GIN-indexed. Lookups for "Alex", "Alex Rivera"
  and "me" are deterministic.
- **`memory_relations`**:
  - Columns: subject, `predicate`, object, `properties jsonb`, `valid_from`,
    `valid_until`, `confidence`, `status` (`proposed`/`active`/`superseded`/`rejected`),
    `superseded_by`, `version`, `created_at`, `updated_at`.
  - Predicates must be snake_case. The predicate vocabulary is left open.
  - **At most one `active` copy of each (subject, predicate, object).** Inactive
    copies are allowed, so you can represent "left, then came back".
  - A relation can't point at itself. `valid_until` can't be before `valid_from`.
    `superseded_by` is only allowed when status is `superseded`.
  - You can't delete an entity that relations still reference, so history is
    never lost silently.
- **`memory_relation_sources`**:
  - One relation can have many evidence rows: `source_type` (`conversation`,
    `document`, `tool_observation`, `external`, `human_correction`,
    `model_inference`), `source_table`, `source_ref`, `message_ref`, and
    `excerpt` (at most 2000 chars).
  - Attaching the same evidence twice is a unique violation, which makes retries
    idempotent at the provenance level.

### Deliberate differences from the plan's sketch
| Plan sketch | This migration | Why |
|---|---|---|
| `canonical_name`, `entity_type` | keep `name`, `type` | Renaming breaks knowledge-engine and chat-ui for no gain. `name` already is the canonical name |
| `source_id` on the relation | separate `memory_relation_sources` table | The plan's own 2.3 asks for multiple sources per relation |
| status default `active` | same | `proposed` is available for WP3's low-confidence or needs-approval path |
| (none) | `superseded_by`, `version` | Turns history into a chain, and supports WP4's optimistic version checks |
| (none) | unique active edge, predicate format check, no self-edges | Constraints that are always true belong in the database |
| idempotency keys, outbox, audit trail | **not yet** | These belong with the write path (WP2/WP4) and the exporter (WP6). This PR adds no writers |

Literal values such as a job title or salary go in `properties` rather than a
nullable object column. Every edge joins two real entities, so the Obsidian
exporter can always render it as a wikilink.

### Applying it to the live database
```
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d research < postgres/init/37-create-memory-relations.sql
```
- It is additive and safe to re-run.
- Existing code keeps working. `SELECT *` on `entities` now also returns
  `name_key` and `aliases`, which no current consumer reads. INSERTs never set
  `name_key`, which is generated.
- To roll back, use `postgres/rollback/37-create-memory-relations.down.sql`. It
  drops the relation tables, so dump them first once WP2 starts writing.

## 5. Baseline evaluation (WP0 §1.2): status and plan
- **Existing harness:** `scripts/benchmark-memory-retrieval.mjs` compares
  memory-engine against Honcho on stored history. Its last result is
  `benchmark-results/memory-retrieval-2026-09-22…`. `scripts/eval-harness.mjs`
  and `regression-suite.mjs` cover chat behavior.
- **Blocker:** with 0 live `memory_entries`, a baseline run today measures
  nothing. Resolve anomaly 1.4 first, or seed a fixture corpus.
- **Recommendation for WP2:** a fixture-based eval with a seeded corpus and
  expected answers, covering the plan's ten categories: semantic, exact,
  relationship, temporal, historical, contradiction, entity resolution,
  provenance, concurrent updates, correction. Record accuracy, latency, query
  count and added context characters. Add a qwen3.5:9b proposal-quality set:
  malformed output, invented relations, alias confusion, wrongly closed facts.

## 6. Explicitly unchanged in this PR
- agent-service, the respond schema, `context_builder`, the retry and safety
  net, and the Evidence Registry.
- Every Graphiti writer and reader, the FalkorDB data, and Honcho.
- No service code reads or writes the new tables yet.
