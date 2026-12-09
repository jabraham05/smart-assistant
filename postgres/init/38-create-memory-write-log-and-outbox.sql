-- WP2 of the memory architecture plan: support tables for the Memory
-- Engine's write path (memory-engine/src/memory/). Additive; nothing else
-- reads them yet.
--
--   memory_write_log - one row per proposal submitted to POST
--     /memory/proposals, accepted OR rejected (the audit trail), and the
--     idempotency record: a retried request with the same key gets the
--     stored response back instead of being applied twice.
--   memory_outbox    - written in the SAME transaction as the memory
--     change, one row per affected entity, so the Obsidian exporter (WP6)
--     can never miss an update the database committed.
--
-- Apply manually (doesn't auto-run on an existing volume):
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d postgres < postgres/init/38-create-memory-write-log-and-outbox.sql
-- Rollback: postgres/rollback/38-create-memory-write-log-and-outbox.down.sql
\connect research

CREATE TABLE IF NOT EXISTS memory_write_log (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  TEXT UNIQUE CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 200),
  -- sha256 of the canonical request body: same key + different body is a
  -- caller bug and is refused rather than silently replayed.
  request_hash     TEXT NOT NULL,
  caller           TEXT,
  status           TEXT NOT NULL CHECK (status IN ('applied', 'partial', 'rejected')),
  request          JSONB NOT NULL,
  response         JSONB NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS memory_write_log_created_idx ON memory_write_log (created_at);

CREATE TABLE IF NOT EXISTS memory_outbox (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_id     UUID NOT NULL REFERENCES entities(id),
  write_log_id  UUID REFERENCES memory_write_log(id),
  reason        TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS memory_outbox_pending_idx ON memory_outbox (id) WHERE processed_at IS NULL;
