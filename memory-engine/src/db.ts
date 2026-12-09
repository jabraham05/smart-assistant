import { Pool } from "pg";
import "./pg-types.js"; // BIGINT ids/counts as numbers, not strings
import type { Config } from "./config.js";

let pool: Pool | undefined;

function getPool(config: Config): Pool {
  if (!pool) {
    pool = new Pool({
      host: config.postgres.host,
      port: config.postgres.port,
      database: config.postgres.database,
      user: config.postgres.user,
      password: config.postgres.password,
    });
  }
  return pool;
}

// The same shared pool, for retrieval v2 (src/retrieval/), which takes a
// pool rather than a Config.
export const memoryPool = (config: Config): Pool => getPool(config);

export interface MemoryEntryRow {
  id: number;
  session_id: string;
  role: string;
  content: string;
  domain: string | null;
  task_context_id: number | null;
  created_at: string;
  // 'tool_verified' | 'user_stated' | 'ungrounded' - see index.ts's
  // ALLOWED_GROUNDING.
  grounding: string;
}

export interface InsertMemoryEntryInput {
  sessionId: string;
  role: string;
  content: string;
  embedding: number[];
  domain?: string;
  taskContextId?: number;
  grounding: string;
  // Which real/test identity this turn belongs to (agent-service's
  // config.is_test_user concept) - nullable since this column was added
  // after rows already existed; agent-service always sends a value now
  // (defaulting to "test" when the caller didn't pick a real identity).
  userId?: string;
}

export async function insertMemoryEntry(config: Config, input: InsertMemoryEntryInput): Promise<MemoryEntryRow> {
  const result = await getPool(config).query<MemoryEntryRow>(
    `INSERT INTO memory_entries (session_id, role, content, embedding, domain, task_context_id, grounding, user_id)
     VALUES ($1, $2, $3, $4::vector, $5, $6, $7, $8)
     RETURNING id, session_id, role, content, domain, task_context_id, created_at, grounding`,
    [
      input.sessionId,
      input.role,
      input.content,
      `[${input.embedding.join(",")}]`,
      input.domain ?? null,
      input.taskContextId ?? null,
      input.grounding,
      input.userId ?? null,
    ],
  );
  return result.rows[0];
}

export interface MemorySearchRow extends MemoryEntryRow {
  rrf_score: number;
  // Real keyword overlap between the query and this result's content, and
  // how many significant lexemes the query itself had - same fields
  // knowledge-engine's hybridSearchChunks exposes, for the same reason
  // (see its router.ts's decideRoute): the recency-ranked list here means
  // a completely unrelated-but-recent memory can still land a nonzero RRF
  // score, so callers deciding whether to actually inject a result need a
  // second, non-vector signal alongside the score.
  keyword_overlap_count: number;
  query_lexeme_count: number;
}

export interface HybridSearchOptions {
  topK: number;
  // REQUIRED. Isolation is a retrieval boundary (WP5): every candidate list
  // is restricted to this user's rows BEFORE ranking, so another user's
  // memory is never a candidate, never in the result, never in a prompt.
  // A legacy row with user_id NULL counts only if its session is
  // registered to this user in memory_session_owners (migration 40);
  // otherwise it is returned to nobody.
  userId: string;
  // Hard WHERE pre-filters, applied identically to all three candidate
  // lists before ranking - same convention as knowledge-engine's
  // domain/metadata filters. Both optional: the automatic per-turn
  // retrieval deliberately leaves these unset (a personal preference can
  // be relevant regardless of what capability the current message
  // classified into); memory_recall's manual path can set taskContextId
  // to scope a lookup to one task's own timeline.
  domain?: string;
  taskContextId?: number;
  // Scopes to one role - memory_forget (index.ts) uses this to search only
  // Amy's own past claims, never the user's own statements, when looking
  // for something to mark ungrounded.
  role?: string;
}

// Hybrid RRF (constant k=60, standard from the original paper) fusing
// vector-cosine, keyword (ts_rank), and recency ranking - adapted
// directly from knowledge-engine's hybridSearchChunks (its own comment
// there explains the RRF-over-weighted-sum reasoning: cosine similarity
// and ts_rank live on incomparable scales, so fusing by rank position
// avoids hand-tuned weights). Recency is unconditionally in the mix here
// (unlike knowledge-engine's optional useRecencyRanking) - a recent
// mention of something is usually more relevant to *this* conversation
// than an old one, which isn't true for knowledge-engine's world-facts
// domains (a wiring diagram doesn't go stale).
//
// Every candidate list excludes grounding='ungrounded' unconditionally -
// the exact gap behind a real incident (safety_net.py's own comment on
// classify_memory_grounding): an invented, zero-tool-call reply gets
// tagged 'ungrounded' correctly at ingest time, but until this exclusion
// existed, nothing at read time ever acted on that tag - it was retrieved
// and re-cited as "confirmed" in later, unrelated conversations just the
// same as a real fact, compounding across many rows before anyone
// noticed. This makes the tag load-bearing instead of write-only, and -
// because it's applied at query time, not insert time - it retroactively
// stops every already-stored ungrounded row from ever surfacing again,
// with no migration or backfill needed.
// The isolation predicate shared by every candidate list ($9 = user id).
const OWNED_BY_USER_9 = `(user_id = $9 OR (user_id IS NULL AND session_id IN (
           SELECT session_id FROM memory_session_owners WHERE user_id = $9)))`;

export function assertUserId(userId: unknown): asserts userId is string {
  if (typeof userId !== "string" || !userId.trim()) {
    throw new Error("userId is required: memory retrieval is scoped to one user");
  }
}

export async function hybridSearchMemory(
  config: Config,
  queryEmbedding: number[],
  queryText: string,
  options: HybridSearchOptions,
): Promise<MemorySearchRow[]> {
  const { topK, userId, domain, taskContextId, role } = options;
  assertUserId(userId);
  const candidateLimit = Math.max(topK * 4, 20);
  const RRF_K = 60;

  const result = await getPool(config).query<MemorySearchRow>(
    `WITH query_lexemes AS (
       -- Same technique as knowledge-engine's hybridSearchChunks: real,
       -- non-trivial lexemes in the query, stemmed/stopword-filtered the
       -- same way content_tsv already is, so the final SELECT can check
       -- genuine keyword overlap per result without a second round trip.
       SELECT ARRAY(
         SELECT lex FROM unnest(tsvector_to_array(to_tsvector('english', $2))) AS lex
         WHERE length(lex) >= 3
       ) AS lexemes
     ),
     vector_ranked AS (
       SELECT id, ROW_NUMBER() OVER (ORDER BY embedding <=> $1::vector) AS rank
       FROM memory_entries
       WHERE grounding != 'ungrounded'
         AND ($6::text IS NULL OR domain = $6) AND ($7::bigint IS NULL OR task_context_id = $7)
         AND ($8::text IS NULL OR role = $8)
         AND ${OWNED_BY_USER_9}
       ORDER BY embedding <=> $1::vector
       LIMIT $4
     ),
     keyword_ranked AS (
       SELECT id, ROW_NUMBER() OVER (ORDER BY ts_rank(content_tsv, plainto_tsquery('english', $2)) DESC) AS rank
       FROM memory_entries
       WHERE content_tsv @@ plainto_tsquery('english', $2)
         AND grounding != 'ungrounded'
         AND ($6::text IS NULL OR domain = $6) AND ($7::bigint IS NULL OR task_context_id = $7)
         AND ($8::text IS NULL OR role = $8)
         AND ${OWNED_BY_USER_9}
       ORDER BY ts_rank(content_tsv, plainto_tsquery('english', $2)) DESC
       LIMIT $4
     ),
     recency_ranked AS (
       SELECT id, ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rank
       FROM memory_entries
       WHERE grounding != 'ungrounded'
         AND ($6::text IS NULL OR domain = $6) AND ($7::bigint IS NULL OR task_context_id = $7)
         AND ($8::text IS NULL OR role = $8)
         AND ${OWNED_BY_USER_9}
       ORDER BY created_at DESC
       LIMIT $4
     ),
     combined AS (
       SELECT id, SUM(1.0 / ($5 + rank)) AS rrf_score
       FROM (
         SELECT * FROM vector_ranked
         UNION ALL SELECT * FROM keyword_ranked
         UNION ALL SELECT * FROM recency_ranked
       ) all_ranked
       GROUP BY id
     )
     SELECT
       m.id, m.session_id, m.role, m.content, m.domain, m.task_context_id, m.created_at, m.grounding, combined.rrf_score,
       COALESCE(array_length(
         ARRAY(
           SELECT unnest(query_lexemes.lexemes)
           INTERSECT
           SELECT unnest(tsvector_to_array(m.content_tsv))
         ),
       1), 0) AS keyword_overlap_count,
       COALESCE(array_length(query_lexemes.lexemes, 1), 0) AS query_lexeme_count
     FROM combined
     JOIN memory_entries m ON m.id = combined.id
     CROSS JOIN query_lexemes
     ORDER BY combined.rrf_score DESC
     LIMIT $3`,
    [
      `[${queryEmbedding.join(",")}]`,
      queryText,
      topK,
      candidateLimit,
      RRF_K,
      domain ?? null,
      taskContextId ?? null,
      role ?? null,
      userId,
    ],
  );
  // node-pg returns the SUM aggregate as a string, not a number, to avoid
  // silent precision loss - same real gotcha knowledge-engine's db.ts
  // already documents for the identical RRF query shape.
  return result.rows.map((r) => ({ ...r, rrf_score: Number(r.rrf_score) }));
}

// Retags matching rows as 'ungrounded' (never hard-deletes) - index.ts's
// POST /entries/forget uses this when the user explicitly says something
// Amy previously claimed is wrong. Covers the residual case the
// grounding != 'ungrounded' filter above can't: classify_memory_grounding
// tags a whole turn 'tool_verified' as soon as any tool was called, even
// if a specific claim within that reply went beyond what the tool
// actually returned - a real, acknowledged limitation (safety_net.py's
// own comment: "NOT a truth check"). role is hard-coded to 'assistant' in
// the WHERE clause, not just left to the caller's discretion - this must
// never be able to touch the user's own statements, regardless of what a
// caller passes.
export async function markMemoryEntriesUngrounded(config: Config, ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const result = await getPool(config).query(
    `UPDATE memory_entries SET grounding = 'ungrounded' WHERE id = ANY($1::bigint[]) AND role = 'assistant'`,
    [ids],
  );
  return result.rowCount ?? 0;
}

// Used by the knowledge-model write path to VERIFY a cited chat message
// (src/memory/provenance.ts): who said it, in which session, for which user.
export async function getMessageById(
  config: Config,
  id: number,
): Promise<{ role: string; userId: string | null; sessionId: string; content: string } | null> {
  return messageById(getPool(config), id);
}

// The message's owner is its user_id or, for a legacy row (user_id NULL),
// the user its session is registered to (migration 40) - the same rule
// retrieval uses, so a legacy turn is evidence for exactly the user who
// can retrieve it, and for nobody if its session is unregistered.
export async function messageById(
  db: { query: Pool["query"] },
  id: number,
): Promise<{ role: string; userId: string | null; sessionId: string; content: string } | null> {
  const result = await db.query<{ role: string; user_id: string | null; session_id: string; content: string }>(
    `SELECT m.role, COALESCE(m.user_id, o.user_id) AS user_id, m.session_id, m.content
       FROM memory_entries m LEFT JOIN memory_session_owners o ON m.user_id IS NULL AND o.session_id = m.session_id
      WHERE m.id = $1`,
    [id],
  );
  const row = result.rows[0];
  return row ? { role: row.role, userId: row.user_id, sessionId: row.session_id, content: row.content } : null;
}
