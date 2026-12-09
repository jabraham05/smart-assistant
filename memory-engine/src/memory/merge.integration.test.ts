// WP3 item 4: human-approved entity merge. Independent suite (own database,
// own fixtures). Placeholder names only.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { Pool } from "pg";
import { CALLER_POLICIES, type Caller } from "./auth.js";
import { MergeRefusedError, submitMerge, type MergeResponse } from "./merge.js";
import { ProposalError } from "./proposal.js";
import type { StoredMessage } from "./provenance.js";
import { memoryRouter } from "./routes.js";
import { IdempotencyConflictError, SourceNotAllowedError, getEntityContext, resolveEntity, submitProposal, type ProposalResponse } from "./service.js";

const port = process.env.MEMORY_TEST_PG_PORT;
const skip = !port && "MEMORY_TEST_PG_PORT not set (run scripts/test-memory-service.sh)";
const agent: Caller = { name: "agent-service", policy: CALLER_POLICIES["agent-service"] };
const knowledge: Caller = { name: "knowledge-engine", policy: CALLER_POLICIES["knowledge-engine"] };
const ui: Caller = { name: "chat-ui", policy: CALLER_POLICIES["chat-ui"] };
const USER = "m1";

describe("WP3 human-approved entity merge (integration)", { skip }, () => {
  let pool: Pool;
  before(() => {
    pool = new Pool({ host: "127.0.0.1", port: Number(port), database: "research_merge", user: "assistant", password: "test", max: 20 });
  });
  after(async () => {
    await pool?.end();
  });

  const messages = new Map<number, StoredMessage>();
  let nextId = 70_000;
  const say = (content: string, user = USER) => {
    const id = nextId++;
    messages.set(id, { role: "user", userId: user, sessionId: "amy-main", content });
    return String(id);
  };
  const lookup = async (id: number) => messages.get(id) ?? null;
  const conv = (content = "(turn)") => ({ type: "conversation", ref: "amy-main", messageRef: say(content) });
  const fix = (content = "Those are the same, merge them.", user = USER) => ({ type: "human_correction", ref: "amy-main", messageRef: say(content, user) });
  const propose = (body: Record<string, unknown>, user = USER): Promise<ProposalResponse> => submitProposal(pool, lookup, agent, user, body);
  const merge = (sourceEntityId: string, targetEntityId: string, o: { source?: unknown; key?: string; caller?: Caller; user?: string } = {}): Promise<MergeResponse> =>
    submitMerge(pool, lookup, o.caller ?? agent, o.user ?? USER, {
      sourceEntityId, targetEntityId, source: o.source ?? fix(), ...(o.key ? { idempotencyKey: o.key } : {}),
    });
  // Legacy-style duplicates are inserted directly: the WP3 write path
  // itself won't create a near-duplicate without a resolution.
  const entity = async (name: string, type = "organization") =>
    (await pool.query<{ id: string }>("INSERT INTO entities (type, name) VALUES ($1, $2) RETURNING id", [type, name])).rows[0].id;
  const ent = async (id: string) =>
    (await pool.query<{ name: string; aliases: string[]; merged_into: string | null; merged_at: Date | null }>(
      "SELECT name, aliases, merged_into, merged_at FROM entities WHERE id = $1", [id])).rows[0];
  const refs = async (id: string) =>
    Number((await pool.query("SELECT count(*) n FROM memory_relations WHERE subject_entity_id = $1 OR object_entity_id = $1", [id])).rows[0].n);
  const refusal = (status: number, re: RegExp) => (e: unknown) =>
    e instanceof MergeRefusedError && e.httpStatus === status && re.test(e.response.reason ?? "");

  test("merge moves every relation (history included), keeps the source identity, redirects, and audits", async () => {
    const keep = await entity("Litware");
    const dup = await entity("Litware Inc");
    const job = await propose({ source: conv(), relations: [{ subject: "me", predicate: "works_at", object: { id: dup }, properties: { role: "Analyst" } }] });
    const old = await propose({ source: conv(), relations: [{ subject: { id: dup }, predicate: "located_in", object: { name: "Riverton", type: "place" }, validFrom: "2020-01-01", validUntil: "2022-01-01" }] });
    const self = job.entities.find((e) => e.ref === "self")!.entityId!;
    const histId = old.relations[0].relationId!;

    const res = await merge(dup, keep);
    assert.equal(res.status, "merged");
    assert.deepEqual(new Set(res.movedRelationIds), new Set([job.relations[0].relationId, histId]));
    assert.deepEqual(res.movedAliases, ["litware inc"]);

    assert.equal(await refs(dup), 0, "nothing points at the merged entity any more");
    const hist = (await pool.query("SELECT subject_entity_id, status, valid_until FROM memory_relations WHERE id = $1", [histId])).rows[0];
    assert.equal(hist.subject_entity_id, keep);
    assert.equal(hist.status, "superseded", "history moves as history");

    const src = await ent(dup);
    assert.equal(src.name, "Litware Inc", "the source keeps its identity");
    assert.equal(src.merged_into, keep);
    const rec = (await pool.query("SELECT * FROM memory_entity_merges WHERE source_entity_id = $1", [dup])).rows[0];
    assert.equal(rec.target_entity_id, keep);
    assert.equal(rec.source_snapshot.name, "Litware Inc");
    assert.equal(rec.write_log_id, res.writeLogId);
    const logRow = (await pool.query("SELECT status, caller, user_id, source_verification FROM memory_write_log WHERE id = $1", [res.writeLogId])).rows[0];
    assert.deepEqual(logRow, { status: "applied", caller: "agent-service", user_id: USER, source_verification: "verified_user" });
    const outbox = (await pool.query<{ entity_id: string }>("SELECT entity_id FROM memory_outbox WHERE write_log_id = $1", [res.writeLogId])).rows.map((r) => r.entity_id);
    for (const id of [keep, dup, self]) assert.ok(outbox.includes(id));

    // Reads and writes now land on the survivor.
    const byName = await propose({ source: conv(), entities: [{ name: "Litware Inc", type: "organization" }] });
    assert.equal(byName.entities[0].entityId, keep);
    assert.equal(byName.entities[0].matchedBy, "alias");
    const byId = await propose({ source: conv(), relations: [{ subject: "me", predicate: "admires", object: { id: dup } }] });
    assert.equal(byId.entities.find((e) => e.ref.includes(dup))!.entityId, keep);
    assert.equal((await resolveEntity(pool, "Litware Inc", "organization", USER)).candidates.length, 1);
    const ctx = await getEntityContext(pool, keep, {});
    assert.ok(ctx!.relations.some((r) => r.predicate === "works_at"));
  });

  test("never without verified human authority (every refusal audited, nothing changed)", async () => {
    const a = await entity("Wingtip");
    const b = await entity("Wingtip Toys");
    await assert.rejects(() => merge(b, a, { source: conv("same thing") }), ProposalError, "plain conversation isn't a correction");
    await assert.rejects(() => merge(b, a, { source: { type: "model_inference", ref: "x" } }), ProposalError);
    await assert.rejects(() => merge(b, a, { caller: knowledge, user: null as unknown as string }), SourceNotAllowedError);
    await assert.rejects(
      () => merge(b, a, { source: { type: "human_correction", ref: "amy-main", messageRef: say("thanks!"), excerpt: "merge Wingtip Toys into Wingtip" } }),
      refusal(403, /./), "a fabricated quote is not human authority");
    await assert.rejects(() => merge(b, a, { source: { type: "human_correction", ref: "amy-main" } }), refusal(403, /./), "a correction with no message to verify");
    await assert.rejects(() => merge(b, a, { source: fix("merge them", "someone-else") }), refusal(403, /./), "another user's message");
    assert.equal((await ent(b)).merged_into, null);
    assert.ok(Number((await pool.query(
      "SELECT count(*) n FROM memory_write_log WHERE status = 'rejected' AND request->>'sourceEntityId' = $1", [b])).rows[0].n) >= 3, "refusals are audited");

    const viaUi = await merge(b, a, { caller: ui, source: { type: "human_correction", ref: "amy-lab", excerpt: "merged in Amy Lab" } });
    assert.equal(viaUi.status, "merged", "a logged-in human UI action is human authority");
    assert.equal(viaUi.sourceVerification, "human_ui");
  });

  test("transfer conflicts refuse the WHOLE merge and list every conflict", async () => {
    const a = await entity("Blue Yonder");
    const b = await entity("Blue Yonder Airlines");
    await propose({ source: conv(), relations: [{ subject: { id: a }, predicate: "based_in", object: { name: "Lakeport", type: "place" } }] });
    const dupFact = await propose({ source: conv(), relations: [{ subject: { id: b }, predicate: "based_in", object: "Lakeport" }] });
    const between = await propose({ source: conv(), relations: [{ subject: { id: b }, predicate: "subsidiary_of", object: { id: a } }] });
    const ok = await propose({ source: conv(), relations: [{ subject: "me", predicate: "flew_with", object: { id: b } }] });

    const err = await merge(b, a).then(() => null, (e: unknown) => e as MergeRefusedError);
    assert.ok(err instanceof MergeRefusedError && err.httpStatus === 409);
    const ids = err.response.conflicts!.map((c) => c.relationId).sort();
    assert.deepEqual(ids, [dupFact.relations[0].relationId!, between.relations[0].relationId!].sort());
    assert.equal(err.response.status, "rejected");
    // Nothing moved - not even the transferable relation.
    const okRow = (await pool.query("SELECT object_entity_id FROM memory_relations WHERE id = $1", [ok.relations[0].relationId])).rows[0];
    assert.equal(okRow.object_entity_id, b);
    assert.equal((await ent(b)).merged_into, null);
    assert.equal(Number((await pool.query("SELECT count(*) n FROM memory_entity_merges WHERE source_entity_id = $1", [b])).rows[0].n), 0);

    // Resolve the conflicts the human way (retract), then the merge succeeds.
    for (const [s, p, o] of [[b, "based_in", "Lakeport"], [b, "subsidiary_of", a]] as const) {
      const r = await propose({ source: fix("that's a duplicate"), relations: [{ subject: { id: s }, predicate: p, object: p === "based_in" ? o : { id: o }, mode: "retract" }] });
      assert.equal(r.relations[0].outcome, "retracted");
    }
    const retried = await merge(b, a).then(() => null, (e: unknown) => e as MergeRefusedError);
    assert.ok(retried, "the retracted self-edge still exists as history and still conflicts");
    assert.deepEqual(retried!.response.conflicts!.map((c) => c.relationId), [between.relations[0].relationId]);
  });

  test("entity rules: self, other users, types, already-merged, flat redirects", async () => {
    const self = (await propose({ source: conv("hi"), entities: [{ self: true }] })).entities[0].entityId!;
    const dupMe = await entity("Alex Rivera", "person");
    await assert.rejects(() => merge(self, dupMe), refusal(422, /own entity can't be merged away/));
    const res = await merge(dupMe, self, { source: fix("That Alex Rivera is me.") });
    assert.equal(res.status, "merged", "a duplicate of the user can be merged INTO the user");
    assert.ok((await ent(self)).aliases.includes("alex rivera"));

    const otherSelf = (await propose({ source: { type: "conversation", ref: "amy-main", messageRef: say("hi", "m2") }, entities: [{ self: true }] }, "m2")).entities[0].entityId!;
    const p2 = await entity("Jamie Doe", "person");
    await assert.rejects(() => merge(p2, otherSelf), refusal(403, /another user's own entity/));

    const org = await entity("Tailspin");
    await assert.rejects(() => merge(p2, org), refusal(422, /can't merge a person into a organization/));
    await assert.rejects(() => merge(dupMe, self), refusal(409, /already merged/));
    await assert.rejects(() => merge(org, dupMe), refusal(409, /target entity was merged/));
    await assert.rejects(() => merge("00000000-0000-4000-8000-000000000001", org), refusal(404, /source entity not found/));

    const e1 = await entity("Northgate");
    const e2 = await entity("Northgate Ltd");
    const e3 = await entity("Northgate Holdings");
    await merge(e1, e2);
    await merge(e2, e3);
    assert.equal((await ent(e1)).merged_into, e3, "redirects stay one hop");
    assert.deepEqual(new Set((await ent(e3)).aliases), new Set(["northgate ltd", "northgate"]));
  });

  test("idempotent: a retry replays the merge or the same refusal", async () => {
    const a = await entity("Fineview");
    const b = await entity("Fineview School");
    const src = fix();
    const first = await merge(b, a, { key: "merge-1", source: src });
    const again = await merge(b, a, { key: "merge-1", source: src });
    assert.equal(again.replayed, true);
    assert.equal(again.mergeId, first.mergeId);
    assert.equal(Number((await pool.query("SELECT count(*) n FROM memory_entity_merges WHERE source_entity_id = $1", [b])).rows[0].n), 1);
    await assert.rejects(() => merge(b, a, { key: "merge-1" }), IdempotencyConflictError, "same key, different request");

    const src2 = fix();
    await assert.rejects(() => merge(a, b, { key: "merge-2", source: src2 }), refusal(409, /target entity was merged/));
    await assert.rejects(() => merge(a, b, { key: "merge-2", source: src2 }),
      (e: unknown) => e instanceof MergeRefusedError && e.httpStatus === 409 && e.response.replayed === true);
  });

  test("the database refuses relation re-pointing outside a merge", async () => {
    const a = await entity("Margie Travel");
    const b = await entity("Margies Travel");
    const c = await entity("Some Other Org");
    const r = await propose({ source: conv(), relations: [{ subject: { id: b }, predicate: "partner_of", object: { id: c } }] });
    const id = r.relations[0].relationId!;
    await assert.rejects(pool.query("UPDATE memory_relations SET subject_entity_id = $2 WHERE id = $1", [id, a]), { code: "23514" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Merge settings for a DIFFERENT pair don't unlock this row.
      await client.query("SELECT set_config('memory.merge_from', $1, true), set_config('memory.merge_into', $2, true)", [c, a]);
      await assert.rejects(client.query("UPDATE memory_relations SET subject_entity_id = $2 WHERE id = $1", [id, a]), { code: "23514" });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  test("a merge racing proposals that reference the source by id leaves nothing on the source", async () => {
    const a = await entity("Coho Winery");
    const b = await entity("Coho Vineyard Winery");
    const writes = ["likes", "visited", "recommends", "reviewed", "follows"].map((p) =>
      propose({ source: conv(), relations: [{ subject: "me", predicate: p, object: { id: b } }] }));
    const [m] = await Promise.all([merge(b, a), ...writes]);
    assert.equal(m.status, "merged");
    assert.equal(await refs(b), 0);
    assert.equal(Number((await pool.query("SELECT count(*) n FROM memory_relations WHERE object_entity_id = $1", [a])).rows[0].n), 5);
  });

  test("HTTP: 200 merged, 403 without human authority, 409 conflicts", async () => {
    const a = await entity("Relecloud");
    const b = await entity("Relecloud Labs");
    const c = await entity("Relecloud Systems");
    await propose({ source: conv(), relations: [{ subject: { id: c }, predicate: "spun_off", object: { id: a } }] });
    const secret = "test-secret-agent-merge-0001";
    const app = express();
    app.use(express.json());
    app.use("/memory", memoryRouter({ getPool: () => pool, lookupMessage: lookup, tokens: new Map([[secret, "agent-service"]]), actingUsers: new Set([USER]) }));
    const server = app.listen(0);
    const post = (body: unknown) =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/memory/entities/merge`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "x-amy-user-id": USER },
        body: JSON.stringify(body),
      });
    try {
      assert.equal((await post({ sourceEntityId: b, targetEntityId: a, source: { type: "human_correction", ref: "amy-main" } })).status, 403);
      assert.equal((await post({ sourceEntityId: b, targetEntityId: a, source: conv() })).status, 400);
      assert.equal((await post({ sourceEntityId: c, targetEntityId: a, source: fix() })).status, 409);
      const ok = await post({ sourceEntityId: b, targetEntityId: a, source: fix() });
      assert.equal(ok.status, 200);
      assert.equal(((await ok.json()) as MergeResponse).status, "merged");
    } finally {
      server.close();
    }
  });
});
