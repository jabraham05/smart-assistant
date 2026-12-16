#!/bin/bash
# WP-STG: staging Postgres schema = production's MEMORY schema, from the
# repo's own migrations (baked into the image at /migrations).
#
# Not the whole postgres/init directory: it can't initialize an empty
# database (10-add-chat-test-schema.sql depends on a table n8n creates at
# runtime), and staging only hosts the memory services.
#
# Same set and order as scripts/memory-retrieval-benchmark.sh:
#   memory db : 13, 15, 22, 31 (its memory section only)
#   research  : created here, then 23
#   then EVERY migration numbered >= 37 whose name contains "memory", in
#   order, so new memory migrations (WP7 onwards) are picked up without
#   editing this file.
set -euo pipefail
M=/migrations
apply() { echo "staging-init: applying $1"; psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -f "$M/$1"; }

apply 13-create-memory-db.sql
apply 15-add-memory-metadata-columns.sql
apply 22-add-memory-grounding-column.sql
echo "staging-init: applying 31-add-user-id-columns.sql (memory section)"
sed '/^\\connect growth/,$d' "$M/31-add-user-id-columns.sql" | psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres
psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "CREATE DATABASE research"
apply 23-create-entities-table.sql
for f in $(ls "$M" | grep -E '^(3[7-9]|[4-9][0-9]|[1-9][0-9]{2,})-.*memory.*\.sql$' | sort -V); do
  apply "$f"
done
# Marker for the health check: written only after every migration succeeded.
psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "CREATE TABLE staging_init_complete (at timestamptz DEFAULT now()); INSERT INTO staging_init_complete DEFAULT VALUES"
echo "staging-init: complete"
