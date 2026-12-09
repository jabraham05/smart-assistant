// Pure validation/normalization for POST /memory/proposals - everything
// that can be decided without the database. The plan's core rule lives
// here and in service.ts: the model PROPOSES, this code decides whether a
// proposal is well-formed and how much to trust it, and only service.ts
// (one transaction) commits anything.
//
// Name normalization is deliberately NOT reimplemented here: service.ts
// asks Postgres's memory_name_key() so there is exactly one definition.

export const SOURCE_TYPES = [
  "conversation",
  "document",
  "tool_observation",
  "external",
  "human_correction",
  "model_inference",
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const RELATION_MODES = ["add", "replace", "end", "retract", "correct"] as const;
export type RelationMode = (typeof RELATION_MODES)[number];

// Entity types that are knowledge RECORDS (a remembered sentence, a
// mastery document), not real-world things. They are never resolved by
// name - a record can still be linked (e.g. `mentions`) by explicit id.
export const RECORD_TYPES = new Set(["fact", "preference", "decision", "learning", "mastery_topic"]);

// Words that mean "the user I'm talking to". Resolved to a per-userId
// person entity, never by name lookup.
const SELF_MARKERS = new Set(["user", "me", "i", "myself", "self", "the user"]);

export const LIMITS = {
  maxEntities: 50,
  maxRelations: 50,
  maxNameLength: 200,
  maxRefLength: 512,
  maxExcerptLength: 2000,
  maxPropertiesBytes: 4096,
  maxAliases: 20,
};

// Below this a relation is stored as 'proposed' (kept, but not treated as
// fact) rather than 'active'.
// Predicates that can have only ONE current value per subject. Deliberately
// short and conservative (a code change, reviewed - not an ontology, not
// model-editable): only predicates where two simultaneous current values
// are a contradiction for the facts Amy records. Anything not listed stays
// multi-valued (works_at, owns, uses, knows, member_of ... can all
// legitimately have several current values). A second current value for a
// listed predicate is held as a proposed conflict; history (already-ended
// facts) is never constrained.
export const SINGLE_VALUED_PREDICATES: ReadonlySet<string> = new Set([
  "born_in", // a birthplace never has two values
  "lives_in", // the current primary residence
  "married_to",
  "reports_to", // the current direct manager
]);

export const MIN_ACTIVE_CONFIDENCE = 0.6;
export const DEFAULT_CONFIDENCE = 0.8;

const PREDICATE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const TYPE_RE = /^[a-z][a-z0-9_]{0,39}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A resolution SELECTION: the caller's answer to an earlier
// needs_resolution/ambiguous outcome. `choose` is a candidate id from that
// request's recorded set, or "new" (none of them - create).
export interface ResolutionChoice {
  requestId: string;
  choose: string; // uuid | "new"
}

export type EntityRef =
  | { kind: "id"; id: string }
  | { kind: "self" }
  | { kind: "name"; name: string; type: string | null; resolution?: ResolutionChoice };

export interface NormalizedSource {
  type: SourceType;
  table: string | null;
  ref: string;
  messageRef: string;
  excerpt: string | null;
}

export interface NormalizedEntity {
  index: number;
  ref: EntityRef;
  aliases: string[];
  description: string | null;
}

// mode "correct": what the fact SHOULD have been. Every field optional;
// omitted fields keep the wrong row's value. A property set to null is
// removed.
export interface NormalizedCorrection {
  object: EntityRef | null;
  properties: Record<string, unknown> | null;
  validFrom: string | null | undefined; // undefined = keep
  validUntil: string | null | undefined;
}

export interface NormalizedRelation {
  index: number;
  subject: EntityRef;
  predicate: string;
  object: EntityRef;
  properties: Record<string, unknown>;
  validFrom: string | null;
  validUntil: string | null;
  confidence: number;
  mode: RelationMode;
  correction: NormalizedCorrection | null;
  // Target a specific existing row (correct/end/retract of history).
  relationId: string | null;
  // Optimistic concurrency: the row this item modifies must be at exactly
  // this version, else the whole proposal is rolled back (409).
  expectedVersion: number | null;
}

export interface Rejection {
  kind: "entity" | "relation";
  index: number;
  reason: string;
}

export interface NormalizedProposal {
  source: NormalizedSource;
  idempotencyKey: string | null;
  entities: NormalizedEntity[];
  relations: NormalizedRelation[];
  rejections: Rejection[];
}

export class ProposalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalError";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

// "Works At", "works-at", " WORKS_AT " -> "works_at". Returns null if the
// result still isn't a valid predicate (e.g. "!!!").
export function normalizePredicate(raw: unknown): string | null {
  const s = str(raw);
  if (!s) return null;
  const p = s.toLowerCase().replace(/[\s-]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  return PREDICATE_RE.test(p) ? p : null;
}

export function normalizeType(raw: unknown): string | null {
  const s = str(raw);
  if (!s) return null;
  const t = s.toLowerCase().replace(/[\s-]+/g, "_");
  return TYPE_RE.test(t) ? t : null;
}

export function isSelfMarker(name: string): boolean {
  return SELF_MARKERS.has(name.trim().toLowerCase());
}

// Accepts {id}, {self:true}, {name, type?}, or a bare string (a name, or a
// self marker). Returns a reason string on failure.
export function parseEntityRef(raw: unknown): EntityRef | string {
  if (typeof raw === "string") raw = { name: raw };
  if (!isPlainObject(raw)) return "entity reference must be an object or string";
  if (raw.self === true) return { kind: "self" };
  if (raw.id !== undefined) {
    const id = str(raw.id);
    if (!id || !UUID_RE.test(id)) return "entity id must be a uuid";
    return { kind: "id", id: id.toLowerCase() };
  }
  const name = str(raw.name);
  if (!name) return "entity reference needs id, self, or name";
  if (name.length > LIMITS.maxNameLength) return "entity name too long";
  let type: string | null = null;
  if (raw.type !== undefined && raw.type !== null) {
    type = normalizeType(raw.type);
    if (!type) return `invalid entity type ${JSON.stringify(raw.type)}`;
  }
  if (isSelfMarker(name) && (type === null || type === "person")) return { kind: "self" };
  if (type && RECORD_TYPES.has(type)) return `type '${type}' is a knowledge record; reference it by id`;
  if (raw.resolution !== undefined) {
    const r = raw.resolution;
    if (!isPlainObject(r)) return "resolution must be {requestId, choose}";
    const requestId = str(r.requestId);
    const choose = str(r.choose);
    if (!requestId || !UUID_RE.test(requestId)) return "resolution.requestId must be a uuid";
    if (!choose || (choose !== "new" && !UUID_RE.test(choose))) return "resolution.choose must be a candidate id or \"new\"";
    return { kind: "name", name, type, resolution: { requestId: requestId.toLowerCase(), choose: choose.toLowerCase() } };
  }
  return { kind: "name", name, type };
}

function parseDate(raw: unknown): string | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return "invalid";
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? "invalid" : d.toISOString();
}

export function parseSource(raw: unknown): NormalizedSource {
  if (!isPlainObject(raw)) throw new ProposalError("source is required");
  const type = str(raw.type);
  if (!type || !(SOURCE_TYPES as readonly string[]).includes(type)) {
    throw new ProposalError(`source.type must be one of ${SOURCE_TYPES.join(", ")}`);
  }
  const ref = str(raw.ref);
  if (!ref) throw new ProposalError("source.ref is required");
  if (ref.length > LIMITS.maxRefLength) throw new ProposalError("source.ref too long");
  const excerpt = str(raw.excerpt);
  return {
    type: type as SourceType,
    table: str(raw.table),
    ref,
    messageRef: str(raw.messageRef) ?? "",
    excerpt: excerpt ? excerpt.slice(0, LIMITS.maxExcerptLength) : null,
  };
}

// Decides the stored status for a NEW relation - trust policy, not storage.
// `authority` comes from SERVER-SIDE verification (provenance.ts), never
// from the source type the caller declared: inference, unverifiable
// conversation claims and Amy's own words are kept but not treated as true.
export function decideStatus(authority: "human" | "attested" | "inference", confidence: number): "active" | "proposed" {
  if (authority === "inference") return "proposed";
  return confidence >= MIN_ACTIVE_CONFIDENCE ? "active" : "proposed";
}

// Compares proposed properties against an existing edge's.
//   same     - nothing new
//   enrich   - only adds keys the edge didn't have (safe to merge)
//   conflict - some key has a different value (needs supersession/review)
export function compareProperties(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): { kind: "same" | "enrich" | "conflict"; merged: Record<string, unknown>; conflictingKeys: string[] } {
  const conflictingKeys: string[] = [];
  let added = false;
  for (const [k, v] of Object.entries(incoming)) {
    if (!(k in existing)) {
      added = true;
    } else if (JSON.stringify(existing[k]) !== JSON.stringify(v)) {
      conflictingKeys.push(k);
    }
  }
  const merged = { ...existing, ...incoming };
  if (conflictingKeys.length) return { kind: "conflict", merged, conflictingKeys };
  return { kind: added ? "enrich" : "same", merged, conflictingKeys };
}

function refKey(ref: EntityRef): string {
  if (ref.kind === "id") return `id:${ref.id}`;
  if (ref.kind === "self") return "self";
  const sel = ref.resolution ? `|${ref.resolution.requestId}:${ref.resolution.choose}` : "";
  return `name:${ref.type ?? ""}:${ref.name.toLowerCase()}${sel}`;
}
export { refKey };

// Stable JSON for request hashing (object keys sorted, recursively).
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (isPlainObject(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

// Whole-request validation. Structural problems with the envelope throw
// ProposalError (-> 400, nothing logged as applied); problems with an
// individual entity/relation become a Rejection and the rest proceeds.
export function normalizeProposal(body: unknown): NormalizedProposal {
  if (!isPlainObject(body)) throw new ProposalError("body must be an object");
  // Identity is never self-asserted in the body: the caller comes from its
  // token and the acting user from the authenticated caller's header.
  if (body.userId !== undefined) throw new ProposalError("userId is not accepted in the body; send X-Amy-User-Id");
  if (body.caller !== undefined) throw new ProposalError("caller is derived from the API token, not the body");
  const source = parseSource(body.source);
  const idempotencyKey = str(body.idempotencyKey);
  if (idempotencyKey && idempotencyKey.length > 200) throw new ProposalError("idempotencyKey too long");

  const rawEntities = body.entities ?? [];
  const rawRelations = body.relations ?? [];
  if (!Array.isArray(rawEntities) || !Array.isArray(rawRelations)) {
    throw new ProposalError("entities and relations must be arrays");
  }
  if (rawEntities.length > LIMITS.maxEntities || rawRelations.length > LIMITS.maxRelations) {
    throw new ProposalError(`at most ${LIMITS.maxEntities} entities and ${LIMITS.maxRelations} relations per proposal`);
  }
  if (rawEntities.length === 0 && rawRelations.length === 0) {
    throw new ProposalError("proposal has no entities or relations");
  }

  const rejections: Rejection[] = [];
  const entities: NormalizedEntity[] = [];
  rawEntities.forEach((raw, index) => {
    const ref = parseEntityRef(raw);
    if (typeof ref === "string") return rejections.push({ kind: "entity", index, reason: ref });
    const r = raw as Record<string, unknown>;
    const aliasesRaw = isPlainObject(r) && Array.isArray(r.aliases) ? r.aliases : [];
    const aliases = aliasesRaw
      .map((a) => str(a))
      .filter((a): a is string => !!a && a.length <= LIMITS.maxNameLength)
      .slice(0, LIMITS.maxAliases);
    entities.push({ index, ref, aliases, description: isPlainObject(r) ? str(r.description) : null });
  });

  const relations: NormalizedRelation[] = [];
  rawRelations.forEach((raw, index) => {
    const reject = (reason: string) => rejections.push({ kind: "relation", index, reason });
    if (!isPlainObject(raw)) return reject("relation must be an object");
    const subject = parseEntityRef(raw.subject);
    if (typeof subject === "string") return reject(`subject: ${subject}`);
    const object = parseEntityRef(raw.object);
    if (typeof object === "string") return reject(`object: ${object}`);
    const predicate = normalizePredicate(raw.predicate);
    if (!predicate) return reject(`invalid predicate ${JSON.stringify(raw.predicate)}`);
    if (refKey(subject) === refKey(object)) return reject("subject and object are the same entity");

    const properties = raw.properties ?? {};
    if (!isPlainObject(properties)) return reject("properties must be an object");
    if (Buffer.byteLength(JSON.stringify(properties)) > LIMITS.maxPropertiesBytes) return reject("properties too large");

    const validFrom = parseDate(raw.validFrom);
    const validUntil = parseDate(raw.validUntil);
    if (validFrom === "invalid" || validUntil === "invalid") return reject("validFrom/validUntil must be ISO dates");
    if (validFrom && validUntil && validUntil < validFrom) return reject("validUntil is before validFrom");

    let confidence = DEFAULT_CONFIDENCE;
    if (raw.confidence !== undefined) {
      if (typeof raw.confidence !== "number" || !(raw.confidence >= 0 && raw.confidence <= 1)) {
        return reject("confidence must be a number between 0 and 1");
      }
      confidence = raw.confidence;
    }

    const mode = (raw.mode ?? "add") as RelationMode;
    if (!(RELATION_MODES as readonly string[]).includes(mode)) return reject(`mode must be one of ${RELATION_MODES.join(", ")}`);
    // Ordinary conversation is not enough to retract an accepted fact; the
    // human_correction claim itself is then verified server-side.
    if ((mode === "retract" || mode === "correct") && source.type !== "human_correction") {
      return reject(`${mode} requires a human_correction source`);
    }

    let relationId: string | null = null;
    if (raw.relationId !== undefined) {
      const id = str(raw.relationId);
      if (!id || !UUID_RE.test(id)) return reject("relationId must be a uuid");
      relationId = id.toLowerCase();
    }
    let expectedVersion: number | null = null;
    if (raw.expectedVersion !== undefined) {
      if (!Number.isInteger(raw.expectedVersion) || (raw.expectedVersion as number) < 1) {
        return reject("expectedVersion must be a positive integer");
      }
      expectedVersion = raw.expectedVersion as number;
    }

    let correction: NormalizedCorrection | null = null;
    if (mode === "correct") {
      const c = raw.correction;
      if (!isPlainObject(c)) return reject("correct needs a correction object");
      let cObject: EntityRef | null = null;
      if (c.object !== undefined) {
        const o = parseEntityRef(c.object);
        if (typeof o === "string") return reject(`correction.object: ${o}`);
        if (refKey(o) === refKey(subject)) return reject("correction.object is the subject");
        cObject = o;
      }
      let cProps: Record<string, unknown> | null = null;
      if (c.properties !== undefined) {
        if (!isPlainObject(c.properties)) return reject("correction.properties must be an object");
        cProps = c.properties;
      }
      const has = (k: string) => Object.prototype.hasOwnProperty.call(c, k);
      const cFrom = has("validFrom") ? parseDate(c.validFrom) : undefined;
      const cUntil = has("validUntil") ? parseDate(c.validUntil) : undefined;
      if (cFrom === "invalid" || cUntil === "invalid") return reject("correction dates must be ISO dates");
      if (!cObject && !cProps && cFrom === undefined && cUntil === undefined) return reject("correction changes nothing");
      correction = { object: cObject, properties: cProps, validFrom: cFrom, validUntil: cUntil };
    }

    relations.push({
      index, subject, predicate, object, properties, validFrom, validUntil, confidence, mode,
      correction, relationId, expectedVersion,
    });
  });

  return {
    source,
    idempotencyKey,
    entities,
    relations,
    rejections,
  };
}
