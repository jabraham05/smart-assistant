-- Only runs against a fresh, empty postgres-data volume (docker-entrypoint-initdb.d
-- behavior). This volume already exists, so apply it manually instead:
--   docker compose exec -i postgres psql -U assistant -d events < postgres/init/35-add-learning-mode-plan-focus.sql
\connect events

-- User-requested (2026-11-28): instead of picking topics one at a time
-- with no plan, learning mode should first break a focus area down into a
-- concrete curriculum, then work through it, before falling back to
-- single-topic adaptive seeding. plan_focus records which focus string the
-- current curriculum was generated for, so a repeat tick with the same
-- focus doesn't regenerate the plan, but a changed focus triggers a fresh
-- one. See docs/learning-mode.md.
ALTER TABLE learning_mode_state ADD COLUMN IF NOT EXISTS plan_focus TEXT;
