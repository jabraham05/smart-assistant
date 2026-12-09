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
  // The source a logged-in human UI (Amy Lab) records with its action.
  const lab = (note = "merged in Amy Lab") => ({ type: "human_correction", ref: "amy-lab", excerpt: note });
  const propose = (body: Record<string, unknown>, user = USER): Promise<ProposalResponse> => submitProposal(pool, lookup, agent, user, body);
  // Merges come from the human UI caller by default.
  const merge = (sourceEntityId: string, targetEntityId: string, o: { source?: unknown; key?: string; caller?: Caller; user?: string } = {}): Promise<MergeResponse> =>
    submitMerge(pool, lookup, o.caller ?? ui, o.user ?? USER, {
      sourceEntityId, targetEntityId, source: o.source ?? lab(), ...(o.key ? { idempotencyKey: o.key } : {}),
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
    assert.deepEqual(logRow, { status: "applied", caller: "chat-ui", user_id: USER, source_verification: "human_ui" });
    const outbox = (await pool.query<{ entity_id: string }>("SELECT entity_id FROM memory_outbox WHERE write_log_id = $1", [res.writeLogId])).rows.map((r) => r.entity_id);
    for (const id of [keep, dup, self]) assert.ok(outbox.includes(id));

    // Reads and writes now land on the survivor.
    const byName = await propose({ source: conv(), entities: [{ name: "Litware Inc", type: "organization" }] });
    assert.equal(byName.entities[0].entityId, keep);
    assert.equal(byName.entities[0].matchedBy, "alias");
    const byId = await propose({ source: conv(), relations: [{ subject: "me", predicate: "admires", object: { id: dup } }] });
    assert.equal(byId.entities.find((e) => e.ref.includes(dup))!.entityId, keep);
    assert.equal((await resolveEntity(pool, "Litware Inc", "organization", USER)).candidates.length, 1);
    const ctx = await getEntityContext(pool, keep, USER, {});
    assert.ok(ctx!.relations.some((r) => r.predicate === "works_at"));
  });

  test("authority is the authenticated human-UI caller, never the request body", async () => {
    const a = await entity("Wingtip");
    const b = await entity("Wingtip Toys");
    const auditedRefusals = async () => Number((await pool.query(
      "SELECT count(*) n FROM memory_write_log WHERE status = 'rejected' AND request->>'sourceEntityId' = $1", [b])).rows[0].n);

    await assert.rejects(() => merge(b, a, { source: conv("same thing") }), ProposalError, "plain conversation isn't a correction");
    await assert.rejects(() => merge(b, a, { source: { type: "model_inference", ref: "x" } }), ProposalError);
    await assert.rejects(() => merge(b, a, { caller: knowledge, user: null as unknown as string }), SourceNotAllowedError);
    // agent-service is refused EVEN with a perfectly verified user message
    // that asks for the merge: the body's source declaration grants nothing.
    await assert.rejects(() => merge(b, a, { caller: agent, source: fix("Wingtip Toys and Wingtip are the same company - merge them.") }),
      refusal(403, /authenticated human UI caller/));
    await assert.rejects(() => merge(b, a, { caller: agent, source: { type: "human_correction", ref: "amy-lab", excerpt: "merged in Amy Lab" } }),
      refusal(403, /authenticated human UI caller/), "claiming to be the UI in the body doesn't make it so");
    await assert.rejects(
      () => merge(b, a, { caller: agent, source: { type: "human_correction", ref: "amy-main", messageRef: say("thanks!"), excerpt: "merge Wingtip Toys into Wingtip" } }),
      refusal(403, /./));
    assert.equal((await ent(b)).merged_into, null);
    assert.equal(await auditedRefusals(), 3, "every authenticated refusal is audited");

    const viaUi = await merge(b, a);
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
    const res = await merge(dupMe, self, { source: lab("That Alex Rivera is me.") });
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
    const src = lab("merge-1");
    const first = await merge(b, a, { key: "merge-1", source: src });
    const again = await merge(b, a, { key: "merge-1", source: src });
    assert.equal(again.replayed, true);
    assert.equal(again.mergeId, first.mergeId);
    assert.equal(Number((await pool.query("SELECT count(*) n FROM memory_entity_merges WHERE source_entity_id = $1", [b])).rows[0].n), 1);
    await assert.rejects(() => merge(b, a, { key: "merge-1" }), IdempotencyConflictError, "same key, different request");

    const src2 = lab("merge-2");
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

  test("check 1: opposing and chained merges racing id/name proposals never deadlock", async () => {
    for (let round = 0; round < 6; round++) {
      const a = await entity(`Quillon${round}`);
      const b = await entity(`Quillon${round} Partners`);
      const c = await entity(`Quillon${round} Holdings`);
      const ops: Array<Promise<unknown>> = [
        merge(a, b), merge(b, a), merge(c, a), merge(c, b), merge(b, c),
        propose({ source: conv(), relations: [{ subject: "me", predicate: "invests_in", object: { id: a } }] }),
        propose({ source: conv(), relations: [{ subject: { id: b }, predicate: "audits", object: { id: c } }] }),
        propose({ source: conv(), entities: [{ name: `Quillon${round} Partners`, type: "organization" }] }),
      ];
      const results = await Promise.allSettled(ops);
      for (const r of results) {
        if (r.status === "rejected") {
          assert.ok(r.reason instanceof MergeRefusedError, `round ${round}: unexpected ${(r.reason as Error).message} (${(r.reason as { code?: string }).code})`);
        }
      }
      const merged = (await pool.query<{ id: string }>(
        "SELECT id FROM entities WHERE id = ANY($1::uuid[]) AND merged_into IS NOT NULL", [[a, b, c]])).rows.map((r) => r.id);
      for (const id of merged) assert.equal(await refs(id), 0, "nothing left on a merged entity");
      assert.equal(Number((await pool.query(
        "SELECT count(*) n FROM entities e JOIN entities t ON t.id = e.merged_into WHERE t.merged_into IS NOT NULL")).rows[0].n), 0,
        "redirects stay one hop");
    }
  });

  test("check 2: a merged-away entity can't receive relations, even by direct SQL", async () => {
    const a = await entity("Southridge Video");
    const b = await entity("Southridge Video Inc");
    const other = await entity("Contoso Retail");
    await merge(b, a);
    await assert.rejects(pool.query(
      "INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id) VALUES ($1, 'supplies', $2)", [other, b]), { code: "23514" });
    await assert.rejects(pool.query(
      "INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id) VALUES ($1, 'supplies', $2)", [b, other]), { code: "23514" });
    // Through the engine, the old id lands on the survivor - for relations and aliases alike.
    const r = await propose({ source: conv(), relations: [{ subject: { id: other }, predicate: "supplies", object: { id: b } }] });
    assert.equal(r.relations[0].outcome, "created");
    assert.equal(await refs(b), 0);
    const al = await propose({ source: conv("Southridge is also called SRV"), entities: [{ id: b, aliases: ["SRV"] }] });
    assert.equal(al.entities[0].entityId, a);
    assert.equal(al.entities[0].redirectedFrom, b);
  });

  test("checks 2+7: a stale candidate selection resolves to the survivor and can't cross users or callers", async () => {
    const labs = await entity("Adatum Labs");
    const research = await entity("Adatum Research");
    const ask = await propose({ source: conv(), relations: [{ subject: "me", predicate: "consults_for", object: { name: "Adatum", type: "organization" } }] });
    const t = ask.entities.find((e) => e.ref.includes("adatum"))!;
    assert.equal(t.outcome, "needs_resolution");
    assert.deepEqual(new Set(t.candidates), new Set([labs, research]));
    const requestId = t.resolution!.requestId;
    await merge(research, labs);

    const pick = (choose: string, user = USER, caller: Caller = agent) =>
      submitProposal(pool, lookup, caller, user, {
        source: caller === agent ? { type: "conversation", ref: "amy-main", messageRef: say("(pick)", user) } : { type: "document", ref: "doc-1" },
        relations: [{ subject: caller === agent ? "me" : { id: labs }, predicate: "consults_for", object: { name: "Adatum", type: "organization", resolution: { requestId, choose } } }],
      }, );
    const otherUser = await pick(research, "m2");
    assert.match(otherUser.entities.find((e) => e.ref.includes("adatum"))!.reason!, /different caller or user/);
    const otherCaller = await submitProposal(pool, lookup, knowledge, null, {
      source: { type: "document", ref: "doc-1" },
      entities: [{ name: "Adatum", type: "organization", resolution: { requestId, choose: research } }],
    });
    assert.match(otherCaller.entities[0].reason!, /different caller or user/);

    const stale = await pick(research);
    const resolved = stale.entities.find((e) => e.ref.includes("adatum"))!;
    assert.equal(resolved.entityId, labs, "the merged-away candidate resolves to the survivor");
    assert.equal(resolved.redirectedFrom, research);
    assert.equal(stale.relations[0].outcome, "created");
    assert.equal(await refs(research), 0);
  });

  test("check 4: a database failure mid-merge rolls back transfers, aliases, redirect, record and outbox together", async () => {
    const a = await entity("Trey Research");
    const b = await entity("Trey Research Group Labs");
    const rel = await propose({ source: conv(), relations: [{ subject: "me", predicate: "funds", object: { id: b } }] });
    // Make the LAST write of the merge (the outbox) fail for this entity.
    await pool.query(`CREATE OR REPLACE FUNCTION test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN IF NEW.entity_id = '${b}'::uuid AND NEW.reason = 'merged' THEN
        RAISE EXCEPTION 'injected failure' USING ERRCODE = 'check_violation'; END IF; RETURN NEW; END $f$`);
    await pool.query("CREATE TRIGGER test_fail_outbox_trg BEFORE INSERT ON memory_outbox FOR EACH ROW EXECUTE FUNCTION test_fail_outbox()");
    try {
      const err = await merge(b, a).then(() => null, (e: unknown) => e);
      assert.ok(err instanceof MergeRefusedError && err.httpStatus === 409 && /rolled back by the database/.test(err.response.reason!), String(err));
      assert.equal((await pool.query("SELECT object_entity_id FROM memory_relations WHERE id = $1", [rel.relations[0].relationId])).rows[0].object_entity_id, b);
      assert.deepEqual((await ent(a)).aliases, []);
      assert.equal((await ent(b)).merged_into, null);
      assert.equal(Number((await pool.query("SELECT count(*) n FROM memory_entity_merges WHERE source_entity_id = $1", [b])).rows[0].n), 0);
      const logged = (await pool.query("SELECT status, rolled_back, id FROM memory_write_log WHERE id = $1", [err.response.writeLogId])).rows[0];
      assert.deepEqual([logged.status, logged.rolled_back], ["rejected", true], "the failure is audited");
      assert.equal(Number((await pool.query("SELECT count(*) n FROM memory_outbox WHERE write_log_id = $1", [logged.id])).rows[0].n), 0);
    } finally {
      await pool.query("DROP TRIGGER test_fail_outbox_trg ON memory_outbox");
      await pool.query("DROP FUNCTION test_fail_outbox()");
    }
    assert.equal((await merge(b, a)).status, "merged", "and the same merge succeeds once the fault is gone");
  });

  test("single-valued predicates: a merge can't leave the survivor with two current values", async () => {
    const keep = await entity("Kim Abara", "person");
    const dup = await entity("Kim A. Abara", "person");
    await propose({ source: conv(), relations: [{ subject: { id: keep }, predicate: "lives_in", object: { name: "Harbourside", type: "place" } }] });
    const other = await propose({ source: conv(), relations: [{ subject: { id: dup }, predicate: "lives_in", object: { name: "Hillcrest", type: "place" } }] });
    const err = await merge(dup, keep).then(() => null, (e: unknown) => e as MergeRefusedError);
    assert.ok(err instanceof MergeRefusedError && err.httpStatus === 409);
    assert.deepEqual(err.response.conflicts!.map((c) => c.relationId), [other.relations[0].relationId]);
    assert.match(err.response.conflicts![0].reason, /one current value/);
    // Resolved the human way (it was the wrong value), the merge goes through.
    await propose({ source: fix("Kim never lived in Hillcrest"), relations: [{ subject: { id: dup }, predicate: "lives_in", object: "Hillcrest", mode: "retract" }] });
    assert.equal((await merge(dup, keep)).status, "merged");
  });

  test("HTTP: 200 merged from the UI token, 403 from agent-service, 409 conflicts", async () => {
    const a = await entity("Relecloud");
    const b = await entity("Relecloud Labs");
    const c = await entity("Relecloud Systems");
    await propose({ source: conv(), relations: [{ subject: { id: c }, predicate: "spun_off", object: { id: a } }] });
    const uiSecret = "test-secret-chatui-merge-0001";
    const agentSecret = "test-secret-agent-merge-0001";
    const app = express();
    app.use(express.json());
    app.use("/memory", memoryRouter({
      getPool: () => pool, lookupMessage: lookup,
      tokens: new Map([[uiSecret, "chat-ui"], [agentSecret, "agent-service"]]), actingUsers: new Set([USER]),
    }));
    const server = app.listen(0);
    const post = (secret: string, body: unknown) =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/memory/entities/merge`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "x-amy-user-id": USER },
        body: JSON.stringify(body),
      });
    try {
      assert.equal((await post(agentSecret, { sourceEntityId: b, targetEntityId: a, source: fix() })).status, 403);
      assert.equal((await post(uiSecret, { sourceEntityId: b, targetEntityId: a, source: conv() })).status, 400);
      assert.equal((await post(uiSecret, { sourceEntityId: c, targetEntityId: a, source: lab() })).status, 409);
      const ok = await post(uiSecret, { sourceEntityId: b, targetEntityId: a, source: lab() });
      assert.equal(ok.status, 200);
      assert.equal(((await ok.json()) as MergeResponse).status, "merged");
    } finally {
      server.close();
    }
  });
});
