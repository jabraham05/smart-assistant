-- WP1 of the memory architecture plan (docs/memory-architecture-audit.md):
-- Postgres is the canonical knowledge store, the existing knowledge-engine
-- `entities` table (23-create-entities-table.sql) is reused as the entity
-- registry, and this adds the relationship + provenance layer on top of it.
-- Schema only - nothing reads or writes these tables yet (WP2 adds the
-- Memory Service write path), and Graphiti stays untouched until WP9.
--
-- Lives in the `research` database because `entities` does: a foreign key
-- can't cross databases, so relations must sit next to the rows they point
-- at. See the audit doc's "Ownership" section for why the Memory Service can
-- still be the single write authority despite that.
--
-- Only runs automatically on a fresh postgres-data volume. Apply manually:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d research < postgres/init/37-create-memory-relations.sql
-- Re-running is safe (IF NOT EXISTS / idempotent backfill throughout).
-- Rollback: postgres/rollback/37-create-memory-relations.down.sql
-- Tests:    scripts/test-migration-37.sh
\connect research

-- ---------------------------------------------------------------------------
-- 1. Entity resolution support on the existing table.
--
-- Column naming is kept as-is (`type`, `name`) rather than renamed to
-- entity_type/canonical_name - `name` IS the canonical name, and renaming
-- would break knowledge-engine/db.ts and chat-ui for no functional gain.
-- ---------------------------------------------------------------------------

-- Deterministic lookup key: lowercased, trimmed, inner whitespace collapsed.
-- A generated column so it can never drift from `name`. Deliberately NOT
-- unique: the 7 existing rows are memorable-item sentences (type fact/
-- preference/decision) that were never deduped, and two real people can
-- share a name - uniqueness is a Memory Service decision (WP3), not a
-- storage constraint.
ALTER TABLE entities
  ADD COLUMN IF NOT EXISTS name_key TEXT
  GENERATED ALWAYS AS (lower(regexp_replace(btrim(name), '\s+', ' ', 'g'))) STORED;

-- Alternative names ("Alex", "Alex Rivera", "me"). Stored already
-- normalized the same way as name_key - the Memory Service is responsible
-- for normalizing before writing (WP3).
ALTER TABLE entities ADD COLUMN IF NOT EXISTS aliases TEXT[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS entities_type_name_key_idx ON entities (type, name_key);
CREATE INDEX IF NOT EXISTS entities_name_key_idx ON entities (name_key);
CREATE INDEX IF NOT EXISTS entities_aliases_idx ON entities USING GIN (aliases);

-- ---------------------------------------------------------------------------
-- 2. Relations. Literal values (a job title, a salary) go in `properties`,
-- not in a nullable object column - every edge joins two real entities, so
-- the Obsidian exporter (WP6) can always render it as a wikilink.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_relations (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_entity_id  UUID NOT NULL REFERENCES entities(id),
  -- snake_case, model-proposed (works_at, uses, decided, lives_in, ...).
  -- The format is enforced here; the vocabulary deliberately is not (see
  -- the plan's "don't overconstrain relationships").
  predicate          TEXT NOT NULL CHECK (predicate ~ '^[a-z][a-z0-9_]{0,63}$'),
  object_entity_id   UUID NOT NULL REFERENCES entities(id),
  properties         JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(properties) = 'object'),
  -- Both nullable: `related_to`-style edges have no meaningful validity
  -- period. valid_until IS NULL means "not known to have ended".
  valid_from         TIMESTAMPTZ,
  valid_until        TIMESTAMPTZ,
  confidence         REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  status             TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('proposed', 'active', 'superseded', 'rejected')),
  -- Set when status becomes 'superseded': the relation that replaced this
  -- one (a job change), so history is a chain, not just a closed row.
  superseded_by      UUID REFERENCES memory_relations(id),
  -- Optimistic concurrency for WP4: writers update ... WHERE id=$1 AND
  -- version=$2 and bump it, instead of last-write-wins.
  version            INTEGER NOT NULL DEFAULT 1,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (subject_entity_id <> object_entity_id),
  CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_until >= valid_from),
  CHECK (superseded_by IS NULL OR status = 'superseded'),
  CHECK (superseded_by IS NULL OR superseded_by <> id)
);

CREATE INDEX IF NOT EXISTS memory_relations_subject_idx ON memory_relations (subject_entity_id);
CREATE INDEX IF NOT EXISTS memory_relations_object_idx ON memory_relations (object_entity_id);
CREATE INDEX IF NOT EXISTS memory_relations_predicate_idx ON memory_relations (predicate);
CREATE INDEX IF NOT EXISTS memory_relations_status_idx ON memory_relations (status);

-- At most one ACTIVE copy of the same edge: a repeated proposal must
-- become a new supporting source on the existing row (section 3), not a
-- duplicate relation. Superseded/rejected/proposed history is unaffected,
-- so "worked at X, left, came back" stays representable.
CREATE UNIQUE INDEX IF NOT EXISTS memory_relations_active_unique_idx
  ON memory_relations (subject_entity_id, predicate, object_entity_id)
  WHERE status = 'active';

-- ---------------------------------------------------------------------------
-- 3. Provenance: one relation, many supporting sources. A separate table
-- rather than a JSON array so "which conversation established this?" and
-- "what else did this document support?" are both plain indexed queries.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_relation_sources (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  relation_id   UUID NOT NULL REFERENCES memory_relations(id) ON DELETE CASCADE,
  source_type   TEXT NOT NULL CHECK (source_type IN (
                  'conversation',      -- a chat turn (source_ref = session id, message_ref = turn/message id)
                  'document',          -- knowledge-engine documents.id
                  'tool_observation',  -- a tool result
                  'external',          -- web page / third-party source
                  'human_correction',  -- user corrected it (chat or, later, an Obsidian edit)
                  'model_inference'    -- inferred, not directly stated
                )),
  -- Which store the reference points into (e.g. 'chat', 'documents',
  -- 'projects', 'growth_proposals') - same convention as entities.source_table.
  source_table  TEXT,
  source_ref    TEXT NOT NULL,
  message_ref   TEXT NOT NULL DEFAULT '',
  -- Short supporting quote, capped so a whole document never lands here.
  excerpt       TEXT CHECK (excerpt IS NULL OR length(excerpt) <= 2000),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The same evidence can't be attached twice - this is what makes a
  -- retried proposal idempotent at the provenance level.
  UNIQUE (relation_id, source_type, source_ref, message_ref)
);

CREATE INDEX IF NOT EXISTS memory_relation_sources_ref_idx
  ON memory_relation_sources (source_type, source_ref);
