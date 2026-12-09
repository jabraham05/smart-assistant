// Retrieval v2, step 1: candidate turns from the memory database.
//
// Isolation first: every row considered belongs to the requesting user
// (user_id = $u, or a legacy NULL row whose session is registered to $u in
// memory_session_owners). Nothing else is ever a candidate, ranked, or
// returned - the same boundary as legacy hybridSearchMemory.
//
// Two signals, each with a meaning a threshold can be set on:
//  - similarity: cosine similarity of the query and turn embeddings.
//  - keyword coverage: the share of the query's significant lexemes (IDF
//    weighted over THIS user's eligible turns) that the turn contains. OR
//    semantics: a turn matching some query words is a candidate, unlike
//    plainto_tsquery's all-words AND. IDF makes a rare name ("Northwind")
//    count for more than a common word ("work").
// Recency is NOT a ranking signal (it put unrelated recent chatter into
// every result); created_at is only the final tie-breaker.
import type { Pool } from "pg";

export interface Queryable {
  query: Pool["query"];
}

export interface CandidateOptions {
  userId: string;
  limit: number; // per signal; the union is returned
  domain?: string;
  taskContextId?: number;
  role?: string;
  knownAt?: string | null; // transaction time: turns recorded after T didn't exist yet
}

export interface Candidate {
  id: number;
  session_id: string;
  role: string;
  content: string;
  domain: string | null;
  task_context_id: number | null;
  created_at: Date;
  grounding: string;
  similarity: number;
  coverage: number; // 0..1, IDF-weighted share of query lexemes present
  matched: string[]; // query lexemes present in the turn
  query_lexemes: string[];
}

// The query's significant lexemes and their IDF weights over this user's
// turns - the one coverage scale shared by turns and facts.
export interface QueryTerms {
  weights: Record<string, number>;
}

export async function queryTerms(db: Queryable, queryText: string, userId: string): Promise<QueryTerms> {
  const { rows } = await db.query<{ weights: Record<string, number> | null }>(
    `WITH qlex AS (
       SELECT DISTINCT lex FROM unnest(tsvector_to_array(to_tsvector('english', $1))) AS lex WHERE length(lex) >= 2
     ),
     eligible AS (
       SELECT tsvector_to_array(content_tsv) AS lexemes FROM memory_entries
        WHERE grounding != 'ungrounded'
          AND (user_id = $2 OR (user_id IS NULL AND session_id IN (
                SELECT session_id FROM memory_session_owners WHERE user_id = $2)))
     ),
     n AS (SELECT count(*)::float8 AS n FROM eligible)
     SELECT json_object_agg(lex, w) AS weights FROM (
       SELECT q.lex, ln(1 + (n.n - count(e.lexemes) + 0.5) / (count(e.lexemes) + 0.5)) AS w
         FROM qlex q CROSS JOIN n LEFT JOIN eligible e ON q.lex = ANY (e.lexemes)
        GROUP BY q.lex, n.n
     ) x`,
    [queryText, userId],
  );
  return { weights: rows[0]?.weights ?? {} };
}

export function coverage(terms: QueryTerms, matched: string[]): number {
  const total = Object.values(terms.weights).reduce((a, b) => a + b, 0);
  if (total <= 0) return 0;
  return matched.reduce((a, m) => a + (terms.weights[m] ?? 0), 0) / total;
}

export async function memoryCandidates(
  db: Queryable, queryEmbedding: number[], queryText: string, o: CandidateOptions,
): Promise<Candidate[]> {
  const { rows } = await db.query<Candidate>(
    `WITH qlex AS (
       SELECT DISTINCT lex FROM unnest(tsvector_to_array(to_tsvector('english', $2))) AS lex
        WHERE length(lex) >= 2
     ),
     eligible AS (
       SELECT id, session_id, role, content, domain, task_context_id, created_at, grounding, embedding,
              tsvector_to_array(content_tsv) AS lexemes
         FROM memory_entries
        WHERE grounding != 'ungrounded'
          AND (user_id = $3 OR (user_id IS NULL AND session_id IN (
                SELECT session_id FROM memory_session_owners WHERE user_id = $3)))
          AND ($5::text IS NULL OR domain = $5) AND ($6::bigint IS NULL OR task_context_id = $6)
          AND ($7::text IS NULL OR role = $7)
          AND ($8::timestamptz IS NULL OR created_at <= $8)
     ),
     n AS (SELECT count(*)::float8 AS n FROM eligible),
     -- BM25's idf, over this user's turns only.
     idf AS (
       SELECT q.lex, ln(1 + (n.n - count(e.id) + 0.5) / (count(e.id) + 0.5)) AS w
         FROM qlex q CROSS JOIN n LEFT JOIN eligible e ON q.lex = ANY (e.lexemes)
        GROUP BY q.lex, n.n
     ),
     total AS (SELECT COALESCE(sum(w), 0) AS w, COALESCE(array_agg(lex ORDER BY lex), '{}') AS lexemes FROM idf),
     scored AS (
       SELECT e.*,
              1 - (e.embedding <=> $1::vector) AS similarity,
              COALESCE((SELECT sum(i.w) FROM idf i WHERE i.lex = ANY (e.lexemes)), 0) AS matched_w,
              ARRAY(SELECT i.lex FROM idf i WHERE i.lex = ANY (e.lexemes) ORDER BY i.lex) AS matched
         FROM eligible e
     ),
     by_vector AS (SELECT id FROM scored ORDER BY similarity DESC, created_at DESC, id DESC LIMIT $4),
     by_keyword AS (
       SELECT id FROM scored WHERE matched_w > 0 ORDER BY matched_w DESC, similarity DESC, created_at DESC, id DESC LIMIT $4
     )
     SELECT s.id, s.session_id, s.role, s.content, s.domain, s.task_context_id, s.created_at, s.grounding,
            s.similarity::float8 AS similarity,
            (CASE WHEN total.w > 0 THEN s.matched_w / total.w ELSE 0 END)::float8 AS coverage,
            s.matched, total.lexemes AS query_lexemes
       FROM scored s CROSS JOIN total
      WHERE s.id IN (SELECT id FROM by_vector UNION SELECT id FROM by_keyword)`,
    [
      `[${queryEmbedding.join(",")}]`, queryText, o.userId, o.limit,
      o.domain ?? null, o.taskContextId ?? null, o.role ?? null, o.knownAt ?? null,
    ],
  );
  return rows.map((r) => ({ ...r, similarity: Number(r.similarity), coverage: Number(r.coverage) }));
}
