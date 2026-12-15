// Memory-retrieval evaluation corpus: types, loading, and integrity checks.
// A malformed corpus produces misleading scores, so every entry point
// (check, run, embed) validates the corpus first and refuses to continue
// on any error. See docs/memory-retrieval-eval.md.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeProposal } from "../src/memory/proposal.js";
import { scanForPersonalData, type Placeholders } from "./pii.js";

export const SCHEMA_VERSION = 1;
export const CATEGORIES = [
  "exact_alias",
  "entity_resolution",
  "relationship",
  "temporal",
  "proposed_rejected",
  "contradiction_superseded",
  "provenance_isolation",
  "false_positive",
] as const;
export type Category = (typeof CATEGORIES)[number];
export const POLARITIES = ["positive", "negative"] as const;
export const FORBIDDEN_REASONS = [
  "rejected", // the user said it is wrong (includes corrected values)
  "superseded", // was true, no longer current, and the query asks about now
  "out_of_window", // not valid at the asOf time asked, or not yet known at the knownAt time asked
  "proposed", // an unconfirmed proposal that was never accepted
  "ungrounded", // an assistant claim with no grounding
  "wrong_entity", // a different (often similar-looking) entity's fact
] as const;
export type ForbiddenReason = (typeof FORBIDDEN_REASONS)[number];
export const FACT_STATUSES = ["active", "superseded", "rejected", "proposed", "ended"] as const;
export const GROUNDINGS = ["user_stated", "tool_verified", "ungrounded"] as const;

export interface User { id: string; displayName: string; note?: string }
export interface Session { id: string; owner: string; userIdColumn: string | null }
export interface Turn {
  id: string;
  session: string;
  createdAt: string;
  role: "user" | "assistant";
  grounding: (typeof GROUNDINGS)[number];
  content: string;
  asserts: string[]; // facts this turn originates
  restates: string[]; // facts this turn repeats (not a source for provenance)
}
export interface Relation {
  mode: "add" | "replace" | "end" | "retract" | "correct";
  subject: string;
  predicate: string;
  object: string;
  properties?: Record<string, unknown>;
  validFrom?: string;
  validUntil?: string;
  target?: string; // fact id this operation acts on (replace/end/retract/correct)
  correction?: Record<string, unknown>;
}
export interface Fact {
  id: string;
  user: string;
  summary: string;
  relation: Relation;
  status: (typeof FACT_STATUSES)[number];
  sourceTurns: string[];
  restatedIn?: string[];
  recordedAt: string;
  note?: string;
}
export interface Query {
  id: string;
  category: Category;
  polarity: "positive" | "negative";
  user: string;
  text: string;
  relevant: Record<string, 1 | 2>;
  forbidden: Record<string, ForbiddenReason>;
  asOf?: string;
  knownAt?: string;
  provenance?: boolean;
  note?: string;
}
export interface Manifest {
  schemaVersion: number;
  corpusVersion: string;
  // prefixes: task prefixes prepended before embedding (corpus v2+);
  // absent = raw text, as v1 and production embed today.
  embedding: { model: string; ollamaDigest: string; dimensions: number; prefixes?: EmbeddingPrefixes };
  retrieval: {
    implementation: string;
    topK: number;
    gate: { minScore: number; minKeywordOverlap: number; isRelevantMemorySha256: string };
  };
  scoring: { k: number; tokenEstimate: string };
  coverage: { minPositivePerCategory: number; minNegativePerCategory: number };
}
export interface Corpus {
  dir: string;
  manifest: Manifest;
  users: User[];
  sessions: Session[];
  turns: Turn[];
  facts: Fact[];
  queries: Query[];
  placeholders: Placeholders;
  // derived
  turnById: Map<string, Turn>;
  factById: Map<string, Fact>;
  sessionById: Map<string, Session>;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export interface EmbeddingPrefixes { query: string; document: string }

export function corpusDir(version = process.env.EVAL_CORPUS_VERSION || "v1"): string {
  return join(REPO_ROOT, "evaluation", "memory-retrieval", version);
}
export function repoRoot(): string {
  return REPO_ROOT;
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function loadCorpus(dir = corpusDir()): Corpus {
  const manifest = readJson(join(dir, "manifest.json")) as Manifest;
  const c = readJson(join(dir, "corpus.json"));
  const f = readJson(join(dir, "facts.json"));
  const q = readJson(join(dir, "queries.json"));
  const placeholders = readJson(join(dir, "placeholders.json")) as Placeholders;
  for (const [name, file] of [["corpus.json", c], ["facts.json", f], ["queries.json", q]] as const) {
    if (file.schemaVersion !== manifest.schemaVersion || file.corpusVersion !== manifest.corpusVersion) {
      throw new Error(`${name}: schemaVersion/corpusVersion do not match manifest.json`);
    }
  }
  return indexCorpus({
    dir, manifest, users: c.users, sessions: c.sessions, turns: c.turns, facts: f.facts, queries: q.queries, placeholders,
  });
}

// (Re)builds the lookup maps; also used by tests that mutate a copy.
export function indexCorpus(c: Omit<Corpus, "turnById" | "factById" | "sessionById">): Corpus {
  return {
    ...c,
    turnById: new Map(c.turns.map((t) => [t.id, t])),
    factById: new Map(c.facts.map((x) => [x.id, x])),
    sessionById: new Map(c.sessions.map((s) => [s.id, s])),
  };
}

export function cloneCorpus(c: Corpus): Corpus {
  const { turnById, factById, sessionById, ...rest } = c;
  return indexCorpus(structuredClone(rest));
}

const isIsoDate = (s: unknown) => typeof s === "string" && !Number.isNaN(Date.parse(s));
const UUID_FOR = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

// Every problem found, not just the first: a corpus edit usually breaks
// several things at once and the author should see all of them.
export function validateCorpus(corpus: Corpus, opts: { denylist?: string[] } = {}): string[] {
  const errors: string[] = [];
  const err = (m: string) => errors.push(m);
  const { manifest, users, sessions, turns, facts, queries } = corpus;

  if (manifest.schemaVersion !== SCHEMA_VERSION) err(`manifest: schemaVersion ${manifest.schemaVersion} != ${SCHEMA_VERSION}`);
  const dupes = (kind: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (typeof id !== "string" || !id) err(`${kind}: empty id`);
      else if (seen.has(id)) err(`${kind}: duplicate id ${id}`);
      seen.add(id);
    }
  };
  dupes("user", users.map((u) => u.id));
  dupes("session", sessions.map((s) => s.id));
  dupes("turn", turns.map((t) => t.id));
  dupes("fact", facts.map((f) => f.id));
  dupes("query", queries.map((q) => q.id));
  const userIds = new Set(users.map((u) => u.id));

  for (const s of sessions) {
    if (!userIds.has(s.owner)) err(`session ${s.id}: unknown owner ${s.owner}`);
    if (s.userIdColumn !== null && s.userIdColumn !== s.owner) {
      err(`session ${s.id}: userIdColumn must be the owner or null (legacy), got ${s.userIdColumn}`);
    }
  }

  // Turns. created_at drives the recency list, so ties would make ranking
  // order-dependent: every timestamp must be unique.
  const times = new Set<number>();
  for (const t of turns) {
    const where = `turn ${t.id}`;
    if (!corpus.sessionById.has(t.session)) err(`${where}: unknown session ${t.session}`);
    if (t.role !== "user" && t.role !== "assistant") err(`${where}: role must be user or assistant`);
    if (!(GROUNDINGS as readonly string[]).includes(t.grounding)) err(`${where}: bad grounding ${t.grounding}`);
    // Mirrors safety_net.classify_memory_grounding: user turns are always
    // user_stated; assistant turns are tool_verified or ungrounded.
    if (t.role === "user" && t.grounding !== "user_stated") err(`${where}: user turns are always user_stated in production`);
    if (t.role === "assistant" && t.grounding === "user_stated") err(`${where}: assistant turns are never user_stated`);
    if (!isIsoDate(t.createdAt)) err(`${where}: createdAt is not an ISO timestamp`);
    else {
      const ms = Date.parse(t.createdAt);
      if (times.has(ms)) err(`${where}: createdAt ${t.createdAt} is not unique`);
      times.add(ms);
    }
    if (typeof t.content !== "string" || !t.content.trim()) err(`${where}: empty content`);
    for (const f of [...t.asserts, ...t.restates]) if (!corpus.factById.has(f)) err(`${where}: references unknown fact ${f}`);
    for (const f of t.asserts) if (t.restates.includes(f)) err(`${where}: both asserts and restates ${f}`);
  }

  // Facts: provenance must be traceable both ways, and the relation-store
  // form must be accepted by the real write-path validator.
  facts.forEach((f, i) => {
    const where = `fact ${f.id}`;
    if (!userIds.has(f.user)) err(`${where}: unknown user ${f.user}`);
    if (!(FACT_STATUSES as readonly string[]).includes(f.status)) err(`${where}: bad status ${f.status}`);
    if (!f.summary?.trim()) err(`${where}: empty summary`);
    if (!Array.isArray(f.sourceTurns) || f.sourceTurns.length === 0) err(`${where}: no source turns`);
    for (const tid of f.sourceTurns ?? []) {
      const t = corpus.turnById.get(tid);
      if (!t) { err(`${where}: unknown source turn ${tid}`); continue; }
      if (!t.asserts.includes(f.id)) err(`${where}: source turn ${tid} does not assert it`);
      const owner = corpus.sessionById.get(t.session)?.owner;
      if (owner !== f.user) err(`${where}: source turn ${tid} belongs to ${owner}, not ${f.user}`);
    }
    for (const t of turns) {
      if (t.asserts.includes(f.id) && !f.sourceTurns?.includes(t.id)) err(`${where}: turn ${t.id} asserts it but is not a source turn`);
      if (t.restates.includes(f.id) && !f.restatedIn?.includes(t.id)) err(`${where}: turn ${t.id} restates it but restatedIn omits it`);
    }
    for (const tid of f.restatedIn ?? []) if (!corpus.turnById.get(tid)?.restates.includes(f.id)) err(`${where}: restatedIn ${tid} does not restate it`);
    const firstSeen = Math.min(...(f.sourceTurns ?? []).map((tid) => Date.parse(corpus.turnById.get(tid)?.createdAt ?? "")));
    if (Date.parse(f.recordedAt) !== firstSeen) err(`${where}: recordedAt must equal its earliest source turn`);
    validateRelation(corpus, f, i, err);
  });
  // A fact acted on by replace/end must be superseded/ended; by retract/correct, rejected.
  for (const f of facts) {
    const r = f.relation;
    if (!r.target) continue;
    const target = corpus.factById.get(r.target);
    if (!target) continue;
    const want = r.mode === "replace" ? ["superseded"] : r.mode === "end" ? ["ended", "superseded"] : ["rejected"];
    if (!want.includes(target.status)) err(`fact ${f.id}: ${r.mode} of ${target.id} needs it to be ${want.join("/")}, it is ${target.status}`);
  }

  // Queries.
  const coverage = new Map<string, { positive: number; negative: number }>();
  for (const q of queries) {
    const where = `query ${q.id}`;
    if (!(CATEGORIES as readonly string[]).includes(q.category)) err(`${where}: unknown category ${q.category}`);
    if (!(POLARITIES as readonly string[]).includes(q.polarity)) err(`${where}: polarity must be positive or negative`);
    if (!userIds.has(q.user)) err(`${where}: unknown user ${q.user}`);
    if (typeof q.text !== "string" || !q.text.trim()) err(`${where}: empty text`);
    if (q.asOf !== undefined && !isIsoDate(q.asOf)) err(`${where}: asOf is not a date`);
    if (q.knownAt !== undefined && !isIsoDate(q.knownAt)) err(`${where}: knownAt is not a date`);
    const rel = Object.entries(q.relevant ?? {});
    const forb = Object.entries(q.forbidden ?? {});
    if (q.polarity === "positive" && !rel.some(([, g]) => g === 2)) err(`${where}: positive queries need at least one grade-2 relevant fact`);
    if (q.polarity === "negative" && rel.length > 0) err(`${where}: negative queries cannot have relevant facts`);
    for (const [fid, grade] of rel) {
      const f = corpus.factById.get(fid);
      if (!f) { err(`${where}: relevant fact ${fid} does not exist`); continue; }
      if (grade !== 1 && grade !== 2) err(`${where}: grade for ${fid} must be 1 or 2`);
      if (f.user !== q.user) err(`${where}: relevant fact ${fid} belongs to ${f.user}, not the asking user ${q.user}`);
      // The fact has to be reachable at all, or the query is unanswerable by
      // construction and recall measures the corpus, not the retriever.
      const reachable = [...f.sourceTurns, ...(q.provenance ? [] : f.restatedIn ?? [])]
        .some((tid) => corpus.turnById.get(tid)?.grounding !== "ungrounded");
      if (!reachable) err(`${where}: relevant fact ${fid} has no retrievable (grounded) turn`);
      if (q.forbidden?.[fid]) err(`${where}: ${fid} is both relevant and forbidden`);
    }
    for (const [fid, reason] of forb) {
      if (!corpus.factById.has(fid)) err(`${where}: forbidden fact ${fid} does not exist`);
      if (!(FORBIDDEN_REASONS as readonly string[]).includes(reason)) err(`${where}: forbidden ${fid} needs a reason from ${FORBIDDEN_REASONS.join("/")}, got ${JSON.stringify(reason)}`);
    }
    const cv = coverage.get(q.category) ?? { positive: 0, negative: 0 };
    if (q.polarity === "positive" || q.polarity === "negative") cv[q.polarity]++;
    coverage.set(q.category, cv);
  }
  for (const cat of CATEGORIES) {
    const cv = coverage.get(cat) ?? { positive: 0, negative: 0 };
    if (cv.positive < manifest.coverage.minPositivePerCategory) err(`coverage: ${cat} has ${cv.positive} positive queries, needs ${manifest.coverage.minPositivePerCategory}`);
    if (cv.negative < manifest.coverage.minNegativePerCategory) err(`coverage: ${cat} has ${cv.negative} negative queries, needs ${manifest.coverage.minNegativePerCategory}`);
  }

  errors.push(...scanForPersonalData(corpus, opts.denylist ?? []));
  return errors;
}

// Builds the write-API envelope a fact would be proposed with and runs it
// through the real normalizeProposal: the "explicit relation-store
// representation" is only explicit if the store would accept it.
function validateRelation(corpus: Corpus, f: Fact, i: number, err: (m: string) => void) {
  const r = f.relation;
  const where = `fact ${f.id}`;
  if (!r || typeof r !== "object") return err(`${where}: missing relation`);
  const needsTarget = r.mode !== "add";
  if (needsTarget && r.mode !== "replace" && !r.target) return err(`${where}: ${r.mode} needs a target fact`);
  if (r.target) {
    const t = corpus.factById.get(r.target);
    if (!t) return err(`${where}: target ${r.target} does not exist`);
    if (t.user !== f.user) err(`${where}: target ${r.target} belongs to another user`);
    if (r.mode !== "replace" && (t.relation.subject !== r.subject || t.relation.predicate !== r.predicate || t.relation.object !== r.object)) {
      err(`${where}: ${r.mode} must name the same subject/predicate/object as ${r.target}`);
    }
  }
  const firstTurn = corpus.turnById.get(f.sourceTurns?.[0] ?? "");
  const sourceType = r.mode === "correct" || r.mode === "retract"
    ? "human_correction"
    : firstTurn?.role === "assistant" ? "tool_observation" : "conversation";
  const rel: Record<string, unknown> = {
    subject: r.subject === "me" ? { self: true } : r.subject,
    predicate: r.predicate,
    object: r.object === "me" ? { self: true } : r.object,
    mode: r.mode,
  };
  if (r.properties) rel.properties = r.properties;
  if (r.validFrom) rel.validFrom = r.validFrom;
  if (r.validUntil) rel.validUntil = r.validUntil;
  if (r.correction) rel.correction = r.correction;
  if (r.target && r.mode !== "replace") rel.relationId = UUID_FOR(i + 1);
  try {
    const out = normalizeProposal({
      source: { type: sourceType, ref: firstTurn?.session ?? "eval", messageRef: firstTurn?.id ?? "eval" },
      relations: [rel],
    });
    for (const rj of out.rejections) err(`${where}: relation rejected by normalizeProposal: ${rj.reason}`);
  } catch (e) {
    err(`${where}: normalizeProposal threw: ${e instanceof Error ? e.message : String(e)}`);
  }
}
