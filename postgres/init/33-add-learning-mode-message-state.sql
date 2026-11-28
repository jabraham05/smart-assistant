-- Only runs against a fresh, empty postgres-data volume (docker-entrypoint-initdb.d
-- behavior). This volume already exists, so apply it manually instead:
--   docker compose exec -i postgres psql -U assistant -d events < postgres/init/33-add-learning-mode-message-state.sql
\connect events

-- New scanner_state key gating learning mode's proactive chat-thread
-- messages (see docs/learning-mode.md) - a short, code-enforced cooldown
-- distinct from idle_reflection_message's 24h one, since this mode is
-- explicitly opted into and meant to feel like a chatty ongoing stream.
-- Seeded far in the past so the first completed topic after toggling on
-- can message immediately rather than waiting a full cooldown window.
INSERT INTO scanner_state (key, last_run) VALUES
  ('learning_mode_message', now() - interval '1 day')
ON CONFLICT (key) DO NOTHING;
