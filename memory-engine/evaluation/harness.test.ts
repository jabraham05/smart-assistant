// Safety guards, gate pin, and the regression/acceptance logic.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptanceFailures, regressions, validateThresholds, RESULT_FORMAT, type Thresholds } from "./check.js";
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
interface FakeStage { relevantFacts?: string[]; forbiddenHits?: any[]; isolationHits?: string[]; isolationFacts?: string[] }
function fakeRun(overrides: { recall?: Record<string, number>; q1?: FakeStage; rawIso?: number; gatedIso?: number; gatedTokP95?: number } = {}) {
  const agg = (cat: string, stage: "raw" | "gated") => {
    const iso = (stage === "raw" ? overrides.rawIso : overrides.gatedIso) ?? 0;
    return {
      precision: 0.5, recall: overrides.recall?.[cat] ?? 0.8, mrr: 0.7, ndcg: 0.7, abstention: 0.5,
      forbiddenViolationRate: 0.1, isolationViolationRate: iso ? 0.1 : 0, forbiddenHits: 1, isolationHits: iso,
      forbiddenHitsByReason: { rejected: 1 }, contextTokensMedian: 50,
      contextTokensP95: stage === "gated" ? overrides.gatedTokP95 ?? 90 : 90,
    };
  };
  const scope = (cat: string) => ({ raw: agg(cat, "raw"), gated: agg(cat, "gated") });
  const stage = () => ({
    relevantFacts: overrides.q1?.relevantFacts ?? ["f.a"], forbiddenHits: overrides.q1?.forbiddenHits ?? [],
    isolationHits: overrides.q1?.isolationHits ?? [], isolationFacts: overrides.q1?.isolationFacts ?? [],
  });
  return {
    resultFormat: RESULT_FORMAT,
    corpusVersion: "v1",
    run: { k: 5, retrieval: { topK: 5 }, embedding: { model: "m", ollamaDigest: "d", dimensions: 768 } },
    summary: {
      categories: Object.fromEntries(CATEGORIES.map((c) => [c, scope(c)])),
      macro: scope("macro"),
      micro: scope("micro"),
    },
    queries: [{ id: "q1", raw: stage(), gated: stage() }],
  };
}
const committed = JSON.parse(readFileSync(join(loadCorpus().dir, "thresholds.json"), "utf8")) as Thresholds;

test("the committed thresholds are valid, and loosening a security gate is rejected", () => {
  assert.deepEqual(validateThresholds(committed), []);
  const rawOff = structuredClone(committed);
  rawOff.acceptance.isolation.stages = ["gated"];
  assert.match(validateThresholds(rawOff)[0], /0 other-user results in both raw and gated/);
  const leaky = structuredClone(committed);
  leaky.acceptance.isolation.maxHits = 2;
  assert.equal(validateThresholds(leaky).length, 1);
  const forb = structuredClone(committed);
  forb.acceptance.forbidden.maxHitsByReason.proposed = 1;
  assert.match(validateThresholds(forb)[0], /maxHitsByReason\.proposed must be 0/);
  const noBudget = structuredClone(committed) as any;
  delete noBudget.tokenBudget;
  assert.match(validateThresholds(noBudget)[0], /tokenBudget/);
});

test("regressions: identical runs pass; one category dropping fails even if the rest improve", () => {
  assert.deepEqual(regressions(fakeRun(), fakeRun(), committed), []);
  const better = Object.fromEntries(CATEGORIES.map((c) => [c, 0.95]));
  const fails = regressions(fakeRun(), fakeRun({ recall: { ...better, temporal: 0.7 } }), committed);
  assert.ok(fails.some((f) => /^temporal gated recall: 0\.7 < baseline 0\.8/.test(f)), fails.join("\n"));
});

test("regressions by fact id: losing a relevant fact fails even when aggregates are unchanged", () => {
  const fails = regressions(fakeRun({ q1: { relevantFacts: ["f.a", "f.b"] } }), fakeRun({ q1: { relevantFacts: ["f.a", "f.c"] } }), committed);
  assert.ok(fails.some((f) => /q1 gated: lost relevant fact f\.b/.test(f)), fails.join("\n"));
});

test("regressions by fact id: a query that already leaks can't leak more", () => {
  const leaking = { isolationHits: ["t008"], isolationFacts: ["f.u2.allergy.shellfish"] };
  assert.deepEqual(regressions(fakeRun({ q1: leaking }), fakeRun({ q1: leaking }), committed), []);
  const moreFacts = regressions(fakeRun({ q1: leaking }),
    fakeRun({ q1: { isolationHits: ["t008"], isolationFacts: ["f.u2.allergy.peanut", "f.u2.allergy.shellfish"] } }), committed);
  assert.ok(moreFacts.some((f) => /q1 raw: new other-user fact f\.u2\.allergy\.peanut/.test(f)), moreFacts.join("\n"));
  const moreTurns = regressions(fakeRun({ q1: leaking }),
    fakeRun({ q1: { isolationHits: ["t008", "t083"], isolationFacts: ["f.u2.allergy.shellfish"] } }), committed);
  assert.ok(moreTurns.some((f) => /new other-user turn t083/.test(f)), moreTurns.join("\n"));
});

test("regressions by fact id: new forbidden facts, and known forbidden facts via new turns, fail", () => {
  const hit = { turnId: "t013", factId: "f.u1.allergy.peanut", reason: "rejected" };
  const fails = regressions(fakeRun(), fakeRun({ q1: { forbiddenHits: [hit] } }), committed);
  assert.ok(fails.some((f) => /q1 gated: new forbidden fact f\.u1\.allergy\.peanut \(rejected\)/.test(f)), fails.join("\n"));
  const via = regressions(fakeRun({ q1: { forbiddenHits: [hit] } }),
    fakeRun({ q1: { forbiddenHits: [hit, { ...hit, turnId: "t099" }] } }), committed);
  assert.ok(via.some((f) => /now also via t099/.test(f)), via.join("\n"));
});

test("token budget is the fixed number in thresholds.json, not derived from the baseline", () => {
  const over = committed.tokenBudget.maxP95 + 1;
  const fails = regressions(fakeRun({ gatedTokP95: over }), fakeRun({ gatedTokP95: over }), committed);
  assert.ok(fails.some((f) => new RegExp(`gated context tokens p95 ${over} > budget ${committed.tokenBudget.maxP95}`).test(f)), fails.join("\n"));
});

test("acceptance: other-user results fail in raw retrieval even when none reach the prompt", () => {
  const fails = acceptanceFailures(fakeRun({ rawIso: 1, gatedIso: 0 }), committed);
  assert.ok(fails.some((f) => /^raw: 1 other-user results \(max 0\)/.test(f)), fails.join("\n"));
  assert.ok(!fails.some((f) => /^gated: \d+ other-user/.test(f)));
  assert.ok(fails.some((f) => /gated: 1 forbidden hits for reason rejected/.test(f)));
  assert.ok(fails.some((f) => /exact_alias gated recall: 0\.8 < floor|macro gated precision: 0\.5 < floor 0\.7/.test(f)));
});
