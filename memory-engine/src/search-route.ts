// POST /search and POST /interpretation-options. Dependencies are injected so both
// retrieval modes are testable without a server (search-route.test.ts) and
// against real databases (memory/search-route.integration.test.ts).
//
// MEMORY_RETRIEVAL_MODE (default "legacy"):
//  - legacy: exactly the pre-v2 behavior and response. An `interpretation`
//    in the body is ignored, unvalidated - legacy never reads it.
//  - v2: retrieval v2 (src/retrieval/), which decides relevance itself.
//    An optional `interpretation` (the Planner's reading of the question)
//    is parsed strictly - malformed is 400, never half-applied - and then
//    grounded in the user's own data by the engine.
// Both modes are scoped to one user before anything is ranked (WP5).
import { Router, type Request, type Response } from "express";
import type { MemorySearchRow } from "./db.js";
import type { Queryable } from "./retrieval/candidates.js";
import { InterpretationError, namedEntitiesIn, parseInterpretation, predicateVocabulary, type MemoryInterpretation } from "./retrieval/interpretation.js";
import { DEFAULT_POLICY, retrieveMemory, type ContextItem, type RetrievalMode } from "./retrieval/retrieve.js";

export interface SearchDeps {
  mode: RetrievalMode;
  embed: (text: string) => Promise<number[]>;
  legacySearch: (
    embedding: number[], query: string, o: { topK: number; userId: string; domain?: string; taskContextId?: number },
  ) => Promise<MemorySearchRow[]>;
  memoryDb: () => Queryable;
  researchDb: () => Queryable;
  retrieve?: typeof retrieveMemory; // tests only
}

const userOf = (raw: unknown) => (typeof raw === "string" ? raw.trim() : "");

// The legacy response shape for a v2 item, so a caller that only reads
// `results` still works against a v2 engine. engineDecided: relevance was
// decided by the engine; a caller must not re-gate these on the legacy
// score (agent-service skips is_relevant_memory for them).
function compat(it: ContextItem, queryLexemeCount: number) {
  if (it.kind === "turn") {
    return {
      content: it.content, role: it.role, sessionId: it.sessionId, domain: it.domain, taskContextId: it.taskContextId,
      createdAt: it.createdAt, score: it.similarity, keywordOverlapCount: it.matched.length, queryLexemeCount,
      grounding: it.grounding, engineDecided: true,
    };
  }
  return {
    content: it.text, role: "fact", sessionId: "", domain: null, taskContextId: null,
    createdAt: it.provenance.acceptedAt, score: it.coverage, keywordOverlapCount: it.matched.length, queryLexemeCount,
    grounding: "user_stated", engineDecided: true,
  };
}

export function searchRouter(deps: SearchDeps): Router {
  const router = Router();
  const retrieve = deps.retrieve ?? retrieveMemory;

  router.post("/search", async (req: Request, res: Response) => {
    const body = req.body as {
      query?: string; topK?: number; domain?: string; taskContextId?: number; userId?: string; interpretation?: unknown;
    };
    if (!body.query || typeof body.query !== "string") {
      return res.status(400).json({ error: "query is required" });
    }
    // Retrieval is scoped to one user (WP5); there is no unscoped search.
    const userId = userOf(body.userId);
    if (!userId) return res.status(400).json({ error: "userId is required" });
    const topK = Number.isInteger(body.topK) && (body.topK as number) > 0 ? Math.min(body.topK as number, 20) : 5;

    let interpretation: MemoryInterpretation | undefined;
    if (deps.mode === "v2" && body.interpretation !== undefined && body.interpretation !== null) {
      try {
        interpretation = parseInterpretation(body.interpretation);
      } catch (e) {
        if (e instanceof InterpretationError) return res.status(400).json({ error: `invalid interpretation: ${e.message}` });
        throw e;
      }
    }

    try {
      const embedding = await deps.embed(body.query);
      if (deps.mode === "legacy") {
        const rows = await deps.legacySearch(embedding, body.query, { topK, userId, domain: body.domain, taskContextId: body.taskContextId });
        return res.json({
          results: rows.map((r) => ({
            content: r.content,
            role: r.role,
            sessionId: r.session_id,
            domain: r.domain,
            taskContextId: r.task_context_id,
            createdAt: r.created_at,
            score: r.rrf_score,
            keywordOverlapCount: r.keyword_overlap_count,
            queryLexemeCount: r.query_lexeme_count,
            grounding: r.grounding,
          })),
        });
      }
      const out = await retrieve(deps.memoryDb(), deps.researchDb(), embedding, body.query, {
        userId,
        domain: body.domain,
        taskContextId: body.taskContextId,
        interpretation,
        policy: { maxItems: Math.min(topK, DEFAULT_POLICY.maxItems) },
      });
      const queryLexemeCount = new Set(out.items.flatMap((i) => i.matched)).size;
      res.json({
        mode: "v2",
        items: out.items,
        view: out.view,
        budget: out.budget,
        interpretation: out.interpretation ?? null,
        results: out.items.map((i) => compat(i, queryLexemeCount)),
      });
    } catch (e) {
      console.error("failed to search memory:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // What the Planner may choose from, for THIS user and THIS message: the
  // user's own predicate vocabulary and the names in the message that
  // resolve to exactly one of the user's entities. agent-service turns this
  // into the decoding schema. It is a menu, not an authorization: /search
  // still parses and grounds whatever comes back. `mode` tells the caller
  // whether an interpretation would be used at all; legacy does no work.
  router.post("/interpretation-options", async (req: Request, res: Response) => {
    const body = req.body as { userId?: unknown; message?: unknown };
    const userId = userOf(body.userId);
    if (!userId) return res.status(400).json({ error: "userId is required" });
    if (typeof body.message !== "string") return res.status(400).json({ error: "message is required" });
    if (deps.mode !== "v2") return res.json({ mode: deps.mode, predicates: [], names: [] });
    try {
      const db = deps.researchDb();
      const [predicates, names] = await Promise.all([predicateVocabulary(db, userId), namedEntitiesIn(db, userId, body.message)]);
      res.json({ mode: deps.mode, predicates, names });
    } catch (e) {
      console.error("failed to list interpretation options:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  return router;
}
