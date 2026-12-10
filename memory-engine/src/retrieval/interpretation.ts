// The Planner's interpretation of a memory question: a typed, BOUNDED
// contract, not a second retrieval engine. agent-service's existing
// judgment call (respond.py) fills it; this module parses it and grounds
// it in the requesting user's own data. Retrieval (retrieve.ts) keeps every
// rule it already enforces - ownership, provenance, status, time, relevance,
// the token ceiling - and uses the interpretation only to:
//   - choose the time view (current / asOf / knownAt),
//   - bridge the question's own word for a relationship to a predicate the
//     user's relations actually use ("manager" -> reports_to),
//   - resolve a name as said ("Jordan") to exactly one of the user's
//     entities, aliases included,
//   - admit proposed facts when the question asks about ideas under
//     consideration ("are we thinking about moving?") - rendered as
//     proposed, never as current belief.
// The interpretation never adds a fact: every item still comes from the
// user's own rows, filtered exactly like an uninterpreted search. Anything
// that doesn't ground (an unknown predicate, a concept that isn't in the
// question, an ambiguous or unknown name) is dropped and reported, never
// guessed at.
import type { Queryable } from "./candidates.js";
import type { View } from "./evidence.js";

export interface RelationHint {
  concept: string; // the question's own word(s) for the relationship
  predicate: string; // one of the user's predicates ("" = none fits)
  subject: string; // "user" | a name as said | "" (unknown / asked)
  object: string;
}

export type TimePrecision = "" | "year" | "month" | "day";

export interface MemoryInterpretation {
  fromMemory: boolean; // the question asks about something memory should hold
  entities: string[]; // names as said in the question
  relations: RelationHint[];
  // date: "" for current; otherwise YYYY, YYYY-MM or YYYY-MM-DD. The
  // format IS the precision - the question said a year, a month or a day,
  // and the engine never invents more precision than was said.
  time: { view: "current" | "asOf" | "knownAt"; date: string; precision: TimePrecision };
  includeProposed: boolean; // the question asks about ideas being considered
}

export const INTERPRETATION_LIMITS = { entities: 4, relations: 3, nameLength: 80, conceptLength: 60, vocabulary: 100 };

export class InterpretationError extends Error {}

const PREDICATE_RE = /^[a-z][a-z0-9_]{0,63}$/;
// Exported so agent-service's decoding schema can be checked against it.
export const DATE_PATTERN = "^[0-9]{4}(-[0-9]{2}(-[0-9]{2})?)?$";
const DATE_RE = new RegExp(DATE_PATTERN);

// "" if the date isn't a real calendar year, month or day.
export function datePrecision(date: string): TimePrecision {
  if (!DATE_RE.test(date)) return "";
  const [y, m, d] = date.split("-").map(Number);
  if (y < 1900 || y > 2200) return "";
  if (m === undefined) return "year";
  if (m < 1 || m > 12) return "";
  if (d === undefined) return "month";
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? "day" : "";
}

const onlyFields = (o: Record<string, unknown>, where: string, fields: string[]) => {
  for (const k of Object.keys(o)) if (!fields.includes(k)) throw new InterpretationError(`unknown field ${JSON.stringify(k)} in ${where}`);
};

const str = (v: unknown, field: string, max: number): string => {
  if (typeof v !== "string") throw new InterpretationError(`${field} must be a string`);
  const s = v.trim();
  if (s.length > max) throw new InterpretationError(`${field} is longer than ${max} characters`);
  return s;
};

// Shape and bounds only; grounding in the user's data is resolve()'s job.
export function parseInterpretation(raw: unknown): MemoryInterpretation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InterpretationError("interpretation must be an object");
  const r = raw as Record<string, unknown>;
  const known = new Set(["fromMemory", "entities", "relations", "time", "includeProposed"]);
  for (const k of Object.keys(r)) if (!known.has(k)) throw new InterpretationError(`unknown field ${JSON.stringify(k)}`);
  if (typeof r.fromMemory !== "boolean") throw new InterpretationError("fromMemory must be a boolean");
  if (typeof r.includeProposed !== "boolean") throw new InterpretationError("includeProposed must be a boolean");
  if (!Array.isArray(r.entities) || r.entities.length > INTERPRETATION_LIMITS.entities) {
    throw new InterpretationError(`entities must be an array of at most ${INTERPRETATION_LIMITS.entities}`);
  }
  if (!Array.isArray(r.relations) || r.relations.length > INTERPRETATION_LIMITS.relations) {
    throw new InterpretationError(`relations must be an array of at most ${INTERPRETATION_LIMITS.relations}`);
  }
  const entities = [...new Set(r.entities.map((e, i) => str(e, `entities[${i}]`, INTERPRETATION_LIMITS.nameLength)).filter(Boolean))];
  const relations = r.relations.map((x, i): RelationHint => {
    if (!x || typeof x !== "object" || Array.isArray(x)) throw new InterpretationError(`relations[${i}] must be an object`);
    const h = x as Record<string, unknown>;
    onlyFields(h, `relations[${i}]`, ["concept", "predicate", "subject", "object"]);
    const predicate = str(h.predicate, `relations[${i}].predicate`, 64);
    if (predicate && !PREDICATE_RE.test(predicate)) throw new InterpretationError(`relations[${i}].predicate is not a predicate`);
    return {
      concept: str(h.concept, `relations[${i}].concept`, INTERPRETATION_LIMITS.conceptLength),
      predicate,
      subject: str(h.subject, `relations[${i}].subject`, INTERPRETATION_LIMITS.nameLength),
      object: str(h.object, `relations[${i}].object`, INTERPRETATION_LIMITS.nameLength),
    };
  });
  const t = r.time as Record<string, unknown> | undefined;
  if (!t || typeof t !== "object" || Array.isArray(t)) throw new InterpretationError("time must be an object");
  onlyFields(t, "time", ["view", "date"]);
  const viewKind = t.view;
  if (viewKind !== "current" && viewKind !== "asOf" && viewKind !== "knownAt") {
    throw new InterpretationError('time.view must be "current", "asOf" or "knownAt"');
  }
  const date = str(t.date, "time.date", 10);
  const precision = viewKind === "current" ? "" : datePrecision(date);
  if (viewKind !== "current" && !precision) {
    throw new InterpretationError("time.date must be a real YYYY, YYYY-MM or YYYY-MM-DD for a temporal view");
  }
  return {
    fromMemory: r.fromMemory,
    entities,
    relations,
    time: { view: viewKind, date: viewKind === "current" ? "" : date, precision },
    // Proposals are a current-view question ("are we thinking about...");
    // a temporal view is about what was true or believed, never ideas.
    includeProposed: r.includeProposed && viewKind === "current",
  };
}

export function viewOf(i: MemoryInterpretation): View {
  const { view, date, precision } = i.time;
  if (view === "current") return { kind: "current" };
  // A day is an instant - noon UTC keeps it the same day in any timezone
  // the date was resolved in. A month or a year is a PERIOD [start, end):
  // "where did I live in 2025" asks about any time in 2025, not one
  // invented day of it.
  if (precision === "day") return { kind: view, at: `${date}T12:00:00Z` };
  const [y, m] = date.split("-").map(Number);
  const start = precision === "year" ? Date.UTC(y, 0, 1) : Date.UTC(y, m - 1, 1);
  const end = precision === "year" ? Date.UTC(y + 1, 0, 1) : Date.UTC(y, m, 1);
  return { kind: view, at: new Date(start).toISOString(), until: new Date(end).toISOString() };
}

// What the engine actually applied, and what it refused - returned with
// every interpreted search so a caller (and the benchmark) can see it.
export interface ResolvedInterpretation {
  view: View;
  includeProposed: boolean;
  // predicate -> lexemes of the question it stands for, with endpoint
  // constraints ("self" | entity id | null = unconstrained).
  // subject/object: "self", an entity id, or null (the slot the question
  // asks about). symmetric: either orientation of the stored fact fits.
  bridges: Array<{ predicate: string; lexemes: string[]; subject: string | null; object: string | null; symmetric: boolean }>;
  // entity id -> lexemes of the question that named it
  entities: Array<{ id: string; mention: string; lexemes: string[] }>;
  ignored: string[];
}

// The user's predicate vocabulary: the bounded menu the Planner chooses
// from. Real data, not a synonym table - the user's own relations, any
// status but rejected.
export async function predicateVocabulary(db: Queryable, userId: string): Promise<string[]> {
  const { rows } = await db.query<{ predicate: string }>(
    `SELECT DISTINCT predicate FROM memory_relations WHERE user_id = $1 AND status <> 'rejected' ORDER BY predicate LIMIT $2`,
    [userId, INTERPRETATION_LIMITS.vocabulary],
  );
  return rows.map((r) => r.predicate);
}

// The names in THIS message that resolve to exactly one of the user's
// entities, as written in the message - the only names the Planner may use
// (decoding constrains entities and relationship endpoints to these, plus
// "user"). The SAME resolver as grounding (an endpoint of one of this
// user's relations, not merged, not the self entity, every token of the
// phrase carried by exactly one such entity), plus "explicitly named":
//  - the phrase IS the entity's whole name or one of its aliases (any
//    entity type: "Project Lumen", "Oakdale", "Mojo"), or
//  - it is part of a PERSON's name, capitalised as a name ("Morgan" for
//    Morgan Lee).
// So "March 2025" never offers the stored value "March 9", and "where did
// I park?" never offers Riley Park. Longest phrase wins ("Morgan Lee", not
// also "Morgan"). Bounded: n-grams of at most 4 words over the first 200
// words, at most MAX_NAMED_OPTIONS names.
export const MAX_NAMED_OPTIONS = 8;
export async function namedEntitiesIn(db: Queryable, userId: string, message: string): Promise<string[]> {
  const words = message.split(/\s+/).slice(0, 200)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").replace(/['’]s$/i, ""));
  const grams: Array<{ text: string; start: number; end: number }> = [];
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= 4 && i + n <= words.length; n++) {
      const part = words.slice(i, i + n);
      if (part.some((w) => !w)) break; // punctuation-only word: a phrase doesn't span it
      grams.push({ text: part.join(" "), start: i, end: i + n });
    }
  }
  if (!grams.length) return [];
  const { rows } = await db.query<{ i: number; ids: string[]; whole: boolean; person: boolean }>(
    `SELECT g.i::int AS i, array_agg(DISTINCT e.id::text) AS ids, bool_or(e.type = 'person') AS person,
            bool_or(lower(g.t) = lower(e.name) OR lower(g.t) = ANY (SELECT lower(a) FROM unnest(COALESCE(e.aliases, '{}')) a)) AS whole
       FROM unnest($2::text[]) WITH ORDINALITY AS g(t, i)
       JOIN entities e ON e.merged_into IS NULL AND NOT (e.metadata ? 'selfUserId')
                      AND cardinality(memory_name_tokens(g.t)) > 0 AND e.match_tokens @> memory_name_tokens(g.t)
      WHERE EXISTS (SELECT 1 FROM memory_relations r WHERE r.user_id = $1 AND e.id IN (r.subject_entity_id, r.object_entity_id))
      GROUP BY g.i`,
    [userId, grams.map((g) => g.text)],
  );
  const capitalised = (t: string) => t.split(" ").every((w) => /^[\p{Lu}\p{N}]/u.test(w));
  const ok = rows
    .filter((r) => r.ids.length === 1 && (r.whole || (r.person && capitalised(grams[r.i - 1].text))))
    .map((r) => grams[r.i - 1]);
  const kept = ok.filter((g) => !ok.some((h) => h !== g && h.start <= g.start && h.end >= g.end));
  return [...new Set(kept.sort((a, b) => a.start - b.start).map((g) => g.text))].slice(0, MAX_NAMED_OPTIONS);
}

const SELF = new Set(["user", "me", "i", "myself", "the user"]);

// Predicates whose meaning is the same read in either direction, so the
// writer's orientation is arbitrary ("Jamie married_to Chris" answers "who
// is Chris married to?"). A reviewed code list by meaning, like
// SINGLE_VALUED_PREDICATES - not model-editable, not derived from any test
// question. Every other predicate is directional: "who reports to me?"
// must never be answered with "I report to Morgan".
export const SYMMETRIC_PREDICATES: ReadonlySet<string> = new Set(["married_to", "sibling_of", "neighbor_of", "met_with", "knows"]);

const UNRESOLVED = Symbol("unresolved");

export async function resolveInterpretation(
  memoryDb: Queryable, researchDb: Queryable, userId: string, interp: MemoryInterpretation, queryLexemes: string[],
): Promise<ResolvedInterpretation> {
  const ignored: string[] = [];
  const inQuestion = new Set(queryLexemes);
  const lexemesOf = async (text: string): Promise<string[]> => {
    if (!text) return [];
    const { rows } = await memoryDb.query<{ lex: string }>(
      `SELECT DISTINCT lex FROM unnest(tsvector_to_array(to_tsvector('english', $1))) lex ORDER BY lex`, [text],
    );
    return rows.map((r) => r.lex).filter((l) => inQuestion.has(l));
  };

  // A name resolves only to an entity that is an endpoint of one of THIS
  // user's relations (entities are shared; relations are not), and only
  // when exactly one such entity carries every token of the name.
  const resolveName = async (mention: string): Promise<string | null> => {
    const { rows } = await researchDb.query<{ id: string }>(
      `SELECT DISTINCT e.id FROM entities e
         JOIN memory_relations r ON r.user_id = $1 AND e.id IN (r.subject_entity_id, r.object_entity_id)
        WHERE e.merged_into IS NULL AND NOT (e.metadata ? 'selfUserId')
          AND cardinality(memory_name_tokens($2)) > 0 AND e.match_tokens @> memory_name_tokens($2)
        ORDER BY e.id LIMIT 2`,
      [userId, mention],
    );
    if (rows.length === 1) return rows[0].id;
    ignored.push(`name ${JSON.stringify(mention)}: ${rows.length ? "ambiguous" : "not one of the user's entities"}`);
    return null;
  };

  const entities: ResolvedInterpretation["entities"] = [];
  for (const mention of interp.entities) {
    const id = await resolveName(mention);
    if (id) entities.push({ id, mention, lexemes: await lexemesOf(mention) });
  }

  const vocabulary = new Set(await predicateVocabulary(researchDb, userId));
  // The WHOLE tuple must ground: a named endpoint that doesn't resolve to
  // exactly one of the user's entities drops the hint - it is never
  // loosened to "any endpoint".
  const endpoint = async (slot: string): Promise<string | null | typeof UNRESOLVED> => {
    if (!slot) return null;
    if (SELF.has(slot.toLowerCase())) return "self";
    const known = entities.find((e) => e.mention.toLowerCase() === slot.toLowerCase());
    if (known) return known.id;
    return (await resolveName(slot)) ?? UNRESOLVED;
  };
  const bridges: ResolvedInterpretation["bridges"] = [];
  for (const h of interp.relations) {
    if (!h.predicate) continue;
    if (!vocabulary.has(h.predicate)) {
      ignored.push(`predicate ${h.predicate}: not in the user's relations`);
      continue;
    }
    const lexemes = await lexemesOf(h.concept);
    if (!lexemes.length) {
      ignored.push(`predicate ${h.predicate}: concept ${JSON.stringify(h.concept)} is not words of the question`);
      continue;
    }
    const subject = await endpoint(h.subject), object = await endpoint(h.object);
    if (subject === UNRESOLVED || object === UNRESOLVED) {
      ignored.push(`predicate ${h.predicate}: an endpoint does not resolve to one of the user's entities`);
      continue;
    }
    // An unanchored bridge grounds nothing: with both sides open, ANY fact
    // with that predicate would be credited with the question's words.
    // (Found in the Planner benchmark: "What's Morgan Lee's phone number?"
    // read as concept "phone number" -> uses, both sides open, credited
    // every "X uses Y" fact.) At least one side must be the user or a
    // resolved entity.
    if (subject === null && object === null) {
      ignored.push(`predicate ${h.predicate}: no anchored endpoint (needs "user" or a resolved name)`);
      continue;
    }
    if (subject !== null && subject === object) {
      ignored.push(`predicate ${h.predicate}: subject and object are the same`);
      continue;
    }
    bridges.push({ predicate: h.predicate, lexemes, subject, object, symmetric: SYMMETRIC_PREDICATES.has(h.predicate) });
  }
  return { view: viewOf(interp), includeProposed: interp.includeProposed, bridges, entities, ignored };
}
