-- Only runs against a fresh, empty postgres-data volume (docker-entrypoint-initdb.d
-- behavior). This volume already exists, so apply it manually instead:
--   docker compose exec -i postgres psql -U assistant -d events < postgres/init/38-create-invocation-ledger.sql
\connect events

-- Runtime invocation ledger (src/invocation_ledger.py's AsyncpgInvocationLedger).
-- Answers the integration gap recorded in
-- docs/poc1-declarative-workflow-implementation-plan.md: the real
-- skills-mcp transport is stateless per request with no invocation-ID
-- tracking of its own. A stateless transport can still be made durably
-- idempotent by claiming the invocation ID here, atomically, BEFORE the
-- wrapped capability call is made - this table is that durable claim.
--
-- invocation_id is the primary key: INSERT ... ON CONFLICT DO NOTHING
-- is how claim() is atomic - a duplicate claim attempt for the same
-- invocation_id simply finds the existing row instead of racing to
-- insert a second one.
CREATE TABLE invocation_ledger (
  invocation_id     UUID PRIMARY KEY,
  capability_id     TEXT NOT NULL,
  operation_id      TEXT NOT NULL,
  args_hash         TEXT NOT NULL,  -- canonical hash of the validated arguments, for provenance/debugging only
  status             TEXT NOT NULL DEFAULT 'claimed',
    -- claimed: this ID is reserved, the wrapped call has not necessarily
    --   been made yet (or crashed before recording dispatched/completed) -
    --   a claimed row with no further update past some staleness window
    --   is itself the "crash after claim, before dispatch" case the
    --   design calls out; recovery must treat it as unknown, not safe to
    --   retry under a NEW invocation_id, and not assumed completed.
    -- dispatched: the wrapped call was made; its own result is not yet
    --   durably recorded (should be brief - claim and dispatched-recording
    --   happen in the same code path, but a crash in between is still
    --   possible and leaves this the same as 'claimed' for recovery purposes).
    -- completed: the wrapped call returned and its result is durably
    --   recorded in `result`.
  external_task_id  TEXT,
  result            JSONB,
  claimed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at      TIMESTAMPTZ
);
CREATE INDEX invocation_ledger_capability_idx ON invocation_ledger (capability_id, operation_id);
