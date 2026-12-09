-- Assertions for postgres/init/37-create-memory-relations.sql. Run by
-- scripts/test-migration-37.sh against a throwaway container - never
-- against the live database (it inserts rows). Placeholder names only.
-- Every check RAISEs on failure; psql runs with ON_ERROR_STOP=1.
\connect research
\set ON_ERROR_STOP 1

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

-- Fixture ids: a=person, b/c=organizations, e=technology.
INSERT INTO entities (id, type, name) VALUES
  ('00000000-0000-0000-0000-00000000000a', 'person', '  Alex   Rivera '),
  ('00000000-0000-0000-0000-00000000000b', 'organization', 'Fabrikam'),
  ('00000000-0000-0000-0000-00000000000c', 'organization', 'Contoso'),
  ('00000000-0000-0000-0000-00000000000e', 'technology', 'Postgres');

-- ===== C. name_key normalization =============================================
SELECT pg_temp.check(
  (SELECT name_key FROM entities WHERE id = '00000000-0000-0000-0000-00000000000a') = 'alex rivera',
  'C: name_key is generated: lowercased, trimmed, whitespace collapsed');
SELECT pg_temp.check(memory_name_key(U&'\FF26abrikam') = 'fabrikam',
  'C: Unicode NFKC folds fullwidth letters');
SELECT pg_temp.check(memory_name_key(U&'Alex\00A0Rivera') = 'alex rivera',
  'C: non-breaking space becomes a normal space');
SELECT pg_temp.check(memory_name_key(U&'O\2019Brien') = memory_name_key('O''Brien'),
  'C: curly and straight apostrophes match');
SELECT pg_temp.check(memory_name_key(U&'Coca\2013Cola') = 'coca-cola',
  'C: dash variants unify to "-"');
SELECT pg_temp.check(memory_name_key('"Fabrikam, Inc."') = 'fabrikam, inc',
  'C: surrounding quotes and trailing punctuation are trimmed, inner kept');
SELECT pg_temp.check(
  memory_name_key('C++') = 'c++' AND memory_name_key('C#') = 'c#' AND memory_name_key('Node.js') = 'node.js'
  AND memory_name_key('C++') <> memory_name_key('C#'),
  'C: meaningful punctuation survives (C++ / C# / Node.js stay distinct)');
SELECT pg_temp.check(memory_name_key('FABRIKAM') = memory_name_key(' fabrikam '),
  'C: normalization is deterministic across case and spacing');
SELECT pg_temp.check(
  (SELECT count(*) FROM entities WHERE name = 'Pre-existing entity' AND name_key = 'pre-existing entity') = 1,
  'C: rows that existed before the migration get a name_key');
SELECT pg_temp.expect_fail(
  $q$UPDATE entities SET name_key = 'x' WHERE id = '00000000-0000-0000-0000-00000000000b'$q$,
  '428C9', 'C: name_key cannot be written directly');
UPDATE entities SET aliases = ARRAY['alex', 'me'] WHERE id = '00000000-0000-0000-0000-00000000000a';
SELECT pg_temp.check((SELECT count(*) FROM entities WHERE aliases @> ARRAY['me']) = 1,
  'C: normalized aliases are accepted and searchable');
SELECT pg_temp.expect_fail(
  $q$UPDATE entities SET aliases = ARRAY['Alex'] WHERE id = '00000000-0000-0000-0000-00000000000a'$q$,
  '23514', 'C: un-normalized alias is rejected');
SELECT pg_temp.expect_fail(
  $q$UPDATE entities SET aliases = ARRAY[''] WHERE id = '00000000-0000-0000-0000-00000000000a'$q$,
  '23514', 'C: empty alias is rejected');
SELECT pg_temp.check(
  (SELECT count(*) FROM entities WHERE type = 'organization' AND name_key = memory_name_key(' FABRIKAM ')) = 1,
  'C: type + name_key lookup resolves a messy reference');

-- ===== Relations: defaults + basic constraints ===============================
INSERT INTO memory_relations (id, subject_entity_id, predicate, object_entity_id, properties, valid_from)
VALUES ('00000000-0000-0000-0000-0000000000d1',
        '00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000c',
        '{"role": "Intern"}', '2025-06-01');
SELECT pg_temp.check(
  (SELECT status = 'active' AND confidence = 1.0 AND version = 1 FROM memory_relations
    WHERE id = '00000000-0000-0000-0000-0000000000d1'),
  'relation defaults: active, confidence 1.0, version 1');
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
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000e', '2026-02-01', '2026-01-01')$q$,
  '23514', 'valid_until before valid_from is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, confidence)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000e', 1.5)$q$,
  '23514', 'confidence > 1 is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, status)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000e', 'deleted')$q$,
  '23514', 'unknown status is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, properties)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000e', '["x"]')$q$,
  '23514', 'non-object properties are rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-0000000000ff')$q$,
  '23503', 'relation to a non-existent entity is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, status)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'used', '00000000-0000-0000-0000-00000000000e', 'superseded')$q$,
  '23514', 'a superseded relation must have valid_until');

-- ===== A. Uniqueness semantics ==================================================
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, properties)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000c', '{"role": "Engineer"}')$q$,
  '23505', 'A: a second ACTIVE edge for the same triple is rejected even with different properties');
WITH ins AS (
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, status)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000c', 'proposed')
  RETURNING 1)
SELECT pg_temp.check((SELECT count(*) FROM ins) = 1,
  'A: a PROPOSED copy of an active edge is allowed (pending review)');

-- Role change at the SAME employer = supersession of the same triple.
BEGIN;
UPDATE memory_relations SET status = 'superseded', valid_until = '2026-03-01', version = version + 1
 WHERE id = '00000000-0000-0000-0000-0000000000d1' AND version = 1;
INSERT INTO memory_relations (id, subject_entity_id, predicate, object_entity_id, properties, valid_from)
VALUES ('00000000-0000-0000-0000-0000000000d2',
        '00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000c',
        '{"role": "Engineer"}', '2026-03-01');
UPDATE memory_relations SET superseded_by = '00000000-0000-0000-0000-0000000000d2'
 WHERE id = '00000000-0000-0000-0000-0000000000d1';
COMMIT;
SELECT pg_temp.check(
  (SELECT properties->>'role' FROM memory_relations
    WHERE subject_entity_id = '00000000-0000-0000-0000-00000000000a' AND predicate = 'works_at' AND status = 'active') = 'Engineer',
  'A: role change at the same employer is a supersession; exactly one active edge, new properties');

-- Employer change = supersession with a different object.
BEGIN;
UPDATE memory_relations SET status = 'superseded', valid_until = '2026-12-01', version = version + 1
 WHERE id = '00000000-0000-0000-0000-0000000000d2';
INSERT INTO memory_relations (id, subject_entity_id, predicate, object_entity_id, properties, valid_from)
VALUES ('00000000-0000-0000-0000-0000000000d3',
        '00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000b',
        '{"role": "Engineer"}', '2026-12-01');
UPDATE memory_relations SET superseded_by = '00000000-0000-0000-0000-0000000000d3'
 WHERE id = '00000000-0000-0000-0000-0000000000d2';
COMMIT;
SELECT pg_temp.check(
  (SELECT count(*) FROM memory_relations WHERE subject_entity_id = '00000000-0000-0000-0000-00000000000a'
     AND predicate = 'works_at' AND status = 'active') = 1,
  'A: after an employer change exactly one works_at is active');
SELECT pg_temp.check(
  (SELECT o.name FROM memory_relations r JOIN entities o ON o.id = r.object_entity_id
    WHERE r.subject_entity_id = '00000000-0000-0000-0000-00000000000a' AND r.predicate = 'works_at'
      AND r.status IN ('active', 'superseded')
      AND r.valid_from <= '2026-01-01' AND (r.valid_until IS NULL OR r.valid_until > '2026-01-01')) = 'Contoso',
  'history: point-in-time query (2026-01-01) returns the earlier employer');
SELECT pg_temp.check(
  (WITH RECURSIVE chain AS (
     SELECT id, superseded_by, 1 AS n FROM memory_relations WHERE id = '00000000-0000-0000-0000-0000000000d1'
     UNION ALL
     SELECT r.id, r.superseded_by, c.n + 1 FROM memory_relations r JOIN chain c ON r.id = c.superseded_by)
   SELECT max(n) FROM chain) = 3,
  'history: the supersession chain d1 -> d2 -> d3 is walkable');

-- ===== B. Supersession integrity ===============================================
SELECT pg_temp.expect_fail(
  $q$UPDATE memory_relations SET superseded_by = '00000000-0000-0000-0000-0000000000d3' WHERE id = '00000000-0000-0000-0000-0000000000d1'$q$,
  '23514', 'B: superseded_by cannot be changed once set');
SELECT pg_temp.expect_fail(
  $q$UPDATE memory_relations SET status = 'active' WHERE id = '00000000-0000-0000-0000-0000000000d1'$q$,
  '23514', 'B: superseded is terminal (cannot be revived)');
SELECT pg_temp.expect_fail(
  $q$UPDATE memory_relations SET object_entity_id = '00000000-0000-0000-0000-00000000000c' WHERE id = '00000000-0000-0000-0000-0000000000d3'$q$,
  '23514', 'B: subject/predicate/object are immutable');

-- Fresh pairs for the remaining B checks (no valid_from, so only the rule under test can fire).
INSERT INTO memory_relations (id, subject_entity_id, predicate, object_entity_id) VALUES
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000e'),
  ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-00000000000b', 'uses', '00000000-0000-0000-0000-00000000000e'),
  ('00000000-0000-0000-0000-0000000000e3', '00000000-0000-0000-0000-00000000000a', 'likes', '00000000-0000-0000-0000-00000000000e');
INSERT INTO memory_relations (id, subject_entity_id, predicate, object_entity_id, status) VALUES
  ('00000000-0000-0000-0000-0000000000e4', '00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000c', 'rejected');
UPDATE memory_relations SET status = 'superseded', valid_until = now() WHERE id = '00000000-0000-0000-0000-0000000000e1';
SELECT pg_temp.expect_fail(
  $q$UPDATE memory_relations SET superseded_by = '00000000-0000-0000-0000-0000000000e2' WHERE id = '00000000-0000-0000-0000-0000000000e1'$q$,
  '23514', 'B: replacement with a different subject is rejected');
SELECT pg_temp.expect_fail(
  $q$UPDATE memory_relations SET superseded_by = '00000000-0000-0000-0000-0000000000e3' WHERE id = '00000000-0000-0000-0000-0000000000e1'$q$,
  '23514', 'B: replacement with a different predicate is rejected');
SELECT pg_temp.expect_fail(
  $q$UPDATE memory_relations SET superseded_by = '00000000-0000-0000-0000-0000000000e4' WHERE id = '00000000-0000-0000-0000-0000000000e1'$q$,
  '23514', 'B: a rejected relation cannot be the replacement');
-- Cycle: e1 -> e5, then try e5 -> e1.
INSERT INTO memory_relations (id, subject_entity_id, predicate, object_entity_id) VALUES
  ('00000000-0000-0000-0000-0000000000e5', '00000000-0000-0000-0000-00000000000a', 'uses', '00000000-0000-0000-0000-00000000000b');
UPDATE memory_relations SET superseded_by = '00000000-0000-0000-0000-0000000000e5' WHERE id = '00000000-0000-0000-0000-0000000000e1';
UPDATE memory_relations SET status = 'superseded', valid_until = now() WHERE id = '00000000-0000-0000-0000-0000000000e5';
SELECT pg_temp.expect_fail(
  $q$UPDATE memory_relations SET superseded_by = '00000000-0000-0000-0000-0000000000e1' WHERE id = '00000000-0000-0000-0000-0000000000e5'$q$,
  '23514', 'B: a supersession cycle is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, valid_from, status, valid_until, superseded_by)
  VALUES ('00000000-0000-0000-0000-00000000000a', 'works_at', '00000000-0000-0000-0000-00000000000e',
          '2027-01-01', 'superseded', '2027-06-01', '00000000-0000-0000-0000-0000000000d3')$q$,
  '23514', 'B: a replacement that starts before the fact it replaces is rejected');
SELECT pg_temp.expect_fail(
  $q$DELETE FROM memory_relations WHERE id = '00000000-0000-0000-0000-0000000000d1'$q$,
  '23514', 'B: superseded history cannot be deleted');
SELECT pg_temp.expect_fail(
  $q$DELETE FROM memory_relations WHERE id = '00000000-0000-0000-0000-0000000000d3'$q$,
  '23514', 'B: active facts cannot be deleted (reject or supersede instead)');
SELECT pg_temp.expect_fail(
  $q$DELETE FROM entities WHERE id = '00000000-0000-0000-0000-00000000000b'$q$,
  '23503', 'B: deleting an entity that relations reference is blocked');

-- ===== D. Provenance ============================================================
INSERT INTO memory_relation_sources (relation_id, source_type, source_table, source_ref, message_ref, excerpt)
VALUES ('00000000-0000-0000-0000-0000000000d3', 'conversation', 'chat', 'amy-main', 'turn-1',
        'I''m starting at Fabrikam as an engineer and we use Postgres.');
INSERT INTO memory_relation_sources (relation_id, source_type, source_table, source_ref, message_ref)
VALUES ('00000000-0000-0000-0000-0000000000e5', 'conversation', 'chat', 'amy-main', 'turn-1');
INSERT INTO memory_relation_sources (relation_id, source_type, source_table, source_ref)
VALUES ('00000000-0000-0000-0000-0000000000d3', 'document', 'documents', '42');
SELECT pg_temp.check(
  (SELECT count(DISTINCT relation_id) FROM memory_relation_sources
    WHERE source_type = 'conversation' AND source_ref = 'amy-main' AND message_ref = 'turn-1') = 2,
  'D: one source (a single chat turn) can support multiple distinct relations');
SELECT pg_temp.check(
  (SELECT count(*) FROM memory_relation_sources WHERE relation_id = '00000000-0000-0000-0000-0000000000d3') = 2,
  'D: one relation can have multiple supporting sources');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relation_sources (relation_id, source_type, source_table, source_ref, message_ref)
  VALUES ('00000000-0000-0000-0000-0000000000d3', 'conversation', 'chat', 'amy-main', 'turn-1')$q$,
  '23505', 'D: the same evidence cannot be attached to the same relation twice (idempotent retries)');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relation_sources (relation_id, source_type, source_ref)
  VALUES ('00000000-0000-0000-0000-0000000000d3', 'vibes', 'x')$q$,
  '23514', 'D: unknown source_type is rejected');
SELECT pg_temp.expect_fail($q$
  INSERT INTO memory_relation_sources (relation_id, source_type, source_ref, excerpt)
  VALUES ('00000000-0000-0000-0000-0000000000d3', 'external', 'x', repeat('a', 2001))$q$,
  '23514', 'D: oversized excerpt is rejected');
-- Only never-accepted proposals are deletable; their sources go with them.
INSERT INTO memory_relation_sources (relation_id, source_type, source_ref)
SELECT id, 'model_inference', 'draft' FROM memory_relations WHERE status = 'proposed';
DELETE FROM memory_relations WHERE status = 'proposed';
SELECT pg_temp.check(
  (SELECT count(*) FROM memory_relation_sources WHERE source_ref = 'draft') = 0
  AND (SELECT count(*) FROM memory_relation_sources) = 3,
  'D: deleting a proposed relation cascades its sources; accepted provenance is untouched');

\echo ALL MIGRATION 37 ASSERTIONS PASSED
