-- Rollback for postgres/init/38-create-memory-write-log-and-outbox.sql.
-- Drops the audit trail, unprocessed outbox events and the
-- transaction-time columns - dump first.
\connect research
BEGIN;
DROP TABLE IF EXISTS memory_outbox;
DROP TABLE IF EXISTS memory_write_log;
DROP TRIGGER IF EXISTS memory_relations_times_trg ON memory_relations;
DROP FUNCTION IF EXISTS memory_relations_times();
DROP INDEX IF EXISTS memory_relations_belief_idx;
ALTER TABLE memory_relations DROP CONSTRAINT IF EXISTS memory_relations_belief_order;
ALTER TABLE memory_relations DROP COLUMN IF EXISTS closed_at;
ALTER TABLE memory_relations DROP COLUMN IF EXISTS accepted_at;
COMMIT;
