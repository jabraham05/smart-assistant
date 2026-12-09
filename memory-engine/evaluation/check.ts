// `npm run evaluation:check` - validates the benchmark itself, no database
// needed: corpus integrity (ids, references, polarity, reasons, provenance,
// relation-store validity, coverage), no personal data, the embedding
// snapshot, the production gate pin, and the baseline/thresholds files.
//
// `npm run evaluation:check -- --compare <run.json> [--acceptance]` - gates
// a run:
//   regression (always), against the locked baseline:
//     - per category, per stage, macro and micro, no metric may move the
//       wrong way by more than thresholds.json allows (zero for v1);
//     - per query and stage, by fact id: no relevant fact the baseline found
//       may be lost, and no forbidden fact, forbidden turn, other-user turn
//       or other-user fact may appear that the baseline didn't return. A
//       query that already leaks can't leak more without failing;
//     - the fixed, versioned token budget in thresholds.json.
//   acceptance (--acceptance), absolute and independent of the baseline:
//     - zero other-user results in raw retrieval AND in the prompt
//       (isolation is a retrieval boundary, not a relevance-gate job);
//     - zero forbidden facts reaching the prompt;
//     - precision/recall/MRR/abstention floors.
//     The v1 baseline fails these by design; they are WP5's bar.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { CATEGORIES, loadCorpus, repoRoot, validateCorpus, type Corpus } from "./corpus.js";
import { readEmbeddingsFile, validateEmbeddings } from "./embeddings.js";
import { gateDrift, readProductionGate } from "./gate.js";
import { readDenylist } from "./pii.js";
import { RATE_METRICS, VIOLATION_METRICS } from "./score.js";

// Bumped when run files change shape; runs of different formats are never compared.
export const RESULT_FORMAT = 2;

type Stage = "raw" | "gated";
export interface Thresholds {
  schemaVersion: number;
  corpusVersion: string;
  status: string;
  regression: {
    stages: Stage[];
    tolerance: Record<string, number>;
  };
  tokenBudget: { stage: Stage; maxMedian: number; maxP95: number };
  acceptance: {
    isolation: { stages: Stage[]; maxHits: number };
    forbidden: { stage: Stage; maxHitsByReason: Record<string, number> };
    floors: { stage: Stage } & Record<string, Record<string, number> | Stage>; // scope -> metric -> minimum
  };
}

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));

function scopes(run: any): Array<[string, any]> {
  return [...CATEGORIES.map((c) => [c, run.summary.categories[c]] as [string, any]),
    ["macro", run.summary.macro], ["micro", run.summary.micro]];
}

export function comparable(base: any, run: any): string[] {
  const e: string[] = [];
  if (base.resultFormat !== RESULT_FORMAT || run.resultFormat !== RESULT_FORMAT) {
    e.push(`result format: run ${run.resultFormat}, baseline ${base.resultFormat}, harness ${RESULT_FORMAT} (re-run / re-lock)`);
  }
  if (base.corpusVersion !== run.corpusVersion) e.push(`corpus ${run.corpusVersion} vs baseline ${base.corpusVersion}`);
  const be = base.run.embedding, re = run.run.embedding;
  if (be.model !== re.model || be.ollamaDigest !== re.ollamaDigest || be.dimensions !== re.dimensions) e.push("embedding model/digest/dimensions differ");
  if (base.run.k !== run.run.k || base.run.retrieval.topK !== run.run.retrieval.topK) e.push("k/topK differ");
  return e;
}

export function tokenBudgetFailures(run: any, t: Thresholds): string[] {
  const b = t.tokenBudget, m = run.summary.micro[b.stage];
  const out: string[] = [];
  if (m.contextTokensMedian > b.maxMedian) out.push(`${b.stage} context tokens median ${m.contextTokensMedian} > budget ${b.maxMedian}`);
  if (m.contextTokensP95 > b.maxP95) out.push(`${b.stage} context tokens p95 ${m.contextTokensP95} > budget ${b.maxP95}`);
  return out;
}

export function regressions(base: any, run: any, t: Thresholds): string[] {
  const fail: string[] = [];
  const baseScopes = new Map(scopes(base));
  for (const [scope, cur] of scopes(run)) {
    const was = baseScopes.get(scope);
    for (const stage of t.regression.stages) {
      for (const m of RATE_METRICS) {
        const b = was[stage][m], r = cur[stage][m], tol = t.regression.tolerance[m] ?? 0;
        if (b !== null && r !== null && r < b - tol - 1e-9) fail.push(`${scope} ${stage} ${m}: ${r} < baseline ${b} (tolerance ${tol})`);
        if (b !== null && r === null && m !== "precision") fail.push(`${scope} ${stage} ${m}: no value, baseline ${b}`);
      }
      for (const m of VIOLATION_METRICS) {
        const b = was[stage][m], r = cur[stage][m], tol = t.regression.tolerance[m] ?? 0;
        if (r > b + tol + 1e-9) fail.push(`${scope} ${stage} ${m}: ${r} > baseline ${b} (tolerance ${tol})`);
      }
    }
  }
  // Per query, by fact id, zero tolerance: never averaged, and a query that
  // already has violations can't acquire more.
  const baseQ = new Map<string, any>(base.queries.map((q: any) => [q.id, q]));
  for (const q of run.queries) {
    const b = baseQ.get(q.id);
    if (!b) { fail.push(`${q.id}: not in baseline`); continue; }
    for (const stage of t.regression.stages) {
      const was = b[stage], now = q[stage];
      const nowRel = new Set<string>(now.relevantFacts);
      for (const f of was.relevantFacts) if (!nowRel.has(f)) fail.push(`${q.id} ${stage}: lost relevant fact ${f}`);
      const hadFact = new Set(was.forbiddenHits.map((h: any) => h.factId));
      const hadPair = new Set(was.forbiddenHits.map((h: any) => `${h.turnId}:${h.factId}`));
      for (const h of now.forbiddenHits) {
        if (!hadFact.has(h.factId)) fail.push(`${q.id} ${stage}: new forbidden fact ${h.factId} (${h.reason}) via ${h.turnId}`);
        else if (!hadPair.has(`${h.turnId}:${h.factId}`)) fail.push(`${q.id} ${stage}: forbidden fact ${h.factId} now also via ${h.turnId}`);
      }
      const hadIsoTurn = new Set(was.isolationHits), hadIsoFact = new Set(was.isolationFacts);
      for (const tid of now.isolationHits) if (!hadIsoTurn.has(tid)) fail.push(`${q.id} ${stage}: new other-user turn ${tid}`);
      for (const f of now.isolationFacts) if (!hadIsoFact.has(f)) fail.push(`${q.id} ${stage}: new other-user fact ${f}`);
    }
  }
  for (const id of baseQ.keys()) if (!run.queries.some((q: any) => q.id === id)) fail.push(`${id}: missing from run`);
  fail.push(...tokenBudgetFailures(run, t));
  return fail;
}

export function acceptanceFailures(run: any, t: Thresholds): string[] {
  const fail: string[] = [];
  const a = t.acceptance;
  for (const stage of a.isolation.stages) {
    const n = run.summary.micro[stage].isolationHits;
    if (n > a.isolation.maxHits) fail.push(`${stage}: ${n} other-user results (max ${a.isolation.maxHits})`);
  }
  const fm = run.summary.micro[a.forbidden.stage];
  for (const [reason, max] of Object.entries(a.forbidden.maxHitsByReason)) {
    const n = fm.forbiddenHitsByReason[reason] ?? 0;
    if (n > max) fail.push(`${a.forbidden.stage}: ${n} forbidden hits for reason ${reason} (max ${max})`);
  }
  const all = new Map(scopes(run));
  const { stage, ...floors } = a.floors;
  for (const [scope, metrics] of Object.entries(floors) as Array<[string, Record<string, number>]>) {
    const targets = scope === "each_category" ? CATEGORIES.map((c) => c as string) : [scope];
    for (const s of targets) {
      for (const [metric, min] of Object.entries(metrics)) {
        const v = all.get(s)?.[stage]?.[metric];
        if (v === null || v === undefined) fail.push(`${s} ${stage} ${metric}: no value (floor ${min})`);
        else if (v < min) fail.push(`${s} ${stage} ${metric}: ${v} < floor ${min}`);
      }
    }
  }
  return fail;
}

function validateResultFiles(corpus: Corpus): string[] {
  const e: string[] = [];
  const bp = join(corpus.dir, "baseline.json"), tp = join(corpus.dir, "thresholds.json");
  if (existsSync(bp)) {
    const b = readJson(bp);
    if (b.corpusVersion !== corpus.manifest.corpusVersion) e.push("baseline.json: corpusVersion differs from manifest");
    const em = b.run?.embedding ?? {};
    const pin = corpus.manifest.embedding;
    if (em.model !== pin.model || em.ollamaDigest !== pin.ollamaDigest || em.dimensions !== pin.dimensions) e.push("baseline.json: embedding pin differs from manifest (re-run the baseline)");
    const ids = new Set(corpus.queries.map((q) => q.id));
    const bids = new Set((b.queries ?? []).map((q: any) => q.id));
    for (const id of ids) if (!bids.has(id)) e.push(`baseline.json: query ${id} missing (re-run the baseline)`);
    for (const id of bids) if (!ids.has(id as string)) e.push(`baseline.json: query ${id} is not in the corpus`);
    if (b.run?.uncommitted?.length) e.push("baseline.json was produced from uncommitted code");
    if (b.resultFormat !== RESULT_FORMAT) e.push(`baseline.json: result format ${b.resultFormat}, harness writes ${RESULT_FORMAT} (re-lock the baseline)`);
  }
  if (existsSync(tp)) {
    const t = readJson(tp) as Thresholds;
    if (t.corpusVersion !== corpus.manifest.corpusVersion) e.push("thresholds.json: corpusVersion differs from manifest");
    e.push(...validateThresholds(t));
  }
  return e;
}

// The security gates are part of the benchmark's definition, not tuning
// knobs: a thresholds file that loosens them is invalid, so an
// implementation can't pass by editing its own bar.
export function validateThresholds(t: Thresholds): string[] {
  const e: string[] = [];
  for (const m of [...RATE_METRICS, ...VIOLATION_METRICS]) if (typeof t.regression?.tolerance?.[m] !== "number") e.push(`thresholds.json: tolerance.${m} missing`);
  const b = t.tokenBudget;
  if (!b || !Number.isFinite(b.maxMedian) || !Number.isFinite(b.maxP95)) e.push("thresholds.json: tokenBudget needs fixed maxMedian and maxP95");
  const iso = t.acceptance?.isolation;
  if (!iso || iso.maxHits !== 0 || !["raw", "gated"].every((s) => iso.stages?.includes(s as Stage))) {
    e.push("thresholds.json: acceptance.isolation must allow 0 other-user results in both raw and gated");
  }
  const forb = t.acceptance?.forbidden;
  if (!forb || forb.stage !== "gated") e.push("thresholds.json: acceptance.forbidden must apply to gated (what reaches the prompt)");
  for (const r of ["rejected", "superseded", "out_of_window", "proposed", "ungrounded", "wrong_entity"]) {
    if (forb?.maxHitsByReason?.[r] !== 0) e.push(`thresholds.json: acceptance.forbidden.maxHitsByReason.${r} must be 0`);
  }
  return e;
}

function main() {
  const args = process.argv.slice(2);
  const corpus = loadCorpus();
  const errors = [
    ...validateCorpus(corpus, { denylist: readDenylist() }),
    ...validateEmbeddings(corpus, readEmbeddingsFile(corpus)),
    ...gateDrift(corpus.manifest.retrieval, readProductionGate(repoRoot())).map((d) => `gate: ${d}`),
    ...validateResultFiles(corpus),
  ];
  if (errors.length) {
    console.error(`benchmark invalid (${errors.length} problems):\n  ${errors.join("\n  ")}`);
    process.exit(1);
  }
  const counts = CATEGORIES.map((c) => {
    const qs = corpus.queries.filter((q) => q.category === c);
    return `${c} ${qs.filter((q) => q.polarity === "positive").length}+/${qs.filter((q) => q.polarity === "negative").length}-`;
  });
  console.log(`corpus ${corpus.manifest.corpusVersion} valid: ${corpus.turns.length} turns, ${corpus.facts.length} facts, ${corpus.queries.length} queries`);
  console.log(`  ${counts.join(", ")}`);

  const i = args.indexOf("--compare");
  if (i < 0) return;
  const run = readJson(args[i + 1]);
  const base = readJson(join(corpus.dir, "baseline.json"));
  const t = readJson(join(corpus.dir, "thresholds.json")) as Thresholds;
  const incompatible = comparable(base, run);
  if (incompatible.length) {
    console.error(`run is not comparable with the baseline: ${incompatible.join("; ")}`);
    process.exit(1);
  }
  const reg = regressions(base, run, t);
  const acc = args.includes("--acceptance") ? acceptanceFailures(run, t) : [];
  if (run.run.unstableQueries?.length) console.log(`warning: unstable ordering for ${run.run.unstableQueries.join(", ")}`);
  console.log(reg.length ? `REGRESSIONS (${reg.length}):\n  ${reg.join("\n  ")}` : "no regressions against the baseline");
  if (args.includes("--acceptance")) console.log(acc.length ? `ACCEPTANCE FAILURES (${acc.length}):\n  ${acc.join("\n  ")}` : "acceptance gates pass");
  if (reg.length || acc.length) process.exit(1);
}

if (process.argv[1] && /check\.ts$/.test(process.argv[1])) main();
