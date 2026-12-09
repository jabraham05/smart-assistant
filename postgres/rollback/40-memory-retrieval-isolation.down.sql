-- Rollback for 40-memory-retrieval-isolation.sql. Refuses if two users hold
-- the same active edge (the restored index would not fit).

\connect research

DROP INDEX IF EXISTS memory_relation_sources_message_idx;
DO $do$
BEGIN
  IF EXISTS (
    SELECT 1 FROM memory_relations WHERE status = 'active'
     GROUP BY subject_entity_id, predicate, object_entity_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'two users hold the same active relation; resolve before rolling back 40';
  END IF;
END
$do$;
DROP INDEX IF EXISTS memory_relations_active_unique_idx;
CREATE UNIQUE INDEX IF NOT EXISTS memory_relations_active_unique_idx
  ON memory_relations (subject_entity_id, predicate, object_entity_id)
  WHERE status = 'active';
DROP INDEX IF EXISTS memory_relations_user_idx;
ALTER TABLE memory_relations DROP COLUMN IF EXISTS user_id;

\connect memory

DROP TABLE IF EXISTS memory_session_owners;
