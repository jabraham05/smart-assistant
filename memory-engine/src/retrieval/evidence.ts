// Retrieval v2, step 2: what the relation store says about each candidate
// turn, and what each relation looks like in the requested time view.
//
// Every query here is restricted to the requesting user's relations
// (memory_relations.user_id, migration 40): entities are shared between
// users, relations never are.
import type { Queryable } from "./candidates.js";

export type View =
  | { kind: "current" }
  | { kind: "asOf"; at: string; until?: string } // valid time: true in the world at T
  | { kind: "knownAt"; at: string; until?: string }; // transaction time: believed current at T
// With `until`, the view is a PERIOD [at, until) - a month or a year the
// question named - and a fact is visible if its interval overlaps it.

export interface RelationFact {
  id: string;
  userId: string; // owner - always the requesting user
  subjectId: string;
  subject: string;
  subjectIsSelf: boolean;
  predicate: string;
  objectId: string;
  object: string;
  objectIsSelf: boolean;
  properties: Record<string, unknown>;
  status: string;
  validFrom: string | null;
  validUntil: string | null;
  acceptedAt: string | null;
  closedAt: string | null;
  sources: Array<{ type: string; ref: string; messageRef: string | null }>;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

// The three views of the entity-context read (service.getEntityContext),
// with one deliberately conservative difference for valid time: a fact with
// no stated start is asserted only from when it was recorded (accepted_at),
// not "forever" - nothing supports it before then, and retrieval must not
// answer "where did I live in 2019?" with a fact first heard of in 2024.
export function visibleIn(r: Pick<RelationFact, "status" | "validFrom" | "validUntil" | "acceptedAt" | "closedAt">, view: View): boolean {
  if (view.kind === "current") return r.status === "active";
  const start = Date.parse(view.at);
  // An instant T is the period containing just T: begins at or before T,
  // ends after T. A period [s, e) overlaps when it begins before e and
  // ends after s.
  const begunBy = (x: string) => (view.until ? Date.parse(x) < Date.parse(view.until) : Date.parse(x) <= start);
  const after = (x: string | null) => !x || Date.parse(x) > start;
  if (view.kind === "asOf") {
    const from = r.validFrom ?? r.acceptedAt;
    return (r.status === "active" || r.status === "superseded") && !!from && begunBy(from) && after(r.validUntil);
  }
  return !!r.acceptedAt && begunBy(r.acceptedAt) && after(r.closedAt);
}

const SELECT_RELATION = `
  SELECT r.id, r.user_id, r.subject_entity_id, s.name AS subject, (s.metadata ? 'selfUserId') AS subject_is_self,
         r.predicate, r.object_entity_id, o.name AS object, (o.metadata ? 'selfUserId') AS object_is_self,
         r.properties, r.status, r.valid_from, r.valid_until, r.accepted_at, r.closed_at,
         COALESCE((SELECT json_agg(json_build_object('type', x.source_type, 'ref', x.source_ref, 'messageRef', x.message_ref)
                                   ORDER BY x.created_at, x.id)
                     FROM memory_relation_sources x WHERE x.relation_id = r.id), '[]') AS sources
    FROM memory_relations r
    JOIN entities s ON s.id = r.subject_entity_id
    JOIN entities o ON o.id = r.object_entity_id`;

interface Row {
  id: string; user_id: string; subject_entity_id: string; subject: string; subject_is_self: boolean;
  predicate: string; object_entity_id: string; object: string; object_is_self: boolean;
  properties: Record<string, unknown>; status: string;
  valid_from: Date | null; valid_until: Date | null; accepted_at: Date | null; closed_at: Date | null;
  sources: RelationFact["sources"];
}

function toFact(r: Row): RelationFact {
  return {
    id: r.id, userId: r.user_id, subjectId: r.subject_entity_id, subject: r.subject, subjectIsSelf: r.subject_is_self,
    predicate: r.predicate, objectId: r.object_entity_id, object: r.object, objectIsSelf: r.object_is_self,
    properties: r.properties ?? {}, status: r.status,
    validFrom: iso(r.valid_from), validUntil: iso(r.valid_until), acceptedAt: iso(r.accepted_at), closedAt: iso(r.closed_at),
    sources: r.sources,
  };
}

// turn id -> the user's relations that cite that turn as evidence.
export async function relationsCitingTurns(db: Queryable, userId: string, turnIds: number[]): Promise<Map<number, RelationFact[]>> {
  const out = new Map<number, RelationFact[]>();
  if (!turnIds.length) return out;
  const links = await db.query<{ message_ref: string; relation_id: string }>(
    `SELECT DISTINCT c.message_ref, c.relation_id
       FROM memory_relation_sources c JOIN memory_relations r ON r.id = c.relation_id
      WHERE c.source_type IN ('conversation', 'human_correction', 'tool_observation')
        AND c.message_ref = ANY ($2::text[]) AND r.user_id = $1`,
    [userId, turnIds.map(String)],
  );
  const facts = new Map((await relationsById(db, userId, [...new Set(links.rows.map((l) => l.relation_id))])).map((f) => [f.id, f]));
  for (const l of links.rows) {
    const id = Number(l.message_ref);
    if (!out.has(id)) out.set(id, []);
    out.get(id)!.push(facts.get(l.relation_id)!);
  }
  for (const list of out.values()) list.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

export async function relationsById(db: Queryable, userId: string, ids: string[]): Promise<RelationFact[]> {
  if (!ids.length) return [];
  const { rows } = await db.query<Row>(`${SELECT_RELATION} WHERE r.user_id = $1 AND r.id = ANY ($2::uuid[]) ORDER BY r.id`, [userId, ids]);
  return rows.map(toFact);
}

// The text a fact is matched on: predicate words, the non-self entity
// names, and property values - never the user's own name (the self entity
// is implicit in "I"/"my", which are stopwords anyway).
const FACT_TEXT = `replace(r.predicate, '_', ' ')
  || ' ' || CASE WHEN s.metadata ? 'selfUserId' THEN '' ELSE s.name END
  || ' ' || CASE WHEN o.metadata ? 'selfUserId' THEN '' ELSE o.name END
  || ' ' || COALESCE((SELECT string_agg(v.value, ' ' ORDER BY v.key) FROM jsonb_each_text(r.properties) v), '')`;

// Facts whose text shares at least one lexeme with the query, with the
// lexemes matched. Every status is returned; the caller filters by view.
export async function relationsMatching(
  db: Queryable, userId: string, lexemes: string[],
): Promise<Array<{ fact: RelationFact; matched: string[] }>> {
  if (!lexemes.length) return [];
  const { rows } = await db.query<Row & { matched: string[] }>(
    `SELECT * FROM (
       ${SELECT_RELATION.replace("SELECT r.id,", `SELECT ARRAY(
           SELECT DISTINCT lex FROM unnest(tsvector_to_array(to_tsvector('english', ${FACT_TEXT}))) lex
            WHERE lex = ANY ($2::text[]) ORDER BY lex) AS matched, r.id,`)}
       WHERE r.user_id = $1
     ) m WHERE cardinality(m.matched) > 0
     ORDER BY m.id`,
    [userId, lexemes],
  );
  return rows.map((r) => ({ fact: toFact(r), matched: r.matched }));
}

// The user's relations with any of these predicates (the interpretation's
// bridges; the caller still filters by view and endpoints).
export async function relationsWithPredicates(db: Queryable, userId: string, predicates: string[]): Promise<RelationFact[]> {
  if (!predicates.length) return [];
  const { rows } = await db.query<Row>(
    `${SELECT_RELATION} WHERE r.user_id = $1 AND r.predicate = ANY ($2::text[]) ORDER BY r.id`,
    [userId, predicates],
  );
  return rows.map(toFact);
}

// One hop: the user's relations touching any of these entities.
export async function relationsTouching(db: Queryable, userId: string, entityIds: string[]): Promise<RelationFact[]> {
  if (!entityIds.length) return [];
  const { rows } = await db.query<Row>(
    `${SELECT_RELATION}
      WHERE r.user_id = $1 AND (r.subject_entity_id = ANY ($2::uuid[]) OR r.object_entity_id = ANY ($2::uuid[]))
      ORDER BY r.id`,
    [userId, entityIds],
  );
  return rows.map(toFact);
}
