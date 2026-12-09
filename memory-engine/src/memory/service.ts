// The Memory Engine write path (WP2). The ONLY application code meant to
// write `entities` (for resolution/aliases), `memory_relations`,
// `memory_relation_sources`, `memory_write_log` and `memory_outbox`.
//
// One proposal = one transaction on one connection: entity resolution,
// relation changes, provenance, the audit row and the outbox rows all
// commit together or not at all. If a constraint rejects the proposal,
// every knowledge change is rolled back to a savepoint and the rejection is
// recorded in the same outer transaction (fallback: a separate one). See
// "Audit guarantees" in docs/memory-engine-write-api.md.
//
// Trust: who is calling, which user they act for, and how much of the
// source claim is real are all decided server-side (auth.ts,
// provenance.ts) and arrive here as a ProposalContext - nothing in the
// request body can raise its own authority.
//
// Concurrency: advisory transaction locks, always taken in two sorted
// phases (all entity-name locks, then all relation locks), so two
// proposals can't deadlock and can't both create "Fabrikam". The
// one-active-edge unique index and the guard trigger from migration 37
// stay the backstop.

import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Caller } from "./auth.js";
import {
  checkSelection,
  findMatches,
  followRedirect,
  recordResolutionRequest,
  type CandidateContext,
  type MatchKind,
  type ResolutionRequest,
} from "./resolution.js";
import { verifySource, type MessageLookup, type SourceVerdict } from "./provenance.js";
import {
  normalizeProposal,
  RECORD_TYPES,
  SINGLE_VALUED_PREDICATES,
  canonicalJson,
  compareProperties,
  decideStatus,
  refKey,
  type EntityRef,
  type NormalizedProposal,
  type NormalizedRelation,
} from "./proposal.js";

export interface ProposalContext {
  caller: Caller;
  userId: string | null;
  verdict: SourceVerdict;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("idempotencyKey was already used by this caller with a different request");
    this.name = "IdempotencyConflictError";
  }
}

// A constraint (or a date inconsistency the trigger would reject) stopped
// the proposal. Everything was rolled back; `response` is the rejection
// that was audited in its own transaction.
export class ProposalRejectedError extends Error {
  constructor(message: string, readonly response: ProposalResponse) {
    super(message);
    this.name = "ProposalRejectedError";
  }
}

// needs_resolution: no exact match, but possible matches exist - the
// engine will NOT create a new entity; the caller must choose (see
// `resolution`).
export type EntityOutcomeKind = "resolved" | "created" | "ambiguous" | "needs_resolution" | "not_found" | "rejected";
export interface EntityOutcome {
  index: number | null; // position in `entities`, or null for a ref that only appeared in a relation
  ref: string;
  entityId: string | null;
  outcome: EntityOutcomeKind;
  matchedBy?: MatchKind | "id" | "self" | "selected";
  reason?: string;
  candidates?: string[]; // candidate ids (same as resolution.candidates[].id)
  resolution?: ResolutionRequest;
  redirectedFrom?: string; // the merged entity an id reference pointed at
  warnings?: string[];
}

export type RelationOutcomeKind =
  | "created"
  | "recorded_historical"
  | "confirmed"
  | "enriched"
  | "replaced"
  | "ended"
  | "retracted"
  | "corrected"
  | "proposed"
  | "unresolved"
  | "rejected";
export type RelationStatus = "active" | "proposed" | "superseded" | "rejected";
export interface RelationOutcome {
  index: number;
  relationId: string | null;
  outcome: RelationOutcomeKind;
  // The relation row's status AFTER this proposal - always explicit, so a
  // caller can never mistake a held proposal for an accepted fact.
  status: RelationStatus | null;
  reason?: string;
  warnings?: string[];
  supersededIds?: string[];
  correctedId?: string; // mode "correct": the wrong row, now rejected with corrected_by -> relationId
  version?: number; // the row's version after this proposal (pass as expectedVersion next time)
}

export interface ProposalResponse {
  proposalId: string;
  status: "applied" | "partial" | "rejected";
  replayed: boolean;
  rolledBack: boolean;
  sourceVerification: SourceVerdict["verification"];
  sourceNote?: string;
  // Set on rolled-back responses: why the whole proposal was undone.
  errorCode?: "constraint" | "version_conflict";
  entities: EntityOutcome[];
  relations: RelationOutcome[];
}

const STORED_OUTCOMES = new Set<RelationOutcomeKind>([
  "created", "recorded_historical", "confirmed", "enriched", "replaced", "ended", "retracted", "corrected", "proposed",
]);

interface RelationRow {
  id: string;
  subject_entity_id: string;
  predicate: string;
  object_entity_id: string;
  properties: Record<string, unknown>;
  valid_from: Date | null;
  valid_until: Date | null;
  confidence: number;
  status: RelationStatus;
  version: number;
  superseded_by: string | null;
  user_id: string | null; // owner (migration 40)
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

// Canonicalized over everything that determines the outcome: the body AND
// the acting user (who comes from a header, not the body).
export function requestHashFor(rawBody: unknown, userId: string | null): string {
  return sha256(canonicalJson({ body: rawBody, userId }));
}

async function lock(client: PoolClient, keys: string[]): Promise<void> {
  for (const key of [...new Set(keys)].sort()) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`memory:${key}`]);
  }
}

// One round trip: Postgres's memory_name_key()/memory_name_tokens() are
// the single definitions.
async function nameKeys(client: PoolClient, names: string[]): Promise<{ keys: Map<string, string>; tokens: Map<string, string[]> }> {
  const unique = [...new Set(names)];
  if (!unique.length) return { keys: new Map(), tokens: new Map() };
  const { rows } = await client.query<{ n: string; k: string; t: string[] }>(
    "SELECT n, memory_name_key(n) AS k, memory_name_tokens(n) AS t FROM unnest($1::text[]) AS n",
    [unique],
  );
  return { keys: new Map(rows.map((r) => [r.n, r.k])), tokens: new Map(rows.map((r) => [r.n, r.t])) };
}

function isPastDate(iso: string | null): boolean {
  return !!iso && new Date(iso).getTime() <= Date.now();
}

class DateConflict extends Error {
  constructor(message: string, readonly index: number) {
    super(message);
  }
}

// expectedVersion didn't match: the caller's view of the row is stale.
class VersionConflict extends Error {
  constructor(message: string, readonly index: number) {
    super(message);
  }
}

// A stale expectedVersion (item 6): the WHOLE proposal was rolled back and
// audited; `response` carries the reason. HTTP 409.
export class VersionConflictError extends Error {
  constructor(message: string, readonly response: ProposalResponse) {
    super(message);
    this.name = "VersionConflictError";
  }
}

function checkVersion(row: { id: string; version: number } | undefined, r: NormalizedRelation): void {
  if (r.expectedVersion === null) return;
  if (!row) {
    throw new VersionConflict(`relation ${r.index}: expectedVersion ${r.expectedVersion} given, but there is no existing row to update`, r.index);
  }
  if (row.version !== r.expectedVersion) {
    throw new VersionConflict(
      `relation ${r.index}: stale expectedVersion ${r.expectedVersion} for ${row.id} (current version ${row.version})`, r.index);
  }
}

export class SourceNotAllowedError extends Error {
  constructor(caller: string, type: string) {
    super(`caller '${caller}' may not submit '${type}' sources`);
    this.name = "SourceNotAllowedError";
  }
}

// The provenance claim was refused outright (audited); nothing was written.
export class ProvenanceRefusedError extends Error {
  constructor(readonly response: ProposalResponse) {
    super(response.sourceNote ?? "provenance refused");
    this.name = "ProvenanceRefusedError";
  }
}

// The whole write pipeline, shared by the HTTP route and the tests:
// validate the envelope -> check the caller may use this source type ->
// verify the provenance claim server-side -> apply in one transaction.
// Throws ProposalError (400), SourceNotAllowedError / ProvenanceRefusedError
// (403), IdempotencyConflictError (409), ProposalRejectedError (422).
export async function submitProposal(
  pool: Pool,
  lookupMessage: MessageLookup,
  caller: Caller,
  userId: string | null,
  body: unknown,
): Promise<ProposalResponse> {
  const proposal = normalizeProposal(body);
  if (!caller.policy.sources.includes(proposal.source.type)) {
    throw new SourceNotAllowedError(caller.name, proposal.source.type);
  }
  const verdict = await verifySource(proposal.source, caller, userId, lookupMessage);
  const ctx: ProposalContext = { caller, userId, verdict };
  if (verdict.refusal) throw new ProvenanceRefusedError(await recordRefusal(pool, proposal, body, ctx, verdict.refusal));
  return applyProposal(pool, proposal, body, ctx);
}

export async function applyProposal(
  pool: Pool,
  p: NormalizedProposal,
  rawBody: unknown,
  ctx: ProposalContext,
): Promise<ProposalResponse> {
  const requestHash = requestHashFor(rawBody, ctx.userId);
  const proposalId = randomUUID();
  const callerName = ctx.caller.name;
  const client = await pool.connect();
  let savepoint = false;
  try {
    await client.query("BEGIN");

    // --- Idempotency (scoped per caller) -----------------------------------
    // The lock serializes concurrent duplicates: the second waits for the
    // first to commit, then finds its row and replays it.
    if (p.idempotencyKey) {
      await lock(client, [`idem:${callerName}:${p.idempotencyKey}`]);
      const prior = await client.query<{ request_hash: string; response: ProposalResponse }>(
        "SELECT request_hash, response FROM memory_write_log WHERE caller = $1 AND idempotency_key = $2",
        [callerName, p.idempotencyKey],
      );
      if (prior.rows[0]) {
        await client.query("ROLLBACK");
        if (prior.rows[0].request_hash !== requestHash) throw new IdempotencyConflictError();
        const replay = { ...prior.rows[0].response, replayed: true };
        // A recorded rollback replays as the same error, not as a 200.
        if (replay.rolledBack && replay.errorCode === "version_conflict") {
          throw new VersionConflictError(replay.relations[0]?.reason ?? "version conflict", replay);
        }
        if (replay.rolledBack) throw new ProposalRejectedError(replay.relations[0]?.reason ?? "rejected", replay);
        return replay;
      }
    }
    // Everything after this point is the proposal's knowledge write. If a
    // constraint rejects it we roll back TO HERE - discarding every
    // knowledge change - and record the rejection in the same outer
    // transaction, while the idempotency lock is still held. A concurrent
    // duplicate therefore can't slip in between "rolled back" and
    // "rejection recorded" and execute the mutation a second time.
    await client.query("SAVEPOINT proposal_work");
    savepoint = true;

    // --- Normalize every name once, then lock (phase 1: entities) ----------
    const allRefs: EntityRef[] = [
      ...p.entities.map((e) => e.ref),
      ...p.relations.flatMap((r) => [r.subject, r.object, ...(r.correction?.object ? [r.correction.object] : [])]),
    ];
    const names = [
      ...allRefs.flatMap((r) => (r.kind === "name" ? [r.name] : [])),
      ...p.entities.flatMap((e) => e.aliases),
    ];
    const { keys, tokens } = await nameKeys(client, names);
    // Token locks: "Alex" and "Alex Rivera" share a token, so two proposals
    // creating them concurrently serialize and the second SEES the first as
    // a possible match instead of creating a parallel duplicate. (Typo-only
    // near-matches share no token; that race is documented, not locked.)
    await lock(client, [
      ...allRefs.flatMap((r) => (r.kind === "name" ? [`entity:${keys.get(r.name)}`, ...(tokens.get(r.name) ?? []).map((t) => `tok:${t}`)] : [])),
      ...p.entities.flatMap((e) => e.aliases.flatMap((a) => [`entity:${keys.get(a)}`, ...(tokens.get(a) ?? []).map((t) => `tok:${t}`)])),
      ...(allRefs.some((r) => r.kind === "self") ? [`self:${ctx.userId ?? ""}`] : []),
      // Every entity referenced by id (directly or as a resolution choice):
      // the same key a merge holds, so a proposal can't attach a fact to an
      // entity that is being merged away.
      ...allRefs.flatMap((r) => (r.kind === "id" ? [`merge:${r.id}`] : [])),
      ...allRefs.flatMap((r) => (r.kind === "name" && r.resolution && r.resolution.choose !== "new" ? [`merge:${r.resolution.choose}`] : [])),
    ]);

    const touched = new Map<string, string>(); // entityId -> outbox reason
    const resolved = new Map<string, EntityOutcome>(); // refKey -> outcome
    const sourceTable = p.source.table ?? p.source.type;

    const createdHere = new Set<string>(); // entities created by THIS proposal

    const createEntity = async (ref: { name: string; type: string }, description: string | null): Promise<string> => {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO entities (type, name, description, source_table, source_id, metadata)
         VALUES ($1, $2, $3, $4, $5, '{"createdBy":"memory-engine"}'::jsonb) RETURNING id`,
        [ref.type, ref.name, description, sourceTable, p.source.ref],
      );
      const id = ins.rows[0].id;
      touched.set(id, "entity_created");
      createdHere.add(id);
      return id;
    };

    const askToResolve = async (
      ref: { name: string; type: string | null }, index: number | null, rk: string, key: string,
      kind: "ambiguous" | "possible", candidates: Awaited<ReturnType<typeof findMatches>>["exact"], reason: string,
    ): Promise<EntityOutcome> => {
      const resolution = await recordResolutionRequest(client, {
        caller: ctx.caller.name, userId: ctx.userId, name: ref.name, key, type: ref.type, kind, candidates,
      });
      return {
        index, ref: rk, entityId: null, outcome: kind === "ambiguous" ? "ambiguous" : "needs_resolution",
        reason, candidates: candidates.map((c) => c.id), resolution,
      };
    };

    // Name resolution (WP3). Deterministic; a near-match is never an
    // identity decision and never permits creating a parallel entity.
    const resolveName = async (
      ref: Extract<EntityRef, { kind: "name" }>, index: number | null, rk: string, description: string | null,
    ): Promise<EntityOutcome> => {
      const key = keys.get(ref.name)!;
      const m = await findMatches(client, key, ref.type, ctx.userId);

      if (ref.resolution) {
        const sel = await checkSelection(client, ref.resolution, { caller: ctx.caller.name, userId: ctx.userId, key, type: ref.type });
        if (!sel.ok) return { index, ref: rk, entityId: null, outcome: "rejected", reason: `resolution refused: ${sel.reason}` };
        if (sel.choose !== "new") {
          const hit = await followRedirect(client, sel.choose);
          if (!hit) return { index, ref: rk, entityId: null, outcome: "rejected", reason: "chosen entity no longer exists" };
          return {
            index, ref: rk, entityId: hit.id, outcome: "resolved", matchedBy: "selected",
            ...(hit.redirectedFrom ? { redirectedFrom: hit.redirectedFrom, warnings: [`entity ${hit.redirectedFrom} was merged into ${hit.id}`] } : {}),
          };
        }
        // "new": only valid if the caller saw every candidate that exists
        // NOW. Anything that appeared since gets a fresh request.
        const now = [...m.exact, ...m.possible];
        const unseen = now.filter((c) => !sel.offered.has(c.id));
        if (unseen.length) {
          return askToResolve(ref, index, rk, key, m.exact.length ? "ambiguous" : "possible", now,
            `${unseen.length} new candidate(s) appeared since the resolution request; choose again`);
        }
        if (!ref.type) return { index, ref: rk, entityId: null, outcome: "rejected", reason: "choose \"new\" needs a type to create the entity" };
        const id = await createEntity({ name: ref.name, type: ref.type }, description);
        return { index, ref: rk, entityId: id, outcome: "created", matchedBy: "selected" };
      }

      if (m.exact.length === 1) {
        return { index, ref: rk, entityId: m.exact[0].id, outcome: "resolved", matchedBy: m.exact[0].matchedBy };
      }
      if (m.exact.length > 1) {
        // Never guess between existing entities: a wrong merge
        // contaminates everything linked to it.
        return askToResolve(ref, index, rk, key, "ambiguous", m.exact, `${m.exact.length} entities match exactly; choose one`);
      }
      if (m.possible.length) {
        return askToResolve(ref, index, rk, key, "possible", m.possible,
          `no exact match, but ${m.possible.length} possible match(es); choose one or "new"`);
      }
      if (!ref.type) return { index, ref: rk, entityId: null, outcome: "not_found", reason: "no match; include a type to create it" };
      const id = await createEntity({ name: ref.name, type: ref.type }, description);
      return { index, ref: rk, entityId: id, outcome: "created" };
    };

    const resolveRef = async (ref: EntityRef, index: number | null, description: string | null): Promise<EntityOutcome> => {
      const rk = refKey(ref);
      const cached = resolved.get(rk);
      if (cached) return index === null ? cached : { ...cached, index };
      let out: EntityOutcome;

      if (ref.kind === "id") {
        const hit = await followRedirect(client, ref.id);
        out = !hit
          ? { index, ref: rk, entityId: null, outcome: "not_found", reason: "no entity with that id" }
          : hit.redirectedFrom
            ? { index, ref: rk, entityId: hit.id, outcome: "resolved", matchedBy: "id", redirectedFrom: hit.redirectedFrom,
                warnings: [`entity ${hit.redirectedFrom} was merged into ${hit.id}`] }
            : { index, ref: rk, entityId: hit.id, outcome: "resolved", matchedBy: "id" };
      } else if (ref.kind === "self") {
        if (!ctx.userId) {
          out = { index, ref: rk, entityId: null, outcome: "rejected", reason: "no acting user (X-Amy-User-Id) to resolve 'me'" };
        } else {
          const { rows } = await client.query<{ id: string }>(
            `SELECT id FROM entities WHERE type = 'person' AND metadata->>'selfUserId' = $1 AND merged_into IS NULL
              ORDER BY created_at LIMIT 1`,
            [ctx.userId],
          );
          if (rows[0]) {
            out = { index, ref: rk, entityId: rows[0].id, outcome: "resolved", matchedBy: "self" };
          } else {
            const ins = await client.query<{ id: string }>(
              `INSERT INTO entities (type, name, aliases, source_table, source_id, metadata)
               VALUES ('person', 'Me', ARRAY['me'], $1, $2, jsonb_build_object('selfUserId', $3::text, 'createdBy', 'memory-engine'))
               RETURNING id`,
              [sourceTable, p.source.ref, ctx.userId],
            );
            out = { index, ref: rk, entityId: ins.rows[0].id, outcome: "created", matchedBy: "self" };
            touched.set(out.entityId!, "entity_created");
            createdHere.add(out.entityId!);
          }
        }
      } else {
        out = await resolveName(ref, index, rk, description);
      }
      resolved.set(rk, { ...out, index: null });
      return out;
    };

    const entityOutcomes: EntityOutcome[] = [];
    for (const e of p.entities) {
      const out = await resolveRef(e.ref, e.index, e.description);
      if (out.entityId && e.aliases.length) {
        const w = await addAliases(client, out.entityId, e.aliases.map((a) => keys.get(a)!), touched, {
          createdHere: createdHere.has(out.entityId), authority: ctx.verdict.authority,
        });
        if (w.length) out.warnings = [...(out.warnings ?? []), ...w];
      }
      entityOutcomes.push(out);
    }
    const relationRefs: Array<{ subject: EntityOutcome; object: EntityOutcome; corrected: EntityOutcome | null }> = [];
    for (const r of p.relations) {
      relationRefs.push({
        subject: await resolveRef(r.subject, null, null),
        object: await resolveRef(r.object, null, null),
        corrected: r.correction?.object ? await resolveRef(r.correction.object, null, null) : null,
      });
    }
    for (const [rk, out] of resolved) {
      if (!entityOutcomes.some((e) => e.ref === rk)) entityOutcomes.push(out);
    }

    // --- Phase 2 locks: relations ------------------------------------------
    await lock(
      client,
      p.relations.flatMap((r, i) => {
        const s = relationRefs[i].subject.entityId;
        return s ? [`rel:${s}:${r.predicate}`] : [];
      }),
    );
    // One transaction-time instant for this proposal, taken AFTER all locks:
    // instants follow lock order, and a replace's "old closed" and "new
    // accepted" are the same instant (no gap, no overlap). Used by the
    // memory_relations_times trigger (migration 38); SET LOCAL scope.
    await client.query("SELECT set_config('memory.tx_time', clock_timestamp()::text, true)");

    const relationOutcomes: RelationOutcome[] = p.rejections
      .filter((x) => x.kind === "relation")
      .map((x) => ({ index: x.index, relationId: null, outcome: "rejected" as const, status: null, reason: x.reason }));

    for (let i = 0; i < p.relations.length; i++) {
      const r = p.relations[i];
      const { subject, object, corrected } = relationRefs[i];
      if (!subject.entityId || !object.entityId || (corrected && !corrected.entityId)) {
        const bad = !subject.entityId ? subject : !object.entityId ? object : corrected!;
        const which = bad === subject ? "subject" : bad === object ? "object" : "correction.object";
        relationOutcomes.push({
          index: r.index, relationId: null, outcome: "unresolved", status: null,
          reason: `${which} ${bad.outcome}: ${bad.reason ?? ""}`.trim(),
        });
        continue;
      }
      if (subject.entityId === object.entityId) {
        relationOutcomes.push({ index: r.index, relationId: null, outcome: "rejected", status: null, reason: "subject and object resolve to the same entity" });
        continue;
      }
      const out = await applyRelation(client, p, ctx, r, subject.entityId, object.entityId, corrected?.entityId ?? null);
      if (out.relationId) {
        const v = await client.query<{ version: number }>("SELECT version FROM memory_relations WHERE id = $1", [out.relationId]);
        out.version = v.rows[0]?.version;
      }
      relationOutcomes.push(out);
      if (STORED_OUTCOMES.has(out.outcome)) {
        touched.set(subject.entityId, out.outcome);
        touched.set(object.entityId, out.outcome);
        if (corrected?.entityId) touched.set(corrected.entityId, out.outcome);
      }
    }
    relationOutcomes.sort((a, b) => a.index - b.index);

    for (const x of p.rejections.filter((x) => x.kind === "entity")) {
      entityOutcomes.push({ index: x.index, ref: "", entityId: null, outcome: "rejected", reason: x.reason });
    }

    const entityOk = entityOutcomes.filter((e) => e.outcome === "resolved" || e.outcome === "created").length;
    const relationOk = relationOutcomes.filter((o) => STORED_OUTCOMES.has(o.outcome)).length;
    const total = entityOutcomes.length + relationOutcomes.length;
    const status: ProposalResponse["status"] =
      entityOk + relationOk === total ? "applied" : relationOk > 0 || (p.relations.length === 0 && entityOk > 0) ? "partial" : "rejected";

    const response: ProposalResponse = {
      proposalId, status, replayed: false, rolledBack: false,
      sourceVerification: ctx.verdict.verification,
      ...(ctx.verdict.note ? { sourceNote: ctx.verdict.note } : {}),
      entities: entityOutcomes, relations: relationOutcomes,
    };

    await insertLog(client, proposalId, ctx, p, requestHash, status, false, rawBody, response);
    for (const [entityId, reason] of touched) {
      await client.query(
        `INSERT INTO memory_outbox (entity_id, write_log_id, reason) VALUES ($1, $2, $3)
         ON CONFLICT (write_log_id, entity_id) DO NOTHING`,
        [entityId, proposalId, reason],
      );
    }
    await client.query("COMMIT");
    return response;
  } catch (e) {
    const code = (e as { code?: string }).code;
    const versionConflict = e instanceof VersionConflict;
    if (!(versionConflict || e instanceof DateConflict || (code && code.startsWith("23")))) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    }
    const index = e instanceof DateConflict || e instanceof VersionConflict ? e.index : -1;
    const response: ProposalResponse = {
      proposalId, status: "rejected", replayed: false, rolledBack: true,
      sourceVerification: ctx.verdict.verification,
      errorCode: versionConflict ? "version_conflict" : "constraint",
      entities: [],
      relations: [{ index, relationId: null, outcome: "rejected", status: null, reason: (e as Error).message }],
    };
    await auditRollback(pool, client, savepoint, { proposalId, ctx, p, requestHash, rawBody, response });
    if (versionConflict) throw new VersionConflictError((e as Error).message, response);
    throw new ProposalRejectedError((e as Error).message, response);
  } finally {
    client.release();
  }
}

// --- Rejection auditing ----------------------------------------------------
// Process-local counter of audit writes that failed after a rollback.
// Exposed on GET /memory/health so an operator (or a later metrics
// exporter) can see that rejections went unrecorded.
let auditFailures = 0;
export function auditFailureCount(): number {
  return auditFailures;
}

// Primary path: roll back to the savepoint (all knowledge changes gone),
// write the rejection, COMMIT - still under the idempotency lock.
// Fallback: if that fails (e.g. the connection broke), try a fresh
// transaction on another connection. If that ALSO fails the 422 is still
// returned - rejection auditing is best-effort - but the failure is made
// observable: one structured log line + the counter above.
async function auditRollback(
  pool: Pool,
  client: PoolClient,
  savepoint: boolean,
  a: { proposalId: string; ctx: ProposalContext; p: NormalizedProposal; requestHash: string; rawBody: unknown; response: ProposalResponse },
): Promise<void> {
  const write = (db: Pool | PoolClient) =>
    insertLog(db, a.proposalId, a.ctx, a.p, a.requestHash, "rejected", true, a.rawBody, a.response);
  let primaryError: unknown = null;
  if (savepoint) {
    try {
      await client.query("ROLLBACK TO SAVEPOINT proposal_work");
      await write(client);
      await client.query("COMMIT");
      return;
    } catch (err) {
      primaryError = err;
    }
  }
  await client.query("ROLLBACK").catch(() => undefined);
  try {
    await write(pool);
    return;
  } catch (fallbackError) {
    auditFailures += 1;
    console.error(JSON.stringify({
      event: "memory_audit_write_failed",
      level: "error",
      proposalId: a.proposalId,
      caller: a.ctx.caller.name,
      userId: a.ctx.userId,
      idempotencyKey: a.p.idempotencyKey,
      rejection: a.response.relations[0]?.reason ?? null,
      primaryError: primaryError instanceof Error ? primaryError.message : primaryError === null ? null : String(primaryError),
      fallbackError: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
      auditFailuresTotal: auditFailures,
    }));
  }
}

// A provenance claim the engine refused (e.g. a human_correction that
// isn't backed by a verified user message). Nothing is written to the
// knowledge model; the attempt is audited, because a caller trying to
// manufacture human authority is exactly what the log is for.
export async function recordRefusal(
  pool: Pool,
  p: NormalizedProposal,
  rawBody: unknown,
  ctx: ProposalContext,
  reason: string,
): Promise<ProposalResponse> {
  const response: ProposalResponse = {
    proposalId: randomUUID(), status: "rejected", replayed: false, rolledBack: false,
    sourceVerification: ctx.verdict.verification, sourceNote: reason, entities: [],
    relations: p.relations.map((r) => ({ index: r.index, relationId: null, outcome: "rejected" as const, status: null, reason })),
  };
  // Refusals never consume the idempotency key: the caller may legitimately
  // retry the same key once it cites a verifiable message.
  await insertLog(pool, response.proposalId, ctx, { ...p, idempotencyKey: null }, requestHashFor(rawBody, ctx.userId), "rejected", false, rawBody, response);
  return response;
}

async function insertLog(
  db: Pool | PoolClient,
  id: string,
  ctx: ProposalContext,
  p: NormalizedProposal,
  requestHash: string,
  status: ProposalResponse["status"],
  rolledBack: boolean,
  rawBody: unknown,
  response: ProposalResponse,
): Promise<void> {
  await db.query(
    `INSERT INTO memory_write_log
       (id, caller, user_id, idempotency_key, request_hash, status, rolled_back, source_verification, request, response)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (caller, idempotency_key) DO NOTHING`,
    [id, ctx.caller.name, ctx.userId, p.idempotencyKey, requestHash, status, rolledBack, ctx.verdict.verification,
      JSON.stringify(rawBody), JSON.stringify(response)],
  );
}

// Aliases are identity claims ("these names are the same thing"), so who
// may add them is policy, not convenience:
//   - the user's SELF entity: only verified human authority (the user's own
//     words, or a logged-in human UI) - never inference, never a document;
//   - an entity that existed before this proposal: not from inference;
//   - an entity created by this same proposal: any authority.
// An alias another visible entity of the same type already answers to is
// skipped (it would make lookups ambiguous; that is a merge question).
async function addAliases(
  client: PoolClient, entityId: string, aliasKeys: string[], touched: Map<string, string>,
  opts: { createdHere: boolean; authority: "human" | "attested" | "inference" },
): Promise<string[]> {
  const warnings: string[] = [];
  const { rows } = await client.query<{ type: string; name_key: string; aliases: string[]; is_self: boolean }>(
    "SELECT type, name_key, aliases, (metadata ? 'selfUserId') AS is_self FROM entities WHERE id = $1 FOR UPDATE",
    [entityId],
  );
  const entity = rows[0];
  if (entity.is_self && opts.authority !== "human") {
    return ["aliases for the user's own entity need a verified user statement or a human UI action; none added"];
  }
  if (!entity.is_self && !opts.createdHere && opts.authority === "inference") {
    return ["aliases for an existing entity can't come from inference or unverified sources; none added"];
  }
  for (const key of new Set(aliasKeys)) {
    if (!key || key === entity.name_key || entity.aliases.includes(key)) continue;
    const clash = await client.query<{ id: string }>(
      `SELECT id FROM entities WHERE id <> $1 AND type = $2 AND merged_into IS NULL
          AND (name_key = $3 OR aliases @> ARRAY[$3]) LIMIT 1`,
      [entityId, entity.type, key],
    );
    if (clash.rows.length) {
      warnings.push(`alias '${key}' skipped: another ${entity.type} (${clash.rows[0].id}) already uses it - if they are the same, merge them`);
      continue;
    }
    await client.query("UPDATE entities SET aliases = array_append(aliases, $2), updated_at = now() WHERE id = $1", [entityId, key]);
    entity.aliases.push(key);
    if (!touched.has(entityId)) touched.set(entityId, "aliases");
  }
  return warnings;
}

async function attachSource(client: PoolClient, relationId: string, p: NormalizedProposal, ctx: ProposalContext): Promise<void> {
  await client.query(
    `INSERT INTO memory_relation_sources (relation_id, source_type, source_table, source_ref, message_ref, excerpt)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (relation_id, source_type, source_ref, message_ref) DO NOTHING`,
    // The excerpt recorded is the server-confirmed one where verification
    // was possible, never an unverified caller quote for a chat source.
    [relationId, p.source.type, p.source.table, p.source.ref, p.source.messageRef, ctx.verdict.excerpt],
  );
}

async function insertRelation(
  client: PoolClient, userId: string | null, subjectId: string, r: NormalizedRelation, objectId: string,
  status: RelationStatus, validFrom: string | null, validUntil: string | null, version = 1,
): Promise<string> {
  // A successor row (replace/correct) continues its predecessor's version
  // lineage, so an expectedVersion read before the change can't match the
  // new row either.
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO memory_relations
       (subject_entity_id, predicate, object_entity_id, properties, valid_from, valid_until, confidence, status, version, user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [subjectId, r.predicate, objectId, JSON.stringify(r.properties), validFrom, validUntil, r.confidence, status, version, userId],
  );
  return rows[0].id;
}

function closeAtFor(row: RelationRow, at: string, index: number): string {
  if (row.valid_from && new Date(at) < row.valid_from) {
    throw new DateConflict(
      `relation ${index}: cannot close ${row.predicate} at ${at}, before it started (${row.valid_from.toISOString()})`,
      index,
    );
  }
  return at;
}

async function applyRelation(
  client: PoolClient, p: NormalizedProposal, ctx: ProposalContext, r: NormalizedRelation,
  subjectId: string, objectId: string, correctedObjectId: string | null,
): Promise<RelationOutcome> {
  const status = decideStatus(ctx.verdict.authority, r.confidence);
  const base = { index: r.index };
  const attach = (id: string) => attachSource(client, id, p, ctx);

  const sameTriple = await client.query<RelationRow>(
    `SELECT * FROM memory_relations
      WHERE subject_entity_id = $1 AND predicate = $2 AND object_entity_id = $3 AND status = 'active'
        AND user_id IS NOT DISTINCT FROM $4
      FOR UPDATE`,
    [subjectId, r.predicate, objectId, ctx.userId],
  );
  // An explicit relationId targets that exact row (it must be this triple).
  let targeted: RelationRow | undefined;
  if (r.relationId) {
    targeted = (await client.query<RelationRow>("SELECT * FROM memory_relations WHERE id = $1 FOR UPDATE", [r.relationId])).rows[0];
    // Another user's relation is answered exactly like a mismatch, so its
    // existence isn't revealed.
    if (!targeted || (targeted.user_id ?? null) !== ctx.userId ||
        targeted.subject_entity_id !== subjectId || targeted.predicate !== r.predicate || targeted.object_entity_id !== objectId) {
      return { ...base, relationId: null, outcome: "rejected", status: null, reason: "relationId does not match this subject/predicate/object" };
    }
  }
  const active = targeted ? (targeted.status === "active" ? targeted : undefined) : sameTriple.rows[0];

  if (r.mode === "correct") {
    return applyCorrection(client, p, ctx, r, subjectId, targeted ?? active, correctedObjectId, attach);
  }

  if (r.mode === "retract") {
    // Only verified human authority (a user-authored message, or a
    // logged-in human UI) can retract.
    if (ctx.verdict.authority !== "human") {
      return { ...base, relationId: null, outcome: "rejected", status: null, reason: "retract requires a verified human correction" };
    }
    const target = active
      ? active
      : (
          await client.query<RelationRow>(
            `SELECT * FROM memory_relations WHERE subject_entity_id = $1 AND predicate = $2 AND object_entity_id = $3
               AND status = 'proposed' AND user_id IS NOT DISTINCT FROM $4 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
            [subjectId, r.predicate, objectId, ctx.userId],
          )
        ).rows[0];
    if (!target) return { ...base, relationId: null, outcome: "rejected", status: null, reason: "no active or proposed relation to retract" };
    checkVersion(target, r);
    await client.query("UPDATE memory_relations SET status = 'rejected', version = version + 1 WHERE id = $1", [target.id]);
    await attach(target.id);
    return { ...base, relationId: target.id, outcome: "retracted", status: "rejected" };
  }

  if (r.mode === "end") {
    if (!active) return { ...base, relationId: null, outcome: "rejected", status: null, reason: "no active relation to end" };
    if (status !== "active") return { ...base, relationId: null, outcome: "rejected", status: "active", reason: "source is not trusted enough to end an active fact" };
    checkVersion(active, r);
    const at = closeAtFor(active, r.validUntil ?? new Date().toISOString(), r.index);
    await client.query(
      "UPDATE memory_relations SET status = 'superseded', valid_until = $2, version = version + 1 WHERE id = $1",
      [active.id, at],
    );
    await attach(active.id);
    return { ...base, relationId: active.id, outcome: "ended", status: "superseded" };
  }

  if (r.mode === "replace") {
    if (status !== "active") {
      // A proposed replacement still continues the lineage of what it would
      // replace, so if it's accepted later no stale version matches it.
      const cur = await client.query<{ v: number | null }>(
        "SELECT max(version) AS v FROM memory_relations WHERE subject_entity_id = $1 AND predicate = $2 AND status = 'active' AND user_id IS NOT DISTINCT FROM $3",
        [subjectId, r.predicate, ctx.userId],
      );
      const id = await insertRelation(client, ctx.userId, subjectId, r, objectId, "proposed", r.validFrom, r.validUntil, (cur.rows[0].v ?? 0) + 1);
      await attach(id);
      return { ...base, relationId: id, outcome: "proposed", status: "proposed", reason: "low-trust replace is held for review; nothing was closed" };
    }
    // Only CURRENT values are replaced. Already-ended history (superseded
    // rows, including recorded_historical facts) is never touched.
    const others = await client.query<RelationRow>(
      `SELECT * FROM memory_relations WHERE subject_entity_id = $1 AND predicate = $2 AND status = 'active'
        AND user_id IS NOT DISTINCT FROM $3 ORDER BY created_at FOR UPDATE`,
      [subjectId, r.predicate, ctx.userId],
    );
    if (r.expectedVersion !== null) {
      // The caller expects to replace ONE specific current value.
      if (others.rows.length > 1) {
        throw new VersionConflict(`relation ${r.index}: expectedVersion given but ${others.rows.length} current values exist`, r.index);
      }
      checkVersion(others.rows[0], r);
    }
    if (active && others.rows.length === 1 && compareProperties(active.properties, r.properties).kind === "same") {
      await attach(active.id);
      return { ...base, relationId: active.id, outcome: "confirmed", status: "active" };
    }
    // A replacement must start no earlier than what it replaces; an
    // out-of-order (older) replace is refused rather than rewriting the
    // chain, so the supersession chain stays monotonic under concurrency.
    const at = r.validFrom ?? new Date().toISOString();
    for (const o of others.rows) closeAtFor(o, at, r.index);
    for (const o of others.rows) {
      await client.query(
        "UPDATE memory_relations SET status = 'superseded', valid_until = $2, version = version + 1 WHERE id = $1",
        [o.id, at],
      );
    }
    const lineage = Math.max(0, ...others.rows.map((o) => o.version)) + 1;
    const id = await insertRelation(client, ctx.userId, subjectId, r, objectId, "active", at, r.validUntil, lineage);
    for (const o of others.rows) {
      await client.query("UPDATE memory_relations SET superseded_by = $2 WHERE id = $1", [o.id, id]);
    }
    await attach(id);
    return { ...base, relationId: id, outcome: "replaced", status: "active", supersededIds: others.rows.map((o) => o.id) };
  }

  // mode === "add"
  checkVersion(active, r);
  if (active) {
    const cmp = compareProperties(active.properties, r.properties);
    if (cmp.kind === "same") {
      if (status === "active" && r.confidence > active.confidence) {
        await client.query("UPDATE memory_relations SET confidence = $2, version = version + 1 WHERE id = $1", [active.id, r.confidence]);
      }
      await attach(active.id);
      return { ...base, relationId: active.id, outcome: "confirmed", status: "active" };
    }
    if (cmp.kind === "enrich" && status === "active") {
      await client.query(
        "UPDATE memory_relations SET properties = $2, confidence = GREATEST(confidence, $3), version = version + 1 WHERE id = $1",
        [active.id, JSON.stringify(cmp.merged), r.confidence],
      );
      await attach(active.id);
      return { ...base, relationId: active.id, outcome: "enriched", status: "active" };
    }
    // Conflicting values (or a low-trust change): keep the current fact,
    // store the new claim as a proposal for review. A caller that KNOWS
    // it's a change says so with mode "replace". The proposal continues the
    // active fact's version lineage (it is a candidate replacement).
    const id = await insertRelation(client, ctx.userId, subjectId, r, objectId, "proposed", r.validFrom, r.validUntil, active.version + 1);
    await attach(id);
    return {
      ...base, relationId: id, outcome: "proposed", status: "proposed",
      reason: cmp.kind === "conflict"
        ? `conflicts with active relation ${active.id} on: ${cmp.conflictingKeys.join(", ")}`
        : "low-trust change to an active relation is held for review",
    };
  }

  if (status === "proposed") {
    const dup = await client.query<RelationRow>(
      `SELECT * FROM memory_relations WHERE subject_entity_id = $1 AND predicate = $2 AND object_entity_id = $3
         AND status = 'proposed' AND properties = $4::jsonb AND user_id IS NOT DISTINCT FROM $5 LIMIT 1`,
      [subjectId, r.predicate, objectId, JSON.stringify(r.properties), ctx.userId],
    );
    const id = dup.rows[0]?.id ?? (await insertRelation(client, ctx.userId, subjectId, r, objectId, "proposed", r.validFrom, r.validUntil));
    await attach(id);
    return { ...base, relationId: id, outcome: "proposed", status: "proposed", reason: "below the trust threshold for an accepted fact" };
  }

  // A fact that already ended ("worked at Contoso until 2022") is history.
  const historical = isPastDate(r.validUntil);

  // Single-valued predicate (proposal.ts): a second CURRENT value is a
  // contradiction, so it's held for review instead of becoming a second
  // active fact. The caller states what it means with "replace" (a real
  // change) or "correct" (the current value was wrong). History isn't
  // constrained. Serialized by the rel:<subject>:<predicate> lock.
  if (!historical && SINGLE_VALUED_PREDICATES.has(r.predicate)) {
    const current = await client.query<{ name: string; version: number }>(
      `SELECT e.name, r.version FROM memory_relations r JOIN entities e ON e.id = r.object_entity_id
        WHERE r.subject_entity_id = $1 AND r.predicate = $2 AND r.status = 'active' AND r.user_id IS NOT DISTINCT FROM $3`,
      [subjectId, r.predicate, ctx.userId],
    );
    if (current.rows.length) {
      const lineage = Math.max(...current.rows.map((x) => x.version)) + 1;
      const held = await insertRelation(client, ctx.userId, subjectId, r, objectId, "proposed", r.validFrom, r.validUntil, lineage);
      await attach(held);
      return {
        ...base, relationId: held, outcome: "proposed", status: "proposed",
        reason: `${r.predicate} has one current value (${current.rows.map((x) => x.name).join(", ")}); held as a conflict. ` +
          `Use mode "replace" if it changed, or "correct" if the current value is wrong`,
      };
    }
  }

  const id = await insertRelation(client, ctx.userId, subjectId, r, objectId, historical ? "superseded" : "active", r.validFrom, r.validUntil);
  await attach(id);

  const warnings: string[] = [];
  if (!historical) {
    const parallel = await client.query<{ name: string }>(
      `SELECT e.name FROM memory_relations r JOIN entities e ON e.id = r.object_entity_id
        WHERE r.subject_entity_id = $1 AND r.predicate = $2 AND r.status = 'active' AND r.id <> $3
          AND r.user_id IS NOT DISTINCT FROM $4`,
      [subjectId, r.predicate, id, ctx.userId],
    );
    if (parallel.rows.length) {
      warnings.push(
        `possible conflict: also active ${r.predicate} -> ${parallel.rows.map((x) => x.name).join(", ")} (use mode "replace" if this supersedes them)`,
      );
    }
  }
  return {
    ...base, relationId: id,
    outcome: historical ? "recorded_historical" : "created",
    status: historical ? "superseded" : "active",
    warnings: warnings.length ? warnings : undefined,
  };
}

// mode "correct" (item 5): the target was WRONG, not changed. The wrong row
// is kept as 'rejected' with corrected_by -> a new row holding what was
// actually true; valid time reads show the corrected fact for the whole
// period, knownAt still shows what Amy believed before. Contrast "replace"
// (a real-world change: superseded + valid_until + superseded_by).
// Correctable: the current fact, or a standalone historical record (not
// part of a supersession chain - correcting inside a chain would rewrite
// other facts' history; use retract + replace there).
async function applyCorrection(
  client: PoolClient, p: NormalizedProposal, ctx: ProposalContext, r: NormalizedRelation,
  subjectId: string, target: RelationRow | undefined, correctedObjectId: string | null,
  attach: (id: string) => Promise<void>,
): Promise<RelationOutcome> {
  const base = { index: r.index };
  const reject = (reason: string): RelationOutcome => ({ ...base, relationId: null, outcome: "rejected", status: null, reason });
  if (ctx.verdict.authority !== "human") return reject("correct requires a verified human correction");
  if (!target) return reject("no current relation to correct (pass relationId to correct a historical record)");
  checkVersion(target, r);
  if (target.status !== "active" && target.status !== "superseded") return reject(`a ${target.status} relation can't be corrected`);
  if (target.status === "superseded") {
    const pred = await client.query("SELECT 1 FROM memory_relations WHERE superseded_by = $1 AND user_id IS NOT DISTINCT FROM $2 LIMIT 1", [target.id, ctx.userId]);
    if (target.superseded_by || pred.rows.length) {
      return reject("this record is part of a supersession chain; correct it with retract + replace");
    }
  }
  const c = r.correction!;
  const objectId = correctedObjectId ?? target.object_entity_id;
  if (objectId === subjectId) return reject("corrected object is the subject");
  const properties: Record<string, unknown> = { ...target.properties };
  for (const [k, v] of Object.entries(c.properties ?? {})) {
    if (v === null) delete properties[k];
    else properties[k] = v;
  }
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  const validFrom = c.validFrom !== undefined ? c.validFrom : iso(target.valid_from);
  const validUntil = c.validUntil !== undefined ? c.validUntil : iso(target.valid_until);
  if (validFrom && validUntil && validUntil < validFrom) return reject("corrected validUntil is before validFrom");
  if (target.status === "superseded" && !validUntil) return reject("a historical record needs a validUntil");
  if (
    objectId === target.object_entity_id && compareProperties(properties, target.properties).kind === "same" &&
    Object.keys(properties).length === Object.keys(target.properties).length &&
    validFrom === iso(target.valid_from) && validUntil === iso(target.valid_until)
  ) {
    return reject("correction is identical to the current record");
  }
  const newStatus: RelationStatus = target.status === "superseded" || isPastDate(validUntil) ? "superseded" : "active";
  const confidence = Math.max(target.confidence, r.confidence);
  const insert = async () =>
    (await client.query<{ id: string }>(
      `INSERT INTO memory_relations
         (subject_entity_id, predicate, object_entity_id, properties, valid_from, valid_until, confidence, status, version, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [subjectId, r.predicate, objectId, JSON.stringify(properties), validFrom, validUntil, confidence, newStatus, target.version + 1, ctx.userId],
    )).rows[0].id;

  let newId: string;
  if (target.status === "active") {
    // Retire the wrong belief first (frees the one-active-edge slot), then
    // record the corrected one and link them.
    await client.query("UPDATE memory_relations SET status = 'rejected', version = version + 1 WHERE id = $1", [target.id]);
    newId = await insert();
    await client.query("UPDATE memory_relations SET corrected_by = $2 WHERE id = $1", [target.id, newId]);
  } else {
    // Historical record: insert the corrected history, then reject the
    // wrong one in the SAME update that links it (guard v2 exception).
    newId = await insert();
    await client.query(
      "UPDATE memory_relations SET status = 'rejected', corrected_by = $2, version = version + 1 WHERE id = $1",
      [target.id, newId],
    );
  }
  // The correction is evidence for the new row AND the record of why the
  // old one was rejected.
  await attach(newId);
  await attach(target.id);
  return { ...base, relationId: newId, outcome: "corrected", status: newStatus, correctedId: target.id };
}

// --- Reads (no writes; used for verification and, later, WP5) ------------

// Read-only: the same classification the write path uses. `candidates`
// are exact name/alias matches (a single one would resolve); `possible`
// are near-matches that would block creation and require a choice.
export async function resolveEntity(
  pool: Pool, name: string, type: string | null, userId: string | null = null,
): Promise<{ candidates: CandidateContext[]; possible: CandidateContext[] }> {
  const { rows } = await pool.query<{ k: string }>("SELECT memory_name_key($1) AS k", [name]);
  const m = await findMatches(pool, rows[0].k, type, userId);
  return { candidates: m.exact, possible: m.possible };
}

// Three views, explicitly named (see "Time" in the API doc):
//   default   - CURRENT: status = 'active' (plus 'proposed' if asked, and
//               every row carries its status)
//   asOf      - VALID time: what we now believe was true in the world at T
//               (accepted facts, active or ended, whose validity covers T)
//   knownAt   - TRANSACTION time: what Amy believed was current at T
//               (accepted_at <= T < closed_at)
export async function getEntityContext(
  pool: Pool,
  id: string,
  userId: string,
  opts: { asOf?: string | null; knownAt?: string | null; includeProposed?: boolean; limit?: number } = {},
): Promise<{ entity: Record<string, unknown>; view: string; relations: Array<Record<string, unknown>> } | null> {
  const entity = await pool.query(
    "SELECT id, type, name, description, aliases, metadata, created_at, updated_at FROM entities WHERE id = $1",
    [id],
  );
  if (!entity.rows[0]) return null;
  // Another user's self entity is that user's identity: not found for anyone else.
  const selfOf = (entity.rows[0].metadata as Record<string, unknown> | null)?.selfUserId;
  if (selfOf !== undefined && selfOf !== userId) return null;
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  // Only the requesting user's relations (migration 40): entities are
  // shared, relations are not.
  const params: unknown[] = [id, userId];
  let where: string;
  let view: string;
  if (opts.asOf && opts.knownAt) throw new Error("use asOf or knownAt, not both");
  if (opts.asOf) {
    params.push(opts.asOf);
    view = "valid_time";
    where = `r.status IN ('active', 'superseded')
             AND (r.valid_from IS NULL OR r.valid_from <= $3::timestamptz)
             AND (r.valid_until IS NULL OR r.valid_until > $3::timestamptz)`;
  } else if (opts.knownAt) {
    params.push(opts.knownAt);
    view = "transaction_time";
    where = `r.accepted_at <= $3::timestamptz AND (r.closed_at IS NULL OR r.closed_at > $3::timestamptz)`;
  } else {
    view = opts.includeProposed ? "current_with_proposed" : "current";
    where = opts.includeProposed ? `r.status IN ('active', 'proposed')` : `r.status = 'active'`;
  }
  params.push(limit);
  const { rows } = await pool.query(
    `SELECT r.id, r.predicate, r.properties, r.status, r.confidence,
            r.valid_from AS "validFrom", r.valid_until AS "validUntil",
            r.accepted_at AS "acceptedAt", r.closed_at AS "closedAt", r.version,
            r.superseded_by AS "supersededBy", r.corrected_by AS "correctedBy",
            CASE WHEN r.subject_entity_id = $1 THEN 'out' ELSE 'in' END AS direction,
            other.id AS "otherId", other.name AS "otherName", other.type AS "otherType",
            (SELECT count(*) FROM memory_relation_sources s WHERE s.relation_id = r.id)::int AS "sourceCount"
       FROM memory_relations r
       JOIN entities other ON other.id = CASE WHEN r.subject_entity_id = $1 THEN r.object_entity_id ELSE r.subject_entity_id END
      WHERE (r.subject_entity_id = $1 OR r.object_entity_id = $1) AND r.user_id = $2 AND ${where}
      ORDER BY r.updated_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return { entity: entity.rows[0], view, relations: rows };
}
