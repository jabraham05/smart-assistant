-- WP5: user isolation as a storage-level property, for retrieval.
--
-- memory DB: memory_session_owners. memory_entries rows written before
-- migration 31 have user_id NULL. Such a row is retrievable ONLY by the user
-- its session is registered to here; an unregistered NULL row is returned
-- to nobody (fail closed). Live data had zero NULL rows when this shipped,
-- so the table starts empty.
--
-- research DB: memory_relations.user_id - the user whose write created the
-- relation. Every entity except a user's self entity is shared (one
-- "Fabrikam" for everyone), so a relation's owner can't be derived from its
-- endpoints. Retrieval, relationship expansion, entity context and
-- resolution context only ever read the caller's own relations; the write
-- path scopes its lookups the same way. Live had zero relations when this
-- shipped, so there is nothing to backfill; a NULL owner (a write with no
-- acting user) is visible to no user.

\connect memory

CREATE TABLE IF NOT EXISTS memory_session_owners (
  session_id     TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  registered_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  note           TEXT
);
CREATE INDEX IF NOT EXISTS memory_session_owners_user_idx ON memory_session_owners (user_id);

\connect research

ALTER TABLE memory_relations ADD COLUMN IF NOT EXISTS user_id TEXT;
CREATE INDEX IF NOT EXISTS memory_relations_user_idx ON memory_relations (user_id);

-- One active edge per (owner, subject, predicate, object): two users may
-- each hold "Morgan Lee sponsors Project Lumen" without colliding.
DROP INDEX IF EXISTS memory_relations_active_unique_idx;
CREATE UNIQUE INDEX IF NOT EXISTS memory_relations_active_unique_idx
  ON memory_relations (COALESCE(user_id, ''), subject_entity_id, predicate, object_entity_id)
  WHERE status = 'active';

-- Sources are looked up by the chat turn that produced them (a user turn,
-- a correction, or an assistant turn reporting a tool result).
CREATE INDEX IF NOT EXISTS memory_relation_sources_message_idx
  ON memory_relation_sources (message_ref) WHERE source_type IN ('conversation', 'human_correction', 'tool_observation');
