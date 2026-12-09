#!/usr/bin/env bash
# Memory-retrieval benchmark: runs the evaluation corpus through the real
# memory-engine hybridSearchMemory in a THROWAWAY pgvector container.
# Never touches the live database (see memory-engine/evaluation/safety.ts).
#
# Usage: bash scripts/memory-retrieval-benchmark.sh [--write-baseline] [--out <path>]
#   (needs memory-engine/node_modules; does not need Ollama)
# Then: cd memory-engine && npm run evaluation:check -- --compare <run file>
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="amy-memory-retrieval-bench-$$"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
# EXIT covers normal exit, set -e failures and the INT/TERM handlers below.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

rand() { node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))'; }
ADMIN_PASSWORD="$(rand)"
READER_PASSWORD="$(rand)"
SENTINEL="$(rand)"

docker run -d --rm --name "$NAME" -p 127.0.0.1::5432 \
  -e POSTGRES_USER=assistant -e POSTGRES_PASSWORD="$ADMIN_PASSWORD" -e POSTGRES_DB=postgres \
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

apply() { docker exec -i "$NAME" psql -q -v ON_ERROR_STOP=1 -U assistant -d postgres >/dev/null; }
# Every migration that touches the memory database, in order. 31 also alters
# the growth database, which the benchmark doesn't have: apply only its
# memory section (everything before "\connect growth").
apply < "$ROOT/postgres/init/13-create-memory-db.sql"
apply < "$ROOT/postgres/init/15-add-memory-metadata-columns.sql"
apply < "$ROOT/postgres/init/22-add-memory-grounding-column.sql"
sed '/^\\connect growth/,$d' "$ROOT/postgres/init/31-add-user-id-columns.sql" | apply
# The relation store (research database), for status-, time- and
# relationship-aware retrieval: every migration that shapes it, in order.
docker exec "$NAME" psql -q -U assistant -d postgres -c "CREATE DATABASE research" >/dev/null
apply < "$ROOT/postgres/init/23-create-entities-table.sql"
apply < "$ROOT/postgres/init/37-create-memory-relations.sql"
apply < "$ROOT/postgres/init/38-create-memory-write-log-and-outbox.sql"
apply < "$ROOT/postgres/init/39-memory-entity-resolution.sql"
# 40 spans both databases (session owners; relation owners).
apply < "$ROOT/postgres/init/40-memory-retrieval-isolation.sql"

mq() { docker exec -i "$NAME" psql -q -At -v ON_ERROR_STOP=1 -U assistant -d memory "$@"; }
rq() { docker exec -i "$NAME" psql -q -At -v ON_ERROR_STOP=1 -U assistant -d research "$@"; }
mq <<SQL >/dev/null
CREATE TABLE eval_sentinel (nonce TEXT NOT NULL);
INSERT INTO eval_sentinel VALUES ('$SENTINEL');
CREATE ROLE eval_reader LOGIN PASSWORD '$READER_PASSWORD';
GRANT CONNECT ON DATABASE memory TO eval_reader;
GRANT USAGE ON SCHEMA public TO eval_reader;
GRANT SELECT ON memory_entries, memory_session_owners TO eval_reader;
ALTER ROLE eval_reader SET default_transaction_read_only = on;
SQL
# The research database carries the same nonce: the runner writes facts
# there through the real write API, so it must prove this one is throwaway too.
rq <<SQL >/dev/null
CREATE TABLE eval_sentinel (nonce TEXT NOT NULL);
INSERT INTO eval_sentinel VALUES ('$SENTINEL');
GRANT CONNECT ON DATABASE research TO eval_reader;
GRANT USAGE ON SCHEMA public TO eval_reader;
GRANT SELECT ON entities, memory_relations, memory_relation_sources TO eval_reader;
SQL

PORT="$(docker port "$NAME" 5432/tcp | head -n1 | sed 's/.*://')"
export EVAL_DB_HOST=127.0.0.1 EVAL_DB_PORT="$PORT"
export EVAL_DB_ADMIN_USER=assistant EVAL_DB_ADMIN_PASSWORD="$ADMIN_PASSWORD"
export EVAL_DB_READER_USER=eval_reader EVAL_DB_READER_PASSWORD="$READER_PASSWORD"

cd "$ROOT/memory-engine"

# Safety self-test: with the wrong nonce the runner must refuse (exit 3)
# before writing anything.
set +e
EVAL_SENTINEL="wrong-$SENTINEL" node --import tsx evaluation/run.ts --out /dev/null >/dev/null 2>&1
code=$?
set -e
if [ "$code" -ne 3 ]; then echo "safety self-test FAILED: runner exited $code with a wrong sentinel (expected 3)" >&2; exit 1; fi
if [ "$(mq -c 'SELECT count(*) FROM memory_entries')" != "0" ]; then echo "safety self-test FAILED: rows were written" >&2; exit 1; fi
echo "safety self-test passed: runner refused a database without this run's sentinel and wrote nothing"

EVAL_SENTINEL="$SENTINEL" node --import tsx evaluation/run.ts "$@"
