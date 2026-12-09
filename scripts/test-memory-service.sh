#!/usr/bin/env bash
# Runs memory-engine's write-path integration tests against a THROWAWAY
# pgvector container with migrations 23, 37, 38 and 39 applied. Never touches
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
apply "$ROOT/postgres/init/39-memory-entity-resolution.sql"
apply "$ROOT/postgres/init/39-memory-entity-resolution.sql"
apply "$ROOT/postgres/rollback/39-memory-entity-resolution.down.sql"
# After rollback, 37's guard must be back exactly (no merge exception).
docker exec "$NAME" psql -At -U assistant -d research -c "SELECT position('merge_from' in prosrc) = 0 FROM pg_proc WHERE proname = 'memory_relations_guard'" | grep -qx t
apply "$ROOT/postgres/init/39-memory-entity-resolution.sql"
echo "migration 39: apply / re-apply / rollback (37 guard restored) / re-apply OK"
if [ "${MIGRATIONS_ONLY:-}" = "1" ]; then exit 0; fi

# Each integration suite gets its own clone of the migrated database, so
# suites can't see each other's rows.
for db in research_service research_resolution research_correction research_merge; do
  docker exec "$NAME" psql -q -U assistant -d postgres -c "CREATE DATABASE $db TEMPLATE research" >/dev/null
done

PORT="$(docker port "$NAME" 5432/tcp | head -1 | sed 's/.*://')"
cd "$ROOT/memory-engine"
MEMORY_TEST_PG_PORT="$PORT" node --import tsx --test --test-concurrency=1 src/memory/*.test.ts
