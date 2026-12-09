// `npm run evaluation:check` - validates the benchmark itself, no database
// needed: corpus integrity (ids, references, polarity, reasons, provenance,
// relation-store validity, coverage), no personal data, the embedding
// snapshot, the production gate pin, and the baseline/thresholds files.
//
// `npm run evaluation:check -- --compare <run.json> [--acceptance]` - gates
// a run against the locked baseline:
//   regression (always): per category, per stage, macro and micro, no
//     metric may move the wrong way by more than thresholds.json allows;
//     no query may gain a forbidden or isolation hit it didn't have in the
//     baseline (zero tolerance, per query, never averaged); context tokens
//     may not grow past the allowed ratio.
//   acceptance (--acceptance): absolute gates independent of the baseline,
//     e.g. zero cross-user hits. The baseline is not expected to pass these;
//     they are the bar a retrieval change has to clear.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { CATEGORIES, loadCorpus, repoRoot, validateCorpus, type Corpus } from "./corpus.js";
import { readEmbeddingsFile, validateEmbeddings } from "./embeddings.js";
import { gateDrift, readProductionGate } from "./gate.js";
import { readDenylist } from "./pii.js";
import { RATE_METRICS, VIOLATION_METRICS } from "./score.js";

type Stage = "raw" | "gated";
export interface Thresholds {
  schemaVersion: number;
  corpusVersion: string;
  status: string;
  regression: {
    stages: Stage[];
    tolerance: Record<string, number>;
    contextTokens: { stage: Stage; baselineStage: Stage; medianRatio: number; p95Ratio: number };
  };
  acceptance: {
    stage: Stage;
    maxIsolationHits: number;
    maxForbiddenHitsByReason: Record<string, number>;
    floors: Record<string, Record<string, number>>; // scope -> metric -> minimum
  };
}

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));

function scopes(run: any): Array<[string, any]> {
  return [...CATEGORIES.map((c) => [c, run.summary.categories[c]] as [string, any]),
    ["macro", run.summary.macro], ["micro", run.summary.micro]];
}

export function comparable(base: any, run: any): string[] {
  const e: string[] = [];
  if (base.corpusVersion !== run.corpusVersion) e.push(`corpus ${run.corpusVersion} vs baseline ${base.corpusVersion}`);
  const be = base.run.embedding, re = run.run.embedding;
  if (be.model !== re.model || be.ollamaDigest !== re.ollamaDigest || be.dimensions !== re.dimensions) e.push("embedding model/digest/dimensions differ");
  if (base.run.k !== run.run.k || base.run.retrieval.topK !== run.run.retrieval.topK) e.push("k/topK differ");
  return e;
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
  // Per query, zero tolerance: a hit the baseline didn't have is a failure
  // no matter how good the averages look.
  const baseQ = new Map(base.queries.map((q: any) => [q.id, q]));
  for (const q of run.queries) {
    const b: any = baseQ.get(q.id);
    if (!b) { fail.push(`${q.id}: not in baseline`); continue; }
    for (const stage of t.regression.stages) {
      const had = new Set(b[stage].forbiddenHits.map((h: any) => `${h.turnId}:${h.factId}`));
      for (const h of q[stage].forbiddenHits) if (!had.has(`${h.turnId}:${h.factId}`)) fail.push(`${q.id} ${stage}: new forbidden hit ${h.factId} (${h.reason}) via ${h.turnId}`);
      const hadIso = new Set(b[stage].isolationHits);
      for (const tid of q[stage].isolationHits) if (!hadIso.has(tid)) fail.push(`${q.id} ${stage}: new cross-user hit ${tid}`);
    }
  }
  for (const id of baseQ.keys()) if (!run.queries.some((q: any) => q.id === id)) fail.push(`${id}: missing from run`);
  // The run's tokens at `stage` against a ceiling taken from the baseline's
  // `baselineStage` (e.g. gated output may not cost more than the baseline's
  // whole ungated top-k did).
  const ct = t.regression.contextTokens;
  const bm = base.summary.micro[ct.baselineStage], rm = run.summary.micro[ct.stage];
  const label = `context tokens (${ct.stage} vs baseline ${ct.baselineStage})`;
  if (rm.contextTokensMedian > bm.contextTokensMedian * ct.medianRatio) fail.push(`${label} median ${rm.contextTokensMedian} > ${ct.medianRatio}x ${bm.contextTokensMedian}`);
  if (rm.contextTokensP95 > bm.contextTokensP95 * ct.p95Ratio) fail.push(`${label} p95 ${rm.contextTokensP95} > ${ct.p95Ratio}x ${bm.contextTokensP95}`);
  return fail;
}

export function acceptanceFailures(run: any, t: Thresholds): string[] {
  const fail: string[] = [];
  const a = t.acceptance;
  const micro = run.summary.micro[a.stage];
  if (micro.isolationHits > a.maxIsolationHits) fail.push(`${a.stage}: ${micro.isolationHits} cross-user hits (max ${a.maxIsolationHits})`);
  for (const [reason, max] of Object.entries(a.maxForbiddenHitsByReason)) {
    const n = micro.forbiddenHitsByReason[reason] ?? 0;
    if (n > max) fail.push(`${a.stage}: ${n} forbidden hits for reason ${reason} (max ${max})`);
  }
  const all = new Map(scopes(run));
  for (const [scope, floors] of Object.entries(a.floors)) {
    const targets = scope === "each_category" ? CATEGORIES.map((c) => c as string) : [scope];
    for (const s of targets) {
      for (const [metric, min] of Object.entries(floors)) {
        const v = all.get(s)?.[a.stage]?.[metric];
        if (v !== null && v !== undefined && v < min) fail.push(`${s} ${a.stage} ${metric}: ${v} < floor ${min}`);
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
  }
  if (existsSync(tp)) {
    const t = readJson(tp) as Thresholds;
    if (t.corpusVersion !== corpus.manifest.corpusVersion) e.push("thresholds.json: corpusVersion differs from manifest");
    for (const m of [...RATE_METRICS, ...VIOLATION_METRICS]) if (typeof t.regression?.tolerance?.[m] !== "number") e.push(`thresholds.json: tolerance.${m} missing`);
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
