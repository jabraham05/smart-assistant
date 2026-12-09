-- WP1 of the memory architecture plan (docs/memory-architecture-audit.md):
-- Postgres is the canonical knowledge store, the existing `entities` table
-- (23-create-entities-table.sql) is reused as the entity registry, and this
-- adds the relationship + provenance layer on top of it. Schema only - the
-- Memory Engine write API (WP2) is the only application-level writer these
-- tables are meant to have; Graphiti stays untouched until WP9.
--
-- Lives in the `research` database because `entities` does: foreign keys
-- can't cross databases. Physical placement is not ownership - the Memory
-- Engine owns these tables as a service boundary, and owns the transaction
-- for any logically atomic memory operation.
--
-- Only runs automatically on a fresh postgres-data volume. Apply manually:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d research < postgres/init/37-create-memory-relations.sql
-- Re-running is safe (IF NOT EXISTS / CREATE OR REPLACE throughout).
-- Rollback: postgres/rollback/37-create-memory-relations.down.sql
-- Tests:    scripts/test-migration-37.sh
\connect research

-- ---------------------------------------------------------------------------
-- 1. Name normalization - ONE definition, used by the generated name_key
--    column and the aliases CHECK, and callable by the Memory Engine so it
--    never re-implements it. A lookup aid, never an identity guarantee
--    (two people can share a name), which is why nothing here is unique.
--
--    Steps: Unicode NFKC (fullwidth/compat forms, NBSP -> space) -> lower ->
--    unify curly quotes and dash variants -> collapse whitespace -> trim
--    SURROUNDING quotes/brackets/sentence punctuation only. Inner punctuation
--    and + # & are kept on purpose: "C++", "C#", "Node.js" and "AT&T" must
--    not collapse into "c", "c", "nodejs", "att".
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION memory_name_key(raw TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $fn$
  SELECT regexp_replace(
           regexp_replace(
             translate(lower(normalize(raw, NFKC)),
                       U&'\2018\2019\02BC\201C\201D\2010\2011\2012\2013\2014\2015',
                       $t$'''""------$t$),
             '\s+', ' ', 'g'),
           $r$^[\s"'`.,;:!?()\[\]{}]+|[\s"'`.,;:!?()\[\]{}]+$$r$, '', 'g')
$fn$;

-- True when every alias is non-empty and already in memory_name_key form.
-- Wrapped in a function because a CHECK can't contain a subquery.
CREATE OR REPLACE FUNCTION memory_aliases_normalized(a TEXT[]) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $fn$
  SELECT NOT EXISTS (SELECT 1 FROM unnest(a) e WHERE e IS NULL OR e = '' OR e <> memory_name_key(e))
$fn$;

-- `type`/`name` keep their existing names (not entity_type/canonical_name):
-- `name` already IS the canonical name, and renaming would break
-- knowledge-engine/db.ts and chat-ui for no functional gain.
ALTER TABLE entities
  ADD COLUMN IF NOT EXISTS name_key TEXT GENERATED ALWAYS AS (memory_name_key(name)) STORED;
ALTER TABLE entities ADD COLUMN IF NOT EXISTS aliases TEXT[] NOT NULL DEFAULT '{}';
DO $$ BEGIN
  ALTER TABLE entities ADD CONSTRAINT entities_aliases_normalized CHECK (memory_aliases_normalized(aliases));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS entities_type_name_key_idx ON entities (type, name_key);
CREATE INDEX IF NOT EXISTS entities_name_key_idx ON entities (name_key);
CREATE INDEX IF NOT EXISTS entities_aliases_idx ON entities USING GIN (aliases);

-- ---------------------------------------------------------------------------
-- 2. Relations.
--
-- Identity of a relation = (subject, predicate, object). `properties` are
-- ATTRIBUTES of that one edge (role, salary, ...), not part of its
-- identity. So "works_at Fabrikam as Engineer" -> "works_at Fabrikam as
-- Manager" is a SUPERSESSION (close the old edge, open a new one with the
-- new properties, link them), never two parallel active edges. That's what
-- the one-active-edge unique index below encodes. If a genuinely parallel
-- edge is ever needed (two concurrent roles at one employer), model the
-- distinguishing thing as its own entity rather than loosening this.
--
-- Every edge joins two real entities (literals live in `properties`), so
-- the Obsidian exporter (WP6) can always render it as a wikilink.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_relations (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_entity_id  UUID NOT NULL REFERENCES entities(id),
  -- snake_case, model-proposed (works_at, uses, mentions, ...). Format is
  -- enforced; vocabulary deliberately is not.
  predicate          TEXT NOT NULL CHECK (predicate ~ '^[a-z][a-z0-9_]{0,63}$'),
  object_entity_id   UUID NOT NULL REFERENCES entities(id),
  properties         JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(properties) = 'object'),
  -- Both nullable: `related_to`-style edges have no meaningful period.
  valid_from         TIMESTAMPTZ,
  valid_until        TIMESTAMPTZ,
  confidence         REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  -- proposed -> active | rejected;  active -> superseded | rejected.
  -- superseded and rejected are terminal (enforced by the trigger below).
  status             TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('proposed', 'active', 'superseded', 'rejected')),
  -- The relation that replaced this one. NULL on a superseded row means it
  -- ended with no replacement (left a job, stopped using a tool).
  superseded_by      UUID REFERENCES memory_relations(id),
  -- Optimistic concurrency for WP4: UPDATE ... WHERE id=$1 AND version=$2.
  version            INTEGER NOT NULL DEFAULT 1,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (subject_entity_id <> object_entity_id),
  CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_until >= valid_from),
  CHECK (superseded_by IS NULL OR status = 'superseded'),
  CHECK (superseded_by IS NULL OR superseded_by <> id),
  -- A superseded fact must say when it stopped being true.
  CHECK (status <> 'superseded' OR valid_until IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS memory_relations_subject_idx ON memory_relations (subject_entity_id);
CREATE INDEX IF NOT EXISTS memory_relations_object_idx ON memory_relations (object_entity_id);
CREATE INDEX IF NOT EXISTS memory_relations_predicate_idx ON memory_relations (predicate);
CREATE INDEX IF NOT EXISTS memory_relations_status_idx ON memory_relations (status);
CREATE INDEX IF NOT EXISTS memory_relations_superseded_by_idx ON memory_relations (superseded_by);

CREATE UNIQUE INDEX IF NOT EXISTS memory_relations_active_unique_idx
  ON memory_relations (subject_entity_id, predicate, object_entity_id)
  WHERE status = 'active';

-- Integrity rules a foreign key alone can't express. Raised as
-- check_violation (23514) so callers can treat them like any CHECK.
--
-- Supersession flow (what the Memory Engine does in ONE transaction):
--   1. UPDATE old SET status='superseded', valid_until=<t>
--   2. INSERT new (status 'active')        -- may reuse the same triple
--   3. UPDATE old SET superseded_by=new.id -- allowed exactly once
CREATE OR REPLACE FUNCTION memory_relations_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  repl memory_relations%ROWTYPE;
  cursor_id UUID;
  hops INT := 0;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Accepted or once-accepted facts are history; only never-accepted
    -- drafts may be removed (their sources cascade with them).
    IF OLD.status <> 'proposed' THEN
      RAISE EXCEPTION 'memory_relations %: only proposed relations can be deleted (status is %)', OLD.id, OLD.status
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.subject_entity_id <> OLD.subject_entity_id OR NEW.predicate <> OLD.predicate
       OR NEW.object_entity_id <> OLD.object_entity_id THEN
      RAISE EXCEPTION 'memory_relations %: subject/predicate/object are immutable - supersede instead', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status <> OLD.status AND NOT (
         (OLD.status = 'proposed' AND NEW.status IN ('active', 'rejected')) OR
         (OLD.status = 'active'   AND NEW.status IN ('superseded', 'rejected'))) THEN
      RAISE EXCEPTION 'memory_relations %: illegal status transition % -> %', OLD.id, OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS DISTINCT FROM OLD.superseded_by THEN
      RAISE EXCEPTION 'memory_relations %: superseded_by is already set and cannot change', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.superseded_by IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.superseded_by IS DISTINCT FROM OLD.superseded_by) THEN
    SELECT * INTO repl FROM memory_relations WHERE id = NEW.superseded_by;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'memory_relations %: replacement % does not exist', NEW.id, NEW.superseded_by
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF repl.subject_entity_id <> NEW.subject_entity_id OR repl.predicate <> NEW.predicate THEN
      RAISE EXCEPTION 'memory_relations %: replacement % must share subject and predicate', NEW.id, repl.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF repl.status NOT IN ('active', 'superseded') THEN
      RAISE EXCEPTION 'memory_relations %: replacement % is %, not an accepted fact', NEW.id, repl.id, repl.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF repl.valid_from IS NOT NULL AND NEW.valid_from IS NOT NULL AND repl.valid_from < NEW.valid_from THEN
      RAISE EXCEPTION 'memory_relations %: replacement % starts before the fact it replaces', NEW.id, repl.id
        USING ERRCODE = 'check_violation';
    END IF;
    -- No cycles: following the chain forward from the replacement must
    -- never come back to this row.
    cursor_id := repl.superseded_by;
    WHILE cursor_id IS NOT NULL LOOP
      hops := hops + 1;
      IF cursor_id = NEW.id OR hops > 10000 THEN
        RAISE EXCEPTION 'memory_relations %: supersession would create a cycle', NEW.id
          USING ERRCODE = 'check_violation';
      END IF;
      SELECT superseded_by INTO cursor_id FROM memory_relations WHERE id = cursor_id;
    END LOOP;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS memory_relations_guard_trg ON memory_relations;
CREATE TRIGGER memory_relations_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON memory_relations
  FOR EACH ROW EXECUTE FUNCTION memory_relations_guard();

-- ---------------------------------------------------------------------------
-- 3. Provenance: one relation, many supporting sources - and one source
--    (a conversation turn, a document) can support many relations. The
--    uniqueness key includes relation_id for exactly that reason: it only
--    stops the SAME evidence being attached to the SAME relation twice
--    (idempotent retries), never one turn backing several facts.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_relation_sources (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  relation_id   UUID NOT NULL REFERENCES memory_relations(id) ON DELETE CASCADE,
  source_type   TEXT NOT NULL CHECK (source_type IN (
                  'conversation',      -- chat turn (source_ref = session id, message_ref = turn/message id)
                  'document',          -- knowledge-engine documents.id
                  'tool_observation',  -- a tool result
                  'external',          -- web page / third-party source
                  'human_correction',  -- user corrected it (chat or, later, an Obsidian edit)
                  'model_inference'    -- inferred, not directly stated
                )),
  -- Which store the reference points into ('chat', 'documents', 'projects', ...),
  -- same convention as entities.source_table.
  source_table  TEXT,
  source_ref    TEXT NOT NULL,
  message_ref   TEXT NOT NULL DEFAULT '',
  excerpt       TEXT CHECK (excerpt IS NULL OR length(excerpt) <= 2000),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (relation_id, source_type, source_ref, message_ref)
);

CREATE INDEX IF NOT EXISTS memory_relation_sources_ref_idx
  ON memory_relation_sources (source_type, source_ref);
