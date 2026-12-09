-- WP3 of the memory architecture plan: entity resolution and validation
-- (plus the WP4 remainder). Additive except for a REPLACED guard function
-- (memory_relations_guard from 37) that gains two narrow, explicit
-- exceptions. Contract: docs/memory-engine-write-api.md.
--
-- Apply manually (doesn't auto-run on an existing volume):
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d postgres < postgres/init/39-memory-entity-resolution.sql
-- Rollback: postgres/rollback/39-memory-entity-resolution.down.sql (restores 37's guard)
\connect research

-- fuzzystrmatch provides levenshtein() for typo near-matches. Handled
-- defensively, because it may already exist (another app, a previous
-- install, a different schema):
--   * whether THIS migration created it is recorded once (first apply wins,
--     re-applies don't overwrite) in memory_migration_notes;
--   * the rollback drops the extension only if 39 created it, and without
--     CASCADE - it refuses if anything else has come to depend on it;
--   * an existing install is used in whatever schema it lives in: the
--     function below calls it schema-qualified, so it doesn't depend on
--     search_path.
CREATE TABLE IF NOT EXISTS memory_migration_notes (
  key       TEXT PRIMARY KEY,
  value     TEXT NOT NULL,
  noted_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO memory_migration_notes (key, value)
SELECT '39.fuzzystrmatch_created_by_39',
       CASE WHEN EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'fuzzystrmatch') THEN 'false' ELSE 'true' END
ON CONFLICT (key) DO NOTHING;
CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;

-- ---------------------------------------------------------------------------
-- 1. Name tokens for POSSIBLE-match detection. A possible match is a reason
--    to ask for resolution, never proof of identity (see service.ts).
--    Tokens: memory_name_key() split on non-alphanumerics, non-digit tokens
--    shorter than 2 chars and generic filler/legal-suffix words removed, so
--    "Contoso Ltd" ~ "Contoso" but "Inc" alone matches nothing.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION memory_name_tokens(raw text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT COALESCE(array_agg(DISTINCT t ORDER BY t), '{}'::text[])
    FROM unnest(regexp_split_to_array(memory_name_key(raw), '[^[:alnum:]]+')) AS t
   -- Digits are kept even when short, so "Car 1" and "Car 2" stay distinct.
   WHERE (length(t) >= 2 OR t ~ '^[0-9]+$')
     -- 'me' too: the self entity's placeholder name/alias must not make
     -- every "Me ..." name a possible match for the user.
     AND t <> ALL (ARRAY['the', 'an', 'and', 'of', 'for', 'inc', 'ltd', 'llc', 'llp', 'co', 'corp',
                         'corporation', 'company', 'group', 'plc', 'gmbh', 'ag', 'sa', 'limited', 'me'])
$fn$;

-- ---------------------------------------------------------------------------
-- Transaction-time trigger, replacing 38's with ONE change: a superseded
-- row that is later rejected (a correction of history) keeps its closed_at.
-- 38 would have moved closed_at to the correction time, retroactively
-- making knownAt reads say the old history was "believed current" between
-- its recording and its correction - which it never was. Everything else
-- is identical to 38 (rollback restores 38's verbatim).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION memory_relations_times() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  ts timestamptz := COALESCE(NULLIF(current_setting('memory.tx_time', true), '')::timestamptz, clock_timestamp());
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.accepted_at := CASE WHEN NEW.status IN ('active', 'superseded') THEN ts END;
    NEW.closed_at := CASE WHEN NEW.status IN ('superseded', 'rejected') THEN ts END;
  ELSE
    NEW.accepted_at := OLD.accepted_at;
    NEW.closed_at := OLD.closed_at;
    IF NEW.status <> OLD.status THEN
      IF NEW.status = 'active' THEN NEW.accepted_at := ts; END IF;
      IF NEW.status IN ('superseded', 'rejected') AND OLD.status <> 'superseded' THEN
        NEW.closed_at := GREATEST(ts, NEW.accepted_at);
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

-- Typo near-match between two NORMALIZED names (memory_name_key output).
-- Deliberately narrow: same number of words, exactly one word differs,
-- that word has no digits and is >= 5 chars, and its edit distance is
-- <= 1 (<= 2 at >= 10 chars). So "fabrikm" ~ "fabrikam" and
-- "jordan smyth" ~ "jordan smith", but NOT "northwind"/"northwood",
-- "zeta city"/"delta city", or "apollo 11"/"apollo 13".
-- Created through format() so levenshtein is called in the schema the
-- extension actually lives in.
DO $do$
BEGIN
  EXECUTE format($f$
CREATE OR REPLACE FUNCTION memory_typo_match(a text, b text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $fn$
DECLARE
  ta text[] := regexp_split_to_array(a, ' ');
  tb text[] := regexp_split_to_array(b, ' ');
  x text;
  y text;
  diff int := 0;
BEGIN
  IF a IS NULL OR b IS NULL OR a = b OR cardinality(ta) <> cardinality(tb) THEN
    RETURN false;
  END IF;
  FOR i IN 1 .. cardinality(ta) LOOP
    IF ta[i] <> tb[i] THEN
      diff := diff + 1;
      IF diff > 1 THEN RETURN false; END IF;
      x := ta[i];
      y := tb[i];
    END IF;
  END LOOP;
  IF x ~ '[0-9]' OR y ~ '[0-9]' OR least(length(x), length(y)) < 5 OR abs(length(x) - length(y)) > 2 THEN
    RETURN false;
  END IF;
  RETURN %I.levenshtein(x, y) <= CASE WHEN least(length(x), length(y)) >= 10 THEN 2 ELSE 1 END;
END;
$fn$;
  $f$, (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'fuzzystrmatch'));
END
$do$;

-- Union of the tokens of the name and every alias: an INDEX PREFILTER only
-- (overlap), the precise per-name subset test is done in the query.
CREATE OR REPLACE FUNCTION memory_entity_tokens(name text, aliases text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT COALESCE(array_agg(DISTINCT t ORDER BY t), '{}'::text[])
    FROM (SELECT unnest(memory_name_tokens(name)) AS t
          UNION
          SELECT unnest(memory_name_tokens(a)) FROM unnest(COALESCE(aliases, '{}'::text[])) AS a) s
$fn$;

ALTER TABLE entities ADD COLUMN IF NOT EXISTS match_tokens text[]
  GENERATED ALWAYS AS (memory_entity_tokens(name, aliases)) STORED;
CREATE INDEX IF NOT EXISTS entities_match_tokens_idx ON entities USING GIN (match_tokens);

-- ---------------------------------------------------------------------------
-- 2. Merge redirects (item 4). A merged entity keeps its row, id, name and
--    aliases (original identity preserved); merged_into points at the
--    survivor. Lookups skip merged entities; id references follow the
--    redirect. Redirects are kept flat (one hop) by the merge code.
-- ---------------------------------------------------------------------------
ALTER TABLE entities ADD COLUMN IF NOT EXISTS merged_into UUID REFERENCES entities(id);
ALTER TABLE entities ADD COLUMN IF NOT EXISTS merged_at TIMESTAMPTZ;
ALTER TABLE entities DROP CONSTRAINT IF EXISTS entities_merge_shape;
ALTER TABLE entities ADD CONSTRAINT entities_merge_shape
  CHECK ((merged_into IS NULL) = (merged_at IS NULL) AND (merged_into IS NULL OR merged_into <> id));
CREATE INDEX IF NOT EXISTS entities_merged_into_idx ON entities (merged_into) WHERE merged_into IS NOT NULL;

-- Durable merge history: what moved, from where, under which audited
-- request. source_snapshot is the merged entity as it was before.
CREATE TABLE IF NOT EXISTS memory_entity_merges (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  write_log_id        UUID NOT NULL REFERENCES memory_write_log(id),
  source_entity_id    UUID NOT NULL UNIQUE REFERENCES entities(id),
  target_entity_id    UUID NOT NULL REFERENCES entities(id),
  moved_relation_ids  UUID[] NOT NULL,
  moved_aliases       TEXT[] NOT NULL,
  source_snapshot     JSONB NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_entity_id <> target_entity_id)
);

-- ---------------------------------------------------------------------------
-- 3. Resolution requests (item 3). When a name is ambiguous or only has
--    possible matches, the engine records the EXACT candidate set it
--    offered. A later selection must cite this request and pick from this
--    set (or "new"); the model can't reference an arbitrary entity.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_resolution_requests (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  caller         TEXT NOT NULL,
  user_id        TEXT,
  name           TEXT NOT NULL,
  name_key       TEXT NOT NULL,
  type           TEXT,
  kind           TEXT NOT NULL CHECK (kind IN ('ambiguous', 'possible')),
  candidate_ids  UUID[] NOT NULL CHECK (cardinality(candidate_ids) > 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_resolution_requests_expires_idx ON memory_resolution_requests (expires_at);

-- ---------------------------------------------------------------------------
-- 4. Corrections (item 5). Correcting an erroneous belief is NOT a change
--    in the world: the wrong row becomes 'rejected' with corrected_by ->
--    the corrected row (vs. a real change: 'superseded' + superseded_by +
--    valid_until). Both rows are kept.
-- ---------------------------------------------------------------------------
ALTER TABLE memory_relations ADD COLUMN IF NOT EXISTS corrected_by UUID REFERENCES memory_relations(id);
ALTER TABLE memory_relations DROP CONSTRAINT IF EXISTS memory_relations_corrected_shape;
ALTER TABLE memory_relations ADD CONSTRAINT memory_relations_corrected_shape
  CHECK (corrected_by IS NULL OR (status = 'rejected' AND corrected_by <> id));

-- ---------------------------------------------------------------------------
-- 5. Guard v2 = migration 37's guard, plus exactly two exceptions:
--   a) MERGE: subject/object may change from the entity named in the
--      transaction-local setting memory.merge_from to memory.merge_into -
--      and only that (predicate stays immutable). Set only by the Memory
--      Engine's merge transaction, after validating every transfer.
--   b) CORRECTION: an unchained historical row (superseded, no
--      superseded_by) may become 'rejected' only in the same update that
--      sets corrected_by. corrected_by can be set once, must point at an
--      accepted row with the same subject and predicate.
-- Everything else is unchanged from 37.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION memory_relations_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  repl memory_relations%ROWTYPE;
  corr memory_relations%ROWTYPE;
  cursor_id UUID;
  hops INT := 0;
  merge_from UUID := NULLIF(current_setting('memory.merge_from', true), '')::uuid;
  merge_into UUID := NULLIF(current_setting('memory.merge_into', true), '')::uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'proposed' THEN
      RAISE EXCEPTION 'memory_relations %: only proposed relations can be deleted (status is %)', OLD.id, OLD.status
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.predicate <> OLD.predicate
       OR (NEW.subject_entity_id <> OLD.subject_entity_id
           AND NOT (merge_from IS NOT NULL AND OLD.subject_entity_id = merge_from AND NEW.subject_entity_id = merge_into))
       OR (NEW.object_entity_id <> OLD.object_entity_id
           AND NOT (merge_from IS NOT NULL AND OLD.object_entity_id = merge_from AND NEW.object_entity_id = merge_into)) THEN
      RAISE EXCEPTION 'memory_relations %: subject/predicate/object are immutable - supersede instead', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status <> OLD.status AND NOT (
         (OLD.status = 'proposed' AND NEW.status IN ('active', 'rejected')) OR
         (OLD.status = 'active'   AND NEW.status IN ('superseded', 'rejected')) OR
         (OLD.status = 'superseded' AND NEW.status = 'rejected'
            AND OLD.superseded_by IS NULL AND OLD.corrected_by IS NULL AND NEW.corrected_by IS NOT NULL)) THEN
      RAISE EXCEPTION 'memory_relations %: illegal status transition % -> %', OLD.id, OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS DISTINCT FROM OLD.superseded_by THEN
      RAISE EXCEPTION 'memory_relations %: superseded_by is already set and cannot change', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.corrected_by IS NOT NULL AND NEW.corrected_by IS DISTINCT FROM OLD.corrected_by THEN
      RAISE EXCEPTION 'memory_relations %: corrected_by is already set and cannot change', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.corrected_by IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.corrected_by IS NULL) THEN
    SELECT * INTO corr FROM memory_relations WHERE id = NEW.corrected_by;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'memory_relations %: correction % does not exist', NEW.id, NEW.corrected_by
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF corr.subject_entity_id <> NEW.subject_entity_id OR corr.predicate <> NEW.predicate THEN
      RAISE EXCEPTION 'memory_relations %: correction % must share subject and predicate', NEW.id, corr.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF corr.status NOT IN ('active', 'superseded') THEN
      RAISE EXCEPTION 'memory_relations %: correction % is %, not an accepted fact', NEW.id, corr.id, corr.status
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

  -- A merged-away entity can't receive relations: new rows, and re-pointed
  -- endpoints, must name the survivor. (The merge itself moves rows TO the
  -- target before it marks the source merged.)
  IF TG_OP = 'INSERT'
     OR NEW.subject_entity_id IS DISTINCT FROM OLD.subject_entity_id
     OR NEW.object_entity_id IS DISTINCT FROM OLD.object_entity_id THEN
    IF EXISTS (SELECT 1 FROM entities WHERE id IN (NEW.subject_entity_id, NEW.object_entity_id) AND merged_into IS NOT NULL) THEN
      RAISE EXCEPTION 'memory_relations %: an endpoint was merged into another entity; use the survivor', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END;
$fn$;
