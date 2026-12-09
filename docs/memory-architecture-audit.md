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

### 1.4 Anomalies found
- **Empty memory tables: resolved (2026-12-08). It was a deliberate fresh-start
  wipe, not a persistence bug.**
  - The user cleared the tables themselves.
  - On-disk evidence matches: `memory_entries` and `review_turns` were emptied on
    2026-11-28, around the commit that gave the iOS app a fixed admin user id.
    `documents` was emptied on 11-29.
  - The memory-engine `/ingest` path was verified live with a single probe row,
    which was then deleted. Its row id (~1791) shows about 1,790 entries were
    ingested before the wipe.
  - The `nomic-embed-text` embedding model is installed and responding, and
    schema columns match the INSERT statements.
  - The client-disconnect fix (`detached_stream.py`, from 10-11) is live in the running agent-service.
  - **One small open check:** an `amy-main` conversation on 2026-12-01 created
    7 entities after the wipe but left no `memory_entries` or `review_turns`
    rows. Those files haven't been modified since 11-28. That is expected if
    those tables were cleared again after 12-01. Otherwise, confirm on the next
    real (admin) chat that rows appear in both tables. Test-user traffic is
    skipped on purpose.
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

**Decided (2026-12-08): the tables stay in `research`, and the Memory Engine owns them.**

- **Ownership is a service boundary, not a database boundary.** memory-engine
  gets a connection to `research` and becomes the only application-level writer
  of `entities`, aliases, `memory_relations` and `memory_relation_sources`.
  Other services call its API. In WP7, knowledge-engine's `POST /entities`
  becomes a caller of that API.
- **The Memory Engine owns the transaction.** A logically atomic memory
  operation (resolve entities, then create, supersede or correct relations,
  then attach provenance) runs on one connection in one transaction inside the
  Memory Engine. It is never split across callers or connections.
- **Physical placement is revisited only for a real reason.** Moving to the
  `memory` DB would need an actual availability, access-control or operational
  problem with `research`, not a wish to look tidier.

## 4. WP1: the relations schema

**Files**
- Migration: `postgres/init/37-create-memory-relations.sql`
- Rollback: `postgres/rollback/37-create-memory-relations.down.sql`
- Tests: `postgres/tests/37-create-memory-relations.test.sql`, run by
  `bash scripts/test-migration-37.sh`

The test script uses a throwaway `pgvector/pgvector:pg16` container. It applies
23, then 37 twice (to check idempotency), runs 46 assertions, rolls back, checks
that the original `entities` shape and rows are intact, then rolls forward and
re-tests.

### What it adds, and how each review point is answered

**C. Name normalization**
- One SQL function, `memory_name_key(text)`, used by the generated
  `entities.name_key` column and by the alias check. The Memory Engine calls the
  same function, so normalization is never implemented twice.
- Normalization steps, in order:
  1. Unicode NFKC (fullwidth forms, non-breaking spaces)
  2. lowercase
  3. curly quotes and dash variants unified
  4. whitespace collapsed
  5. only *surrounding* quotes, brackets and sentence punctuation trimmed
- Inner punctuation and `+ # &` are kept, so "C++", "C#" and "Node.js" stay
  distinct.
- `name_key` is indexed with and without `type`. It is **not unique**: it is a
  lookup aid, not an identity guarantee.
- `entities.aliases text[]` is GIN-indexed. A CHECK rejects empty or
  un-normalized aliases.

**A. Uniqueness meaning**
- A relation's identity is (subject, predicate, object). `properties` (role,
  salary, ...) are **attributes of that one edge**, not part of its identity.
- So "works_at Fabrikam as Engineer" to "...as Manager" is an explicit
  *supersession* of the same triple, never two parallel active edges. That is
  what the one-active-edge unique index encodes, and a test covers it.
- If a genuinely parallel edge is ever needed, model the distinguishing thing as
  its own entity rather than loosening the index.
- Proposed copies are allowed alongside an active edge, so a proposal can wait
  for review.

**B. Supersession integrity**
- A trigger, `memory_relations_guard`, enforces what a foreign key can't:
  - the replacement must exist, share **subject and predicate**, and be an
    accepted fact (active or superseded);
  - the replacement can't start before the fact it replaces;
  - **no cycles**: the trigger walks the chain forward from the replacement;
  - `superseded_by` can be set **once**;
  - **superseded and rejected are terminal**. Allowed transitions are
    proposed → active or rejected, and active → superseded or rejected;
  - subject, predicate and object are **immutable**. You supersede instead of
    editing;
  - a superseded row must have `valid_until`.
- History and provenance are preserved because **only `proposed` relations can
  be deleted**. Active, superseded and rejected rows, and their sources, can't
  be. Entities referenced by relations can't be deleted either.
- Supersession flow, done by the Memory Engine in one transaction:
  1. close the old relation (status superseded, set `valid_until`);
  2. insert the new relation (it can reuse the same triple);
  3. set the old relation's `superseded_by` to the new one.

**D. Source idempotency**
- The `memory_relation_sources` unique key is
  `(relation_id, source_type, source_ref, message_ref)`.
- It stops the *same evidence* being attached to the *same relation* twice
  (retries), and a test confirms that **one chat turn can still support several
  different relations**.
- Source types: `conversation`, `document`, `tool_observation`, `external`,
  `human_correction`, `model_inference`. Excerpts are capped at 2000 chars.

**Other constraints**
- Predicates must be snake_case; the vocabulary is left open.
- No self-edges, and `valid_until` can't be before `valid_from`.
- Properties must be a JSON object, and confidence must be between 0 and 1.
- `version` supports WP4's optimistic version checks.

### Deliberate differences from the plan's sketch
| Plan sketch | This migration | Why |
|---|---|---|
| `canonical_name`, `entity_type` | keep `name`, `type` | Renaming breaks knowledge-engine and chat-ui for no gain. `name` already is the canonical name |
| `source_id` on the relation | separate `memory_relation_sources` table | The plan's own 2.3 asks for multiple sources per relation |
| status default `active` | same | `proposed` is available for WP3's low-confidence or needs-approval path |
| (none) | `superseded_by` chain + guard trigger, `version` | History is an enforced, acyclic chain; `version` supports WP4 optimistic checks |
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
- **Applied live on 2026-12-08** with the user's approval. A full `research` DB
  dump was taken first and kept outside the repo. Verified:
  - both tables and the guard trigger exist;
  - all 7 entities got a `name_key`;
  - knowledge-engine `/health` and `/entities` still work;
  - knowledge-engine's exact INSERT statement succeeds, tested inside a
    transaction that was rolled back.

## 5. Baseline evaluation (WP0 §1.2): status and plan
- **Existing harness:** `scripts/benchmark-memory-retrieval.mjs` compares
  memory-engine against Honcho on stored history. Its last result is
  `benchmark-results/memory-retrieval-2026-09-22…`. `scripts/eval-harness.mjs`
  and `regression-suite.mjs` cover chat behavior.
- **Constraint:** after the fresh start there is no real history yet, so a
  baseline run today measures nothing. The baseline has to come from the
  fixture corpus below. Don't seed synthetic rows into the live tables.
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
