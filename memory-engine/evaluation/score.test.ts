// Scoring rules on a hand-built miniature corpus, so every expected number
// can be checked by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { indexCorpus, type Corpus, type Query } from "./corpus.js";
import { aggregate, classifyTurn, scoreStage, summarize, type QueryScore } from "./score.js";

function mini(): Corpus {
  const turn = (id: string, session: string, asserts: string[] = [], restates: string[] = [], grounding = "user_stated") => ({
    id, session, createdAt: `2025-01-01T00:00:0${id.slice(1)}Z`, role: "user" as const, grounding: grounding as any,
    content: "x".repeat(8), asserts, restates,
  });
  return indexCorpus({
    dir: "", placeholders: { names: [], commonWords: [] }, manifest: {} as any,
    users: [{ id: "u1", displayName: "A" }, { id: "u2", displayName: "B" }],
    sessions: [
      { id: "s1", owner: "u1", userIdColumn: "u1" },
      { id: "s2", owner: "u2", userIdColumn: null }, // legacy: user_id NULL, still u2's
    ],
    turns: [
      turn("t1", "s1", ["good"]),
      turn("t2", "s1", ["support"]),
      turn("t3", "s1", ["old"]),
      turn("t4", "s1", [], ["good"]), // a restatement
      turn("t5", "s2", ["good2"]), // other user
      turn("t6", "s1"), // chit-chat
      turn("t7", "s1", ["old", "good"]), // carries both
    ],
    facts: [],
    queries: [],
  });
}
const q = (over: Partial<Query> = {}): Query => ({
  id: "q", category: "exact_alias", polarity: "positive", user: "u1", text: "?",
  relevant: { good: 2, support: 1 }, forbidden: { old: "superseded" }, ...over,
});

test("classifyTurn: isolation wins, even for a legacy NULL user_id row with matching content", () => {
  const c = mini();
  assert.equal(classifyTurn(c, q({ relevant: { good2: 2 } }), "t5").cls, "isolation");
});

test("classifyTurn: relevant beats forbidden on the same turn; forbidden keeps its reason", () => {
  const c = mini();
  assert.equal(classifyTurn(c, q(), "t7").cls, "relevant");
  const f = classifyTurn(c, q(), "t3");
  assert.equal(f.cls, "forbidden");
  assert.equal(f.reason, "superseded");
  assert.equal(classifyTurn(c, q(), "t6").cls, "neutral");
});

test("classifyTurn: provenance queries only credit the originating turn", () => {
  const c = mini();
  assert.equal(classifyTurn(c, q(), "t4").cls, "relevant");
  assert.equal(classifyTurn(c, q({ provenance: true }), "t4").cls, "neutral");
});

test("scoreStage: precision counts neutral, forbidden and other-user turns against the result", () => {
  const c = mini();
  const s = scoreStage(c, q(), ["t6", "t1", "t3", "t5"], 5);
  assert.equal(s.precision, 1 / 4);
  assert.equal(s.recall, 1 / 2); // good covered, support not
  assert.equal(s.mrr, 1 / 2);
  assert.deepEqual(s.forbiddenHits, [{ turnId: "t3", factId: "old", reason: "superseded" }]);
  assert.deepEqual(s.isolationHits, ["t5"]);
  assert.deepEqual(s.isolationFacts, ["good2"]); // fact ids, for per-query regression
  assert.deepEqual(s.relevantFacts, ["good"]);
  assert.equal(s.contextTokens, 8); // 4 turns x ceil(8/4)
});

test("scoreStage: nDCG against the best achievable ranking from eligible turns", () => {
  const c = mini();
  // eligible relevant turns: t1 (2), t4 (2), t7 (2), t2 (1) -> ideal [2,2,2,1]
  const ideal = 3 / 1 + 3 / Math.log2(3) + 3 / 2 + 1 / Math.log2(5);
  const s = scoreStage(c, q(), ["t2", "t1"], 5);
  assert.ok(Math.abs(s.ndcg! - (1 / 1 + 3 / Math.log2(3)) / ideal) < 1e-12);
  assert.equal(scoreStage(c, q(), ["t1", "t4", "t7", "t2"], 5).ndcg, 1);
});

test("scoreStage: negative queries have no recall/MRR/nDCG; empty results have no precision", () => {
  const c = mini();
  const neg = q({ polarity: "negative", relevant: {} });
  const s = scoreStage(c, neg, [], 5);
  assert.equal(s.precision, null);
  assert.equal(s.recall, null);
  assert.equal(s.mrr, null);
});

test("scoreStage: only the first k results count", () => {
  const c = mini();
  assert.equal(scoreStage(c, q(), ["t6", "t6", "t1"], 2).recall, 0);
});

test("aggregate: micro precision pools returns; violation rates are per query; abstention on negatives", () => {
  const c = mini();
  const mk = (id: string, query: Query, ids: string[]): QueryScore => {
    const st = scoreStage(c, query, ids, 5);
    return { id, category: query.category, polarity: query.polarity, user: query.user, raw: st, gated: st };
  };
  const neg = q({ polarity: "negative", relevant: {} });
  const scores = [
    mk("a", q(), ["t1"]), // 1/1
    mk("b", q(), ["t1", "t6", "t5"]), // 1/3, isolation
    mk("c", neg, []), // abstained
    mk("d", neg, ["t3"]), // forbidden
  ];
  const a = aggregate(scores, "gated");
  assert.equal(a.precision, Math.round((2 / 5) * 10000) / 10000);
  assert.equal(a.abstention, 0.5);
  assert.equal(a.isolationViolationRate, 0.25);
  assert.equal(a.forbiddenViolationRate, 0.25);
  assert.equal(a.forbiddenHitsByReason.superseded, 1);
});

test("summarize: macro averages categories so a small failing category is not averaged away", () => {
  const c = mini();
  const mk = (cat: Query["category"], ids: string[], n: number): QueryScore[] =>
    Array.from({ length: n }, (_, i) => {
      const query = q({ category: cat });
      const st = scoreStage(c, query, ids, 5);
      return { id: `${cat}${i}`, category: cat, polarity: "positive", user: "u1", raw: st, gated: st };
    });
  const s = summarize([...mk("exact_alias", ["t1", "t2"], 9), ...mk("temporal", ["t6"], 1)]);
  assert.equal(s.micro.gated.recall, 0.9);
  assert.equal(s.macro.gated.recall, 0.5);
});
