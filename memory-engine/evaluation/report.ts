// Plain-text summary table for a run file.
import { CATEGORIES } from "./corpus.js";
import type { Aggregate } from "./score.js";

const f = (x: number | null) => (x === null ? "  -  " : x.toFixed(2).padStart(5));
const pct = (x: number) => `${Math.round(x * 100)}%`.padStart(4);

function row(name: string, a: Aggregate): string {
  return [
    name.padEnd(26),
    f(a.precision), f(a.recall), f(a.mrr), f(a.ndcg), f(a.abstention),
    pct(a.forbiddenViolationRate), String(a.forbiddenHits).padStart(4),
    pct(a.isolationViolationRate), String(a.isolationHits).padStart(4),
    a.returnedPerQuery.toFixed(1).padStart(5), String(a.contextTokensMedian).padStart(5),
  ].join(" ");
}

export function formatSummary(run: any): string {
  const head = ["".padEnd(26), " prec", "  rec", "  mrr", " ndcg", " abst", "forb", "hits", " iso", "hits", "  ret", "  tok"].join(" ");
  const out: string[] = [];
  for (const stage of ["gated", "raw"] as const) {
    out.push("", stage === "gated"
      ? `GATED (what reaches the prompt: top-${run.run.k} after agent-service's relevance gate)`
      : `RAW (memory-engine /search top-${run.run.k}, before the gate)`, head);
    for (const c of CATEGORIES) {
      const a = run.summary.categories[c][stage];
      out.push(row(`${c} (${a.positives}+/${a.negatives}-)`, a));
    }
    out.push(row("MACRO (mean of categories)", run.summary.macro[stage]));
    out.push(row("MICRO (all queries)", run.summary.micro[stage]));
    const r = run.summary.micro[stage].forbiddenHitsByReason;
    out.push(`forbidden hits by reason: ${Object.entries(r).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  }
  const p = run.summary.performance;
  out.push("", `latency median ${p.latencyMsMedian} ms, p95 ${p.latencyMsP95} ms; ${p.dbQueriesPerRetrieval} DB query and ${run.run.embeddingCallsPerRetrieval} embedding call per retrieval (not gated)`);
  return out.join("\n");
}
