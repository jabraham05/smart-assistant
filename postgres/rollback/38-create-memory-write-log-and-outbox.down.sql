-- Rollback for postgres/init/38-create-memory-write-log-and-outbox.sql.
-- Drops the audit trail and any unprocessed outbox events - dump first.
\connect research
BEGIN;
DROP TABLE IF EXISTS memory_outbox;
DROP TABLE IF EXISTS memory_write_log;
COMMIT;
