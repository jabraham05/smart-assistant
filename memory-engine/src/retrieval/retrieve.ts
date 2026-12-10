// Retrieval v2 (WP5): relationship-, status- and time-aware memory
// retrieval, behind MEMORY_RETRIEVAL_MODE=v2. See docs/memory-retrieval-v2.md.
//
// Order of operations (every step deterministic):
//  1. Isolation: candidate turns and facts are read for ONE user, filtered
//     in the database before anything is ranked (candidates.ts, evidence.ts).
//  2. Status/time filter, evidence-aware: a turn is excluded only if it is
//     evidence for at least one of the user's facts and NONE of those facts
//     is visible in the requested view - a turn that also supports a
//     still-valid fact stays. Facts must themselves be visible.
//  3. Relevance is decided HERE, from coverage (IDF-weighted share of query
//     words present) and similarity, against the policy thresholds. Callers
//     no longer need a second score gate.
//  4. Direct matches (facts and turns) are ranked and taken first; one-hop
//     expansion (a fact joined to a matched fact through a shared non-self
//     entity, when the pair covers the query clearly better than either
//     fact alone) only fills the budget direct matches leave.
//  5. A hard token ceiling and item cap. An item that doesn't fit is
//     skipped, never truncated mid-fact; turn text over maxItemTokens is cut
//     at a word boundary and marked.
import { coverage, memoryCandidates, queryTerms, type Queryable, type QueryTerms } from "./candidates.js";
import {
  relationsCitingTurns, relationsMatching, relationsTouching, relationsWithPredicates, visibleIn, type RelationFact, type View,
} from "./evidence.js";
import { resolveInterpretation, viewOf, type MemoryInterpretation, type ResolvedInterpretation } from "./interpretation.js";

export type RetrievalMode = "legacy" | "v2";

export function retrievalMode(raw: string | undefined): RetrievalMode {
  if (!raw || raw === "legacy") return "legacy";
  if (raw === "v2") return "v2";
  throw new Error(`MEMORY_RETRIEVAL_MODE must be "legacy" or "v2", got ${JSON.stringify(raw)}`);
}

export interface RetrievalPolicy {
  candidateLimit: number; // per signal
  turnSimilarity: number; // a turn this similar is relevant on its own
  turnCoverage: number; // ...or this much of the query's words
  comboCoverage: number; // ...or both this much coverage
  comboSimilarity: number; // ...and this much similarity
  factCoverage: number; // a fact matching this much of the query is a direct match
  pairCoverage: number; // a connected pair covering this much is an expansion
  pairGain: number; // ...if it beats each fact alone by at least this
  factRankSimilarity: number; // facts have no embedding; rank them as if this similar
  maxItems: number;
  tokenBudget: number; // HARD ceiling on the estimated tokens of all items
  maxItemTokens: number; // a single turn is cut to this
}

// Thresholds were chosen on the evaluation corpus (v1) - the only labelled
// data there is - so they are tuned to it; see the eval doc's caveats.
export const DEFAULT_POLICY: RetrievalPolicy = {
  candidateLimit: 40,
  turnSimilarity: 0.75,
  turnCoverage: 1.01, // off: coverage alone never admits a turn
  comboCoverage: 0.4,
  comboSimilarity: 0.7,
  factCoverage: 0.8,
  pairCoverage: 0.8,
  pairGain: 0.1,
  factRankSimilarity: 0.6,
  maxItems: 5,
  tokenBudget: 300,
  maxItemTokens: 120,
};

export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

export interface FactProvenance {
  factId: string; // memory_relations.id
  userId: string; // owner: always the requesting user
  status: string;
  validFrom: string | null;
  validUntil: string | null;
  acceptedAt: string | null;
  closedAt: string | null;
  sources: RelationFact["sources"];
}

export type ContextItem =
  | {
      kind: "turn";
      via: "direct";
      id: number;
      sessionId: string;
      role: string;
      content: string;
      truncated: boolean;
      createdAt: Date;
      grounding: string;
      domain: string | null;
      taskContextId: number | null;
      similarity: number;
      coverage: number;
      matched: string[];
      supports: FactProvenance[]; // the visible facts this turn is evidence for
      tokens: number;
    }
  | {
      kind: "fact";
      via: "direct" | "expansion";
      pivot?: string; // expansion: the shared entity
      subject: string;
      predicate: string;
      object: string;
      properties: Record<string, unknown>;
      text: string;
      coverage: number;
      matched: string[];
      provenance: FactProvenance;
      tokens: number;
    };

export interface RetrievalResult {
  items: ContextItem[]; // what reaches the prompt
  ranked: ContextItem[]; // evaluation only: eligible candidates before the relevance decision
  view: View;
  budget: { tokenBudget: number; usedTokens: number; maxItems: number; skipped: number };
  interpretation?: ResolvedInterpretation; // what was applied and what was refused
}

const provenance = (r: RelationFact): FactProvenance => ({
  factId: r.id, userId: r.userId, status: r.status, validFrom: r.validFrom, validUntil: r.validUntil,
  acceptedAt: r.acceptedAt, closedAt: r.closedAt, sources: r.sources,
});

const PRED = (p: string) => p.replace(/_/g, " ");
export function renderFact(r: RelationFact): string {
  const name = (n: string, self: boolean) => (self ? "the user" : n);
  const props = Object.entries(r.properties).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  const when = [r.validFrom ? `from ${r.validFrom.slice(0, 10)}` : "", r.validUntil ? `until ${r.validUntil.slice(0, 10)}` : ""].filter(Boolean);
  const tail = [...props, ...when, r.status === "active" ? "" : r.status].filter(Boolean);
  return `${name(r.subject, r.subjectIsSelf)} ${PRED(r.predicate)} ${name(r.object, r.objectIsSelf)}${tail.length ? ` (${tail.join("; ")})` : ""}`;
}

// A temporal view's question carries its time expression ("in March 2025",
// "last summer"). The view already encodes it, so its words are not
// content to match. Generic calendar words only, as stemmed by 'english'.
const TEMPORAL_LEXEMES = new Set([
  "januari", "februari", "march", "april", "may", "june", "juli", "august", "septemb", "octob", "novemb", "decemb",
  "spring", "summer", "autumn", "fall", "winter", "ago", "last", "previous", "back", "earlier", "year", "month", "week",
]);
export function contentTerms(terms: QueryTerms, view: View): QueryTerms {
  if (view.kind === "current") return terms;
  const weights = Object.fromEntries(Object.entries(terms.weights).filter(([l]) => !TEMPORAL_LEXEMES.has(l) && !/^\d{4}$/.test(l)));
  return { weights };
}

// Equal rank: decided by the data, never by a random id - a relation's
// UUID differs between databases holding the same facts, so a UUID
// tie-break made the cut at maxItems arbitrary. Facts before turns; the
// more recently accepted fact first, then the fact's text; turns oldest
// first (insertion order). Ids only as the last resort. Plain code-unit
// comparison, not localeCompare (locale-independent).
const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
export function tieBreak(a: ContextItem, b: ContextItem): number {
  if (a.kind !== b.kind) return a.kind === "fact" ? -1 : 1;
  if (a.kind === "fact" && b.kind === "fact") {
    const at = (i: typeof a) => (i.provenance.acceptedAt ? Date.parse(i.provenance.acceptedAt) : 0);
    return at(b) - at(a) || cmp(a.text, b.text) || cmp(a.provenance.factId, b.provenance.factId);
  }
  return (a as { id: number }).id - (b as { id: number }).id;
}

function cut(text: string, maxTokens: number): { text: string; truncated: boolean } {
  const maxChars = maxTokens * 4;
  if (text.length <= maxChars) return { text, truncated: false };
  const head = text.slice(0, maxChars - 1);
  const at = head.lastIndexOf(" ");
  return { text: `${(at > maxChars / 2 ? head.slice(0, at) : head).trimEnd()}…`, truncated: true };
}

export interface RetrieveOptions {
  userId: string;
  view?: View;
  domain?: string;
  taskContextId?: number;
  policy?: Partial<RetrievalPolicy>;
  // The Planner's reading of the question (interpretation.ts). Optional:
  // without it retrieval is exactly the uninterpreted v2.
  interpretation?: MemoryInterpretation;
}

export async function retrieveMemory(
  memoryDb: Queryable,
  researchDb: Queryable,
  queryEmbedding: number[],
  queryText: string,
  o: RetrieveOptions,
): Promise<RetrievalResult> {
  if (typeof o.userId !== "string" || !o.userId.trim()) throw new Error("userId is required: memory retrieval is scoped to one user");
  const p = { ...DEFAULT_POLICY, ...o.policy };
  const view: View = o.view ?? (o.interpretation ? viewOf(o.interpretation) : { kind: "current" });
  // Turns that existed by the end of the known-at instant or period.
  const knownAt = view.kind !== "knownAt" ? null
    : view.until ? new Date(Date.parse(view.until) - 1).toISOString() : view.at;

  const terms = contentTerms(await queryTerms(memoryDb, queryText, o.userId), view);
  const lexemes = Object.keys(terms.weights);
  const interp = o.interpretation
    ? await resolveInterpretation(memoryDb, researchDb, o.userId, o.interpretation, lexemes)
    : undefined;
  const [cands, matches, bridged, touched] = await Promise.all([
    memoryCandidates(memoryDb, queryEmbedding, queryText, {
      userId: o.userId, limit: p.candidateLimit, domain: o.domain, taskContextId: o.taskContextId, knownAt,
    }),
    relationsMatching(researchDb, o.userId, lexemes),
    relationsWithPredicates(researchDb, o.userId, [...new Set(interp?.bridges.map((b) => b.predicate) ?? [])]),
    relationsTouching(researchDb, o.userId, interp?.entities.map((e) => e.id) ?? []),
  ]);

  // The interpretation's contribution to a fact: question words it stands
  // for. A bridge counts when the predicate matches and BOTH endpoints fit
  // in the stated direction (either direction only for a symmetric
  // predicate); a resolved name counts when the fact touches that entity.
  const fits = (slot: string | null, id: string, self: boolean) => slot === null || (slot === "self" ? self : slot === id);
  // Returns the words to ADD (bridges it fits, names it touches) and the
  // words to WITHDRAW: a fact with a bridged predicate that fits none of
  // that predicate's bridges contradicts the stated direction ("who reports
  // to me?" vs "I report to Morgan"), so it may not keep matching on the
  // very words the bridge stands for - not even lexically.
  const interpreted = (f: RelationFact): { add: string[]; withdraw: string[] } => {
    if (!interp) return { add: [], withdraw: [] };
    const add = new Set<string>(), withdraw = new Set<string>();
    const same = interp.bridges.filter((b) => b.predicate === f.predicate);
    for (const b of same) {
      const forward = fits(b.subject, f.subjectId, f.subjectIsSelf) && fits(b.object, f.objectId, f.objectIsSelf);
      const reverse = b.symmetric && fits(b.subject, f.objectId, f.objectIsSelf) && fits(b.object, f.subjectId, f.subjectIsSelf);
      if (forward || reverse) b.lexemes.forEach((l) => add.add(l));
    }
    if (same.length && !add.size) same.forEach((b) => b.lexemes.forEach((l) => withdraw.add(l)));
    for (const e of interp.entities) if (f.subjectId === e.id || f.objectId === e.id) e.lexemes.forEach((l) => add.add(l));
    for (const l of add) withdraw.delete(l);
    return { add: [...add], withdraw: [...withdraw] };
  };
  // Proposals only when the question asked about ideas under consideration,
  // only in the current view, and always rendered as proposed.
  const visible = (f: RelationFact) =>
    visibleIn(f, view) || (!!interp?.includeProposed && view.kind === "current" && f.status === "proposed");

  const pool = new Map<string, { fact: RelationFact; matched: string[] }>();
  for (const m of matches) pool.set(m.fact.id, { fact: m.fact, matched: m.matched });
  for (const f of [...bridged, ...touched]) if (!pool.has(f.id)) pool.set(f.id, { fact: f, matched: [] });
  const extra = new Map<string, string[]>();
  for (const m of pool.values()) {
    const { add, withdraw } = interpreted(m.fact);
    if (add.length) extra.set(m.fact.id, add);
    m.matched = [...new Set([...m.matched, ...add])].filter((l) => !withdraw.includes(l)).sort();
  }

  // Facts: visible in the view; direct if they cover the query on their own.
  const facts = [...pool.values()]
    .sort((a, b) => a.fact.id.localeCompare(b.fact.id))
    .filter((m) => m.matched.length && visible(m.fact))
    .map((m) => ({ ...m, coverage: coverage(terms, m.matched) }));
  const direct = new Map<string, { fact: RelationFact; matched: string[]; coverage: number }>();
  for (const f of facts) if (f.coverage >= p.factCoverage) direct.set(f.fact.id, f);

  // One hop: a pair joined through a shared non-self entity that covers
  // clearly more of the query than either fact alone.
  const expansion = new Map<string, { fact: RelationFact; matched: string[]; coverage: number; pivot: string }>();
  const entities = (r: RelationFact) =>
    [r.subjectIsSelf ? null : r.subjectId, r.objectIsSelf ? null : r.objectId].filter((x): x is string => !!x);
  for (let i = 0; i < facts.length; i++) {
    for (let j = i + 1; j < facts.length; j++) {
      const a = facts[i], b = facts[j];
      const shared = entities(a.fact).find((e) => entities(b.fact).includes(e));
      if (!shared) continue;
      const c = coverage(terms, [...new Set([...a.matched, ...b.matched])]);
      if (c < p.pairCoverage || c < Math.max(a.coverage, b.coverage) + p.pairGain) continue;
      const pivot = a.fact.subjectId === shared ? a.fact.subject : a.fact.object;
      for (const f of [a, b]) {
        if (direct.has(f.fact.id)) continue;
        const prev = expansion.get(f.fact.id);
        if (!prev || prev.coverage < c) expansion.set(f.fact.id, { ...f, coverage: c, pivot });
      }
    }
  }
  const included = new Set([...direct.keys(), ...expansion.keys()]);

  const factItem = (f: { fact: RelationFact; matched: string[]; coverage: number }, via: "direct" | "expansion", pivot?: string): ContextItem => {
    const text = renderFact(f.fact);
    return {
      kind: "fact", via, ...(pivot ? { pivot } : {}), subject: f.fact.subjectIsSelf ? "the user" : f.fact.subject,
      predicate: f.fact.predicate, object: f.fact.objectIsSelf ? "the user" : f.fact.object, properties: f.fact.properties,
      text, coverage: f.coverage, matched: f.matched, provenance: provenance(f.fact), tokens: estimateTokens(text),
    };
  };

  // Turns: evidence-aware status filter, then the relevance rule.
  const cited = await relationsCitingTurns(researchDb, o.userId, cands.map((c) => c.id));
  const eligibleTurns: Array<{ item: Extract<ContextItem, { kind: "turn" }>; relevant: boolean; covered: boolean }> = [];
  for (const c of cands) {
    const rels = cited.get(c.id) ?? [];
    const supported = rels.filter((r) => visible(r));
    // A correction turn ("no, Biscuit isn't my dog") is evidence for what
    // is believed NOW - the reason a fact was rejected - never stale itself.
    const corrects = rels.some((r) => r.sources.some((s) => s.type === "human_correction" && s.messageRef === String(c.id)));
    if (rels.length && !supported.length && !corrects) continue; // evidence only for facts not valid in this view
    // Coverage on the same content terms facts use (a temporal view's
    // time words removed).
    // A turn that is evidence for an interpreted fact also covers the
    // question words that fact stands for.
    const matched = [...new Set([...c.matched, ...supported.flatMap((r) => extra.get(r.id) ?? [])])].sort();
    const cov = coverage(terms, matched.filter((m) => m in terms.weights));
    const body = cut(c.content, p.maxItemTokens);
    eligibleTurns.push({
      item: {
        kind: "turn", via: "direct", id: c.id, sessionId: c.session_id, role: c.role, content: body.text, truncated: body.truncated,
        createdAt: c.created_at, grounding: c.grounding, domain: c.domain, taskContextId: c.task_context_id,
        similarity: c.similarity, coverage: cov, matched, supports: supported.map(provenance),
        tokens: estimateTokens(body.text),
      },
      relevant: c.similarity >= p.turnSimilarity || cov >= p.turnCoverage || (cov >= p.comboCoverage && c.similarity >= p.comboSimilarity),
      // Its every visible fact is already an item: the turn adds nothing.
      covered: supported.length > 0 && supported.every((r) => included.has(r.id)),
    });
  }

  const rank = (i: ContextItem) => i.coverage + (i.kind === "turn" ? i.similarity : p.factRankSimilarity);
  const byRank = (a: ContextItem, b: ContextItem) => rank(b) - rank(a) || tieBreak(a, b);
  const turns = eligibleTurns.filter((t) => t.relevant && !t.covered).map((t) => t.item);
  const directItems = [...[...direct.values()].map((f) => factItem(f, "direct")), ...turns].sort(byRank);
  const expansionItems = [...expansion.values()].map((f) => factItem(f, "expansion", f.pivot)).sort(byRank);

  // Direct first; expansion only fills what is left. Hard ceiling.
  const fill = (ordered: ContextItem[]) => {
    const out: ContextItem[] = [];
    let used = 0, skipped = 0;
    for (const it of ordered) {
      if (out.length >= p.maxItems || used + it.tokens > p.tokenBudget) {
        skipped++;
        continue;
      }
      out.push(it);
      used += it.tokens;
    }
    return { out, used, skipped };
  };
  const chosen = fill([...directItems, ...expansionItems]);
  // Before the relevance decision: every isolation- and status-eligible
  // candidate (turns and matched facts) in rank order, same ceiling - the
  // evaluation's "raw" stage. Never sent to a prompt.
  const ranked = fill([...eligibleTurns.map((t) => t.item), ...facts.map((f) => factItem(f, "direct"))].sort(byRank)).out;
  return {
    items: chosen.out, ranked, view, ...(interp ? { interpretation: interp } : {}),
    budget: { tokenBudget: p.tokenBudget, usedTokens: chosen.used, maxItems: p.maxItems, skipped: chosen.skipped },
  };
}
