// WP3 items 5-6: "correct" mode and expectedVersion. Same harness as the
// other integration suites. Placeholder names only.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { Pool } from "pg";
import { CALLER_POLICIES, type Caller } from "./auth.js";
import type { StoredMessage } from "./provenance.js";
import { memoryRouter } from "./routes.js";
import {
  ProvenanceRefusedError,
  VersionConflictError,
  getEntityContext,
  submitProposal,
  type ProposalResponse,
} from "./service.js";

const port = process.env.MEMORY_TEST_PG_PORT;
const skip = !port && "MEMORY_TEST_PG_PORT not set (run scripts/test-memory-service.sh)";
const agent: Caller = { name: "agent-service", policy: CALLER_POLICIES["agent-service"] };
const USER = "c1";

describe("WP3 corrections and optimistic versions (integration)", { skip }, () => {
  let pool: Pool;
  before(() => {
    pool = new Pool({ host: "127.0.0.1", port: Number(port), database: "research_correction", user: "assistant", password: "test", max: 20 });
  });
  after(async () => {
    await pool?.end();
  });

  const messages = new Map<number, StoredMessage>();
  let nextId = 90_000;
  const say = (content: string) => {
    const id = nextId++;
    messages.set(id, { role: "user", userId: USER, sessionId: "amy-main", content });
    return String(id);
  };
  const lookup = async (id: number) => messages.get(id) ?? null;
  const conv = (content = "(turn)") => ({ type: "conversation", ref: "amy-main", messageRef: say(content) });
  const fix = (content: string) => ({ type: "human_correction", ref: "amy-main", messageRef: say(content) });
  const propose = (body: Record<string, unknown>): Promise<ProposalResponse> => submitProposal(pool, lookup, agent, USER, body);
  const row = async (id: string) =>
    (await pool.query<{ status: string; properties: Record<string, unknown>; corrected_by: string | null; superseded_by: string | null;
      valid_from: Date | null; valid_until: Date | null; object_entity_id: string; version: number }>(
      "SELECT * FROM memory_relations WHERE id = $1", [id])).rows[0];
  const sources = async (id: string) => Number((await pool.query("SELECT count(*) n FROM memory_relation_sources WHERE relation_id = $1", [id])).rows[0].n);
  const tick = () => new Promise((r) => setTimeout(r, 15));

  test("item 5: correcting a wrong value keeps the wrong row as rejected history, linked to the correction", async () => {
    const add = await propose({
      source: conv("I'm an engineer at Proseware."),
      relations: [{ subject: "me", predicate: "works_at", object: { name: "Proseware", type: "organization" }, properties: { role: "Engineer" }, validFrom: "2026-10-01" }],
    });
    const wrongId = add.relations[0].relationId!;
    const self = add.entities.find((e) => e.ref === "self")!.entityId!;
    await tick();
    const tBefore = new Date().toISOString();
    await tick();

    const res = await propose({
      source: fix("No - I've always been a Manager there, not an engineer."),
      relations: [{ subject: "me", predicate: "works_at", object: "Proseware", mode: "correct", correction: { properties: { role: "Manager" } } }],
    });
    const out = res.relations[0];
    assert.equal(out.outcome, "corrected");
    assert.equal(out.status, "active");
    assert.equal(out.correctedId, wrongId);

    const wrong = await row(wrongId);
    assert.equal(wrong.status, "rejected", "the wrong belief is kept, marked wrong");
    assert.equal(wrong.corrected_by, out.relationId);
    assert.equal(wrong.properties.role, "Engineer", "the wrong row is preserved verbatim");
    assert.equal(wrong.valid_until, null, "a correction is not a real-world end date");
    const right = await row(out.relationId!);
    assert.equal(right.properties.role, "Manager");
    assert.equal(right.valid_from!.toISOString(), "2026-10-01T00:00:00.000Z", "uncorrected fields carry over");
    assert.equal(await sources(wrongId), 2, "original evidence + the correction");
    assert.equal(await sources(out.relationId!), 1);

    const roles = async (o: { asOf?: string; knownAt?: string }) =>
      (await getEntityContext(pool, self, o))!.relations.filter((r) => r.predicate === "works_at").map((r) => (r.properties as { role: string }).role);
    assert.deepEqual(await roles({}), ["Manager"]);
    assert.deepEqual(await roles({ asOf: "2026-11-01T00:00:00Z" }), ["Manager"], "valid time: it was always Manager");
    assert.deepEqual(await roles({ knownAt: tBefore }), ["Engineer"], "transaction time: what Amy believed before the correction");
  });

  test("item 5: correct vs replace - an erroneous belief is not a change in the world", async () => {
    const a = await propose({ source: conv(), relations: [{ subject: "me", predicate: "lives_in", object: { name: "Brookfield", type: "place" }, validFrom: "2026-01-01" }] });
    const changed = await propose({ source: conv("I moved to Ashford."), relations: [{ subject: "me", predicate: "lives_in", object: { name: "Ashford", type: "place" }, mode: "replace", validFrom: "2026-11-01" }] });
    const moved = await row(a.relations[0].relationId!);
    assert.equal(moved.status, "superseded");
    assert.equal(moved.superseded_by, changed.relations[0].relationId);
    assert.ok(moved.valid_until, "a real change ends the old fact in valid time");

    const corr = await propose({
      source: fix("Sorry, I meant Ashby, not Ashford."),
      relations: [{ subject: "me", predicate: "lives_in", object: "Ashford", mode: "correct", correction: { object: { name: "Ashby", type: "place" } } }],
    });
    assert.equal(corr.relations[0].outcome, "corrected");
    const wrong = await row(changed.relations[0].relationId!);
    assert.equal(wrong.status, "rejected");
    assert.equal(wrong.corrected_by, corr.relations[0].relationId);
    assert.equal(wrong.superseded_by, null);
    const right = await row(corr.relations[0].relationId!);
    assert.notEqual(right.object_entity_id, wrong.object_entity_id, "the object itself was corrected");
  });

  test("item 5: standalone historical records can be corrected; rows inside a chain can't", async () => {
    const hist = await propose({ source: conv(), relations: [{ subject: "me", predicate: "studied_at", object: { name: "Lakeside College", type: "organization" }, validFrom: "2015-09-01", validUntil: "2019-06-01" }] });
    const id = hist.relations[0].relationId!;
    const res = await propose({
      source: fix("I actually graduated in 2018."),
      relations: [{ subject: "me", predicate: "studied_at", object: "Lakeside College", mode: "correct", relationId: id, correction: { validUntil: "2018-06-01" } }],
    });
    assert.equal(res.relations[0].outcome, "corrected");
    assert.equal(res.relations[0].status, "superseded", "corrected history stays history");
    assert.equal((await row(id)).status, "rejected");
    assert.equal((await row(res.relations[0].relationId!)).valid_until!.toISOString(), "2018-06-01T00:00:00.000Z");

    // Lives_in chain from the previous test: Brookfield -> (Ashford, corrected)
    const chained = (await pool.query<{ id: string }>(
      "SELECT r.id FROM memory_relations r JOIN entities e ON e.id = r.object_entity_id WHERE e.name = 'Brookfield'")).rows[0].id;
    const inChain = await propose({
      source: fix("It was Brookhaven, not Brookfield."),
      relations: [{ subject: "me", predicate: "lives_in", object: "Brookfield", mode: "correct", relationId: chained, correction: { properties: { note: "x" } } }],
    });
    assert.equal(inChain.relations[0].outcome, "rejected");
    assert.match(inChain.relations[0].reason!, /supersession chain/);
  });

  test("item 5: only verified human corrections can correct; no-op corrections are refused", async () => {
    const add = await propose({ source: conv(), relations: [{ subject: "me", predicate: "owns", object: { name: "Kayak", type: "object" }, properties: { color: "red" } }] });
    const plain = await propose({ source: conv("it's blue"), relations: [{ subject: "me", predicate: "owns", object: "Kayak", mode: "correct", correction: { properties: { color: "blue" } } }] });
    assert.match(plain.relations[0].reason!, /requires a human_correction source/);
    await assert.rejects(
      () => propose({
        source: { type: "human_correction", ref: "amy-main", messageRef: say("thanks"), excerpt: "it's blue" },
        relations: [{ subject: "me", predicate: "owns", object: "Kayak", mode: "correct", correction: { properties: { color: "blue" } } }],
      }),
      ProvenanceRefusedError,
    );
    const same = await propose({ source: fix("it's red"), relations: [{ subject: "me", predicate: "owns", object: "Kayak", mode: "correct", correction: { properties: { color: "red" } } }] });
    assert.match(same.relations[0].reason!, /identical/);
    assert.equal((await row(add.relations[0].relationId!)).status, "active", "nothing changed");
  });

  test("item 5: the DATABASE enforces correction links", async () => {
    const a = await propose({ source: conv(), relations: [{ subject: "me", predicate: "plays", object: { name: "Cello", type: "instrument" } }] });
    const b = await propose({ source: conv(), relations: [{ subject: "me", predicate: "speaks", object: { name: "Esperanto", type: "language" } }] });
    const idA = a.relations[0].relationId!;
    await assert.rejects(pool.query("UPDATE memory_relations SET corrected_by = $2 WHERE id = $1", [idA, b.relations[0].relationId]), { code: "23514" },
      "corrected_by only on rejected rows");
    await pool.query("UPDATE memory_relations SET status = 'rejected' WHERE id = $1", [idA]);
    await assert.rejects(pool.query("UPDATE memory_relations SET corrected_by = $2 WHERE id = $1", [idA, b.relations[0].relationId]), { code: "23514" },
      "correction must share subject and predicate");
    const h = await propose({ source: conv(), relations: [{ subject: "me", predicate: "visited", object: { name: "Iceland", type: "place" }, validFrom: "2019-01-01", validUntil: "2019-02-01" }] });
    await assert.rejects(pool.query("UPDATE memory_relations SET status = 'rejected' WHERE id = $1", [h.relations[0].relationId]), { code: "23514" },
      "history can only become rejected together with a correction link");
  });

  test("item 6: a stale expectedVersion returns 409 and writes NOTHING", async () => {
    const add = await propose({ source: conv(), relations: [{ subject: "me", predicate: "drives", object: { name: "Hatchback", type: "vehicle" }, properties: { color: "grey" } }] });
    const id = add.relations[0].relationId!;
    const v = add.relations[0].version!;
    assert.equal(v, 1);

    const a = await propose({ source: conv(), relations: [{ subject: "me", predicate: "drives", object: "Hatchback", properties: { year: 2020 }, expectedVersion: v }] });
    assert.equal(a.relations[0].outcome, "enriched");
    assert.equal(a.relations[0].version, 2);

    const entitiesBefore = Number((await pool.query("SELECT count(*) n FROM entities")).rows[0].n);
    const stale = {
      idempotencyKey: "stale-1",
      source: conv(),
      relations: [
        { subject: "me", predicate: "likes", object: { name: "Brand New Hobby", type: "hobby" } },
        { subject: "me", predicate: "drives", object: "Hatchback", properties: { trim: "sport" }, expectedVersion: v },
      ],
    };
    await assert.rejects(() => propose(stale), (e: unknown) =>
      e instanceof VersionConflictError && e.response.errorCode === "version_conflict" && /current version 2/.test(e.response.relations[0].reason!));
    assert.equal(Number((await pool.query("SELECT count(*) n FROM entities")).rows[0].n), entitiesBefore, "the new entity in the same proposal rolled back");
    assert.equal((await row(id)).properties.trim, undefined);
    assert.equal(Number((await pool.query(
      "SELECT count(*) n FROM memory_write_log WHERE idempotency_key = 'stale-1' AND rolled_back AND response->>'errorCode' = 'version_conflict'")).rows[0].n), 1, "audited");
    await assert.rejects(() => propose(stale), (e: unknown) => e instanceof VersionConflictError && e.response.replayed === true,
      "a retry replays the same 409, it does not re-run");
  });

  test("item 6: concurrent updates with the same expectedVersion - exactly one wins", async () => {
    const add = await propose({ source: conv(), relations: [{ subject: "me", predicate: "rides", object: { name: "Road Bike", type: "vehicle" }, properties: { size: "M" } }] });
    const v = add.relations[0].version!;
    const attempts = ["S", "L", "XL", "XS"].map((size) =>
      propose({ source: fix(`it's size ${size}`), relations: [{ subject: "me", predicate: "rides", object: "Road Bike", mode: "correct", correction: { properties: { size } }, expectedVersion: v }] }));
    const results = await Promise.allSettled(attempts);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.ok(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof VersionConflictError));
    assert.equal(Number((await pool.query(
      "SELECT count(*) n FROM memory_relations r JOIN entities e ON e.id = r.object_entity_id WHERE e.name = 'Road Bike' AND r.status = 'active'")).rows[0].n), 1);
  });

  test("item 6: a replaced value's successor continues the version lineage", async () => {
    const add = await propose({ source: conv(), relations: [{ subject: "me", predicate: "commutes_by", object: { name: "Bus", type: "vehicle" } }] });
    const v = add.relations[0].version!;
    const rep = await propose({ source: conv(), relations: [{ subject: "me", predicate: "commutes_by", object: { name: "Train", type: "vehicle" }, mode: "replace", expectedVersion: v }] });
    assert.equal(rep.relations[0].outcome, "replaced");
    assert.ok(rep.relations[0].version! > v);
    await assert.rejects(
      () => propose({ source: conv(), relations: [{ subject: "me", predicate: "commutes_by", object: { name: "Ferry", type: "vehicle" }, mode: "replace", expectedVersion: v }] }),
      VersionConflictError, "a second writer holding the pre-replace version can't overwrite the new value");
  });

  test("item 6: expectedVersion for a row that doesn't exist, or an ambiguous replace, is a conflict", async () => {
    await assert.rejects(
      () => propose({ source: conv(), relations: [{ subject: "me", predicate: "collects", object: { name: "Vinyl", type: "hobby" }, expectedVersion: 1 }] }),
      VersionConflictError);
    await propose({ source: conv(), relations: [{ subject: "me", predicate: "member_of", object: { name: "Chess Club", type: "organization" } }] });
    await propose({ source: conv(), relations: [{ subject: "me", predicate: "member_of", object: { name: "Hiking Club", type: "organization" } }] });
    await assert.rejects(
      () => propose({ source: conv(), relations: [{ subject: "me", predicate: "member_of", object: { name: "Book Club", type: "organization" }, mode: "replace", expectedVersion: 1 }] }),
      (e: unknown) => e instanceof VersionConflictError && /2 current values/.test(e.message));
  });

  test("item 6: HTTP maps a stale version to 409 with the audited response", async () => {
    const add = await propose({ source: conv(), relations: [{ subject: "me", predicate: "reads", object: { name: "Daily Gazette", type: "publication" } }] });
    await propose({ source: conv(), relations: [{ subject: "me", predicate: "reads", object: "Daily Gazette", properties: { format: "print" }, expectedVersion: 1 }] });
    const secret = "test-secret-agent-wp3-0001";
    const app = express();
    app.use(express.json());
    app.use("/memory", memoryRouter({ getPool: () => pool, lookupMessage: lookup, tokens: new Map([[secret, "agent-service"]]), actingUsers: new Set([USER]) }));
    const server = app.listen(0);
    try {
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/memory/proposals`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "x-amy-user-id": USER },
        body: JSON.stringify({ source: conv(), relations: [{ subject: "me", predicate: "reads", object: "Daily Gazette", properties: { lang: "en" }, expectedVersion: add.relations[0].version }] }),
      });
      assert.equal(r.status, 409);
      assert.equal(((await r.json()) as ProposalResponse).errorCode, "version_conflict");
    } finally {
      server.close();
    }
  });
});
