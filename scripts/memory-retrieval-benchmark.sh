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

mq() { docker exec -i "$NAME" psql -q -At -v ON_ERROR_STOP=1 -U assistant -d memory "$@"; }
mq <<SQL >/dev/null
CREATE TABLE eval_sentinel (nonce TEXT NOT NULL);
INSERT INTO eval_sentinel VALUES ('$SENTINEL');
CREATE ROLE eval_reader LOGIN PASSWORD '$READER_PASSWORD';
GRANT CONNECT ON DATABASE memory TO eval_reader;
GRANT USAGE ON SCHEMA public TO eval_reader;
GRANT SELECT ON memory_entries TO eval_reader;
ALTER ROLE eval_reader SET default_transaction_read_only = on;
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
