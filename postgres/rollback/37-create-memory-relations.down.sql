-- Rollback for postgres/init/37-create-memory-relations.sql.
--
-- DESTRUCTIVE once WP2+ starts writing: dropping memory_relations loses
-- every relationship and its provenance. Take a dump first:
--   docker compose exec -T postgres pg_dump -U assistant -d research \
--     -t memory_relations -t memory_relation_sources > relations-backup.sql
--
-- Apply:
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d research < postgres/rollback/37-create-memory-relations.down.sql
--
-- Leaves the pre-existing `entities` table and its rows exactly as
-- 23-create-entities-table.sql defined them (only the columns/indexes 37
-- added are removed).
\connect research

BEGIN;
DROP TABLE IF EXISTS memory_relation_sources;
DROP TABLE IF EXISTS memory_relations;
DROP INDEX IF EXISTS entities_aliases_idx;
DROP INDEX IF EXISTS entities_name_key_idx;
DROP INDEX IF EXISTS entities_type_name_key_idx;
ALTER TABLE entities DROP COLUMN IF EXISTS aliases;
ALTER TABLE entities DROP COLUMN IF EXISTS name_key;
COMMIT;
