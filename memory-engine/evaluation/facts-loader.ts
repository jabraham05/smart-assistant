// Loads the corpus's facts into the throwaway relation store THROUGH THE
// REAL WRITE API (submitProposal), replaying each fact at the moment it
// was recorded, so status-, time- and relationship-aware retrieval is
// scored against what the production write path actually stores - never
// against the fixture's own labels.
//
// Replay rules (all deterministic, all reported in the run file):
//  - Facts are proposed in recordedAt order (ties by id) by the agent-service
//    caller, acting for the fact's user, citing the memory_entries row of
//    its first source turn: a user turn is a "conversation" source, an
//    assistant turn a "tool_observation"; correct/retract are
//    "human_correction" (verified against the cited user turn).
//  - Entity types: the corpus names entities without types, and the write
//    API only creates typed entities. Every named entity is created first
//    with one harness type ("thing"); a near-name resolution request is
//    answered "new", because every distinct corpus name IS a distinct
//    entity. Retrieval never reads entity types.
//  - Timestamps: a live write happens when the turn is recorded. Every
//    timestamp the load itself stamps ("now": accepted_at, closed_at,
//    created_at/updated_at, and replace/end valid times defaulted to now)
//    is rewritten to the fact's recordedAt, with triggers bypassed (admin
//    connection, throwaway database only).
//  - Extra provenance: further source turns and restatements are attached
//    to the fact's row as conversation sources (provenance only; a second
//    proposal could change status, which the fixture doesn't describe).
//  - Facts asserted only by an ungrounded assistant turn are NOT loaded:
//    production never treats an ungrounded reply as a source.
//  - Every resulting status is compared with facts.json; a mismatch is
//    reported, never silently accepted.
import type pg from "pg";
import { CALLER_POLICIES, type Caller } from "../src/memory/auth.js";
import type { MessageLookup } from "../src/memory/provenance.js";
import { submitProposal, type ProposalResponse } from "../src/memory/service.js";
import type { Corpus, Fact } from "./corpus.js";

export const HARNESS_ENTITY_TYPE = "thing";
const agent: Caller = { name: "agent-service", policy: CALLER_POLICIES["agent-service"] };

export interface LoadedFacts {
  relationOfFact: Map<string, string>; // fact id -> memory_relations.id
  factOfRelation: Map<string, string>;
  skipped: Array<{ fact: string; reason: string }>;
  mismatches: Array<{ fact: string; expected: string; actual: string | null; detail?: string }>;
  adjustments: Array<{ fact: string; adjustment: string }>;
  proposals: number;
}

// Throwaway database only: an admin transaction with triggers bypassed.
async function asReplica(research: pg.Pool, work: (c: pg.PoolClient) => Promise<unknown>): Promise<void> {
  const client = await research.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await work(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

const isSelf = (name: string) => name === "me";

function entityNames(f: Fact): string[] {
  const r = f.relation;
  const out = [r.subject, r.object];
  const c = r.correction as { object?: unknown } | undefined;
  if (typeof c?.object === "string") out.push(c.object);
  return out.filter((n) => !isSelf(n));
}

export async function loadFacts(
  corpus: Corpus,
  research: pg.Pool,
  lookup: MessageLookup,
  rowOfTurn: Map<string, number>,
  loadStartedAt: Date,
): Promise<LoadedFacts> {
  const out: LoadedFacts = { relationOfFact: new Map(), factOfRelation: new Map(), skipped: [], mismatches: [], adjustments: [], proposals: 0 };
  const facts = [...corpus.facts].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id));

  const sourceFor = (f: Fact) => {
    const t = corpus.turnById.get(f.sourceTurns[0])!;
    const messageRef = String(rowOfTurn.get(t.id)!);
    if (f.relation.mode === "correct" || f.relation.mode === "retract") {
      return { type: "human_correction", ref: t.session, messageRef, excerpt: t.content };
    }
    return { type: t.role === "assistant" ? "tool_observation" : "conversation", ref: t.session, messageRef };
  };
  const propose = async (f: Fact, body: Record<string, unknown>): Promise<ProposalResponse> => {
    out.proposals++;
    return submitProposal(research, lookup, agent, f.user, body);
  };

  // Every "now" the write path stamped during this fact's proposals becomes
  // the fact's recordedAt (fixture dates all precede the load).
  const replayTimestamps = (f: Fact) => asReplica(research, async (c) => {
    for (const col of ["valid_from", "valid_until", "accepted_at", "closed_at", "created_at", "updated_at"]) {
      await c.query(`UPDATE memory_relations SET ${col} = $1 WHERE ${col} >= $2`, [f.recordedAt, loadStartedAt]);
    }
    await c.query("UPDATE entities SET created_at = $1, updated_at = $1 WHERE created_at >= $2", [f.recordedAt, loadStartedAt]);
  });

  // 1. Entities, typed and created once each (per first mention).
  const created = new Set<string>();
  for (const f of facts) {
    if (skipReason(corpus, f)) continue;
    for (const name of entityNames(f)) {
      if (created.has(name)) continue;
      created.add(name);
      let res = await propose(f, { source: sourceFor(f), entities: [{ name, type: HARNESS_ENTITY_TYPE }] });
      let e = res.entities[0];
      if (e.outcome === "needs_resolution" || e.outcome === "ambiguous") {
        // Answer exactly the request the engine recorded, with "new".
        const requestId = (e as { resolution?: { requestId: string } }).resolution!.requestId;
        res = await propose(f, { source: sourceFor(f), entities: [{ name, type: HARNESS_ENTITY_TYPE, resolution: { requestId, choose: "new" } }] });
        e = res.entities[0];
      }
      if (e.outcome !== "created" && e.outcome !== "resolved") {
        throw new Error(`fact loader: entity "${name}" (${f.id}) was not created: ${e.outcome} ${e.reason ?? ""}`);
      }
      await replayTimestamps(f);
    }
  }

  // 2. Facts, in recorded order.
  for (const f of facts) {
    const skip = skipReason(corpus, f);
    if (skip) {
      out.skipped.push({ fact: f.id, reason: skip });
      continue;
    }
    const r = f.relation;
    const rel: Record<string, unknown> = {
      subject: isSelf(r.subject) ? { self: true } : r.subject,
      predicate: r.predicate,
      object: isSelf(r.object) ? { self: true } : r.object,
      mode: r.mode,
    };
    if (r.properties) rel.properties = r.properties;
    if (r.validFrom) rel.validFrom = r.validFrom;
    if (r.validUntil) rel.validUntil = r.validUntil;
    if (r.correction) rel.correction = r.correction;
    if (r.target && r.mode !== "replace") {
      const target = out.relationOfFact.get(r.target);
      if (!target) throw new Error(`fact loader: ${f.id} targets ${r.target}, which was not loaded`);
      rel.relationId = target;
    }
    const res = await propose(f, { source: sourceFor(f), relations: [rel] });
    const o = res.relations[0];
    await replayTimestamps(f);
    if (!o || !o.relationId) {
      out.mismatches.push({ fact: f.id, expected: f.status, actual: null, detail: `${o?.outcome ?? res.status}: ${o?.reason ?? res.sourceNote ?? ""}` });
      continue;
    }
    // The write path judges "already ended" against the real clock. A fact
    // whose end was still in the future when it was recorded was a current
    // fact for a live write at that time: store it as that write would have.
    if (o.outcome === "recorded_historical" && r.validUntil && Date.parse(r.validUntil) > Date.parse(f.recordedAt)) {
      await asReplica(research, (c) => c.query("UPDATE memory_relations SET status = 'active', closed_at = NULL WHERE id = $1", [o.relationId]));
      out.adjustments.push({ fact: f.id, adjustment: "stored as active: validUntil was still in the future at recordedAt" });
    }
    // A retraction is an operation on its target, not a fact row.
    if (r.mode === "retract") continue;
    out.relationOfFact.set(f.id, o.relationId);
    out.factOfRelation.set(o.relationId, f.id);
    // Further evidence for the same fact: provenance rows only.
    const extra = [...f.sourceTurns.slice(1), ...(f.restatedIn ?? [])];
    for (const tid of extra) {
      const t = corpus.turnById.get(tid)!;
      await research.query(
        `INSERT INTO memory_relation_sources (relation_id, source_type, source_table, source_ref, message_ref)
         VALUES ($1, 'conversation', 'memory_entries', $2, $3) ON CONFLICT DO NOTHING`,
        [o.relationId, t.session, String(rowOfTurn.get(tid)!)],
      );
    }
  }

  // 3. Final statuses vs the fixture.
  for (const f of facts) {
    const id = out.relationOfFact.get(f.id);
    if (!id) continue;
    const row = await research.query<{ status: string }>("SELECT status FROM memory_relations WHERE id = $1", [id]);
    const actual = row.rows[0]?.status ?? null;
    if (actual !== f.status) out.mismatches.push({ fact: f.id, expected: f.status, actual });
  }
  return out;
}

export function skipReason(corpus: Corpus, f: Fact): string | null {
  const first = corpus.turnById.get(f.sourceTurns[0]);
  if (first?.grounding === "ungrounded") return "only source is an ungrounded assistant reply; production never uses one as a source";
  return null;
}
