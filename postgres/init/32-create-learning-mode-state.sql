-- Only runs against a fresh, empty postgres-data volume (docker-entrypoint-initdb.d
-- behavior). This volume already exists, so apply it manually instead:
--   docker compose exec -i postgres psql -U assistant -d events < postgres/init/32-create-learning-mode-state.sql
\connect events

-- Owned by event-bus. Singleton on/off switch for "autonomous learning mode"
-- (see docs/learning-mode.md) - a manually-toggled continuous research/
-- document/branch-topics loop, distinct from idle_reflection's idle-gated
-- cadence. One global row, not per-session, since the mode runs continuously
-- while on regardless of which thread toggled it; session_id records which
-- chat thread to post proactive updates into.
CREATE TABLE IF NOT EXISTS learning_mode_state (
  id          BOOLEAN PRIMARY KEY DEFAULT true CHECK (id = true),
  enabled     BOOLEAN NOT NULL DEFAULT false,
  session_id  TEXT,
  started_at  TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO learning_mode_state (id, enabled) VALUES (true, false) ON CONFLICT DO NOTHING;
