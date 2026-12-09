-- Assertions for postgres/init/37-create-memory-relations.sql. Run by
-- scripts/test-migration-37.sh against a throwaway container - never
-- against the live database (it inserts and deletes rows).
-- Every check RAISEs on failure; psql runs with ON_ERROR_STOP=1.
\connect research
\set ON_ERROR_STOP 1

-- expect_fail(sql, sqlstate): the statement must fail with that SQLSTATE.
CREATE FUNCTION pg_temp.expect_fail(stmt TEXT, expected_state TEXT, label TEXT) RETURNS void AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE <> expected_state THEN
      RAISE EXCEPTION 'FAIL %: expected SQLSTATE %, got % (%)', label, expected_state, SQLSTATE, SQLERRM;
    END IF;
    RAISE NOTICE 'ok   %', label;
    RETURN;
  END;
  RAISE EXCEPTION 'FAIL %: statement succeeded but should have failed', label;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION pg_temp.check(cond BOOLEAN, label TEXT) RETURNS void AS $$
BEGIN
  IF cond IS NOT TRUE THEN RAISE EXCEPTION 'FAIL %', label; END IF;
  RAISE NOTICE 'ok   %', label;
END;
$$ LANGUAGE plpgsql;

-- Fixture entities (fixed ids so assertions can reference them).
INSERT INTO entities (id, type, name) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'person', '  Alex   Rivera '),
  ('00000000-0000-0000-0000-00000000000b', 'organization', 'Fabrikam'),
  ('00000000-0000-0000-0000-00000000000c', 'organization', 'Contoso');

-- 1. Entity columns ----------------------------------------------------------
SELECT pg_temp.check(
  (SELECT name_key FROM entities WHERE id = '00000000-0000-0000-0000-00000000000a') = 'alex rivera',
  'name_key is generated, lowercased, trimmed and whitespace-collapsed');
SELECT pg_temp.check(
  (SELECT count(*) FROM entities WHERE name = 'Pre-existing entity' AND name_key = 'pre-existing entity') = 1,
  'rows that existed before the migration are preserved and get a name_key');
SELECT pg_temp.check(
  (SELECT aliases = '{}' FROM entities WHERE id = '00000000-0000-0000-0000-00000000000b'),
  'aliases defaults to an empty array');
UPDATE entities SET aliases = ARRAY['alex', 'me'] WHERE id = '00000000-0000-0000-0000-00000000000a';
SELECT pg_temp.check(
  (SELECT count(*) FROM entities WHERE aliases @> ARRAY['me']) = 1,
  'alias containment lookup works');
SELECT pg_temp.expect_fail(
  $q$UPDATE entities SET name_key = 'x' WHERE id = '00000000-0000-0000-0000-00000000000b'$q$,
  '428C9', 'name_key cannot be written directly');
SELECT pg_temp.check(
  (SELECT count(*) FROM entities WHERE type = 'organization' AND name_key = 'fabrikam') = 1,
  'type + name_key lookup resolves "Fabrikam"');

-- 2. Relations: happy path + history ----------------------------------------
INSERT INTO memory_relations (id, subject_entity_id, predicate, object_entity_id, properties, valid_from)
VALUES ('00000000-0000-0000-0000-0000000000d1',
        '00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000c',
        '{"role": "Intern"}', '2025-06-01');
SELECT pg_temp.check(
  (SELECT status = 'active' AND confidence = 1.0 AND version = 1 FROM memory_relations
   WHERE id = '00000000-0000-0000-0000-0000000000d1'),
  'relation defaults: active, confidence 1.0, version 1');

-- Job change, done the way WP4 will: close old + insert new in one transaction.
BEGIN;
INSERT INTO memory_relations (id, subject_entity_id, predicate, object_entity_id, properties, valid_from)
VALUES ('00000000-0000-0000-0000-0000000000d2',
        '00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000b',
        '{"role": "Software Engineer"}', '2026-12-01');
UPDATE memory_relations
   SET status = 'superseded', valid_until = '2026-12-01', superseded_by = '00000000-0000-0000-0000-0000000000d2',
       version = version + 1, updated_at = now()
 WHERE id = '00000000-0000-0000-0000-0000000000d1' AND version = 1;
COMMIT;
SELECT pg_temp.check(
  (SELECT count(*) FROM memory_relations
    WHERE subject_entity_id = '00000000-0000-0000-0000-00000000000a' AND predicate = 'works_at' AND status = 'active') = 1,
  'after a job change exactly one works_at is active');
SELECT pg_temp.check(
  (SELECT valid_until = '2026-12-01' AND version = 2 FROM memory_relations WHERE id = '00000000-0000-0000-0000-0000000000d1'),
  'superseded relation keeps its history with a closed validity period');
SELECT pg_temp.check(
  (SELECT o.name FROM memory_relations r JOIN entities o ON o.id = r.object_entity_id
    WHERE r.subject_entity_id = '00000000-0000-0000-0000-00000000000a' AND r.predicate = 'works_at'
      AND r.valid_from <= '2026-01-01' AND (r.valid_until IS NULL OR r.valid_until > '2026-01-01')) = 'Contoso',
  'point-in-time query (2026-01-01) returns the historical employer');

-- 3. Constraints ---------------------------------------------------------------
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000b')$q$,
  '23505', 'duplicate ACTIVE edge is rejected');
WITH ins AS (
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, status)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000b', 'proposed')
  RETURNING 1)
SELECT pg_temp.check((SELECT count(*) FROM ins) = 1,
  'a non-active copy of an active edge is allowed (proposals/history)');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'knows', '00000000-0000-0000-0000-00000000000a')$q$,
  '23514', 'self-relation is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'Works At', '00000000-0000-0000-0000-00000000000c')$q$,
  '23514', 'non-snake_case predicate is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, valid_from, valid_until)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000c', '2026-02-01', '2026-01-01')$q$,
  '23514', 'valid_until before valid_from is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, confidence)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000c', 1.5)$q$,
  '23514', 'confidence > 1 is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, status)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000c', 'deleted')$q$,
  '23514', 'unknown status is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, superseded_by)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000c',
          '00000000-0000-0000-0000-0000000000d2')$q$,
  '23514', 'superseded_by on a non-superseded relation is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, properties)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000c', '["x"]')$q$,
  '23514', 'non-object properties are rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-0000000000ff')$q$,
  '23503', 'relation to a non-existent entity is rejected');
SELECT pg_temp.expect_fail(
  $q$DELETE FROM entities WHERE id = '00000000-0000-0000-0000-00000000000b'$q$,
  '23503', 'deleting an entity that relations reference is blocked (no silent history loss)');

-- 4. Provenance ----------------------------------------------------------------
INSERT INTO memory_relation_sources (relation_id, source_type, source_table, source_ref, message_ref, excerpt)
VALUES ('00000000-0000-0000-0000-0000000000d2', 'conversation', 'chat', 'amy-main', 'turn-1',
        'I''m starting at Fabrikam as a software engineer.');
INSERT INTO memory_relation_sources (relation_id, source_type, source_table, source_ref)
VALUES ('00000000-0000-0000-0000-0000000000d2', 'document', 'documents', '42');
SELECT pg_temp.check(
  (SELECT count(*) FROM memory_relation_sources WHERE relation_id = '00000000-0000-0000-0000-0000000000d2') = 2,
  'a relation can have multiple supporting sources');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relation_sources (relation_id, source_type, source_table, source_ref, message_ref)
  VALUES ('00000000-0000-0000-0000-0000000000d2', 'conversation', 'chat', 'amy-main', 'turn-1')$q$,
  '23505', 'the same evidence cannot be attached twice (idempotent retries)');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relation_sources (relation_id, source_type, source_ref)
  VALUES ('00000000-0000-0000-0000-0000000000d2', 'vibes', 'x')$q$,
  '23514', 'unknown source_type is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relation_sources (relation_id, source_type, source_ref, excerpt)
  VALUES ('00000000-0000-0000-0000-0000000000d2', 'external', 'x', repeat('a', 2001))$q$,
  '23514', 'oversized excerpt is rejected');
SELECT pg_temp.check(
  (SELECT r.predicate FROM memory_relation_sources s JOIN memory_relations r ON r.id = s.relation_id
    WHERE s.source_type = 'conversation' AND s.source_ref = 'amy-main') = 'works_at',
  'which-conversation-established-this lookup works');
DELETE FROM memory_relations WHERE status = 'proposed';
UPDATE memory_relations SET superseded_by = NULL, status = 'rejected' WHERE id = '00000000-0000-0000-0000-0000000000d1';
DELETE FROM memory_relations WHERE id = '00000000-0000-0000-0000-0000000000d2';
SELECT pg_temp.check(
  (SELECT count(*) FROM memory_relation_sources) = 0,
  'deleting a relation cascades to its sources');

\echo ALL MIGRATION 37 ASSERTIONS PASSED
