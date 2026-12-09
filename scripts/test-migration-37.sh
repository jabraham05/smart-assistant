#!/usr/bin/env bash
# Tests postgres/init/37-create-memory-relations.sql end to end against a
# THROWAWAY pgvector container (same image as docker-compose's postgres) -
# never touches the live database.
#
#   1. fresh DB + 23-create-entities-table.sql + one pre-existing entity row
#   2. apply 37 twice            (must be idempotent)
#   3. run the assertion suite   (postgres/tests/37-*.test.sql)
#   4. apply the rollback        (must restore 23's exact entities shape, keep rows)
#   5. re-apply 37 + re-run the suite (rollback is clean enough to roll forward)
#
# Usage: bash scripts/test-migration-37.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="amy-migration-test-37-$$"
IMAGE="pgvector/pgvector:pg16"

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --rm --name "$NAME" -e POSTGRES_USER=assistant -e POSTGRES_PASSWORD=test -e POSTGRES_DB=postgres "$IMAGE" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$NAME" pg_isready -U assistant -d postgres >/dev/null 2>&1 && break
  sleep 1
done
# pg_isready can report ready during the image's init-time restart; confirm with a real query.
for _ in $(seq 1 30); do
  docker exec "$NAME" psql -U assistant -d postgres -c 'select 1' >/dev/null 2>&1 && break
  sleep 1
done

psql_file() { docker exec -i "$NAME" psql -q -v ON_ERROR_STOP=1 -U assistant -d postgres < "$1"; }
psql_cmd() { docker exec "$NAME" psql -At -v ON_ERROR_STOP=1 -U assistant -d research -c "$1"; }

docker exec "$NAME" psql -q -U assistant -d postgres -c "CREATE DATABASE research" >/dev/null
psql_file "$ROOT/postgres/init/23-create-entities-table.sql"
psql_cmd "INSERT INTO entities (type, name) VALUES ('fact', 'Pre-existing entity')" >/dev/null
BEFORE="$(psql_cmd "SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY column_name) FROM information_schema.columns WHERE table_name = 'entities'")"

echo "== apply 37 (twice, idempotency)"
psql_file "$ROOT/postgres/init/37-create-memory-relations.sql"
psql_file "$ROOT/postgres/init/37-create-memory-relations.sql"

echo "== assertions"
psql_file "$ROOT/postgres/tests/37-create-memory-relations.test.sql" 2>&1 \
  | grep -E "ok |FAIL|ERROR|PASSED" | sed -E 's/^.*NOTICE: +/  /'

echo "== rollback"
psql_file "$ROOT/postgres/rollback/37-create-memory-relations.down.sql"
AFTER="$(psql_cmd "SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY column_name) FROM information_schema.columns WHERE table_name = 'entities'")"
[ "$BEFORE" = "$AFTER" ] || { echo "FAIL rollback: entities columns differ"; echo " before: $BEFORE"; echo " after:  $AFTER"; exit 1; }
[ "$(psql_cmd "SELECT to_regclass('memory_relations') IS NULL AND to_regclass('memory_relation_sources') IS NULL")" = "t" ] \
  || { echo "FAIL rollback: relation tables still exist"; exit 1; }
[ "$(psql_cmd "SELECT count(*) FROM entities WHERE name = 'Pre-existing entity'")" = "1" ] \
  || { echo "FAIL rollback: pre-existing entity row lost"; exit 1; }
echo "  ok   rollback restores the original entities shape and keeps its rows"

echo "== roll forward again after rollback"
psql_cmd "DELETE FROM entities WHERE name <> 'Pre-existing entity'" >/dev/null
psql_file "$ROOT/postgres/init/37-create-memory-relations.sql"
psql_file "$ROOT/postgres/tests/37-create-memory-relations.test.sql" 2>&1 | tail -1

echo "MIGRATION 37: ALL CHECKS PASSED"
