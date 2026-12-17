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
# ID-0 step 1: a chat turn reads the events, skills and growth databases, so
# staging applies the repo's own migrations for them (schema only, no data).
# Explicit list, in order. Left out: 10 and 25 (they need n8n's runtime
# Data Table; staging's n8n is the fixture below) and 27 (sample transcripts,
# not schema). 28-30 have no \connect line and target the growth database,
# so they are applied there; on an empty server they would otherwise land in
# the wrong database (a DR defect noted on issue #140, not fixed here).
for f in 04-create-events-db.sql 05-add-scanner-state.sql 07-add-calendar-and-idle-reflection-state.sql          11-create-task-contexts-table.sql 12-add-overnight-digest-state.sql 14-expand-task-context-fields.sql          19-add-research-queue-drain-state.sql 19-add-task-context-source.sql 20-add-task-context-scoping-to-events.sql          21-create-skills-db.sql 24-create-growth-db.sql 26-create-skill-metadata-table.sql; do
  apply "$f"
done
for f in 28-add-proposal-preview-columns.sql 29-create-teaching-sessions-table.sql 30-add-skill-name-columns.sql; do
  echo "staging-init: applying $f (in the growth database)"
  psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d growth -f "$M/$f"
done
echo "staging-init: applying 31-add-user-id-columns.sql (growth section)"
sed -n '/^\\connect growth/,$p' "$M/31-add-user-id-columns.sql" | psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres
for f in 32-create-learning-mode-state.sql 33-add-learning-mode-message-state.sql 34-add-learning-mode-focus.sql          35-add-learning-mode-plan-focus.sql 36-create-display-state.sql 37-create-workflow-tables.sql          38-create-invocation-ledger.sql; do
  apply "$f"
done
# ID-0 step 1: agent-service reads its persona and skills from the n8n
# database. Staging gets a fixture-only stand-in with a PLACEHOLDER persona,
# never the real one (no live data in staging). Only the columns
# agent-service/src/db.py reads; skills is empty.
psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "CREATE DATABASE n8n"
psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d n8n <<'SQL'
CREATE TABLE public.personas (name text PRIMARY KEY, system_prompt text NOT NULL);
INSERT INTO public.personas VALUES ('Amy', 'You are a staging test assistant. Reply in one short sentence.');
CREATE TABLE public.skills (name text PRIMARY KEY, description text, kind text, status text, instructions text);
SQL
echo "staging-init: n8n fixture database (placeholder persona) created"
# ID-0 step 3: chat-ui's credential store, the repo's own migration, applied
# last (as in production) so its REVOKE CONNECT ... FROM PUBLIC covers every
# database above. Staging-only amy_auth password from .env.staging.
if [ -n "${AMY_AUTH_DB_PASSWORD:-}" ]; then
  echo "staging-init: applying 41-create-auth-db.sql"
  psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -v amy_auth_password="$AMY_AUTH_DB_PASSWORD" -f "$M/41-create-auth-db.sql"
fi
# Marker for the health check: written only after every migration succeeded.
psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "CREATE TABLE staging_init_complete (at timestamptz DEFAULT now()); INSERT INTO staging_init_complete DEFAULT VALUES"
echo "staging-init: complete"
