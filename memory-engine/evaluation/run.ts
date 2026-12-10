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
//        --mode legacy|v2  retrieval under test (default legacy = hybridSearchMemory)
//        --oracle-time     v2: pass each query's asOf/knownAt from the corpus as an
//                          oracle temporal parse (reported separately: production
//                          does not parse time from the question yet)
//        --no-facts        leave the relation store empty (what live has today)
//        --dump-first-pass <file>
//                          v2: write each query's first-pass items (rendered as
//                          agent-service renders them), the user's predicate
//                          vocabulary and the corpus "today" - the input the
//                          Planner benchmark (agent-service/scripts/
//                          interpret_corpus.py) feeds to the real classifier
//        --interpretations <file>
//                          v2: that script's output. Each query then runs the
//                          production flow: first pass -> the classifier's
//                          memoryQuery through the engine's real parser and
//                          grounding -> guided search -> agent-service's
//                          routing rule; the FINAL prompt set is scored, and
//                          interpretation quality is reported separately
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import pg from "pg";
import "../src/pg-types.js";
import type { Config } from "../src/config.js";
import { hybridSearchMemory, messageById } from "../src/db.js";
import { loadCorpus, repoRoot, validateCorpus } from "./corpus.js";
import { loadEmbeddings } from "./embeddings.js";
import { loadFacts } from "./facts-loader.js";
import { embedTexts } from "../src/lib/ollama-embeddings.js";
import { writeAuthoringPack } from "./authoring-pack.js";
import { coverage, memoryCandidates, queryTerms } from "../src/retrieval/candidates.js";
import { relationsCitingTurns, relationsMatching, visibleIn, type View } from "../src/retrieval/evidence.js";
import { DEFAULT_POLICY, retrieveMemory, retrievalMode, type ContextItem, type RetrievalResult } from "../src/retrieval/retrieve.js";
import { InterpretationError, namedEntitiesIn, parseInterpretation, predicateVocabulary, type MemoryInterpretation } from "../src/retrieval/interpretation.js";
import { interpretationQuality, type InterpretedQuery } from "./interpretation-quality.js";
import { gateDrift, isRelevantMemory, readProductionGate } from "./gate.js";
import { RESULT_FORMAT } from "./check.js";
import { readDenylist } from "./pii.js";
import { formatSummary } from "./report.js";
import { SAFETY_EXIT_CODE, SafetyError, assertReaderCannotWrite, assertSafeTarget, assertThrowawayDatabase } from "./safety.js";
import { classifyFact, classifyTurn, percentile, scoreStage, summarize, type QueryScore, type ReturnedFact, type ReturnedItem } from "./score.js";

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
  const mode = retrievalMode(opt("--mode") ?? "legacy");
  const oracleTime = flag("--oracle-time");
  const noFacts = flag("--no-facts");
  if ((oracleTime || noFacts) && mode !== "v2") throw new Error("--oracle-time and --no-facts apply to --mode v2");
  const firstPassPath = opt("--dump-first-pass");
  // --dump-relation-store <dir>: the held-out authoring pack - the fixture
  // fact catalog and the relation store as the engine holds it after load.
  // Writes and EXITS before any query runs: no v1 question, label, result
  // or tuning note can be in it.
  const storeDumpDir = opt("--dump-relation-store");
  const interpretationsPath = opt("--interpretations");
  // --questions <cases.json>: run a SEPARATE question set (the held-out
  // Planner set) through the same stages instead of the v1 queries. With
  // --dump-first-pass: its first-pass input. With --interpretations: the
  // production flow per case, recorded (not v1-scored) to --out. Questions
  // are embedded with production's function and the corpus's pinned model.
  const questionsPath = opt("--questions");
  if (questionsPath && !firstPassPath && !interpretationsPath) throw new Error("--questions needs --dump-first-pass or --interpretations");
  if ((firstPassPath || interpretationsPath) && mode !== "v2") throw new Error("--dump-first-pass and --interpretations apply to --mode v2");
  if (interpretationsPath && oracleTime) throw new Error("--interpretations and --oracle-time are different time sources; pick one");
  // One classifier result per query (agent-service/scripts/interpret_corpus.py).
  interface ClassifierEntry { memoryQuery: Record<string, unknown> | null; multiTurn: boolean | null; error: string | null }
  const interpretationsFile = interpretationsPath
    ? (JSON.parse(readFileSync(interpretationsPath, "utf8")) as { meta: Record<string, unknown>; queries: Record<string, ClassifierEntry> })
    : null;
  if (interpretationsFile && interpretationsFile.meta?.corpusVersion !== corpus.manifest.corpusVersion) {
    throw new Error(`--interpretations is for corpus ${String(interpretationsFile.meta?.corpusVersion)}, not ${corpus.manifest.corpusVersion}`);
  }
  // The corpus has no declared "now": the day after its last turn, so every
  // turn is in the past and relative time ("last summer") resolves the way
  // the oracle labels do.
  const corpusToday = new Date(Math.max(...corpus.turns.map((t) => Date.parse(t.createdAt))) + 86_400_000).toISOString().slice(0, 10);
  if (writeBaseline && (mode !== "legacy")) throw new Error("--write-baseline records the legacy retrieval; v2 is compared against it");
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
  const factLoad = noFacts
    ? { relationOfFact: new Map<string, string>(), factOfRelation: new Map<string, string>(), skipped: [], mismatches: [], adjustments: [], proposals: 0 }
    : await loadFacts(corpus, researchAdmin, (id) => messageById(admin, id), rowOfTurn, loadStartedAt);
  await researchAdmin.query("ANALYZE memory_relations");
  await researchAdmin.query("ANALYZE memory_relation_sources");
  await researchAdmin.end();
  await admin.end();
  console.log(`facts: ${factLoad.relationOfFact.size} loaded via ${factLoad.proposals} proposals, ${factLoad.skipped.length} skipped, ${factLoad.mismatches.length} status mismatches`);
  for (const a of factLoad.adjustments) console.log(`  replay adjustment ${a.fact}: ${a.adjustment}`);
  for (const m of factLoad.mismatches) console.log(`  status mismatch ${m.fact}: fixture ${m.expected}, store ${m.actual}${m.detail ? ` (${m.detail})` : ""}`);

  if (storeDumpDir) {
    if (noFacts) throw new Error("--dump-relation-store needs the facts loaded");
    const reader = new pg.Pool({ host: target.host, port: target.port, database: "research", user: target.readerUser, password: target.readerPassword, max: 1 });
    await writeAuthoringPack(storeDumpDir, corpus, corpusToday, reader, factLoad.relationOfFact, factLoad.skipped);
    await reader.end();
    console.log(`wrote the authoring pack to ${storeDumpDir}; no queries were run`);
    return;
  }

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
  const turnId = (rowId: number) => {
    const t = turnOfRow.get(rowId);
    if (!t) throw new Error(`search returned row ${rowId}, which is not a fixture`);
    return t;
  };

  // One retrieval for a query, in the mode under test: the items scored
  // before (raw) and after (gated) agent-service's gate, a stable ordering
  // key (to detect unstable results) and per-item detail for the run file.
  interface Retrieved { key: string; raw: ReturnedItem[]; gated: ReturnedItem[]; results: unknown[]; interpreted?: InterpretedQuery }
  const memReader = new pg.Pool({ host: target.host, port: target.port, database: "memory", user: target.readerUser, password: target.readerPassword, max: 1 });
  const resReader = new pg.Pool({ host: target.host, port: target.port, database: "research", user: target.readerUser, password: target.readerPassword, max: 1 });
  await assertReaderCannotWrite(resReader, "research");
  const viewFor = (q: (typeof corpus.queries)[number]): View =>
    oracleTime && q.asOf ? { kind: "asOf", at: q.asOf } : oracleTime && q.knownAt ? { kind: "knownAt", at: q.knownAt } : { kind: "current" };
  const itemKey = (it: ContextItem) => (it.kind === "turn" ? `t${it.id}` : `f${it.provenance.factId}`);
  // A returned item by corpus id: a turn id, or the fact id the relation was loaded from.
  const corpusIdOf = (it: ContextItem) =>
    it.kind === "turn" ? turnId(it.id) : (factLoad.factOfRelation.get(it.provenance.factId) ?? it.provenance.factId);
  const toReturned = (list: ContextItem[]): ReturnedItem[] => list.map((it) => it.kind === "turn"
    ? { turn: turnId(it.id), tokens: it.tokens }
    : { fact: factLoad.factOfRelation.get(it.provenance.factId) ?? it.provenance.factId, owner: it.provenance.userId, tokens: it.tokens });
  // agent-service's rendering of a v2 item (memory_client._parse_results).
  const rendered = (it: ContextItem) => (it.kind === "fact" ? `Recorded fact: ${it.text}` : it.content);

  // The production flow for one query with the classifier's memoryQuery:
  // first pass (no interpretation; what the quick reply saw) -> the
  // engine's parser -> guided search -> agent-service's routing rule
  // (context_builder.apply_memory_interpretation). Returns the FINAL
  // prompt set: guided items only when they added evidence.
  const interpret = async (q: (typeof corpus.queries)[number]) => {
    const entry = interpretationsFile!.queries[q.id];
    if (!entry) throw new Error(`--interpretations has no entry for ${q.id}`);
    const vec = emb.query.get(q.id)!;
    const first = await retrieveMemory(memReader, resReader, vec, q.text, { userId: q.user, policy: { maxItems: topK } });
    let route = "not_memory";
    let reason: string | null = null;
    let parsed: MemoryInterpretation | null = null;
    let guided: RetrievalResult | null = null;
    const mq = entry.memoryQuery;
    if (mq && mq.fromMemory === true) {
      try {
        parsed = parseInterpretation(mq);
      } catch (e) {
        if (!(e instanceof InterpretationError)) throw e;
        route = "guided_rejected";
        reason = e.message;
      }
      if (parsed) {
        guided = await retrieveMemory(memReader, resReader, vec, q.text, { userId: q.user, interpretation: parsed, policy: { maxItems: topK } });
        const seen = new Set(first.items.map(itemKey));
        const fresh = guided.items.filter((i) => !seen.has(itemKey(i)));
        route = fresh.length ? "agent_guided" : entry.multiTurn ? "agent_classifier" : "quick";
      }
    }
    const final = route === "agent_guided" ? guided!.items : first.items;
    const interpreted: InterpretedQuery = {
      id: q.id,
      memoryQuery: mq,
      classifierMultiTurn: entry.multiTurn,
      classifierError: entry.error,
      route,
      path: route === "agent_guided" || route === "agent_classifier" || entry.multiTurn ? "agent" : "quick",
      parserRejection: reason,
      grounding: guided?.interpretation
        ? {
          view: guided.interpretation.view, includeProposed: guided.interpretation.includeProposed,
          bridges: guided.interpretation.bridges, entities: guided.interpretation.entities, ignored: guided.interpretation.ignored,
        }
        : null,
      firstPass: first.items.map(corpusIdOf),
      guided: guided ? guided.items.map(corpusIdOf) : null,
      final: final.map(corpusIdOf),
    };
    return { final, ranked: guided ? guided.ranked : first.ranked, interpreted };
  };

  if (questionsPath) {
    const cases = (JSON.parse(readFileSync(questionsPath, "utf8")) as { dataset: string; cases: Array<{ id: string; user: string; question: string }> });
    const host = process.env.OLLAMA_HOST || "http://localhost:11434";
    const pin = corpus.manifest.embedding;
    const tags = (await (await fetch(`${host}/api/tags`)).json()) as { models: Array<{ name: string; digest: string }> };
    const installed = tags.models.find((m) => m.name === (pin.model.includes(":") ? pin.model : `${pin.model}:latest`));
    if (installed?.digest !== pin.ollamaDigest) throw new Error(`embedding model ${pin.model} is not the corpus's pinned digest`);
    const vecs = await embedTexts({ ollamaHost: host, embeddingModel: pin.model } as Config, cases.cases.map((c) => c.question));
    cases.cases.forEach((c, i) => emb.query.set(c.id, vecs[i]));
    const qs = cases.cases.map((c) => ({ id: c.id, user: c.user, text: c.question })) as unknown as Array<(typeof corpus.queries)[number]>;
    const outFile = opt("--out");
    if (firstPassPath) {
      const out: Array<Record<string, unknown>> = [];
      for (const q of qs) {
        const first = await retrieveMemory(memReader, resReader, emb.query.get(q.id)!, q.text, { userId: q.user, policy: { maxItems: topK } });
        out.push({
          id: q.id, user: q.user, text: q.text,
          firstPass: first.items.map((it) => ({ content: rendered(it), grounding: it.kind === "turn" ? it.grounding : "user_stated", kind: it.kind })),
          vocabulary: await predicateVocabulary(resReader, q.user),
          names: await namedEntitiesIn(resReader, q.user, q.text),
        });
      }
      writeFileSync(firstPassPath, JSON.stringify({
        kind: "memory-first-pass", corpusVersion: corpus.manifest.corpusVersion, dataset: cases.dataset, relationStore: noFacts ? "empty" : "loaded",
        today: corpusToday, queries: out,
      }, null, 2) + "\n");
      console.log(`wrote first-pass items for ${out.length} ${cases.dataset} cases to ${firstPassPath}`);
    } else {
      if (!outFile) throw new Error("--questions with --interpretations needs --out");
      const out: unknown[] = [];
      for (const q of qs) {
        const r = await interpret(q);
        const textOf = new Map(r.final.map((it) => [corpusIdOf(it), it.kind === "fact" ? it.text : it.content]));
        out.push({ ...r.interpreted, user: q.user, question: q.text, finalText: r.interpreted.final.map((id) => textOf.get(id)) });
      }
      writeFileSync(outFile, JSON.stringify({
        kind: "heldout-run", dataset: cases.dataset, corpusVersion: corpus.manifest.corpusVersion, today: corpusToday,
        interpretationsMeta: interpretationsFile!.meta, cases: out,
      }, null, 2) + "\n");
      console.log(`wrote ${out.length} ${cases.dataset} cases to ${outFile}`);
    }
    await memReader.end();
    await resReader.end();
    return;
  }

  const retrieve = async (q: (typeof corpus.queries)[number]): Promise<Retrieved> => {
    if (mode === "v2") {
      const viaInterp = interpretationsFile ? await interpret(q) : null;
      const r = viaInterp
        ? { items: viaInterp.final, ranked: viaInterp.ranked }
        : await retrieveMemory(memReader, resReader, emb.query.get(q.id)!, q.text, { userId: q.user, view: viewFor(q), policy: { maxItems: topK } });
      const items = toReturned(r.items);
      return {
        key: `${viaInterp?.interpreted.route ?? ""}:${r.items.map(itemKey).join(",")}`,
        raw: toReturned(r.ranked), // ranked eligible candidates, before the engine's relevance decision
        gated: items, // v2: memory-engine decided relevance; agent-service passes engine-decided items through
        ...(viaInterp ? { interpreted: viaInterp.interpreted } : {}),
        results: r.items.map((it, i) => {
          const c = "fact" in items[i] ? classifyFact(q, items[i] as ReturnedFact) : classifyTurn(corpus, q, (items[i] as { turn: string }).turn);
          return {
            kind: it.kind, via: it.via, id: c.turnId, class: c.cls, coverage: Math.round(it.coverage * 1e4) / 1e4,
            ...(it.kind === "turn" ? { similarity: Math.round(it.similarity * 1e4) / 1e4 } : { text: it.text, status: it.provenance.status, sources: it.provenance.sources.length }),
            tokens: it.tokens, ...(c.grade ? { grade: c.grade } : {}), ...(c.reason ? { reason: c.reason } : {}),
          };
        }),
      };
    }
    const rows = await hybridSearchMemory(config, emb.query.get(q.id)!, q.text, { topK, userId: q.user });
    const passes = (r: (typeof rows)[number]) => isRelevantMemory(
      { rrf_score: Number(r.rrf_score), keyword_overlap_count: r.keyword_overlap_count, query_lexeme_count: r.query_lexeme_count },
      gate.minScore, gate.minKeywordOverlap);
    return {
      key: rows.map((r) => r.id).join(","),
      raw: rows.map((r) => ({ turn: turnId(r.id) })),
      gated: rows.filter(passes).map((r) => ({ turn: turnId(r.id) })),
      results: rows.map((r) => {
        const c = classifyTurn(corpus, q, turnId(r.id));
        return {
          turn: c.turnId, score: Math.round(Number(r.rrf_score) * 1e6) / 1e6, keywordOverlap: r.keyword_overlap_count,
          queryLexemes: r.query_lexeme_count, passesGate: passes(r), class: c.cls,
          ...(c.grade ? { grade: c.grade } : {}), ...(c.reason ? { reason: c.reason } : {}),
        };
      }),
    };
  };
  await retrieve(corpus.queries[0]); // warm-up (connection, plan cache)

  const scores: QueryScore[] = [];
  const details = [];
  const latencies: number[] = [];
  const queryCounts: number[] = [];
  const unstable: string[] = [];
  const interpretedQueries: InterpretedQuery[] = [];
  for (const q of corpus.queries) {
    dbQueries = 0;
    const t0 = performance.now();
    const got = await retrieve(q);
    const latencyMs = performance.now() - t0;
    const count = dbQueries;
    const again = await retrieve(q);
    const stable = got.key === again.key;
    if (!stable) unstable.push(q.id);
    if (got.interpreted) interpretedQueries.push(got.interpreted);
    const score: QueryScore = {
      id: q.id, category: q.category, polarity: q.polarity, user: q.user,
      raw: scoreStage(corpus, q, got.raw, k, { factItems: mode === "v2" && !noFacts }),
      gated: scoreStage(corpus, q, got.gated, k, { factItems: mode === "v2" && !noFacts }),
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
      ...(oracleTime && (q.asOf || q.knownAt) ? { view: viewFor(q) } : {}),
      latencyMs: Math.round(latencyMs * 100) / 100, dbQueries: count,
      ...(got.interpreted ? { interpretation: got.interpreted } : {}),
      results: got.results,
      raw: stage(score.raw),
      gated: stage(score.gated),
    });
  }
  pg.Pool.prototype.query = origQuery;
  await memReader.end();
  await resReader.end();

  // --dump-first-pass: the classifier benchmark's input.
  if (firstPassPath) {
    const memR = new pg.Pool({ host: target.host, port: target.port, database: "memory", user: target.readerUser, password: target.readerPassword, max: 1 });
    const resR = new pg.Pool({ host: target.host, port: target.port, database: "research", user: target.readerUser, password: target.readerPassword, max: 1 });
    const out: Array<Record<string, unknown>> = [];
    const vocab = new Map<string, string[]>();
    for (const q of corpus.queries) {
      if (!vocab.has(q.user)) vocab.set(q.user, await predicateVocabulary(resR, q.user));
      const first = await retrieveMemory(memR, resR, emb.query.get(q.id)!, q.text, { userId: q.user, policy: { maxItems: topK } });
      out.push({
        id: q.id, user: q.user, text: q.text,
        firstPass: first.items.map((it) => ({ content: rendered(it), grounding: it.kind === "turn" ? it.grounding : "user_stated", kind: it.kind })),
        vocabulary: vocab.get(q.user),
        // The names agent-service would be offered for this message
        // (memory-engine /interpretation-options): the decoding enum.
        names: await namedEntitiesIn(resR, q.user, q.text),
      });
    }
    await memR.end();
    await resR.end();
    writeFileSync(firstPassPath, JSON.stringify({
      kind: "memory-first-pass", corpusVersion: corpus.manifest.corpusVersion, relationStore: noFacts ? "empty" : "loaded",
      today: corpusToday, queries: out,
    }, null, 2) + "\n");
    console.log(`wrote first-pass items for ${out.length} queries to ${firstPassPath}`);
  }

  // Analysis only (--dump-candidates <file>): every v2 candidate's signals
  // and label, for setting the relevance rule from data. Not a scored run.
  const dumpPath = opt("--dump-candidates");
  if (dumpPath) {
    const memReader = new pg.Pool({ host: target.host, port: target.port, database: "memory", user: target.readerUser, password: target.readerPassword, max: 1 });
    const resReader = new pg.Pool({ host: target.host, port: target.port, database: "research", user: target.readerUser, password: target.readerPassword, max: 1 });
    const lines: string[] = [];
    for (const q of corpus.queries) {
      const view = q.asOf ? { kind: "asOf" as const, at: q.asOf } : q.knownAt ? { kind: "knownAt" as const, at: q.knownAt } : { kind: "current" as const };
      const cands = await memoryCandidates(memReader, emb.query.get(q.id)!, q.text, { userId: q.user, limit: 40, knownAt: q.knownAt ?? null });
      const rel = await relationsCitingTurns(resReader, q.user, cands.map((c) => c.id));
      for (const c of cands) {
        const cl = classifyTurn(corpus, q, turnOfRow.get(c.id)!);
        const rels = rel.get(c.id) ?? [];
        lines.push(JSON.stringify({
          q: q.id, cat: q.category, pol: q.polarity, view: view.kind, turn: cl.turnId, cls: cl.cls, reason: cl.reason ?? null, grade: cl.grade ?? 0,
          role: c.role, sim: Math.round(c.similarity * 1e4) / 1e4, cov: Math.round(c.coverage * 1e4) / 1e4, matched: c.matched, qlex: c.query_lexemes,
          rels: rels.map((r) => ({ fact: factLoad.factOfRelation.get(r.id) ?? r.id, status: r.status, visible: visibleIn(r, view) })),
        }));
      }
      const terms = await queryTerms(memReader, q.text, q.user);
      for (const m of await relationsMatching(resReader, q.user, Object.keys(terms.weights))) {
        const fid = factLoad.factOfRelation.get(m.fact.id) ?? m.fact.id;
        const cls = fid in q.relevant ? "relevant" : fid in q.forbidden ? "forbidden" : "neutral";
        lines.push(JSON.stringify({
          kind: "fact", q: q.id, cat: q.category, pol: q.polarity, view: view.kind, fact: fid, cls,
          reason: q.forbidden[fid] ?? null, grade: q.relevant[fid] ?? 0, cov: Math.round(coverage(terms, m.matched) * 1e4) / 1e4,
          matched: m.matched, status: m.fact.status, visible: visibleIn(m.fact, view),
          text: `${m.fact.subject} ${m.fact.predicate} ${m.fact.object} ${JSON.stringify(m.fact.properties)}`,
          subjectId: m.fact.subjectId, objectId: m.fact.objectId, subjectIsSelf: m.fact.subjectIsSelf, objectIsSelf: m.fact.objectIsSelf,
        }));
      }
    }
    await memReader.end();
    await resReader.end();
    writeFileSync(dumpPath, lines.join("\n") + "\n");
    console.log(`wrote ${lines.length} candidates to ${dumpPath}`);
  }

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
        mode,
        ...(mode === "v2" ? { oracleTime, relationStore: noFacts ? "empty" : "loaded", policy: DEFAULT_POLICY } : {}),
        ...(interpretationsFile ? { interpretation: { source: interpretationsPath, classifier: interpretationsFile.meta, corpusToday } } : {}),
        implementation: mode === "v2" ? "memory-engine src/retrieval/retrieve.ts retrieveMemory" : corpus.manifest.retrieval.implementation,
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
    ...(interpretationsFile ? { interpretationQuality: interpretationQuality(corpus, interpretedQueries, corpusToday) } : {}),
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
