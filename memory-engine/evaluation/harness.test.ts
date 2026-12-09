// Safety guards, gate pin, and the regression/acceptance logic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptanceFailures, regressions, type Thresholds } from "./check.js";
import { loadCorpus, repoRoot, CATEGORIES } from "./corpus.js";
import { gateDrift, isRelevantMemory, readProductionGate } from "./gate.js";
import { SafetyError, assertSafeTarget } from "./safety.js";

const goodEnv = {
  EVAL_DB_HOST: "127.0.0.1", EVAL_DB_PORT: "54999", EVAL_SENTINEL: "0123456789abcdef0123",
  EVAL_DB_ADMIN_USER: "a", EVAL_DB_ADMIN_PASSWORD: "p", EVAL_DB_READER_USER: "r", EVAL_DB_READER_PASSWORD: "p",
};

test("assertSafeTarget: only a loopback, non-default port with a nonce and explicit credentials", () => {
  assert.equal(assertSafeTarget(goodEnv).port, 54999);
  for (const bad of [
    { EVAL_DB_HOST: "postgres" }, // the compose service name of the live database
    { EVAL_DB_HOST: "10.0.0.5" },
    { EVAL_DB_HOST: undefined },
    { EVAL_DB_PORT: "5432" },
    { EVAL_DB_PORT: "nope" },
    { EVAL_SENTINEL: undefined },
    { EVAL_SENTINEL: "short" },
    { EVAL_DB_ADMIN_PASSWORD: undefined },
    { EVAL_DB_READER_USER: undefined },
  ]) {
    assert.throws(() => assertSafeTarget({ ...goodEnv, ...bad }), SafetyError, JSON.stringify(bad));
  }
});

test("assertSafeTarget ignores the live POSTGRES_* variables entirely", () => {
  assert.throws(() => assertSafeTarget({ POSTGRES_HOST: "postgres", POSTGRES_PASSWORD: "x" }), SafetyError);
});

test("gate port: score floor, then keyword overlap only when the query has lexemes", () => {
  assert.equal(isRelevantMemory({ rrf_score: 0.019, keyword_overlap_count: 3, query_lexeme_count: 3 }, 0.02, 1), false);
  assert.equal(isRelevantMemory({ rrf_score: 0.03, keyword_overlap_count: 0, query_lexeme_count: 2 }, 0.02, 1), false);
  assert.equal(isRelevantMemory({ rrf_score: 0.03, keyword_overlap_count: 0, query_lexeme_count: 0 }, 0.02, 1), true);
  assert.equal(isRelevantMemory({ rrf_score: 0.02, keyword_overlap_count: 1, query_lexeme_count: 2 }, 0.02, 1), true);
});

test("gate pin matches agent-service today, and drift is reported", () => {
  const pin = loadCorpus().manifest.retrieval;
  const live = readProductionGate(repoRoot());
  assert.deepEqual(gateDrift(pin, live), []);
  assert.equal(gateDrift(pin, { ...live, minScore: 0.03 }).length, 1);
  assert.match(gateDrift(pin, { ...live, isRelevantMemorySha256: "x" })[0], /re-review gate\.ts/);
});

// Minimal run files for the regression logic.
function fakeRun(overrides: { recall?: Record<string, number>; hits?: Record<string, any[]>; iso?: number } = {}) {
  const agg = (cat: string) => ({
    precision: 0.5, recall: overrides.recall?.[cat] ?? 0.8, mrr: 0.7, ndcg: 0.7, abstention: 0.5,
    forbiddenViolationRate: 0.1, isolationViolationRate: overrides.iso ?? 0, forbiddenHits: 1, isolationHits: overrides.iso ? 1 : 0,
    forbiddenHitsByReason: { rejected: 1 }, contextTokensMedian: 50, contextTokensP95: 90,
  });
  const scope = (cat: string) => ({ raw: agg(cat), gated: agg(cat) });
  const stage = (id: string) => ({ forbiddenHits: overrides.hits?.[id] ?? [], isolationHits: [] });
  return {
    corpusVersion: "v1",
    run: { k: 5, retrieval: { topK: 5 }, embedding: { model: "m", ollamaDigest: "d", dimensions: 768 } },
    summary: {
      categories: Object.fromEntries(CATEGORIES.map((c) => [c, scope(c)])),
      macro: scope("macro"),
      micro: scope("micro"),
    },
    queries: [{ id: "q1", raw: stage("q1"), gated: stage("q1") }],
  };
}
const thresholds: Thresholds = {
  schemaVersion: 1, corpusVersion: "v1", status: "test",
  regression: {
    stages: ["raw", "gated"],
    tolerance: { precision: 0, recall: 0.02, mrr: 0, ndcg: 0, abstention: 0, forbiddenViolationRate: 0, isolationViolationRate: 0 },
    contextTokens: { stage: "gated", baselineStage: "gated", medianRatio: 1.25, p95Ratio: 1.5 },
  },
  acceptance: { stage: "gated", maxIsolationHits: 0, maxForbiddenHitsByReason: { rejected: 0 }, floors: { each_category: { recall: 0.9 } } },
};

test("regressions: identical runs pass; one category dropping past tolerance fails even if the rest improve", () => {
  assert.deepEqual(regressions(fakeRun(), fakeRun(), thresholds), []);
  const better = Object.fromEntries(CATEGORIES.map((c) => [c, 0.95]));
  const run = fakeRun({ recall: { ...better, temporal: 0.7 } });
  const fails = regressions(fakeRun(), run, thresholds);
  assert.ok(fails.some((f) => /^temporal gated recall: 0\.7 < baseline 0\.8/.test(f)), fails.join("\n"));
  assert.deepEqual(regressions(fakeRun(), fakeRun({ recall: { temporal: 0.79 } }), thresholds), [], "within tolerance");
});

test("regressions: a new forbidden hit on one query fails, even with identical aggregates", () => {
  const hit = { turnId: "t013", factId: "f.u1.allergy.peanut", reason: "rejected" };
  const fails = regressions(fakeRun(), fakeRun({ hits: { q1: [hit] } }), thresholds);
  assert.ok(fails.some((f) => /q1 gated: new forbidden hit f\.u1\.allergy\.peanut \(rejected\)/.test(f)), fails.join("\n"));
  assert.deepEqual(regressions(fakeRun({ hits: { q1: [hit] } }), fakeRun({ hits: { q1: [hit] } }), thresholds), []);
});

test("regressions: context token ceiling can be anchored to another baseline stage", () => {
  const t = structuredClone(thresholds);
  t.regression.contextTokens = { stage: "gated", baselineStage: "raw", medianRatio: 1, p95Ratio: 1 };
  const run = fakeRun();
  run.summary.micro.gated.contextTokensP95 = 91; // baseline raw p95 is 90
  assert.ok(regressions(fakeRun(), run, t).some((f) => /context tokens \(gated vs baseline raw\) p95 91 > 1x 90/.test(f)));
});

test("acceptance: cross-user and rejected-fact hits are zero-tolerance; floors apply per category", () => {
  const fails = acceptanceFailures(fakeRun({ iso: 1 }), thresholds);
  assert.ok(fails.some((f) => /cross-user hits \(max 0\)/.test(f)));
  assert.ok(fails.some((f) => /forbidden hits for reason rejected/.test(f)));
  assert.ok(fails.some((f) => /exact_alias gated recall: 0\.8 < floor 0\.9/.test(f)));
});
