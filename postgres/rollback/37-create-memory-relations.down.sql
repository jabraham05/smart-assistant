-- Rollback for postgres/init/37-create-memory-relations.sql.
--
-- DESTRUCTIVE once the Memory Engine starts writing: dropping
-- memory_relations loses every relationship and its provenance. Dump first:
--   docker compose exec -T postgres pg_dump -U assistant -d research \
--     -t memory_relations -t memory_relation_sources > relations-backup.sql
--
-- Apply:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d research < postgres/rollback/37-create-memory-relations.down.sql
--
-- Leaves `entities` and its rows exactly as 23-create-entities-table.sql
-- defined them (only what 37 added is removed).
\connect research

BEGIN;
DROP TABLE IF EXISTS memory_relation_sources;
DROP TABLE IF EXISTS memory_relations;
DROP FUNCTION IF EXISTS memory_relations_guard();
DROP INDEX IF EXISTS entities_aliases_idx;
DROP INDEX IF EXISTS entities_name_key_idx;
DROP INDEX IF EXISTS entities_type_name_key_idx;
ALTER TABLE entities DROP CONSTRAINT IF EXISTS entities_aliases_normalized;
ALTER TABLE entities DROP COLUMN IF EXISTS aliases;
ALTER TABLE entities DROP COLUMN IF EXISTS name_key;
DROP FUNCTION IF EXISTS memory_aliases_normalized(TEXT[]);
DROP FUNCTION IF EXISTS memory_name_key(TEXT);
COMMIT;
