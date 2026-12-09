// Human-approved entity merge (WP3 item 4). POST /memory/entities/merge.
//
// Merging says "these two records are the same thing" - an identity
// decision, so it is NEVER automatic and never inferred:
//   - the request must carry a human_correction source that verifies as
//     human authority (the user's own verified words, or a logged-in human
//     UI); anything weaker is refused and audited;
//   - both entities are locked (the same advisory keys proposals use for
//     their names, tokens and ids, plus row locks), so no proposal can
//     resolve to or attach facts to the source mid-merge;
//   - every relation transfer is validated BEFORE anything is written: a
//     relation between the two entities (would become a self-edge) or a
//     transfer that would duplicate an active fact on the target refuses
//     the whole merge, listing the conflicts;
//   - relation transfers, alias transfer, the redirect, the merge record,
//     the audit row and the outbox rows commit in ONE transaction.
// The source entity row is kept (id, name, aliases, metadata unchanged)
// with merged_into -> target, and memory_entity_merges stores a snapshot
// plus exactly which relations and aliases moved. Redirects stay flat.
//
// Independent of resolution (items 1-3): nothing in the proposal path
// calls this module.
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Caller } from "./auth.js";
import { ProposalError, RECORD_TYPES, canonicalJson, parseSource } from "./proposal.js";
import { verifySource, type MessageLookup, type SourceVerdict } from "./provenance.js";
import { IdempotencyConflictError, SourceNotAllowedError } from "./service.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MergeConflict {
  relationId: string;
  predicate: string;
  reason: string;
}

export interface MergeResponse {
  mergeId: string | null;
  writeLogId: string;
  status: "merged" | "rejected";
  replayed: boolean;
  sourceVerification: SourceVerdict["verification"];
  sourceEntityId: string;
  targetEntityId: string;
  movedRelationIds: string[];
  movedAliases: string[];
  warnings?: string[];
  reason?: string;
  conflicts?: MergeConflict[];
  httpStatus?: number; // on refusals, so an idempotent replay returns the same status
}

// Refused merge; already audited. httpStatus: 403 (authority), 404
// (missing entity), 409 (transfer conflicts / already merged), 422 (invalid).
export class MergeRefusedError extends Error {
  constructor(readonly httpStatus: 403 | 404 | 409 | 422, readonly response: MergeResponse) {
    super(response.reason ?? "merge refused");
    this.name = "MergeRefusedError";
  }
}

interface MergeRequest {
  sourceEntityId: string;
  targetEntityId: string;
  idempotencyKey: string | null;
  source: ReturnType<typeof parseSource>;
}

export function normalizeMerge(body: unknown): MergeRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ProposalError("body must be an object");
  const b = body as Record<string, unknown>;
  const s = b.sourceEntityId;
  const t = b.targetEntityId;
  if (typeof s !== "string" || !UUID_RE.test(s)) throw new ProposalError("sourceEntityId must be a uuid");
  if (typeof t !== "string" || !UUID_RE.test(t)) throw new ProposalError("targetEntityId must be a uuid");
  if (s.toLowerCase() === t.toLowerCase()) throw new ProposalError("sourceEntityId and targetEntityId are the same entity");
  const key = b.idempotencyKey;
  if (key !== undefined && key !== null && (typeof key !== "string" || key.length < 1 || key.length > 200)) {
    throw new ProposalError("idempotencyKey must be a 1-200 char string");
  }
  const source = parseSource(b.source);
  if (source.type !== "human_correction") throw new ProposalError("a merge requires a human_correction source");
  return { sourceEntityId: s.toLowerCase(), targetEntityId: t.toLowerCase(), idempotencyKey: (key as string | undefined) ?? null, source };
}

interface EntityRow {
  id: string;
  type: string;
  name: string;
  name_key: string;
  aliases: string[];
  merged_into: string | null;
  self_user: string | null;
  snapshot: Record<string, unknown>;
}

async function lock(client: PoolClient, keys: string[]): Promise<void> {
  for (const key of [...new Set(keys)].sort()) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`memory:${key}`]);
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export async function submitMerge(
  pool: Pool,
  lookupMessage: MessageLookup,
  caller: Caller,
  userId: string | null,
  body: unknown,
): Promise<MergeResponse> {
  const req = normalizeMerge(body);
  if (!caller.policy.sources.includes("human_correction")) throw new SourceNotAllowedError(caller.name, "human_correction");
  const verdict = await verifySource(req.source, caller, userId, lookupMessage);
  const requestHash = sha256(canonicalJson({ kind: "entity_merge", body, userId }));
  const logId = randomUUID();
  const base = {
    mergeId: null, writeLogId: logId, replayed: false, sourceVerification: verdict.verification,
    sourceEntityId: req.sourceEntityId, targetEntityId: req.targetEntityId, movedRelationIds: [], movedAliases: [],
  };

  const client = await pool.connect();
  const log = (status: "applied" | "rejected", response: MergeResponse, key: string | null) =>
    client.query(
      `INSERT INTO memory_write_log
         (id, caller, user_id, idempotency_key, request_hash, status, rolled_back, source_verification, request, response)
       VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8, $9)`,
      [logId, caller.name, userId, key, requestHash, status, verdict.verification, JSON.stringify(body), JSON.stringify(response)],
    );
  // Refusals are committed (audited) and thrown. A refusal caused by the
  // source claim itself doesn't consume the idempotency key (same rule as
  // proposals): the caller may retry once it cites a verifiable message.
  const refuse = async (httpStatus: MergeRefusedError["httpStatus"], reason: string, extra: Partial<MergeResponse> = {}, consumeKey = true) => {
    const response: MergeResponse = { ...base, status: "rejected", reason, ...extra, httpStatus };
    await log("rejected", response, consumeKey ? req.idempotencyKey : null);
    await client.query("COMMIT");
    return new MergeRefusedError(httpStatus, response);
  };

  try {
    await client.query("BEGIN");
    if (req.idempotencyKey) {
      await lock(client, [`idem:${caller.name}:${req.idempotencyKey}`]);
      const prior = await client.query<{ request_hash: string; response: MergeResponse }>(
        "SELECT request_hash, response FROM memory_write_log WHERE caller = $1 AND idempotency_key = $2",
        [caller.name, req.idempotencyKey],
      );
      if (prior.rows[0]) {
        await client.query("ROLLBACK");
        if (prior.rows[0].request_hash !== requestHash) throw new IdempotencyConflictError();
        const replay = { ...prior.rows[0].response, replayed: true };
        if (replay.status === "rejected") throw new MergeRefusedError((replay.httpStatus ?? 422) as MergeRefusedError["httpStatus"], replay);
        return replay;
      }
    }

    // --- Authority: verified human only ----------------------------------
    if (verdict.refusal) throw await refuse(403, verdict.refusal, {}, false);
    if (verdict.authority !== "human") {
      throw await refuse(403, "a merge requires verified human authority (the user's own words or a logged-in human UI)", {}, false);
    }

    // --- Lock (phase 1: the same keys proposals take for these entities) --
    const load = async () =>
      (await client.query<EntityRow>(
        `SELECT id, type, name, name_key, aliases, merged_into, metadata->>'selfUserId' AS self_user,
                to_jsonb(e) - 'match_tokens' AS snapshot
           FROM entities e WHERE id = ANY($1::uuid[])`,
        [[req.sourceEntityId, req.targetEntityId]],
      )).rows;
    const pre = await load();
    const names = pre.flatMap((e) => [e.name_key, ...e.aliases]);
    const toks = (await client.query<{ t: string }>("SELECT DISTINCT unnest(memory_name_tokens(n)) AS t FROM unnest($1::text[]) AS n", [names])).rows;
    await lock(client, [
      `merge:${req.sourceEntityId}`, `merge:${req.targetEntityId}`,
      ...names.map((k) => `entity:${k}`), ...toks.map((r) => `tok:${r.t}`),
      ...pre.flatMap((e) => (e.self_user !== null ? [`self:${e.self_user}`] : [])),
    ]);
    await client.query("SELECT 1 FROM entities WHERE id = ANY($1::uuid[]) FOR UPDATE", [[req.sourceEntityId, req.targetEntityId]]);
    const rows = await load(); // re-read under the locks
    const src = rows.find((e) => e.id === req.sourceEntityId);
    const tgt = rows.find((e) => e.id === req.targetEntityId);

    // --- Validate the entities --------------------------------------------
    if (!src || !tgt) throw await refuse(404, `${!src ? "source" : "target"} entity not found`);
    if (src.merged_into) throw await refuse(409, `source entity was already merged into ${src.merged_into}`);
    if (tgt.merged_into) throw await refuse(409, `target entity was merged into ${tgt.merged_into}; merge into that entity instead`);
    if (src.type !== tgt.type) throw await refuse(422, `can't merge a ${src.type} into a ${tgt.type}`);
    if (RECORD_TYPES.has(src.type)) throw await refuse(422, `${src.type} records aren't merged; correct or retract them instead`);
    if (src.self_user !== null) throw await refuse(422, "the user's own entity can't be merged away; merge the duplicate INTO it instead");
    if (tgt.self_user !== null && tgt.self_user !== userId) throw await refuse(403, "target is another user's own entity");

    // --- Validate every relation transfer before writing anything --------
    const rels = (await client.query<{ id: string; subject_entity_id: string; object_entity_id: string; predicate: string; status: string }>(
      `SELECT id, subject_entity_id, object_entity_id, predicate, status FROM memory_relations
        WHERE subject_entity_id = $1 OR object_entity_id = $1 ORDER BY created_at, id`,
      [src.id],
    )).rows;
    // Phase 2 locks: the same rel:<subject>:<predicate> keys proposals use,
    // for both the current and the post-merge subject.
    await lock(client, rels.flatMap((r) => [`rel:${r.subject_entity_id}:${r.predicate}`, `rel:${r.subject_entity_id === src.id ? tgt.id : r.subject_entity_id}:${r.predicate}`]));
    await client.query("SELECT 1 FROM memory_relations WHERE subject_entity_id = $1 OR object_entity_id = $1 FOR UPDATE", [src.id]);

    const conflicts: MergeConflict[] = [];
    for (const r of rels) {
      const s = r.subject_entity_id === src.id ? tgt.id : r.subject_entity_id;
      const o = r.object_entity_id === src.id ? tgt.id : r.object_entity_id;
      if (s === o) {
        conflicts.push({ relationId: r.id, predicate: r.predicate, reason: "relates the two entities to each other (would become a self-relation); retract it first" });
        continue;
      }
      if (r.status === "active") {
        const dup = await client.query<{ id: string }>(
          "SELECT id FROM memory_relations WHERE subject_entity_id = $1 AND predicate = $2 AND object_entity_id = $3 AND status = 'active'",
          [s, r.predicate, o],
        );
        if (dup.rows[0]) {
          conflicts.push({ relationId: r.id, predicate: r.predicate, reason: `the target already has this active fact (${dup.rows[0].id}); retract one of them first` });
        }
      }
    }
    if (conflicts.length) throw await refuse(409, `${conflicts.length} relation transfer(s) conflict; nothing was merged`, { conflicts });

    // --- Apply, atomically -------------------------------------------------
    const tx = (await client.query<{ t: string }>("SELECT clock_timestamp()::text AS t")).rows[0].t;
    await client.query("SELECT set_config('memory.tx_time', $1, true)", [tx]);
    // The guard (migration 39) lets subject/object change ONLY from
    // merge_from to merge_into, and only while these are set.
    await client.query("SELECT set_config('memory.merge_from', $1, true), set_config('memory.merge_into', $2, true)", [src.id, tgt.id]);
    await client.query("UPDATE memory_relations SET subject_entity_id = $2, version = version + 1 WHERE subject_entity_id = $1", [src.id, tgt.id]);
    await client.query("UPDATE memory_relations SET object_entity_id = $2, version = version + 1 WHERE object_entity_id = $1", [src.id, tgt.id]);
    await client.query("SELECT set_config('memory.merge_from', '', true), set_config('memory.merge_into', '', true)");

    // Names the source answered to become target aliases, unless another
    // live entity of the type already answers to them.
    const warnings: string[] = [];
    const moved: string[] = [];
    const have = new Set([tgt.name_key, ...tgt.aliases]);
    for (const key of [src.name_key, ...src.aliases]) {
      if (!key || have.has(key)) continue;
      const clash = await client.query<{ id: string }>(
        `SELECT id FROM entities WHERE id <> ALL($1::uuid[]) AND type = $2 AND merged_into IS NULL
            AND (name_key = $3 OR aliases @> ARRAY[$3]) LIMIT 1`,
        [[src.id, tgt.id], tgt.type, key],
      );
      if (clash.rows[0]) {
        warnings.push(`alias '${key}' not moved: another ${tgt.type} (${clash.rows[0].id}) already uses it`);
        continue;
      }
      have.add(key);
      moved.push(key);
    }
    if (moved.length) {
      await client.query("UPDATE entities SET aliases = aliases || $2::text[], updated_at = now() WHERE id = $1", [tgt.id, moved]);
    }
    // The redirect. Source keeps its row, id, name and aliases. Anything
    // previously merged into the source now points straight at the target.
    await client.query("UPDATE entities SET merged_into = $2, merged_at = now(), updated_at = now() WHERE id = $1", [src.id, tgt.id]);
    const flattened = await client.query<{ id: string }>(
      "UPDATE entities SET merged_into = $2, updated_at = now() WHERE merged_into = $1 RETURNING id", [src.id, tgt.id]);

    const mergeId = randomUUID();
    const response: MergeResponse = {
      ...base, mergeId, status: "merged", movedRelationIds: rels.map((r) => r.id), movedAliases: moved,
      ...(warnings.length ? { warnings } : {}),
    };
    await log("applied", response, req.idempotencyKey);
    await client.query(
      `INSERT INTO memory_entity_merges
         (id, write_log_id, source_entity_id, target_entity_id, moved_relation_ids, moved_aliases, source_snapshot)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [mergeId, logId, src.id, tgt.id, response.movedRelationIds, moved, JSON.stringify(src.snapshot)],
    );
    const touched = new Set<string>([src.id, tgt.id, ...flattened.rows.map((r) => r.id)]);
    for (const r of rels) for (const id of [r.subject_entity_id, r.object_entity_id]) touched.add(id);
    for (const id of touched) {
      await client.query("INSERT INTO memory_outbox (entity_id, write_log_id, reason) VALUES ($1, $2, 'merged')", [id, logId]);
    }
    await client.query("COMMIT");
    return response;
  } catch (e) {
    if (!(e instanceof MergeRefusedError)) await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
