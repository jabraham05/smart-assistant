// Integration tests for the Memory Engine write path against a REAL
// Postgres with migrations 23/37/38 applied. Skipped unless
// MEMORY_TEST_PG_PORT is set - run via scripts/test-memory-service.sh,
// which starts a throwaway container. Never point this at the live DB.
//
// Chat messages are served by an in-memory MessageLookup (the production
// lookup is a single-row SELECT on memory_entries in the `memory` DB).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { Pool } from "pg";
import { CALLER_POLICIES, type Caller } from "./auth.js";
import type { StoredMessage } from "./provenance.js";
import {
  ProposalRejectedError,
  ProvenanceRefusedError,
  SourceNotAllowedError,
  getEntityContext,
  resolveEntity,
  auditFailureCount,
  submitProposal,
  type ProposalResponse,
} from "./service.js";
import { memoryRouter } from "./routes.js";

const port = process.env.MEMORY_TEST_PG_PORT;
const skip = !port && "MEMORY_TEST_PG_PORT not set (run scripts/test-memory-service.sh)";

const agent: Caller = { name: "agent-service", policy: CALLER_POLICIES["agent-service"] };
const knowledge: Caller = { name: "knowledge-engine", policy: CALLER_POLICIES["knowledge-engine"] };
const ui: Caller = { name: "chat-ui", policy: CALLER_POLICIES["chat-ui"] };

describe("memory write path (integration)", { skip }, () => {
  let pool: Pool;
  before(() => {
    pool = new Pool({ host: "127.0.0.1", port: Number(port), database: "research_service", user: "assistant", password: "test", max: 20 });
  });
  after(async () => {
    await pool?.end();
  });

  // --- a tiny fake of memory_entries -------------------------------------
  const messages = new Map<number, StoredMessage>();
  let nextId = 1000;
  function say(content: string, o: { user?: string; session?: string; role?: string } = {}): string {
    const id = nextId++;
    messages.set(id, { role: o.role ?? "user", userId: o.user ?? "u1", sessionId: o.session ?? "amy-main", content });
    return String(id);
  }
  const lookup = async (id: number) => messages.get(id) ?? null;

  // A verified user-authored conversation source.
  const conv = (content = "(chat turn)", o: { user?: string; session?: string } = {}) => ({
    type: "conversation", ref: o.session ?? "amy-main", messageRef: say(content, o),
  });
  async function propose(body: Record<string, unknown>, user: string | null = "u1", caller: Caller = agent): Promise<ProposalResponse> {
    return submitProposal(pool, lookup, caller, user, body);
  }
  async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
    return (await pool.query(sql, params)).rows[0] as T;
  }
  async function count(sql: string, params: unknown[] = []): Promise<number> {
    return Number((await pool.query(sql, params)).rows[0].n);
  }

  test("creates entities + a relation with verified provenance, outbox and an audit row", async () => {
    const res = await propose({
      source: { ...conv("I'm starting at Fabrikam as an engineer."), excerpt: "starting at Fabrikam" },
      relations: [{
        subject: "me", predicate: "works_at", object: { name: "Fabrikam", type: "organization" },
        properties: { role: "Engineer" }, validFrom: "2026-12-01", confidence: 0.95,
      }],
    });
    assert.equal(res.status, "applied");
    assert.equal(res.sourceVerification, "verified_user");
    assert.equal(res.relations[0].outcome, "created");
    assert.equal(res.relations[0].status, "active");
    assert.deepEqual(res.entities.map((e) => e.outcome).sort(), ["created", "created"]);
    const rel = await one<{ status: string; role: string; accepted_at: Date | null }>(
      "SELECT status, properties->>'role' AS role, accepted_at FROM memory_relations WHERE id = $1",
      [res.relations[0].relationId],
    );
    assert.equal(rel.status, "active");
    assert.ok(rel.accepted_at, "transaction time recorded by trigger");
    const src = await one<{ excerpt: string }>("SELECT excerpt FROM memory_relation_sources WHERE relation_id = $1", [res.relations[0].relationId]);
    assert.equal(src.excerpt, "starting at Fabrikam");
    assert.equal(await count("SELECT count(*) n FROM memory_outbox WHERE write_log_id = $1", [res.proposalId]), 2);
    const log = await one<{ caller: string; user_id: string; source_verification: string }>(
      "SELECT caller, user_id, source_verification FROM memory_write_log WHERE id = $1", [res.proposalId]);
    assert.deepEqual(log, { caller: "agent-service", user_id: "u1", source_verification: "verified_user" });
  });

  test("self entity is per authenticated user; no user => 'me' can't resolve", async () => {
    const a = await propose({ source: conv(), relations: [{ subject: "me", predicate: "likes", object: { name: "Postgres", type: "technology" } }] });
    const selfU1 = a.entities.find((e) => e.ref === "self")!;
    assert.equal(selfU1.outcome, "resolved");
    const b = await propose({ source: conv("(u2 turn)", { user: "u2", session: "s2" }), relations: [{ subject: "me", predicate: "likes", object: "Postgres" }] }, "u2");
    const selfU2 = b.entities.find((e) => e.ref === "self")!;
    assert.equal(selfU2.outcome, "created");
    assert.notEqual(selfU1.entityId, selfU2.entityId);
    const noUser = await propose({ source: { type: "document", ref: "doc-1" }, relations: [{ subject: "me", predicate: "likes", object: "Postgres" }] }, null, knowledge);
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
    const cands = (await resolveEntity(pool, "contoso", null)).candidates;
    assert.equal(cands.length, 1);
    assert.equal(cands[0].matchedBy, "alias");
  });

  test("ambiguous names are never guessed and nothing is merged", async () => {
    await pool.query("INSERT INTO entities (type, name) VALUES ('person', 'Sam Lee'), ('person', 'Sam Lee')");
    const res = await propose({ source: conv(), relations: [{ subject: "me", predicate: "knows", object: { name: "Sam Lee", type: "person" } }] });
    assert.equal(res.relations[0].outcome, "unresolved");
    assert.equal(res.relations[0].status, null);
    const sam = res.entities.find((e) => e.outcome === "ambiguous")!;
    assert.equal(sam.candidates!.length, 2);
    assert.equal(await count("SELECT count(*) n FROM entities WHERE name = 'Sam Lee'"), 2);
  });

  test("knowledge records are never matched by name", async () => {
    await pool.query("INSERT INTO entities (type, name) VALUES ('fact', 'Postgres')");
    const cands = (await resolveEntity(pool, "Postgres", null)).candidates;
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
    const rel = { subject: "me", predicate: "works_at", object: "Fabrikam" };
    const confirm = await propose({ source: conv(), relations: [{ ...rel, properties: { role: "Engineer" } }] });
    assert.equal(confirm.relations[0].outcome, "confirmed");
    const relId = confirm.relations[0].relationId;
    assert.equal(await count("SELECT count(*) n FROM memory_relation_sources WHERE relation_id = $1", [relId]), 2);

    const enrich = await propose({ source: conv(), relations: [{ ...rel, properties: { team: "Data" } }] });
    assert.equal(enrich.relations[0].outcome, "enriched");
    const after = await one<{ properties: Record<string, string> }>("SELECT properties FROM memory_relations WHERE id = $1", [relId]);
    assert.deepEqual(after.properties, { role: "Engineer", team: "Data" });

    const conflict = await propose({ source: conv(), relations: [{ ...rel, properties: { role: "Manager" } }] });
    assert.equal(conflict.relations[0].outcome, "proposed");
    assert.equal(conflict.relations[0].status, "proposed");
    assert.match(conflict.relations[0].reason!, /role/);
    const active = await one<{ role: string }>("SELECT properties->>'role' AS role FROM memory_relations WHERE id = $1 AND status = 'active'", [relId]);
    assert.equal(active.role, "Engineer", "the active fact is untouched by an unconfirmed conflicting claim");
  });

  test("provenance: fabricated quotes and Amy's own words are held as proposed, never stored as evidence", async () => {
    const id = say("I like tea.");
    const fake = await propose({
      source: { type: "conversation", ref: "amy-main", messageRef: id, excerpt: "I hate tea and love coffee" },
      relations: [{ subject: "me", predicate: "drinks", object: { name: "Coffee", type: "beverage" } }],
    });
    assert.equal(fake.sourceVerification, "unverified");
    assert.equal(fake.relations[0].status, "proposed");
    const ex = await one<{ excerpt: string | null }>("SELECT excerpt FROM memory_relation_sources WHERE relation_id = $1", [fake.relations[0].relationId]);
    assert.equal(ex.excerpt, null, "the fabricated quote is not recorded");

    const amySaid = say("You told me you drink coffee every day.", { role: "assistant" });
    const fromAmy = await propose({ source: { type: "conversation", ref: "amy-main", messageRef: amySaid }, relations: [{ subject: "me", predicate: "drinks", object: "Coffee" }] });
    assert.equal(fromAmy.sourceVerification, "verified_assistant");
    assert.equal(fromAmy.relations[0].status, "proposed");

    const otherUser = say("I drink coffee.", { user: "u2" });
    const cross = await propose({ source: { type: "conversation", ref: "amy-main", messageRef: otherUser }, relations: [{ subject: "me", predicate: "drinks", object: "Coffee" }] });
    assert.equal(cross.relations[0].status, "proposed", "another user's message can't establish u1's facts");
  });

  test("provenance: an unverifiable human_correction is refused and audited; source types are per caller", async () => {
    const before = await count("SELECT count(*) n FROM memory_relations");
    await assert.rejects(
      () => propose({
        source: { type: "human_correction", ref: "amy-main", messageRef: say("Thanks!"), excerpt: "No, I never worked at Fabrikam" },
        relations: [{ subject: "me", predicate: "works_at", object: "Fabrikam", mode: "retract" }],
      }),
      ProvenanceRefusedError,
    );
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE status = 'rejected'"), 0);
    assert.equal(await count("SELECT count(*) n FROM memory_relations"), before);
    assert.equal(await count("SELECT count(*) n FROM memory_write_log WHERE status = 'rejected' AND response->>'sourceNote' LIKE 'human_correction not verifiable%'"), 1);

    await assert.rejects(() => propose({ source: conv(), relations: [{ subject: "me", predicate: "uses", object: "Postgres" }] }, null, knowledge), SourceNotAllowedError);
    await assert.rejects(() => propose({ source: { type: "document", ref: "d" }, entities: [{ name: "Doc Thing", type: "concept" }] }, "u1", agent), SourceNotAllowedError);
  });

  test("replace supersedes every current value with a linked, dated chain (valid time + transaction time)", async () => {
    const t0 = new Date();
    const res = await propose({
      source: conv("I left Fabrikam, I'm at Contoso now."),
      relations: [{ subject: "me", predicate: "works_at", object: "Contoso", mode: "replace", validFrom: "2027-03-01", properties: { role: "Lead" } }],
    });
    assert.equal(res.relations[0].outcome, "replaced");
    assert.equal(res.relations[0].supersededIds!.length, 1);
    const old = await one<{ status: string; valid_until: Date; superseded_by: string; closed_at: Date }>(
      "SELECT status, valid_until, superseded_by, closed_at FROM memory_relations WHERE id = $1", [res.relations[0].supersededIds![0]]);
    assert.equal(old.status, "superseded");
    assert.equal(old.superseded_by, res.relations[0].relationId);
    assert.equal(old.valid_until.toISOString(), "2027-03-01T00:00:00.000Z");
    assert.ok(old.closed_at >= t0);

    const self = res.entities.find((e) => e.ref === "self")!.entityId!;
    const names = (c: Awaited<ReturnType<typeof getEntityContext>>) =>
      c!.relations.filter((r) => r.predicate === "works_at").map((r) => r.otherName);
    // "Contoso" resolved through the alias added earlier to "Contoso Ltd".
    assert.deepEqual(names(await getEntityContext(pool, self, "u1")), ["Contoso Ltd"]);
    assert.deepEqual(names(await getEntityContext(pool, self, "u1", { asOf: "2026-12-15T00:00:00Z" })), ["Fabrikam"], "valid time");
    assert.deepEqual(names(await getEntityContext(pool, self, "u1", { knownAt: new Date(t0.getTime() - 1).toISOString() })), ["Fabrikam"], "transaction time: before we learned of the change");
  });

  test("replace never touches already-ended history", async () => {
    const hist = await propose({
      source: conv(),
      relations: [{ subject: "me", predicate: "studied_at", object: { name: "State University", type: "organization" }, validFrom: "2018-09-01", validUntil: "2022-06-01" }],
    });
    assert.equal(hist.relations[0].outcome, "recorded_historical");
    assert.equal(hist.relations[0].status, "superseded");
    const before = await one<Record<string, unknown>>("SELECT status, valid_until, superseded_by, version FROM memory_relations WHERE id = $1", [hist.relations[0].relationId]);
    const rep = await propose({ source: conv(), relations: [{ subject: "me", predicate: "studied_at", object: { name: "Night School", type: "organization" }, mode: "replace", validFrom: "2027-01-01" }] });
    assert.deepEqual(rep.relations[0].supersededIds, []);
    const afterRow = await one<Record<string, unknown>>("SELECT status, valid_until, superseded_by, version FROM memory_relations WHERE id = $1", [hist.relations[0].relationId]);
    assert.deepEqual(afterRow, before);
  });

  test("a replace dated before the current fact started is rolled back entirely and audited separately", async () => {
    const before = await count("SELECT count(*) n FROM entities");
    const body = {
      idempotencyKey: "rollback-1",
      source: conv(),
      relations: [
        { subject: "me", predicate: "likes", object: { name: "Brand New Thing", type: "technology" } },
        { subject: "me", predicate: "works_at", object: "Fabrikam", mode: "replace", validFrom: "2020-01-01" },
      ],
    };
    await assert.rejects(() => propose(body), ProposalRejectedError);
    assert.equal(await count("SELECT count(*) n FROM entities"), before, "the new entity from the same proposal was rolled back");
    assert.equal(await count("SELECT count(*) n FROM memory_write_log WHERE status = 'rejected' AND rolled_back AND idempotency_key = 'rollback-1'"), 1);
    // The same key + same body replays the recorded rejection (as the same
    // error) instead of retrying.
    await assert.rejects(() => propose(body), (e: unknown) =>
      e instanceof ProposalRejectedError && e.response.replayed === true && e.response.rolledBack === true);
  });

  test("end closes a fact; retract needs a verified correction; history and sources survive", async () => {
    const add = await propose({ source: conv(), relations: [{ subject: "me", predicate: "uses", object: { name: "Vim", type: "technology" } }] });
    const ended = await propose({ source: conv(), relations: [{ subject: "me", predicate: "uses", object: "Vim", mode: "end" }] });
    assert.equal(ended.relations[0].outcome, "ended");
    assert.equal(ended.relations[0].status, "superseded");
    assert.equal((await one<{ status: string }>("SELECT status FROM memory_relations WHERE id = $1", [add.relations[0].relationId])).status, "superseded");

    const wrong = await propose({ source: conv(), relations: [{ subject: "me", predicate: "lives_in", object: { name: "Springfield", type: "place" } }] });
    const plainConv = await propose({ source: conv("you got that wrong"), relations: [{ subject: "me", predicate: "lives_in", object: "Springfield", mode: "retract" }] });
    assert.equal(plainConv.relations[0].outcome, "rejected", "ordinary conversation can't retract");
    const fix = await propose({
      source: { type: "human_correction", ref: "amy-main", messageRef: say("No, I never lived in Springfield."), excerpt: "never lived in Springfield" },
      relations: [{ subject: "me", predicate: "lives_in", object: "Springfield", mode: "retract" }],
    });
    assert.equal(fix.relations[0].outcome, "retracted");
    assert.equal(fix.relations[0].status, "rejected");
    assert.equal((await one<{ status: string }>("SELECT status FROM memory_relations WHERE id = $1", [wrong.relations[0].relationId])).status, "rejected");
    assert.equal(await count("SELECT count(*) n FROM memory_relation_sources WHERE relation_id = $1", [wrong.relations[0].relationId]), 2);

    const viaUi = await propose({ source: { type: "human_correction", ref: "amy-lab", excerpt: "removed in Amy Lab" }, relations: [{ subject: "me", predicate: "likes", object: "Postgres", mode: "retract" }] }, "u1", ui);
    assert.equal(viaUi.sourceVerification, "human_ui");
    assert.equal(viaUi.relations[0].outcome, "retracted");
    const nothing = await propose({ source: conv(), relations: [{ subject: "me", predicate: "uses", object: "Vim", mode: "end" }] });
    assert.equal(nothing.relations[0].outcome, "rejected");
  });

  test("relations are owned per user: shared entities never share facts (migration 40)", async () => {
    const as = (user: string, relations: unknown[]) => propose({ source: conv("(owner test)", { user }), relations }, user);
    const a = await as("u1", [{ subject: { name: "Riley Owner", type: "person" }, predicate: "sponsors", object: { name: "Project Owlet", type: "project" } }]);
    const b = await as("u2", [{ subject: "Riley Owner", predicate: "sponsors", object: "Project Owlet" }]);
    assert.equal(a.relations[0].outcome, "created");
    assert.equal(b.relations[0].outcome, "created", "u2's identical claim is u2's own fact, not a confirmation of u1's");
    assert.notEqual(a.relations[0].relationId, b.relations[0].relationId);
    assert.equal(await one<{ user_id: string }>("SELECT user_id FROM memory_relations WHERE id = $1", [a.relations[0].relationId]).then((r) => r.user_id), "u1");
    assert.equal(await count("SELECT count(*) AS n FROM memory_relation_sources WHERE relation_id = $1", [a.relations[0].relationId]), 1, "u2's source never lands on u1's row");

    // u2 can't end, retract or target u1's relation; u1's row is untouched.
    const retract = await propose({ source: { type: "human_correction", ref: "amy-main", messageRef: say("No, Riley never sponsored Owlet.", { user: "u2" }), excerpt: "Riley never sponsored Owlet" }, relations: [{ subject: "Riley Owner", predicate: "sponsors", object: "Project Owlet", mode: "retract", relationId: a.relations[0].relationId }] }, "u2");
    assert.equal(retract.relations[0].outcome, "rejected");
    assert.equal(retract.relations[0].reason, "relationId does not match this subject/predicate/object", "indistinguishable from a wrong id");
    const ended = await as("u2", [{ subject: "Riley Owner", predicate: "sponsors", object: "Project Owlet", mode: "end", validUntil: "2026-01-01" }]);
    assert.equal(ended.relations[0].relationId, b.relations[0].relationId, "end only reaches u2's own row");
    assert.equal(await one<{ status: string }>("SELECT status FROM memory_relations WHERE id = $1", [a.relations[0].relationId]).then((r) => r.status), "active");

    // Reads: entity context and resolution context show only the caller's facts.
    const riley = (await one<{ s: string }>("SELECT subject_entity_id AS s FROM memory_relations WHERE id = $1", [a.relations[0].relationId])).s;
    const ids = async (u: string) => (await getEntityContext(pool, riley, u))!.relations.map((r) => r.id);
    assert.deepEqual(await ids("u1"), [a.relations[0].relationId]);
    assert.deepEqual(await ids("u2"), [], "u2's own fact was ended; u1's is invisible");
    assert.deepEqual(await ids("u3"), []);
    const seenBy = async (u: string | null) => (await resolveEntity(pool, "Riley Owner", "person", u)).candidates.flatMap((c) => c.relations);
    assert.equal((await seenBy("u1")).length, 1);
    assert.equal((await seenBy("u3")).length, 0);
    assert.equal((await seenBy(null)).length, 0, "no user, no relations");
  });

  test("model inference and low confidence are held as proposed; parallel values warn", async () => {
    const inf = await propose({ source: { type: "model_inference", ref: "reflection-1" }, relations: [{ subject: "me", predicate: "prefers", object: { name: "Dark Mode", type: "concept" } }] });
    assert.equal(inf.relations[0].status, "proposed");
    const low = await propose({ source: conv(), relations: [{ subject: "me", predicate: "prefers", object: "Dark Mode", confidence: 0.3 }] });
    assert.equal(low.relations[0].relationId, inf.relations[0].relationId, "identical proposals collapse onto one row");
    const view = await getEntityContext(pool, inf.entities.find((e) => e.ref === "self")!.entityId!, "u1", { includeProposed: true });
    assert.ok(view!.relations.some((r) => r.predicate === "prefers" && r.status === "proposed"), "reads always carry status");
    assert.ok(!(await getEntityContext(pool, inf.entities.find((e) => e.ref === "self")!.entityId!, "u1"))!.relations.some((r) => r.predicate === "prefers"));
    await propose({ source: conv(), relations: [{ subject: "me", predicate: "plays", object: { name: "Chess", type: "game" } }] });
    const second = await propose({ source: conv(), relations: [{ subject: "me", predicate: "plays", object: { name: "Go", type: "game" } }] });
    assert.match(second.relations[0].warnings![0], /possible conflict.*Chess/);
  });

  test("idempotency: scoped per caller; same key + body replays; different body or user is refused", async () => {
    const body = { idempotencyKey: "turn-42", source: conv(), relations: [{ subject: "me", predicate: "owns", object: { name: "Bike", type: "object" } }] };
    const first = await propose(body);
    const again = await propose(body);
    assert.equal(again.replayed, true);
    assert.equal(again.proposalId, first.proposalId);
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'owns'"), 1);
    await assert.rejects(() => propose({ ...body, relations: [{ subject: "me", predicate: "owns", object: "Car" }] }), /different request/);
    await assert.rejects(() => propose(body, "u2"), /different request/, "the acting user is part of the request hash");
    const otherCaller = await propose({ idempotencyKey: "turn-42", source: { type: "document", ref: "doc-9" }, entities: [{ name: "Bike", type: "object" }] }, null, knowledge);
    assert.equal(otherCaller.replayed, false, "keys are per caller");
  });

  test("idempotency: 8 concurrent duplicates apply once, the rest replay", async () => {
    const body = { idempotencyKey: "dup-race", source: conv(), relations: [{ subject: "me", predicate: "rides", object: { name: "Tram", type: "vehicle" } }] };
    const results = await Promise.all(Array.from({ length: 8 }, () => propose(body)));
    assert.equal(results.filter((r) => !r.replayed).length, 1);
    assert.equal(new Set(results.map((r) => r.proposalId)).size, 1);
    assert.equal(await count("SELECT count(*) n FROM memory_write_log WHERE idempotency_key = 'dup-race'"), 1);
    assert.equal(await count("SELECT count(*) n FROM memory_relation_sources s JOIN memory_relations r ON r.id = s.relation_id WHERE r.predicate = 'rides'"), 1);
  });

  // Concurrency tests: each submitProposal checks out its OWN pooled
  // connection and runs its own transaction; we assert the pool actually
  // opened several connections, i.e. the race really ran in parallel.
  test("concurrency: 12 parallel proposals (separate connections) create one entity and one active edge", async () => {
    const pids = new Set<number>();
    pool.on("connect", (c) => c.query("SELECT pg_backend_pid() AS p").then((r) => pids.add(r.rows[0].p)).catch(() => undefined));
    const turns = Array.from({ length: 12 }, (_, i) => conv(`race turn ${i}`, { session: "race" }));
    await Promise.all(turns.map((source) =>
      propose({ source, relations: [{ subject: "me", predicate: "follows", object: { name: "Race Corp", type: "organization" } }] })));
    assert.ok(pool.totalCount >= 2, `expected several pooled connections, got ${pool.totalCount}`);
    assert.equal(await count("SELECT count(*) n FROM entities WHERE name_key = 'race corp'"), 1);
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'follows' AND status = 'active'"), 1);
    assert.equal(
      await count("SELECT count(*) n FROM memory_relation_sources s JOIN memory_relations r ON r.id = s.relation_id WHERE r.predicate = 'follows'"),
      12, "every concurrent turn's evidence is kept",
    );
  });

  test("concurrency: parallel undated replaces leave one current value and an acyclic chain", async () => {
    const cities = ["Alpha City", "Beta City", "Gamma City", "Delta City", "Epsilon City", "Zeta City"];
    const results = await Promise.allSettled(cities.map((c) =>
      propose({ source: conv(), relations: [{ subject: "me", predicate: "based_in", object: { name: c, type: "place" }, mode: "replace" }] })));
    assert.ok(results.every((r) => r.status === "fulfilled"), JSON.stringify(results.filter((r) => r.status === "rejected")));
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'based_in' AND status = 'active'"), 1);
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'based_in' AND status = 'superseded' AND superseded_by IS NOT NULL"), 5);
    // Transaction time must stay coherent even though these transactions
    // started together and then queued on the relation lock.
    const rows = (await pool.query<{ id: string; accepted_at: Date; closed_at: Date | null; superseded_by: string | null }>(
      "SELECT id, accepted_at, closed_at, superseded_by FROM memory_relations WHERE predicate = 'based_in'")).rows;
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const r of rows) {
      if (r.closed_at) assert.ok(r.closed_at >= r.accepted_at, `closed_at ${r.closed_at.toISOString()} < accepted_at ${r.accepted_at.toISOString()}`);
      if (r.superseded_by) assert.ok(byId.get(r.superseded_by)!.accepted_at >= r.accepted_at, "successor accepted before its predecessor");
    }
  });

  test("knownAt: late acceptance, replacement and correction", async () => {
    const tick = () => new Promise((r) => setTimeout(r, 15));
    const tBefore = new Date().toISOString();
    await tick();
    // Accepted NOW but valid from last month: it was true then, but Amy
    // didn't know it then.
    const job = await propose({ source: conv(), relations: [{ subject: "me", predicate: "volunteers_at", object: { name: "Food Bank", type: "organization" }, validFrom: "2026-11-01" }] });
    const self = job.entities.find((e) => e.ref === "self")!.entityId!;
    const vol = async (o: { asOf?: string; knownAt?: string }) =>
      (await getEntityContext(pool, self, "u1", o))!.relations.filter((r) => r.predicate === "volunteers_at").map((r) => r.otherName);
    assert.deepEqual(await vol({ asOf: "2026-11-15T00:00:00Z" }), ["Food Bank"], "valid time: true last month");
    assert.deepEqual(await vol({ knownAt: tBefore }), [], "transaction time: not known before it was accepted");
    await tick();
    const tAccepted = new Date().toISOString();
    await tick();

    // Replaced now: a knownAt from before the replace still shows the old value.
    await propose({ source: conv(), relations: [{ subject: "me", predicate: "volunteers_at", object: { name: "Animal Shelter", type: "organization" }, mode: "replace" }] });
    await tick();
    const tReplaced = new Date().toISOString();
    await tick();
    assert.deepEqual(await vol({ knownAt: tAccepted }), ["Food Bank"]);
    assert.deepEqual(await vol({ knownAt: tReplaced }), ["Animal Shelter"]);

    // A later correction closes the shelter row but must not rewrite what
    // Amy believed at tReplaced.
    await propose({
      source: { type: "human_correction", ref: "amy-main", messageRef: say("No, I never volunteered at the Animal Shelter.") },
      relations: [{ subject: "me", predicate: "volunteers_at", object: "Animal Shelter", mode: "retract" }],
    });
    assert.deepEqual(await vol({ knownAt: tReplaced }), ["Animal Shelter"], "history of belief is not rewritten");
    assert.deepEqual(await vol({}), [], "current view reflects the correction");
    assert.deepEqual(await vol({ knownAt: tAccepted }), ["Food Bank"]);
  });

  test("idempotency: a retry returns the ORIGINAL stored outcome, not one recomputed against newer state", async () => {
    const body = { idempotencyKey: "replay-stale", source: conv(), relations: [{ subject: "me", predicate: "collects", object: { name: "Stamps", type: "hobby" } }] };
    const first = await propose(body);
    assert.equal(first.relations[0].outcome, "created");
    await propose({ source: conv(), relations: [{ subject: "me", predicate: "collects", object: "Stamps", mode: "end" }] });
    const retry = await propose(body);
    assert.equal(retry.replayed, true);
    // Compared as serialized JSON - what HTTP callers receive.
    assert.deepEqual({ ...retry, replayed: false }, JSON.parse(JSON.stringify(first)), "the original response, not a recomputation");
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'collects' AND status = 'active'"), 0, "the retry did not re-create the ended fact");
  });

  test("idempotency: concurrent duplicates of a proposal that ROLLS BACK still execute once", async () => {
    const body = {
      idempotencyKey: "dup-rollback",
      source: conv(),
      relations: [
        { subject: "me", predicate: "likes", object: { name: "Rollback Probe", type: "concept" } },
        { subject: "me", predicate: "works_at", object: "Fabrikam", mode: "replace", validFrom: "1990-01-01" },
      ],
    };
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => propose(body)));
    const responses = results.map((r) => (r.status === "rejected" ? (r.reason as ProposalRejectedError).response : r.value));
    assert.equal(responses.filter((r) => !r.replayed).length, 1, "exactly one execution; the rest replay the recorded rejection");
    assert.ok(responses.every((r) => r.rolledBack && r.status === "rejected"));
    assert.equal(await count("SELECT count(*) n FROM memory_write_log WHERE idempotency_key = 'dup-rollback'"), 1);
    assert.equal(await count("SELECT count(*) n FROM entities WHERE name = 'Rollback Probe'"), 0);
  });

  test("audit-write failure after a rollback is observable and never masks the 422", async () => {
    // A pool whose transactional connection works but every write to the
    // audit table fails - simulates the audit write itself breaking.
    // Both the in-transaction write (client.query) and the fallback write
    // (pool.query) are intercepted.
    const isAuditWrite = (sql: unknown) => typeof sql === "string" && sql.includes("INSERT INTO memory_write_log");
    const outage = () => Promise.reject(Object.assign(new Error("simulated audit outage"), { code: "XX000" }));
    const failing = new Proxy(pool, {
      get(target, prop) {
        if (prop === "query") {
          return (sql: unknown, ...rest: unknown[]) => (isAuditWrite(sql) ? outage() : (target.query as (...a: unknown[]) => unknown)(sql, ...rest));
        }
        if (prop === "connect") {
          return async () => {
            const client = await target.connect();
            const query = client.query.bind(client) as (...a: unknown[]) => unknown;
            const wrapped = Object.create(client) as typeof client;
            (wrapped as unknown as { query: unknown }).query = (sql: unknown, ...rest: unknown[]) => (isAuditWrite(sql) ? outage() : query(sql, ...rest));
            return wrapped;
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const logged: string[] = [];
    const origError = console.error;
    console.error = (...a: unknown[]) => logged.push(a.map(String).join(" "));
    const before = auditFailureCount();
    try {
      await assert.rejects(
        () => submitProposal(failing, lookup, agent, "u1", { source: conv(), relations: [{ subject: "me", predicate: "works_at", object: "Fabrikam", mode: "replace", validFrom: "1985-01-01" }] }),
        ProposalRejectedError,
      );
    } finally {
      console.error = origError;
    }
    assert.equal(auditFailureCount(), before + 1, "metric incremented");
    const line = logged.find((l) => l.includes("memory_audit_write_failed"));
    assert.ok(line, `structured log emitted; got: ${logged.join(" | ")}`);
    assert.equal(JSON.parse(line!).event, "memory_audit_write_failed");
  });

  test("transaction time stays coherent when a transaction started BEFORE the row it closes was accepted", async () => {
    // Deterministic version of the lock-queue race: tx1 starts, tx2
    // accepts a row and commits, then tx1 (still open) closes that row.
    const [s, o] = (await pool.query<{ id: string }>("SELECT id FROM entities WHERE type = 'organization' ORDER BY created_at LIMIT 2")).rows.map((r) => r.id);
    const tx1 = await pool.connect();
    try {
      await tx1.query("BEGIN");
      await tx1.query("SELECT 1");
      await new Promise((r) => setTimeout(r, 30));
      const id = (await pool.query<{ id: string }>(
        "INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, status) VALUES ($1, 'tx_order', $2, 'active') RETURNING id", [s, o])).rows[0].id;
      await tx1.query("UPDATE memory_relations SET status = 'superseded', valid_until = now() + interval '1 day' WHERE id = $1", [id]);
      await tx1.query("COMMIT");
      const t = await one<{ accepted_at: Date; closed_at: Date }>("SELECT accepted_at, closed_at FROM memory_relations WHERE id = $1", [id]);
      assert.ok(t.closed_at >= t.accepted_at, `closed_at ${t.closed_at.toISOString()} precedes accepted_at ${t.accepted_at.toISOString()}`);
    } finally {
      await tx1.query("ROLLBACK").catch(() => undefined);
      tx1.release();
    }
  });

  test("the DATABASE (not just the service) refuses invalid replacement chains", async () => {
    // Bypass the service entirely: what a buggy future writer could try.
    const ids = (await pool.query<{ id: string }>("SELECT id FROM entities WHERE type = 'organization' ORDER BY created_at LIMIT 3")).rows.map((r) => r.id);
    const [s, a, b] = ids;
    const ins = async (o: string, vf: string, status = "active") =>
      (await pool.query<{ id: string }>(
        "INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, valid_from, status) VALUES ($1, 'db_guard', $2, $3, $4) RETURNING id",
        [s, o, vf, status])).rows[0].id;
    const oldId = await ins(a, "2030-06-01");
    // closing before it started: CHECK
    await assert.rejects(pool.query("UPDATE memory_relations SET status = 'superseded', valid_until = '2030-01-01' WHERE id = $1", [oldId]), { code: "23514" });
    await pool.query("UPDATE memory_relations SET status = 'superseded', valid_until = '2030-07-01' WHERE id = $1", [oldId]);
    // successor that starts before the old row: trigger
    const early = await ins(b, "2030-01-01");
    await assert.rejects(pool.query("UPDATE memory_relations SET superseded_by = $2 WHERE id = $1", [oldId, early]), { code: "23514" });
    // successor with a different predicate: trigger
    const other = (await pool.query<{ id: string }>(
      "INSERT INTO memory_relations (subject_entity_id, predicate, object_entity_id, valid_from) VALUES ($1, 'db_guard_other', $2, '2030-07-01') RETURNING id", [s, b])).rows[0].id;
    await assert.rejects(pool.query("UPDATE memory_relations SET superseded_by = $2 WHERE id = $1", [oldId, other]), { code: "23514" });
    // a second active copy of the same edge: unique index
    await assert.rejects(ins(b, "2030-08-01"), { code: "23505" });
    // transaction-time columns can't be forged
    await pool.query("UPDATE memory_relations SET accepted_at = '2000-01-01', closed_at = NULL WHERE id = $1", [oldId]);
    const t = await one<{ accepted_at: Date; closed_at: Date | null }>("SELECT accepted_at, closed_at FROM memory_relations WHERE id = $1", [oldId]);
    assert.ok(t.accepted_at.getFullYear() > 2000 && t.closed_at, "trigger keeps accepted_at/closed_at");
  });

  test("acting-user authorization: only allow-listed users, and the body can't override", async () => {
    const secret = "test-secret-agent-0002";
    const app = express();
    app.use(express.json());
    app.use("/memory", memoryRouter({ getPool: () => pool, lookupMessage: lookup, tokens: new Map([[secret, "agent-service"]]), actingUsers: new Set(["u1"]) }));
    const server = app.listen(0);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/memory/proposals`;
    const post = (user: string, body: unknown) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "x-amy-user-id": user }, body: JSON.stringify(body) });
    try {
      const body = { source: conv("(u2 turn)", { user: "u2" }), relations: [{ subject: "me", predicate: "likes", object: "Postgres" }] };
      const res = await post("u2", body);
      assert.equal(res.status, 403, "authenticated caller, but not authorized for u2");
      assert.match(((await res.json()) as { error: string }).error, /not authorized to act for user/);
      assert.equal((await post("u1", { ...body, userId: "u2" })).status, 400, "body can't override identity");
    } finally {
      server.close();
    }
  });

  test("concurrency: out-of-order dated replaces can't corrupt the chain", async () => {
    const months = ["2031-04-01", "2031-01-01", "2031-06-01", "2031-02-01", "2031-05-01", "2031-03-01"];
    const results = await Promise.allSettled(months.map((m, i) =>
      propose({ source: conv(), relations: [{ subject: "me", predicate: "drives", object: { name: `Car ${i}`, type: "vehicle" }, mode: "replace", validFrom: m }] })));
    const failed = results.filter((r) => r.status === "rejected");
    assert.ok(failed.every((r) => (r as PromiseRejectedResult).reason instanceof ProposalRejectedError), "older replaces are refused, not silently applied");
    const rows = (await pool.query<{ id: string; status: string; valid_from: Date; valid_until: Date | null; superseded_by: string | null }>(
      "SELECT id, status, valid_from, valid_until, superseded_by FROM memory_relations WHERE predicate = 'drives'")).rows;
    assert.equal(rows.length, results.length - failed.length);
    const active = rows.filter((r) => r.status === "active");
    assert.equal(active.length, 1);
    assert.equal(active[0].valid_from.getTime(), Math.max(...rows.map((r) => r.valid_from.getTime())), "the current value is the latest-starting one");
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const r of rows.filter((x) => x.status === "superseded")) {
      const next = byId.get(r.superseded_by!)!;
      assert.ok(next, "every superseded row links to a stored successor");
      assert.ok(next.valid_from >= r.valid_from, "successors never start earlier");
      assert.equal(r.valid_until!.getTime(), next.valid_from.getTime(), "no gaps or overlaps in the chain");
    }
  });

  test("HTTP: auth, user scoping and status mapping", async () => {
    const secret = "test-secret-agent-0001";
    const kSecret = "test-secret-knowledge-1";
    const app = express();
    app.use(express.json());
    app.use("/memory", memoryRouter({ getPool: () => pool, lookupMessage: lookup, tokens: new Map([[secret, "agent-service"], [kSecret, "knowledge-engine"]]), actingUsers: new Set(["u1"]) }));
    app.use("/off", memoryRouter({ getPool: () => pool, lookupMessage: lookup, tokens: new Map(), actingUsers: new Set() }));
    const server = app.listen(0);
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${secret}`, "x-amy-user-id": "u1" }, path = "/memory") =>
      fetch(`${root}${path}/proposals`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    try {
      const good = { source: conv(), relations: [{ subject: "me", predicate: "visits", object: { name: "Museum", type: "place" } }] };
      assert.equal((await post(good, {}, "/off")).status, 503, "fails closed without tokens");
      assert.equal((await post(good, {})).status, 401);
      assert.equal((await post(good, { authorization: "Bearer wrong-token-xxxxxxxx" })).status, 401);
      assert.equal((await post(good, { authorization: `Bearer ${kSecret}`, "x-amy-user-id": "u1" })).status, 403, "knowledge-engine may not act for users");
      assert.equal((await post(good)).status, 200);
      assert.equal((await post({ ...good, userId: "admin" })).status, 400, "userId in the body is refused");
      assert.equal((await post({ relations: [] })).status, 400);
      assert.equal((await post({ source: { type: "document", ref: "d" }, entities: [{ name: "Doc Thing", type: "concept" }] })).status, 403, "source type not allowed for caller");
      assert.equal((await post({ source: { type: "human_correction", ref: "amy-main", messageRef: "999999" }, entities: [{ name: "Doc Thing", type: "concept" }] })).status, 403);
      const keyed = { idempotencyKey: "http-1", source: conv(), relations: [{ subject: "me", predicate: "visits", object: "Museum" }] };
      assert.equal((await post(keyed)).status, 200);
      assert.equal((await post({ ...keyed, relations: [{ subject: "me", predicate: "visits", object: { name: "Zoo", type: "place" } }] })).status, 409);
      const bad = await post({ source: conv(), relations: [{ subject: "me", predicate: "works_at", object: "Fabrikam", mode: "replace", validFrom: "1999-01-01" }] });
      assert.equal(bad.status, 422);
      const auth = { authorization: `Bearer ${secret}` };
      assert.equal((await fetch(`${root}/memory/entities/resolve?name=MUSEUM`)).status, 401, "reads are authenticated too");
      const resolve = await fetch(`${root}/memory/entities/resolve?name=MUSEUM`, { headers: auth });
      assert.equal(((await resolve.json()) as { candidates: unknown[] }).candidates.length, 1);
      assert.equal((await fetch(`${root}/memory/entities/not-a-uuid/context`, { headers: auth })).status, 400);
    } finally {
      server.close();
    }
  });
});
