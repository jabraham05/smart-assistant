-- Rollback for postgres/init/39-memory-entity-resolution.sql.
-- Restores migration 37's memory_relations_guard verbatim, then drops what
-- 39 added. Refuses (on purpose) if merges or corrections exist that 37's
-- schema can't represent - dump and review first.
\connect research
BEGIN;
DO $chk$
BEGIN
  IF EXISTS (SELECT 1 FROM entities WHERE merged_into IS NOT NULL)
     OR EXISTS (SELECT 1 FROM memory_relations WHERE corrected_by IS NOT NULL) THEN
    RAISE EXCEPTION 'rollback 39: merges/corrections exist; they would lose their links';
  END IF;
END
$chk$;

-- 37's guard, restored verbatim (generated from 37-create-memory-relations.sql):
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

-- 38's transaction-time trigger, restored verbatim:
CREATE OR REPLACE FUNCTION memory_relations_times() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  ts timestamptz := COALESCE(NULLIF(current_setting('memory.tx_time', true), '')::timestamptz, clock_timestamp());
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.accepted_at := CASE WHEN NEW.status IN ('active', 'superseded') THEN ts END;
    -- Inserted already-ended history was never believed to be current:
    -- accepted_at = closed_at, an empty belief interval.
    NEW.closed_at := CASE WHEN NEW.status IN ('superseded', 'rejected') THEN ts END;
  ELSE
    NEW.accepted_at := OLD.accepted_at;
    NEW.closed_at := OLD.closed_at;
    IF NEW.status <> OLD.status THEN
      IF NEW.status = 'active' THEN NEW.accepted_at := ts; END IF;
      IF NEW.status IN ('superseded', 'rejected') THEN NEW.closed_at := GREATEST(ts, NEW.accepted_at); END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TABLE IF EXISTS memory_resolution_requests;
DROP TABLE IF EXISTS memory_entity_merges;
ALTER TABLE memory_relations DROP CONSTRAINT IF EXISTS memory_relations_corrected_shape;
ALTER TABLE memory_relations DROP COLUMN IF EXISTS corrected_by;
ALTER TABLE entities DROP CONSTRAINT IF EXISTS entities_merge_shape;
DROP INDEX IF EXISTS entities_merged_into_idx;
ALTER TABLE entities DROP COLUMN IF EXISTS merged_at;
ALTER TABLE entities DROP COLUMN IF EXISTS merged_into;
DROP INDEX IF EXISTS entities_match_tokens_idx;
ALTER TABLE entities DROP COLUMN IF EXISTS match_tokens;
DROP FUNCTION IF EXISTS memory_entity_tokens(text, text[]);
DROP FUNCTION IF EXISTS memory_typo_match(text, text);
DROP FUNCTION IF EXISTS memory_name_tokens(text);
-- Drop fuzzystrmatch ONLY if migration 39 created it (no CASCADE: refuses
-- if something else now depends on it). Pre-existing installs are kept.
DO $ext$
BEGIN
  IF to_regclass('memory_migration_notes') IS NOT NULL
     AND EXISTS (SELECT 1 FROM memory_migration_notes WHERE key = '39.fuzzystrmatch_created_by_39' AND value = 'true') THEN
    DROP EXTENSION IF EXISTS fuzzystrmatch;
  END IF;
  IF to_regclass('memory_migration_notes') IS NOT NULL THEN
    DELETE FROM memory_migration_notes WHERE key LIKE '39.%';
    IF NOT EXISTS (SELECT 1 FROM memory_migration_notes) THEN
      DROP TABLE memory_migration_notes;
    END IF;
  END IF;
END
$ext$;
COMMIT;
