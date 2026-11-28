-- Only runs against a fresh, empty postgres-data volume (docker-entrypoint-initdb.d
-- behavior). This volume already exists, so apply it manually instead:
--   docker compose exec -i postgres psql -U assistant -d events < postgres/init/34-add-learning-mode-focus.sql
\connect events

-- User-requested (2026-11-28, live testing): the first autonomous topic
-- picked ("Synthetic Biology in Sustainable Agriculture") was ungrounded -
-- proposeSeedTopic only avoided repeating recent entities, nothing tied it
-- to the user's own interests. Free-text focus area (e.g. "AI developments
-- and technology"), set when the user starts learning mode, steering both
-- seed-topic selection and follow-up branching - see docs/learning-mode.md.
ALTER TABLE learning_mode_state ADD COLUMN IF NOT EXISTS focus TEXT;
