// WP5b R2 layer A: embedding quality with NO tuned threshold
// (docs/memory-wp5b-r2-nomic-prefixes.md). Read-only over the pinned
// vectors and the existing labels; no database, no Ollama.
//
// For each positive query: the query user's own turns, ranked by cosine
// alone. Relevant = classifyTurn(...).cls === "relevant" (the scorer's own
// definition). Metrics per query, then averaged over queries with at least
// one relevant turn: recall@5, recall@10 (share of the query's relevant
// turns in the top k), MRR (first relevant), per-query AUC. Pooled AUC is
// over all (query, turn) pairs, as the plan specifies. Also the WP5
// diagnosis numbers: median and p10 similarity of relevant vs neutral turns.
//
//   npx tsx evaluation/layer-a.ts v1 [--json out.json]
import { writeFileSync } from "node:fs";
import { corpusDir, loadCorpus } from "./corpus.js";
import { cosine, loadEmbeddings } from "./embeddings.js";
import { classifyTurn } from "./score.js";

const version = process.argv[2] ?? "v1";
const outIdx = process.argv.indexOf("--json");
const corpus = loadCorpus(corpusDir(version));
const emb = loadEmbeddings(corpus);

function auc(pos: number[], neg: number[]): number | null {
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))] : NaN;
};

type Row = { id: string; category: string; nRelevant: number; r5: number; r10: number; rr: number; auc: number | null; ranks: number[] };
const rows: Row[] = [];
const relSims: number[] = [], neuSims: number[] = [], pooledPos: number[] = [], pooledNeg: number[] = [];

for (const q of corpus.queries) {
  if (q.polarity !== "positive") continue;
  const qv = emb.query.get(q.id)!;
  const own = corpus.turns.filter((t) => corpus.sessionById.get(t.session)!.owner === q.user);
  const scored = own
    .map((t) => ({ id: t.id, sim: cosine(qv, emb.turn.get(t.id)!), cls: classifyTurn(corpus, q, t.id).cls }))
    .sort((a, b) => b.sim - a.sim || (a.id < b.id ? -1 : 1));
  const rel = scored.filter((s) => s.cls === "relevant");
  if (!rel.length) continue;
  const ranks = scored.map((s, i) => (s.cls === "relevant" ? i + 1 : 0)).filter(Boolean);
  const pos = rel.map((s) => s.sim), neg = scored.filter((s) => s.cls !== "relevant").map((s) => s.sim);
  relSims.push(...pos);
  neuSims.push(...scored.filter((s) => s.cls === "neutral").map((s) => s.sim));
  pooledPos.push(...pos);
  pooledNeg.push(...neg);
  rows.push({
    id: q.id, category: q.category, nRelevant: rel.length,
    r5: ranks.filter((r) => r <= 5).length / rel.length,
    r10: ranks.filter((r) => r <= 10).length / rel.length,
    rr: 1 / ranks[0], auc: auc(pos, neg), ranks,
  });
}

const summarize = (rs: Row[]) => ({
  queries: rs.length,
  recall5: +mean(rs.map((r) => r.r5)).toFixed(4),
  recall10: +mean(rs.map((r) => r.r10)).toFixed(4),
  mrr: +mean(rs.map((r) => r.rr)).toFixed(4),
  meanQueryAuc: +mean(rs.map((r) => r.auc).filter((x): x is number => x !== null)).toFixed(4),
});
const categories = [...new Set(rows.map((r) => r.category))].sort();
const report = {
  corpusVersion: version,
  embedding: corpus.manifest.embedding,
  pooled: { ...summarize(rows), pooledAuc: +(auc(pooledPos, pooledNeg) ?? NaN).toFixed(4) },
  diagnosis: {
    relevantMedian: +quantile(relSims, 0.5).toFixed(3), relevantP10: +quantile(relSims, 0.1).toFixed(3),
    neutralMedian: +quantile(neuSims, 0.5).toFixed(3), neutralP90: +quantile(neuSims, 0.9).toFixed(3),
  },
  perCategory: Object.fromEntries(categories.map((c) => [c, summarize(rows.filter((r) => r.category === c))])),
  perQuery: rows,
};
console.log(JSON.stringify({ corpusVersion: version, pooled: report.pooled, diagnosis: report.diagnosis, perCategory: report.perCategory }, null, 1));
if (outIdx > 0) writeFileSync(process.argv[outIdx + 1], JSON.stringify(report, null, 2) + "\n");
