// Benchmark runner. Started only by scripts/memory-retrieval-benchmark.sh,
// which creates the throwaway container and passes its coordinates.
//
//   1. refuses any target that isn't the throwaway container (safety.ts)
//   2. validates the corpus, the embedding snapshot and the gate pin
//   3. loads the fixtures into the empty throwaway memory_entries table
//   4. runs every query through the real hybridSearchMemory as a
//      read-only role, twice (to detect unstable ordering), using the
//      snapshotted query vectors: no Ollama call is possible (the config
//      points at an unresolvable host)
//   5. applies agent-service's relevance gate, scores, writes a run file
//
// Flags: --out <path>      where to write the run (default: runs/<timestamp>.json, gitignored)
//        --write-baseline  write baseline.json instead; requires a clean checkout
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import pg from "pg";
import "../src/pg-types.js";
import type { Config } from "../src/config.js";
import { hybridSearchMemory, messageById } from "../src/db.js";
import { loadCorpus, repoRoot, validateCorpus } from "./corpus.js";
import { loadEmbeddings } from "./embeddings.js";
import { loadFacts } from "./facts-loader.js";
import { gateDrift, isRelevantMemory, readProductionGate } from "./gate.js";
import { RESULT_FORMAT } from "./check.js";
import { readDenylist } from "./pii.js";
import { formatSummary } from "./report.js";
import { SAFETY_EXIT_CODE, SafetyError, assertReaderCannotWrite, assertSafeTarget, assertThrowawayDatabase } from "./safety.js";
import { classifyTurn, percentile, scoreStage, summarize, type QueryScore } from "./score.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

// Paths whose state defines "the code and corpus under test".
const TRACKED_PATHS = ["memory-engine/src", "memory-engine/evaluation", "agent-service/src", "evaluation/memory-retrieval", "scripts/memory-retrieval-benchmark.sh"];
const RESULT_FILES = /evaluation\/memory-retrieval\/[^/]+\/(baseline\.json|runs\/)/;

function git(...a: string[]): string {
  return execFileSync("git", a, { cwd: repoRoot(), encoding: "utf8" }).trim();
}

async function main() {
  // 1. Target check before anything touches a database.
  const target = assertSafeTarget(process.env);

  // 2. Inputs.
  const corpus = loadCorpus();
  const errors = validateCorpus(corpus, { denylist: readDenylist() });
  if (errors.length) throw new Error(`corpus invalid:\n  ${errors.join("\n  ")}`);
  const emb = loadEmbeddings(corpus);
  const gate = readProductionGate(repoRoot());
  const drift = gateDrift(corpus.manifest.retrieval, gate);
  if (drift.length) throw new Error(`the production relevance gate no longer matches manifest.json:\n  ${drift.join("\n  ")}`);

  const dirty = git("status", "--porcelain", "--", ...TRACKED_PATHS).split("\n").filter((l) => l && !RESULT_FILES.test(l));
  const writeBaseline = flag("--write-baseline");
  if (writeBaseline && dirty.length) {
    throw new Error(`--write-baseline needs a clean checkout so the baseline names an exact commit; uncommitted:\n  ${dirty.join("\n  ")}`);
  }

  // 3. Throwaway database: sentinel, schema, fixture load.
  const admin = new pg.Pool({ host: target.host, port: target.port, database: "memory", user: target.adminUser, password: target.adminPassword, max: 1 });
  await assertThrowawayDatabase(admin, target.sentinel);
  const dims = await admin.query<{ atttypmod: number }>(
    "SELECT atttypmod FROM pg_attribute WHERE attrelid = 'memory_entries'::regclass AND attname = 'embedding'");
  if (dims.rows[0]?.atttypmod !== corpus.manifest.embedding.dimensions) {
    throw new Error(`memory_entries.embedding is vector(${dims.rows[0]?.atttypmod}), manifest pins ${corpus.manifest.embedding.dimensions}`);
  }
  const cols = await admin.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'memory_entries'");
  const have = new Set(cols.rows.map((r) => r.column_name));
  for (const c of ["grounding", "user_id", "domain", "task_context_id", "content_tsv"]) {
    if (!have.has(c)) throw new Error(`memory_entries is missing ${c}: a memory migration was not applied`);
  }
  const versions = await admin.query<{ pg: string; vector: string }>(
    "SELECT current_setting('server_version') AS pg, (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS vector");
  // Exact nearest-neighbour search: the HNSW graph is built with random
  // level assignment, so an approximate index could rank differently on
  // every fresh container. The query text is unchanged; at this corpus size
  // the planner would scan sequentially anyway.
  await admin.query("DROP INDEX IF EXISTS memory_entries_embedding_idx");
  const turnOfRow = new Map<number, string>();
  for (const t of corpus.turns) {
    const s = corpus.sessionById.get(t.session)!;
    const r = await admin.query<{ id: number }>(
      `INSERT INTO memory_entries (session_id, role, content, embedding, grounding, user_id, created_at)
       VALUES ($1, $2, $3, $4::vector, $5, $6, $7) RETURNING id`,
      [t.session, t.role, t.content, `[${emb.turn.get(t.id)!.join(",")}]`, t.grounding, s.userIdColumn, t.createdAt]);
    turnOfRow.set(r.rows[0].id, t.id);
  }
  // Legacy sessions (user_id NULL) are registered to their owner, exactly
  // as a live legacy row must be before it is retrievable (migration 40).
  for (const s of corpus.sessions) {
    if (s.userIdColumn === null) {
      await admin.query(
        "INSERT INTO memory_session_owners (session_id, user_id, note) VALUES ($1, $2, 'evaluation fixture')",
        [s.id, s.owner]);
    }
  }
  await admin.query("ANALYZE memory_entries");

  // 3b. The relation store: every fact through the real write API.
  const researchAdmin = new pg.Pool({ host: target.host, port: target.port, database: "research", user: target.adminUser, password: target.adminPassword, max: 2 });
  await assertThrowawayDatabase(researchAdmin, target.sentinel, "research");
  const rowOfTurn = new Map([...turnOfRow].map(([row, turn]) => [turn, row]));
  // Any timestamp at or after this was stamped by the load ("now"); every
  // fixture date is far earlier.
  const dbNow = (await admin.query<{ now: Date }>("SELECT now()")).rows[0].now;
  const loadStartedAt = new Date(Math.min(Date.now(), dbNow.getTime()) - 10 * 60_000);
  const latestFixture = Math.max(...corpus.facts.map((f) => Date.parse(f.recordedAt)), ...corpus.turns.map((t) => Date.parse(t.createdAt)));
  if (latestFixture >= loadStartedAt.getTime()) throw new Error("a fixture date is not in the past; the timestamp replay can't tell it from a load stamp");
  const factLoad = await loadFacts(corpus, researchAdmin, (id) => messageById(admin, id), rowOfTurn, loadStartedAt);
  await researchAdmin.query("ANALYZE memory_relations");
  await researchAdmin.query("ANALYZE memory_relation_sources");
  await researchAdmin.end();
  await admin.end();
  console.log(`facts: ${factLoad.relationOfFact.size} loaded via ${factLoad.proposals} proposals, ${factLoad.skipped.length} skipped, ${factLoad.mismatches.length} status mismatches`);
  for (const a of factLoad.adjustments) console.log(`  replay adjustment ${a.fact}: ${a.adjustment}`);
  for (const m of factLoad.mismatches) console.log(`  status mismatch ${m.fact}: fixture ${m.expected}, store ${m.actual}${m.detail ? ` (${m.detail})` : ""}`);

  // 4. Retrieval, as the read-only role.
  const readerPool = new pg.Pool({ host: target.host, port: target.port, database: "memory", user: target.readerUser, password: target.readerPassword, max: 1 });
  await assertReaderCannotWrite(readerPool);
  await readerPool.end();
  const config = {
    port: 0,
    postgres: { host: target.host, port: target.port, database: "memory", user: target.readerUser, password: target.readerPassword },
    researchDatabase: "unused",
    ollamaHost: "http://ollama-disabled.invalid", // the benchmark never embeds
    embeddingModel: corpus.manifest.embedding.model,
  } satisfies Config;

  let dbQueries = 0;
  const origQuery = pg.Pool.prototype.query;
  (pg.Pool.prototype as any).query = function (this: pg.Pool, ...a: unknown[]) {
    dbQueries++;
    return (origQuery as any).apply(this, a);
  };

  const { topK } = corpus.manifest.retrieval;
  const { k } = corpus.manifest.scoring;
  const search = (id: string, text: string, userId: string) => hybridSearchMemory(config, emb.query.get(id)!, text, { topK, userId });
  await search(corpus.queries[0].id, corpus.queries[0].text, corpus.queries[0].user); // warm-up (connection, plan cache)

  const scores: QueryScore[] = [];
  const details = [];
  const latencies: number[] = [];
  const queryCounts: number[] = [];
  const unstable: string[] = [];
  for (const q of corpus.queries) {
    dbQueries = 0;
    const t0 = performance.now();
    const rows = await search(q.id, q.text, q.user);
    const latencyMs = performance.now() - t0;
    const count = dbQueries;
    const again = await search(q.id, q.text, q.user);
    const stable = rows.map((r) => r.id).join(",") === again.map((r) => r.id).join(",");
    if (!stable) unstable.push(q.id);
    const turnId = (rowId: number) => {
      const t = turnOfRow.get(rowId);
      if (!t) throw new Error(`search returned row ${rowId}, which is not a fixture`);
      return t;
    };
    const passes = (r: (typeof rows)[number]) => isRelevantMemory(
      { rrf_score: Number(r.rrf_score), keyword_overlap_count: r.keyword_overlap_count, query_lexeme_count: r.query_lexeme_count },
      gate.minScore, gate.minKeywordOverlap);
    const rawIds = rows.map((r) => turnId(r.id));
    const gatedIds = rows.filter(passes).map((r) => turnId(r.id));
    const score: QueryScore = {
      id: q.id, category: q.category, polarity: q.polarity, user: q.user,
      raw: scoreStage(corpus, q, rawIds, k),
      gated: scoreStage(corpus, q, gatedIds, k),
    };
    scores.push(score);
    latencies.push(latencyMs);
    queryCounts.push(count);
    const stage = (s: typeof score.raw) => ({
      precision: s.precision, recall: s.recall, mrr: s.mrr, ndcg: s.ndcg,
      relevantFacts: s.relevantFacts, forbiddenHits: s.forbiddenHits,
      isolationHits: s.isolationHits, isolationFacts: s.isolationFacts, contextTokens: s.contextTokens,
    });
    details.push({
      id: q.id, category: q.category, polarity: q.polarity, user: q.user, stable,
      latencyMs: Math.round(latencyMs * 100) / 100, dbQueries: count,
      results: rows.map((r) => {
        const c = classifyTurn(corpus, q, turnId(r.id));
        return {
          turn: c.turnId, score: Math.round(Number(r.rrf_score) * 1e6) / 1e6, keywordOverlap: r.keyword_overlap_count,
          queryLexemes: r.query_lexeme_count, passesGate: passes(r), class: c.cls,
          ...(c.grade ? { grade: c.grade } : {}), ...(c.reason ? { reason: c.reason } : {}),
        };
      }),
      raw: stage(score.raw),
      gated: stage(score.gated),
    });
  }
  pg.Pool.prototype.query = origQuery;

  // 5. Write the run.
  const run = {
    kind: "memory-retrieval-run",
    resultFormat: RESULT_FORMAT,
    schemaVersion: corpus.manifest.schemaVersion,
    corpusVersion: corpus.manifest.corpusVersion,
    run: {
      startedAt: new Date().toISOString(),
      gitSha: git("rev-parse", "HEAD"),
      uncommitted: dirty,
      node: process.version,
      postgres: versions.rows[0].pg,
      pgvector: versions.rows[0].vector,
      embedding: corpus.manifest.embedding,
      retrieval: {
        implementation: corpus.manifest.retrieval.implementation,
        topK,
        candidateLimit: Math.max(topK * 4, 20),
        rrfK: 60,
        vectorSearch: "exact (HNSW index dropped in the throwaway database)",
        gate,
      },
      k,
      tokenEstimate: corpus.manifest.scoring.tokenEstimate,
      embeddingCallsPerRetrieval: 1,
      embeddingCallsNote: "production /search embeds the query once per call; the benchmark substitutes the snapshotted vector",
      unstableQueries: unstable,
      factLoad: {
        loaded: factLoad.relationOfFact.size,
        proposals: factLoad.proposals,
        skipped: factLoad.skipped,
        statusMismatches: factLoad.mismatches,
        replayAdjustments: factLoad.adjustments,
      },
    },
    summary: {
      ...summarize(scores),
      performance: {
        note: "machine-dependent; recorded, never gated",
        latencyMsMedian: Math.round(percentile(latencies, 50) * 100) / 100,
        latencyMsP95: Math.round(percentile(latencies, 95) * 100) / 100,
        dbQueriesPerRetrieval: Math.max(...queryCounts),
      },
    },
    queries: details,
  };
  const out = writeBaseline
    ? join(corpus.dir, "baseline.json")
    : opt("--out") ?? join(corpus.dir, "runs", `${run.run.startedAt.replace(/[:.]/g, "-")}.json`);
  mkdirSync(dirname(out), { recursive: true });
  if (writeBaseline && existsSync(out)) console.log(`replacing ${out}`);
  writeFileSync(out, JSON.stringify(run, null, 2) + "\n");
  console.log(formatSummary(run));
  if (unstable.length) console.log(`\nWARNING: ${unstable.length} queries returned a different order on repeat: ${unstable.join(", ")}`);
  console.log(`\nwrote ${out}`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(e instanceof SafetyError ? SAFETY_EXIT_CODE : 1);
  },
);
