// Integration tests for the Memory Engine write path against a REAL
// Postgres with migrations 23/37/38 applied. Skipped unless
// MEMORY_TEST_PG_PORT is set - run via scripts/test-memory-service.sh,
// which starts a throwaway container. Never point this at the live DB.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { Pool } from "pg";
import { normalizeProposal } from "./proposal.js";
import { ProposalRejectedError, applyProposal, getEntityContext, resolveEntity, type ProposalResponse } from "./service.js";
import { memoryRouter } from "./routes.js";

const port = process.env.MEMORY_TEST_PG_PORT;
const skip = !port && "MEMORY_TEST_PG_PORT not set (run scripts/test-memory-service.sh)";

describe("memory write path (integration)", { skip }, () => {
  let pool: Pool;
  before(() => {
    pool = new Pool({ host: "127.0.0.1", port: Number(port), database: "research", user: "assistant", password: "test", max: 20 });
  });
  after(async () => {
    await pool?.end();
  });

  const conv = (ref = "amy-main", messageRef = "t1", excerpt?: string) => ({ type: "conversation", ref, messageRef, excerpt });
  async function propose(body: Record<string, unknown>): Promise<ProposalResponse> {
    return applyProposal(pool, normalizeProposal(body), body);
  }
  async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
    return (await pool.query(sql, params)).rows[0] as T;
  }
  async function count(sql: string, params: unknown[] = []): Promise<number> {
    return Number((await pool.query(sql, params)).rows[0].n);
  }

  test("creates entities + a relation with provenance, outbox and an audit row", async () => {
    const res = await propose({
      userId: "u1",
      caller: "test",
      source: conv("amy-main", "t1", "I'm starting at Fabrikam as an engineer."),
      relations: [
        {
          subject: "me",
          predicate: "works_at",
          object: { name: "Fabrikam", type: "organization" },
          properties: { role: "Engineer" },
          validFrom: "2026-12-01",
          confidence: 0.95,
        },
      ],
    });
    assert.equal(res.status, "applied");
    assert.equal(res.relations[0].outcome, "created");
    assert.deepEqual(res.entities.map((e) => e.outcome).sort(), ["created", "created"]);
    const rel = await one<{ status: string; role: string }>(
      "SELECT status, properties->>'role' AS role FROM memory_relations WHERE id = $1",
      [res.relations[0].relationId],
    );
    assert.deepEqual(rel, { status: "active", role: "Engineer" });
    assert.equal(await count("SELECT count(*) n FROM memory_relation_sources WHERE relation_id = $1", [res.relations[0].relationId]), 1);
    assert.equal(await count("SELECT count(*) n FROM memory_outbox WHERE write_log_id = $1", [res.proposalId]), 2);
    assert.equal(await count("SELECT count(*) n FROM memory_write_log WHERE id = $1 AND status = 'applied'", [res.proposalId]), 1);
  });

  test("self entity is per-user and reused; other users get their own", async () => {
    const a = await propose({ userId: "u1", source: conv(), relations: [{ subject: "me", predicate: "likes", object: { name: "Postgres", type: "technology" } }] });
    const selfU1 = a.entities.find((e) => e.ref === "self")!;
    assert.equal(selfU1.outcome, "resolved");
    const b = await propose({ userId: "u2", source: conv("s2"), relations: [{ subject: "me", predicate: "likes", object: "Postgres" }] });
    const selfU2 = b.entities.find((e) => e.ref === "self")!;
    assert.equal(selfU2.outcome, "created");
    assert.notEqual(selfU1.entityId, selfU2.entityId);
    const noUser = await propose({ source: conv(), relations: [{ subject: "me", predicate: "likes", object: "Postgres" }] });
    assert.equal(noUser.relations[0].outcome, "unresolved");
    assert.equal(noUser.status, "rejected");
  });

  test("resolution: exact, alias, untyped reuse; unknown untyped name is not created", async () => {
    const r1 = await propose({ source: conv(), entities: [{ name: "Contoso Ltd", type: "organization", aliases: ["Contoso"] }] });
    assert.equal(r1.entities[0].outcome, "created");
    const r2 = await propose({ source: conv(), entities: [{ name: " CONTOSO " }] });
    assert.equal(r2.entities[0].outcome, "resolved", "alias lookup is normalized");
    assert.equal(r2.entities[0].entityId, r1.entities[0].entityId);
    const r3 = await propose({ source: conv(), entities: [{ name: "Never Heard Of It" }] });
    assert.equal(r3.entities[0].outcome, "not_found");
    assert.equal(await count("SELECT count(*) n FROM entities WHERE name = 'Never Heard Of It'"), 0);
    const cands = await resolveEntity(pool, "contoso", null);
    assert.equal(cands.length, 1);
    assert.equal(cands[0].matchedBy, "alias");
  });

  test("ambiguous names are never guessed and nothing is merged", async () => {
    await pool.query("INSERT INTO entities (type, name) VALUES ('person', 'Sam Lee'), ('person', 'Sam Lee')");
    const res = await propose({ userId: "u1", source: conv(), relations: [{ subject: "me", predicate: "knows", object: { name: "Sam Lee", type: "person" } }] });
    assert.equal(res.relations[0].outcome, "unresolved");
    const sam = res.entities.find((e) => e.outcome === "ambiguous")!;
    assert.equal(sam.candidates!.length, 2);
    assert.equal(await count("SELECT count(*) n FROM entities WHERE name = 'Sam Lee'"), 2);
  });

  test("knowledge records are never matched by name", async () => {
    await pool.query("INSERT INTO entities (type, name) VALUES ('fact', 'Postgres')");
    const cands = await resolveEntity(pool, "Postgres", null);
    assert.ok(cands.every((c) => c.type !== "fact"));
    assert.equal(cands.length, 1);
  });

  test("alias collisions with another same-typed entity are skipped with a warning", async () => {
    await propose({ source: conv(), entities: [{ name: "Northwind", type: "organization" }] });
    const res = await propose({ source: conv(), entities: [{ name: "Fabrikam", type: "organization", aliases: ["Northwind", "Fab"] }] });
    assert.match(res.entities[0].warnings![0], /northwind' skipped/);
    const fab = await one<{ aliases: string[] }>("SELECT aliases FROM entities WHERE id = $1", [res.entities[0].entityId]);
    assert.deepEqual(fab.aliases, ["fab"]);
  });

  test("repeat claim confirms and adds provenance; new keys enrich; conflicting values become a proposal", async () => {
    const base = { userId: "u1", relations: [{ subject: "me", predicate: "works_at", object: "Fabrikam", properties: { role: "Engineer" } }] };
    const confirm = await propose({ ...base, source: conv("amy-main", "t2") });
    assert.equal(confirm.relations[0].outcome, "confirmed");
    const relId = confirm.relations[0].relationId;
    assert.equal(await count("SELECT count(*) n FROM memory_relation_sources WHERE relation_id = $1", [relId]), 2);

    const enrich = await propose({ userId: "u1", source: conv("amy-main", "t3"), relations: [{ subject: "me", predicate: "works_at", object: "Fabrikam", properties: { team: "Data" } }] });
    assert.equal(enrich.relations[0].outcome, "enriched");
    const after = await one<{ properties: Record<string, string>; version: number }>("SELECT properties, version FROM memory_relations WHERE id = $1", [relId]);
    assert.deepEqual(after.properties, { role: "Engineer", team: "Data" });

    const conflict = await propose({ userId: "u1", source: conv("amy-main", "t4"), relations: [{ subject: "me", predicate: "works_at", object: "Fabrikam", properties: { role: "Manager" } }] });
    assert.equal(conflict.relations[0].outcome, "proposed");
    assert.match(conflict.relations[0].reason!, /role/);
    const active = await one<{ role: string }>(
      "SELECT properties->>'role' AS role FROM memory_relations WHERE id = $1 AND status = 'active'", [relId]);
    assert.equal(active.role, "Engineer", "the active fact is untouched by an unconfirmed conflicting claim");
  });

  test("replace supersedes every current value with a linked, dated chain", async () => {
    const res = await propose({
      userId: "u1",
      source: conv("amy-main", "t5", "I left Fabrikam, I'm at Contoso now."),
      relations: [{ subject: "me", predicate: "works_at", object: "Contoso", mode: "replace", validFrom: "2027-03-01", properties: { role: "Lead" } }],
    });
    assert.equal(res.relations[0].outcome, "replaced");
    assert.equal(res.relations[0].supersededIds!.length, 1);
    const old = await one<{ status: string; valid_until: Date; superseded_by: string }>(
      "SELECT status, valid_until, superseded_by FROM memory_relations WHERE id = $1", [res.relations[0].supersededIds![0]]);
    assert.equal(old.status, "superseded");
    assert.equal(old.superseded_by, res.relations[0].relationId);
    assert.equal(old.valid_until.toISOString(), "2027-03-01T00:00:00.000Z");

    const self = res.entities.find((e) => e.ref === "self")!.entityId!;
    const now = await getEntityContext(pool, self);
    // "Contoso" resolved through the alias added earlier to "Contoso Ltd".
    assert.deepEqual(now!.relations.filter((r) => r.predicate === "works_at").map((r) => r.otherName), ["Contoso Ltd"]);
    const then = await getEntityContext(pool, self, { asOf: "2026-12-15T00:00:00Z" });
    assert.deepEqual(then!.relations.filter((r) => r.predicate === "works_at").map((r) => r.otherName), ["Fabrikam"]);
  });

  test("a replace dated before the current fact started is rolled back entirely and audited", async () => {
    const before = await count("SELECT count(*) n FROM entities");
    const body = {
      userId: "u1",
      source: conv("amy-main", "t6"),
      relations: [
        { subject: "me", predicate: "likes", object: { name: "Brand New Thing", type: "technology" } },
        { subject: "me", predicate: "works_at", object: "Fabrikam", mode: "replace", validFrom: "2020-01-01" },
      ],
    };
    await assert.rejects(() => propose(body), ProposalRejectedError);
    assert.equal(await count("SELECT count(*) n FROM entities"), before, "the new entity from the same proposal was rolled back");
    assert.equal(await count("SELECT count(*) n FROM memory_write_log WHERE status = 'rejected' AND request->'source'->>'messageRef' = 't6'"), 1);
  });

  test("end closes a fact; retract rejects one; history and sources survive", async () => {
    const add = await propose({ userId: "u1", source: conv("amy-main", "t7"), relations: [{ subject: "me", predicate: "uses", object: { name: "Vim", type: "technology" } }] });
    const ended = await propose({ userId: "u1", source: conv("amy-main", "t8"), relations: [{ subject: "me", predicate: "uses", object: "Vim", mode: "end" }] });
    assert.equal(ended.relations[0].outcome, "ended");
    assert.equal((await one<{ status: string }>("SELECT status FROM memory_relations WHERE id = $1", [add.relations[0].relationId])).status, "superseded");

    const wrong = await propose({ userId: "u1", source: conv("amy-main", "t9"), relations: [{ subject: "me", predicate: "lives_in", object: { name: "Springfield", type: "place" } }] });
    const fix = await propose({
      userId: "u1",
      source: { type: "human_correction", ref: "amy-main", messageRef: "t10", excerpt: "No, I never lived there." },
      relations: [{ subject: "me", predicate: "lives_in", object: "Springfield", mode: "retract" }],
    });
    assert.equal(fix.relations[0].outcome, "retracted");
    const row = await one<{ status: string }>("SELECT status FROM memory_relations WHERE id = $1", [wrong.relations[0].relationId]);
    assert.equal(row.status, "rejected");
    assert.equal(await count("SELECT count(*) n FROM memory_relation_sources WHERE relation_id = $1", [wrong.relations[0].relationId]), 2);
    const nothing = await propose({ userId: "u1", source: conv(), relations: [{ subject: "me", predicate: "uses", object: "Vim", mode: "end" }] });
    assert.equal(nothing.relations[0].outcome, "rejected");
  });

  test("historical facts are stored as history, not as current", async () => {
    const res = await propose({
      userId: "u1",
      source: conv("amy-main", "t11"),
      relations: [{ subject: "me", predicate: "studied_at", object: { name: "State University", type: "organization" }, validFrom: "2018-09-01", validUntil: "2022-06-01" }],
    });
    assert.equal(res.relations[0].outcome, "recorded_historical");
    assert.equal((await one<{ status: string }>("SELECT status FROM memory_relations WHERE id = $1", [res.relations[0].relationId])).status, "superseded");
  });

  test("model inference and low confidence are held as proposed; parallel values warn", async () => {
    const inf = await propose({ userId: "u1", source: { type: "model_inference", ref: "reflection-1" }, relations: [{ subject: "me", predicate: "prefers", object: { name: "Dark Mode", type: "concept" } }] });
    assert.equal(inf.relations[0].outcome, "proposed");
    const low = await propose({ userId: "u1", source: conv(), relations: [{ subject: "me", predicate: "prefers", object: "Dark Mode", confidence: 0.3 }] });
    assert.equal(low.relations[0].relationId, inf.relations[0].relationId, "identical proposals collapse onto one row");
    await propose({ userId: "u1", source: conv("amy-main", "t12"), relations: [{ subject: "me", predicate: "plays", object: { name: "Chess", type: "game" } }] });
    const second = await propose({ userId: "u1", source: conv("amy-main", "t13"), relations: [{ subject: "me", predicate: "plays", object: { name: "Go", type: "game" } }] });
    assert.match(second.relations[0].warnings![0], /possible conflict.*Chess/);
  });

  test("idempotency: same key + body replays, same key + different body is refused", async () => {
    const body = { idempotencyKey: "turn-42", userId: "u1", source: conv("amy-main", "t42"), relations: [{ subject: "me", predicate: "owns", object: { name: "Bike", type: "object" } }] };
    const first = await propose(body);
    const again = await propose(body);
    assert.equal(again.replayed, true);
    assert.equal(again.proposalId, first.proposalId);
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'owns'"), 1);
    await assert.rejects(() => propose({ ...body, relations: [{ subject: "me", predicate: "owns", object: "Car" }] }), /different request body/);
  });

  test("concurrency: 12 parallel proposals create one entity and one active edge", async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        propose({ userId: "u1", source: conv("race", `r${i}`), relations: [{ subject: "me", predicate: "follows", object: { name: "Race Corp", type: "organization" } }] }),
      ),
    );
    assert.equal(await count("SELECT count(*) n FROM entities WHERE name_key = 'race corp'"), 1);
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'follows' AND status = 'active'"), 1);
    assert.equal(
      await count("SELECT count(*) n FROM memory_relation_sources s JOIN memory_relations r ON r.id = s.relation_id WHERE r.predicate = 'follows'"),
      12,
      "every concurrent turn's evidence is kept",
    );
  });

  test("concurrency: parallel replaces leave exactly one current value and an acyclic chain", async () => {
    const cities = ["Alpha City", "Beta City", "Gamma City", "Delta City", "Epsilon City", "Zeta City"];
    const results = await Promise.allSettled(
      cities.map((c, i) => propose({ userId: "u1", source: conv("race2", `c${i}`), relations: [{ subject: "me", predicate: "based_in", object: { name: c, type: "place" }, mode: "replace" }] })),
    );
    assert.ok(results.every((r) => r.status === "fulfilled"), JSON.stringify(results.filter((r) => r.status === "rejected")));
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'based_in' AND status = 'active'"), 1);
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'based_in' AND status = 'superseded' AND superseded_by IS NOT NULL"), 5);
  });

  test("HTTP: 200 / 400 / 409 / 422 mapping", async () => {
    const app = express();
    app.use(express.json());
    app.use("/memory", memoryRouter(() => pool));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/memory`;
    const post = (body: unknown) =>
      fetch(`${base}/proposals`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const ok = await post({ userId: "u1", source: conv("http", "h1"), relations: [{ subject: "me", predicate: "visits", object: { name: "Museum", type: "place" } }] });
      assert.equal(ok.status, 200);
      assert.equal((await post({ relations: [] })).status, 400);
      const keyed = { idempotencyKey: "http-1", userId: "u1", source: conv("http", "h2"), relations: [{ subject: "me", predicate: "visits", object: "Museum" }] };
      assert.equal((await post(keyed)).status, 200);
      assert.equal((await post({ ...keyed, userId: "u2" })).status, 409);
      const bad = await post({ userId: "u1", source: conv("http", "h3"), relations: [{ subject: "me", predicate: "works_at", object: "Fabrikam", mode: "replace", validFrom: "1999-01-01" }] });
      assert.equal(bad.status, 422);
      const resolve = await fetch(`${base}/entities/resolve?name=MUSEUM`);
      assert.equal(((await resolve.json()) as { candidates: unknown[] }).candidates.length, 1);
      assert.equal((await fetch(`${base}/entities/not-a-uuid/context`)).status, 400);
    } finally {
      server.close();
    }
  });
});
