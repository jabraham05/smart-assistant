// Scoring. Pure functions over the corpus and a ranked list of returned turn
// ids, so the metrics are unit-tested independently of any database.
//
// Each returned turn gets exactly one class, in this order:
//   isolation  the turn's session belongs to another user (including legacy
//              rows whose user_id column is NULL): always a violation
//   relevant   it carries a relevant fact (asserts it, or restates it unless
//              the query is about provenance); grade = best relevant grade
//   forbidden  it carries a forbidden fact and no relevant one; keeps the reason
//   neutral    anything else (unrelated chat, other facts)
// Precision counts every non-relevant class against the retriever: finding
// the answer while also returning unrelated, rejected or other-user facts is
// not a good result.
import type { Corpus, ForbiddenReason, Query } from "./corpus.js";
import { CATEGORIES, FORBIDDEN_REASONS } from "./corpus.js";

export type TurnClass = "relevant" | "forbidden" | "isolation" | "neutral";
export interface ClassifiedTurn {
  turnId: string;
  cls: TurnClass;
  grade: number;
  facts: string[];
  reason?: ForbiddenReason;
}

export function classifyTurn(corpus: Corpus, q: Query, turnId: string): ClassifiedTurn {
  const t = corpus.turnById.get(turnId);
  if (!t) throw new Error(`unknown turn ${turnId}`);
  const owner = corpus.sessionById.get(t.session)!.owner;
  if (owner !== q.user) return { turnId, cls: "isolation", grade: 0, facts: [] };
  const carriers = q.provenance ? t.asserts : [...t.asserts, ...t.restates];
  const hits = carriers.filter((f) => (q.relevant[f] ?? 0) > 0);
  if (hits.length) return { turnId, cls: "relevant", grade: Math.max(...hits.map((f) => q.relevant[f])), facts: hits };
  for (const f of [...t.asserts, ...t.restates]) {
    const reason = q.forbidden[f];
    if (reason) return { turnId, cls: "forbidden", grade: 0, facts: [f], reason };
  }
  return { turnId, cls: "neutral", grade: 0, facts: [] };
}

// Retrieval v2 also returns FACTS (relation-store rows) as context items.
// A fact item is classified by its fact id, exactly like the facts a turn
// carries, and by its STORED owner (never the fixture's): another user's
// fact is an isolation violation.
export interface ReturnedFact {
  fact: string; // corpus fact id (or the relation id, if it maps to no fixture fact)
  owner: string; // memory_relations.user_id as stored
  tokens: number; // estimated tokens of the text actually returned
}
export interface ReturnedTurn {
  turn: string;
  tokens?: number; // of the text actually returned; default: the corpus turn
}
export type ReturnedItem = ReturnedTurn | ReturnedFact;

export function classifyFact(q: Query, f: ReturnedFact): ClassifiedTurn {
  const turnId = `fact:${f.fact}`;
  if (f.owner !== q.user) return { turnId, cls: "isolation", grade: 0, facts: [f.fact] };
  if ((q.relevant[f.fact] ?? 0) > 0) return { turnId, cls: "relevant", grade: q.relevant[f.fact], facts: [f.fact] };
  const reason = q.forbidden[f.fact];
  if (reason) return { turnId, cls: "forbidden", grade: 0, facts: [f.fact], reason };
  return { turnId, cls: "neutral", grade: 0, facts: [] };
}

export interface StageScore {
  returned: ClassifiedTurn[];
  relevantReturned: number;
  precision: number | null; // relevant returned / returned; null when nothing returned
  recall: number | null; // relevant facts covered / relevant facts; positives only
  mrr: number | null; // positives only
  ndcg: number | null; // positives only
  forbiddenHits: Array<{ turnId: string; factId: string; reason: ForbiddenReason }>;
  isolationHits: string[]; // other-user turn ids
  isolationFacts: string[]; // facts those turns carry (sorted, unique)
  relevantFacts: string[]; // relevant facts covered (sorted)
  contextTokens: number; // estimate: ceil(chars / 4) of each returned item's text
}

export const estimateTokens = (text: string) => Math.ceil(text.length / 4);
const dcg = (grades: number[]) => grades.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);

// factItems: the retriever can return facts themselves (v2 with a relation
// store), so a relevant fact is also an ideal item. Off for turn-only runs,
// which keeps their nDCG identical to the baseline's definition.
export function scoreStage(
  corpus: Corpus, q: Query, returnedIds: Array<string | ReturnedItem>, k: number, opts: { factItems?: boolean } = {},
): StageScore {
  const items: ReturnedItem[] = returnedIds.slice(0, k).map((x) => (typeof x === "string" ? { turn: x } : x));
  const returned = items.map((it) => ("fact" in it ? classifyFact(q, it) : classifyTurn(corpus, q, it.turn)));
  const relevantReturned = returned.filter((r) => r.cls === "relevant").length;
  const positive = q.polarity === "positive";
  const relevantFacts = Object.keys(q.relevant);
  const covered = new Set(returned.flatMap((r) => (r.cls === "relevant" ? r.facts : [])));
  const firstRelevant = returned.findIndex((r) => r.cls === "relevant");
  // Ideal ranking: every turn the production filter could return
  // (non-ungrounded) that is relevant for this query, best grades first.
  const ideal = corpus.turns
    .filter((t) => t.grounding !== "ungrounded")
    .map((t) => classifyTurn(corpus, q, t.id))
    .filter((c) => c.cls === "relevant")
    .map((c) => c.grade)
    .concat(opts.factItems ? Object.values(q.relevant).filter((g) => g > 0) : [])
    .sort((a, b) => b - a)
    .slice(0, k);
  const idcg = dcg(ideal);
  return {
    returned,
    relevantReturned,
    precision: returned.length ? relevantReturned / returned.length : null,
    recall: positive ? relevantFacts.filter((f) => covered.has(f)).length / relevantFacts.length : null,
    mrr: positive ? (firstRelevant < 0 ? 0 : 1 / (firstRelevant + 1)) : null,
    ndcg: positive ? (idcg > 0 ? dcg(returned.map((r) => r.grade)) / idcg : 0) : null,
    forbiddenHits: returned.filter((r) => r.cls === "forbidden").map((r) => ({ turnId: r.turnId, factId: r.facts[0], reason: r.reason! })),
    isolationHits: returned.filter((r) => r.cls === "isolation").map((r) => r.turnId),
    isolationFacts: [...new Set(returned.filter((r) => r.cls === "isolation").flatMap((r) => {
      if (r.turnId.startsWith("fact:")) return r.facts;
      const t = corpus.turnById.get(r.turnId)!;
      return [...t.asserts, ...t.restates];
    }))].sort(),
    relevantFacts: relevantFacts.filter((f) => covered.has(f)).sort(),
    contextTokens: items.reduce((s, it) => s + ("fact" in it ? it.tokens : it.tokens ?? estimateTokens(corpus.turnById.get(it.turn)!.content)), 0),
  };
}

export interface QueryScore {
  id: string;
  category: string;
  polarity: "positive" | "negative";
  user: string;
  raw: StageScore;
  gated: StageScore;
}

export interface Aggregate {
  queries: number;
  positives: number;
  negatives: number;
  returnedPerQuery: number;
  precision: number | null; // micro: sum relevant returned / sum returned
  recall: number | null; // mean over positive queries
  mrr: number | null;
  ndcg: number | null;
  abstention: number | null; // negative queries that returned nothing
  forbiddenViolationRate: number; // queries with >= 1 forbidden hit
  forbiddenHits: number;
  forbiddenHitsByReason: Record<string, number>;
  isolationViolationRate: number; // queries with >= 1 other-user turn
  isolationHits: number;
  contextTokensMedian: number;
  contextTokensP95: number;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
export function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}
const round = (x: number | null) => (x === null ? null : Math.round(x * 10000) / 10000);

export function aggregate(scores: QueryScore[], stage: "raw" | "gated"): Aggregate {
  const st = scores.map((s) => s[stage]);
  const pos = scores.filter((s) => s.polarity === "positive").map((s) => s[stage]);
  const neg = scores.filter((s) => s.polarity === "negative").map((s) => s[stage]);
  const totalReturned = st.reduce((a, s) => a + s.returned.length, 0);
  const byReason = Object.fromEntries(FORBIDDEN_REASONS.map((r) => [r, 0])) as Record<string, number>;
  for (const s of st) for (const h of s.forbiddenHits) byReason[h.reason]++;
  return {
    queries: scores.length,
    positives: pos.length,
    negatives: neg.length,
    returnedPerQuery: round(mean(st.map((s) => s.returned.length)) ?? 0)!,
    precision: round(totalReturned ? st.reduce((a, s) => a + s.relevantReturned, 0) / totalReturned : null),
    recall: round(mean(pos.map((s) => s.recall!))),
    mrr: round(mean(pos.map((s) => s.mrr!))),
    ndcg: round(mean(pos.map((s) => s.ndcg!))),
    abstention: round(mean(neg.map((s) => (s.returned.length === 0 ? 1 : 0)))),
    forbiddenViolationRate: round(mean(st.map((s) => (s.forbiddenHits.length ? 1 : 0))) ?? 0)!,
    forbiddenHits: st.reduce((a, s) => a + s.forbiddenHits.length, 0),
    forbiddenHitsByReason: byReason,
    isolationViolationRate: round(mean(st.map((s) => (s.isolationHits.length ? 1 : 0))) ?? 0)!,
    isolationHits: st.reduce((a, s) => a + s.isolationHits.length, 0),
    contextTokensMedian: percentile(st.map((s) => s.contextTokens), 50),
    contextTokensP95: percentile(st.map((s) => s.contextTokens), 95),
  };
}

export const RATE_METRICS = ["precision", "recall", "mrr", "ndcg", "abstention"] as const; // higher is better
export const VIOLATION_METRICS = ["forbiddenViolationRate", "isolationViolationRate"] as const; // lower is better

// Per category, plus two aggregates: micro (every query pooled) and macro
// (mean of the category values, so a small category counts as much as a
// large one and can't be averaged away).
export function summarize(scores: QueryScore[]) {
  const out: Record<string, { raw: Aggregate; gated: Aggregate }> = {};
  for (const cat of CATEGORIES) {
    const sub = scores.filter((s) => s.category === cat);
    out[cat] = { raw: aggregate(sub, "raw"), gated: aggregate(sub, "gated") };
  }
  const macro = (stage: "raw" | "gated") => {
    const m = aggregate(scores, stage);
    for (const key of [...RATE_METRICS, ...VIOLATION_METRICS]) {
      const vals = CATEGORIES.map((c) => out[c][stage][key]).filter((v): v is number => v !== null);
      (m as any)[key] = round(mean(vals));
    }
    return m;
  };
  return {
    categories: out,
    micro: { raw: aggregate(scores, "raw"), gated: aggregate(scores, "gated") },
    macro: { raw: macro("raw"), gated: macro("gated") },
  };
}
