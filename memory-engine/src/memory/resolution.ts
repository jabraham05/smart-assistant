// WP3 entity resolution. Deterministic: the engine classifies every name
// reference and NEVER turns a near-match into an identity decision.
//
//   exact     name_key matches                      -> resolve (1) / ambiguous (>1)
//   alias     an alias matches                       -> resolve (1) / ambiguous (>1)
//   possible  token containment or a small typo      -> needs_resolution (never create)
//   none      no plausible match                     -> create (if typed) / not_found
//
// When the engine can't decide, it records the EXACT candidate set it
// offered (memory_resolution_requests) and returns those candidates with
// context. The caller's existing model call picks one, and re-submits
// {resolution: {requestId, choose}}; the engine only accepts a choice from
// that recorded set (or "new"). There is no LLM call in here.
//
// Possible-match rules (migration 39 memory_name_tokens drops tokens < 2
// chars and generic filler/legal-suffix words):
//   token_subset    every query token is a token of one of the candidate's
//                   names ("Alex" -> "Alex Rivera", "Contoso" -> "Contoso Ltd")
//   token_superset  every token of one of the candidate's names is in the
//                   query ("Alex Rivera" -> existing "Alex")
//   typo            memory_typo_match (migration 39): same word count,
//                   exactly one word differs, that word is >= 5 chars with
//                   no digits, edit distance <= 1 (<= 2 at >= 10 chars)
//                   ("Fabrikm" -> "Fabrikam"; NOT "Northwind"/"Northwood",
//                   "Zeta City"/"Delta City", "Apollo 11"/"Apollo 13")
// Single-character tokens are dropped EXCEPT digits ("Car 1" != "Car 2").
// Known misses (documented, deliberate): nicknames ("Mike"/"Michael"),
// short-name typos ("Ana"/"Anna"), transliterations.

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { RECORD_TYPES } from "./proposal.js";

export type MatchKind = "name" | "alias" | "token_subset" | "token_superset" | "typo";

export interface CandidateContext {
  id: string;
  type: string;
  name: string;
  aliases: string[];
  description: string | null;
  matchedBy: MatchKind;
  isSelf: boolean;
  // A few current facts so the caller's model can tell candidates apart.
  relations: Array<{ predicate: string; direction: "out" | "in"; otherName: string }>;
}

export interface Matches {
  exact: CandidateContext[]; // name or alias matches
  possible: CandidateContext[];
}

export const RESOLUTION_TTL_HOURS = 24;
const MAX_POSSIBLE = 10;
const CONTEXT_RELATIONS = 5;

type Db = Pool | PoolClient;

interface EntityRow {
  id: string;
  type: string;
  name: string;
  aliases: string[];
  description: string | null;
  is_self: boolean;
  matched_by: MatchKind;
}

// Visibility shared by every lookup: no knowledge records, no merged
// (redirected) entities, and the ACTING user's self entity only.
const VISIBLE = `e.merged_into IS NULL
  AND e.type <> ALL($2::text[])
  AND ($3::text IS NULL OR e.type = $3)
  AND (NOT (e.metadata ? 'selfUserId') OR e.metadata->>'selfUserId' = $4)`;

export async function findMatches(db: Db, key: string, type: string | null, userId: string | null): Promise<Matches> {
  const params = [key, [...RECORD_TYPES], type, userId ?? ""];
  const exact = await db.query<EntityRow>(
    `SELECT e.id, e.type, e.name, e.aliases, e.description, (e.metadata ? 'selfUserId') AS is_self,
            CASE WHEN e.name_key = $1 THEN 'name' ELSE 'alias' END AS matched_by
       FROM entities e
      WHERE (e.name_key = $1 OR e.aliases @> ARRAY[$1]) AND ${VISIBLE}
      ORDER BY e.created_at`,
    params,
  );
  if (exact.rows.length) return { exact: await withContext(db, exact.rows, userId), possible: [] };

  const possible = await db.query<EntityRow>(
    `WITH q AS (SELECT memory_name_tokens($1) AS t)
     SELECT * FROM (
       SELECT e.id, e.type, e.name, e.aliases, e.description, (e.metadata ? 'selfUserId') AS is_self, e.created_at,
              (SELECT CASE
                        WHEN bool_or(cardinality(q.t) > 0 AND memory_name_tokens(k) @> q.t) THEN 'token_subset'
                        WHEN bool_or(cardinality(memory_name_tokens(k)) > 0 AND memory_name_tokens(k) <@ q.t) THEN 'token_superset'
                        WHEN bool_or(memory_typo_match(k, $1)) THEN 'typo'
                      END
                 FROM unnest(array_prepend(e.name_key, e.aliases)) AS k) AS matched_by
         FROM entities e, q
        WHERE ${VISIBLE}
          AND ((cardinality(q.t) > 0 AND e.match_tokens && q.t) OR length($1) >= 5)
     ) m
     WHERE matched_by IS NOT NULL
     ORDER BY CASE matched_by WHEN 'token_subset' THEN 0 WHEN 'token_superset' THEN 1 ELSE 2 END, created_at
     LIMIT ${MAX_POSSIBLE}`,
    params,
  );
  return { exact: [], possible: await withContext(db, possible.rows, userId) };
}

// A candidate's context shows only the requesting user's relations (migration 40):
// entities are shared, relations are not; no user means no relations.
async function withContext(db: Db, rows: EntityRow[], userId: string | null): Promise<CandidateContext[]> {
  const out: CandidateContext[] = [];
  for (const r of rows) {
    const rel = await db.query<{ predicate: string; direction: "out" | "in"; other_name: string }>(
      `SELECT r.predicate,
              CASE WHEN r.subject_entity_id = $1 THEN 'out' ELSE 'in' END AS direction,
              o.name AS other_name
         FROM memory_relations r
         JOIN entities o ON o.id = CASE WHEN r.subject_entity_id = $1 THEN r.object_entity_id ELSE r.subject_entity_id END
        WHERE (r.subject_entity_id = $1 OR r.object_entity_id = $1) AND r.status = 'active' AND r.user_id = $2
        ORDER BY r.updated_at DESC LIMIT ${CONTEXT_RELATIONS}`,
      [r.id, userId],
    );
    out.push({
      id: r.id, type: r.type, name: r.name, aliases: r.aliases, description: r.description,
      matchedBy: r.matched_by, isSelf: r.is_self,
      relations: rel.rows.map((x) => ({ predicate: x.predicate, direction: x.direction, otherName: x.other_name })),
    });
  }
  return out;
}

export interface ResolutionRequest {
  requestId: string;
  kind: "ambiguous" | "possible";
  expiresAt: string;
  candidates: CandidateContext[];
}

export async function recordResolutionRequest(
  db: Db,
  a: { caller: string; userId: string | null; name: string; key: string; type: string | null; kind: "ambiguous" | "possible"; candidates: CandidateContext[] },
): Promise<ResolutionRequest> {
  const id = randomUUID();
  const { rows } = await db.query<{ expires_at: Date }>(
    `INSERT INTO memory_resolution_requests (id, caller, user_id, name, name_key, type, kind, candidate_ids, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], now() + make_interval(hours => ${RESOLUTION_TTL_HOURS}))
     RETURNING expires_at`,
    [id, a.caller, a.userId, a.name, a.key, a.type, a.kind, a.candidates.map((c) => c.id)],
  );
  return { requestId: id, kind: a.kind, expiresAt: rows[0].expires_at.toISOString(), candidates: a.candidates };
}

export type Selection =
  | { ok: true; choose: "new"; offered: Set<string> }
  | { ok: true; choose: string; offered: Set<string> }
  | { ok: false; reason: string };

// A selection is valid only against the request it cites: same caller,
// same acting user, same normalized name and type, not expired, and the
// choice must be one of the ids the engine itself offered (or "new").
export async function checkSelection(
  db: Db,
  sel: { requestId: string; choose: string },
  a: { caller: string; userId: string | null; key: string; type: string | null },
): Promise<Selection> {
  const { rows } = await db.query<{
    caller: string; user_id: string | null; name_key: string; type: string | null; candidate_ids: string[]; expired: boolean;
  }>(
    `SELECT caller, user_id, name_key, type, candidate_ids, expires_at <= now() AS expired
       FROM memory_resolution_requests WHERE id = $1`,
    [sel.requestId],
  );
  const req = rows[0];
  if (!req) return { ok: false, reason: "unknown resolution request" };
  if (req.caller !== a.caller || (req.user_id ?? null) !== (a.userId ?? null)) {
    return { ok: false, reason: "resolution request belongs to a different caller or user" };
  }
  if (req.name_key !== a.key) return { ok: false, reason: "resolution request was for a different name" };
  if ((req.type ?? null) !== (a.type ?? null)) return { ok: false, reason: "resolution request was for a different type" };
  if (req.expired) return { ok: false, reason: "resolution request expired; resubmit without a resolution to get fresh candidates" };
  const offered = new Set(req.candidate_ids);
  if (sel.choose === "new") return { ok: true, choose: "new", offered };
  if (!offered.has(sel.choose)) return { ok: false, reason: "chosen entity was not among the offered candidates" };
  return { ok: true, choose: sel.choose, offered };
}

// Follow a merge redirect (kept one hop deep by the merge code).
export async function followRedirect(db: Db, id: string): Promise<{ id: string; redirectedFrom?: string } | null> {
  const { rows } = await db.query<{ id: string; merged_into: string | null }>(
    "SELECT id, merged_into FROM entities WHERE id = $1",
    [id],
  );
  if (!rows[0]) return null;
  return rows[0].merged_into ? { id: rows[0].merged_into, redirectedFrom: id } : { id };
}
