#!/usr/bin/env bash
# Runs memory-engine's write-path integration tests against a THROWAWAY
# pgvector container with migrations 13/15/22/31 (memory) and 23, 37, 38,
# 39 and 40 applied. Never touches
# the live database.
#
# Usage: bash scripts/test-memory-service.sh   (needs memory-engine/node_modules)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="amy-memory-service-test-$$"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --rm --name "$NAME" -p 127.0.0.1::5432 \
  -e POSTGRES_USER=assistant -e POSTGRES_PASSWORD=test -e POSTGRES_DB=postgres \
  pgvector/pgvector:pg16 >/dev/null
for _ in $(seq 1 60); do
  docker exec "$NAME" psql -U assistant -d postgres -c 'select 1' >/dev/null 2>&1 && break
  sleep 1
done
sleep 2 # the image restarts once after init; make sure we're past it
for _ in $(seq 1 30); do
  docker exec "$NAME" psql -U assistant -d postgres -c 'select 1' >/dev/null 2>&1 && break
  sleep 1
done

apply() { docker exec -i "$NAME" psql -q -v ON_ERROR_STOP=1 -U assistant -d postgres < "$1" >/dev/null; }
docker exec "$NAME" psql -q -U assistant -d postgres -c "CREATE DATABASE research" >/dev/null
apply "$ROOT/postgres/init/23-create-entities-table.sql"
apply "$ROOT/postgres/init/37-create-memory-relations.sql"
apply "$ROOT/postgres/init/38-create-memory-write-log-and-outbox.sql"
# 38 must be re-runnable and cleanly reversible.
apply "$ROOT/postgres/init/38-create-memory-write-log-and-outbox.sql"
apply "$ROOT/postgres/rollback/38-create-memory-write-log-and-outbox.down.sql"
apply "$ROOT/postgres/init/38-create-memory-write-log-and-outbox.sql"
echo "migration 38: apply / re-apply / rollback / re-apply OK"
q() { docker exec "$NAME" psql -At -v ON_ERROR_STOP=1 -U assistant -d research -c "$1"; }
restored_37_38() {
  # 37's guard (no merge exception) and 38's times trigger are back exactly.
  q "SELECT position('merge_from' in prosrc) = 0 FROM pg_proc WHERE proname = 'memory_relations_guard'" | grep -qx t
  q "SELECT position('AND OLD.status' in prosrc) = 0 FROM pg_proc WHERE proname = 'memory_relations_times'" | grep -qx t
}
# (a) fuzzystrmatch ALREADY installed, in a schema that isn't on the
#     search_path: 39 must use it where it is, and its rollback must
#     leave it installed.
q "CREATE SCHEMA ext_pre" >/dev/null
q "CREATE EXTENSION fuzzystrmatch SCHEMA ext_pre" >/dev/null
apply "$ROOT/postgres/init/39-memory-entity-resolution.sql"
q "SELECT memory_typo_match('fabrikm', 'fabrikam')" | grep -qx t
apply "$ROOT/postgres/init/39-memory-entity-resolution.sql"
apply "$ROOT/postgres/rollback/39-memory-entity-resolution.down.sql"
q "SELECT count(*) FROM pg_extension WHERE extname = 'fuzzystrmatch'" | grep -qx 1
restored_37_38
q "DROP EXTENSION fuzzystrmatch" >/dev/null
q "DROP SCHEMA ext_pre" >/dev/null
echo "migration 39 (fuzzystrmatch pre-existing, off search_path): used in place, kept by rollback OK"
# (b) not installed: 39 creates it, its rollback removes it.
apply "$ROOT/postgres/init/39-memory-entity-resolution.sql"
apply "$ROOT/postgres/init/39-memory-entity-resolution.sql"
apply "$ROOT/postgres/rollback/39-memory-entity-resolution.down.sql"
q "SELECT count(*) FROM pg_extension WHERE extname = 'fuzzystrmatch'" | grep -qx 0
restored_37_38
apply "$ROOT/postgres/init/39-memory-entity-resolution.sql"
echo "migration 39: apply / re-apply / rollback (37 guard + 38 trigger restored, own extension dropped) / re-apply OK"
# The memory database, from its own migrations (13 creates it; 31 also
# alters growth, which isn't here: only its memory section).
apply "$ROOT/postgres/init/13-create-memory-db.sql"
apply "$ROOT/postgres/init/15-add-memory-metadata-columns.sql"
apply "$ROOT/postgres/init/22-add-memory-grounding-column.sql"
sed '/^\\connect growth/,$d' "$ROOT/postgres/init/31-add-user-id-columns.sql" > "/tmp/$NAME-31.sql"
apply "/tmp/$NAME-31.sql"
rm -f "/tmp/$NAME-31.sql"
# 40 spans both databases (memory: session owners; research: relation owner).
apply "$ROOT/postgres/init/40-memory-retrieval-isolation.sql"
apply "$ROOT/postgres/init/40-memory-retrieval-isolation.sql"
apply "$ROOT/postgres/rollback/40-memory-retrieval-isolation.down.sql"
q "SELECT count(*) FROM information_schema.columns WHERE table_name = 'memory_relations' AND column_name = 'user_id'" | grep -qx 0
apply "$ROOT/postgres/init/40-memory-retrieval-isolation.sql"
q "SELECT count(*) FROM information_schema.columns WHERE table_name = 'memory_relations' AND column_name = 'user_id'" | grep -qx 1
echo "migration 40: apply / re-apply / rollback / re-apply OK"
if [ "${MIGRATIONS_ONLY:-}" = "1" ]; then exit 0; fi

# Each integration suite gets its own clone of the migrated database, so
# suites can't see each other's rows.
for db in research_service research_resolution research_correction research_merge research_retrieval; do
  docker exec "$NAME" psql -q -U assistant -d postgres -c "CREATE DATABASE $db TEMPLATE research" >/dev/null
done
docker exec "$NAME" psql -q -U assistant -d postgres -c "CREATE DATABASE memory_retrieval TEMPLATE memory" >/dev/null

PORT="$(docker port "$NAME" 5432/tcp | head -1 | sed 's/.*://')"
cd "$ROOT/memory-engine"
MEMORY_TEST_PG_PORT="$PORT" node --import tsx --test --test-concurrency=1 src/memory/*.test.ts
