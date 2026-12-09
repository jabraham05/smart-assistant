-- WP2 of the memory architecture plan: support tables + transaction-time
-- columns for the Memory Engine write path (memory-engine/src/memory/).
-- Additive. Contract: docs/memory-engine-write-api.md.
--
-- Apply manually (doesn't auto-run on an existing volume):
--   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U assistant -d postgres < postgres/init/38-create-memory-write-log-and-outbox.sql
-- Rollback: postgres/rollback/38-create-memory-write-log-and-outbox.down.sql
\connect research

-- ---------------------------------------------------------------------------
-- Audit trail + idempotency record. One row per proposal that reached the
-- service with an authenticated caller and a valid envelope:
--   applied / partial / rejected - written IN the proposal's transaction;
--   rejected with rolled_back    - written in a SEPARATE transaction after
--                                  a constraint rolled the proposal back.
-- Idempotency keys are scoped per caller: two services can't collide.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_write_log (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  caller               TEXT NOT NULL,                -- from the authenticated token, never the body
  user_id              TEXT,                         -- from the authenticated caller's X-Amy-User-Id
  idempotency_key      TEXT CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 200),
  -- sha256 over canonical JSON of {body, userId}: same key + different
  -- effective request is refused (409), never silently replayed.
  request_hash         TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('applied', 'partial', 'rejected')),
  rolled_back          BOOLEAN NOT NULL DEFAULT false,
  -- 'verified_user' | 'verified_assistant' | 'human_ui' | 'unverified' | 'caller_attested'
  source_verification  TEXT NOT NULL,
  request              JSONB NOT NULL,
  response             JSONB NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (caller, idempotency_key)
);
CREATE INDEX IF NOT EXISTS memory_write_log_created_idx ON memory_write_log (created_at);

-- ---------------------------------------------------------------------------
-- Outbox for the Obsidian exporter (WP6), written in the SAME transaction
-- as the change. One row per (proposal, entity). The exporter is
-- state-based, not delta-based: it coalesces every pending row for an
-- entity into one re-render of that entity's CURRENT state, then marks them
-- all processed. Failed renders bump attempts/last_error and stay pending.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_outbox (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_id     UUID NOT NULL REFERENCES entities(id),
  write_log_id  UUID NOT NULL REFERENCES memory_write_log(id),
  reason        TEXT NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at  TIMESTAMPTZ,
  UNIQUE (write_log_id, entity_id)
);
CREATE INDEX IF NOT EXISTS memory_outbox_pending_idx ON memory_outbox (entity_id, id) WHERE processed_at IS NULL;

-- ---------------------------------------------------------------------------
-- Transaction time (when Amy believed something), alongside the valid time
-- (valid_from/valid_until = when it was true in the world) from 37.
--   accepted_at - when the relation became an accepted fact (active), or
--                 was recorded as accepted history
--   closed_at   - when Amy stopped treating it as CURRENT (superseded,
--                 ended, or rejected)
-- This answers "what did Amy believe was current at time T"
-- (accepted_at <= T < closed_at). It is NOT a full bitemporal model: past
-- versions of valid_until/properties aren't kept. Maintained only by the
-- trigger below - callers can't set or edit them.
-- ---------------------------------------------------------------------------
ALTER TABLE memory_relations ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE memory_relations ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
UPDATE memory_relations SET accepted_at = created_at WHERE accepted_at IS NULL AND status IN ('active', 'superseded');
UPDATE memory_relations SET closed_at = updated_at WHERE closed_at IS NULL AND status IN ('superseded', 'rejected');
CREATE INDEX IF NOT EXISTS memory_relations_belief_idx ON memory_relations (accepted_at, closed_at);

-- Timestamp source. NOT now(): now() is when the transaction STARTED, and
-- a transaction that started, then queued on a lock while another one
-- accepted a row, would stamp that row closed BEFORE it was accepted.
-- Instead: the per-proposal instant the Memory Engine pins with
--   set_config('memory.tx_time', clock_timestamp()::text, true)
-- AFTER taking all its locks (so instants follow lock order, and a
-- replace's close + accept share one instant), else the write's own
-- clock_timestamp(). closed_at is additionally clamped to >= accepted_at,
-- and a CHECK makes the inverse impossible.
-- Residual, documented: the instant is taken at write time, not commit
-- time, so a knownAt query can be off by the few ms a transaction takes
-- to commit.
CREATE OR REPLACE FUNCTION memory_relations_times() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  ts timestamptz := COALESCE(NULLIF(current_setting('memory.tx_time', true), '')::timestamptz, clock_timestamp());
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.accepted_at := CASE WHEN NEW.status IN ('active', 'superseded') THEN ts END;
    -- Inserted already-ended history was never believed to be current:
    -- accepted_at = closed_at, an empty belief interval.
    NEW.closed_at := CASE WHEN NEW.status IN ('superseded', 'rejected') THEN ts END;
  ELSE
    NEW.accepted_at := OLD.accepted_at;
    NEW.closed_at := OLD.closed_at;
    IF NEW.status <> OLD.status THEN
      IF NEW.status = 'active' THEN NEW.accepted_at := ts; END IF;
      IF NEW.status IN ('superseded', 'rejected') THEN NEW.closed_at := GREATEST(ts, NEW.accepted_at); END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

ALTER TABLE memory_relations DROP CONSTRAINT IF EXISTS memory_relations_belief_order;
ALTER TABLE memory_relations ADD CONSTRAINT memory_relations_belief_order
  CHECK (closed_at IS NULL OR accepted_at IS NULL OR closed_at >= accepted_at);

DROP TRIGGER IF EXISTS memory_relations_times_trg ON memory_relations;
CREATE TRIGGER memory_relations_times_trg
  BEFORE INSERT OR UPDATE ON memory_relations
  FOR EACH ROW EXECUTE FUNCTION memory_relations_times();
