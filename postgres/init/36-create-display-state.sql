-- Only runs against a fresh, empty postgres-data volume (docker-entrypoint-initdb.d
-- behavior). On an existing volume event-bus creates this itself at startup
-- (db.ts's ensureDisplayStateTable), so no manual step is needed.
\connect events

-- Owned by event-bus. Singleton row holding Amy's Display state (see
-- docs/amy-display.md): the persistent scene, any temporary overlay with
-- its expiry, and on-screen notifications - so the ambient display comes
-- back showing the same thing after a restart.
CREATE TABLE IF NOT EXISTS display_state (
  id          BOOLEAN PRIMARY KEY DEFAULT true CHECK (id = true),
  state       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
