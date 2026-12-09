// WP3 integration tests: entity resolution (items 1-3). Same harness as
// service.integration.test.ts (scripts/test-memory-service.sh, throwaway
// Postgres, migrations 23/37/38/39). Placeholder names only.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { CALLER_POLICIES, type Caller } from "./auth.js";
import type { StoredMessage } from "./provenance.js";
import { resolveEntity, submitProposal, type EntityOutcome, type ProposalResponse } from "./service.js";

const port = process.env.MEMORY_TEST_PG_PORT;
const skip = !port && "MEMORY_TEST_PG_PORT not set (run scripts/test-memory-service.sh)";

const agent: Caller = { name: "agent-service", policy: CALLER_POLICIES["agent-service"] };
const knowledge: Caller = { name: "knowledge-engine", policy: CALLER_POLICIES["knowledge-engine"] };
const ui: Caller = { name: "chat-ui", policy: CALLER_POLICIES["chat-ui"] };

describe("WP3 entity resolution (integration)", { skip }, () => {
  let pool: Pool;
  before(() => {
    pool = new Pool({ host: "127.0.0.1", port: Number(port), database: "research_resolution", user: "assistant", password: "test", max: 20 });
  });
  after(async () => {
    await pool?.end();
  });

  const messages = new Map<number, StoredMessage>();
  let nextId = 50_000;
  const say = (content: string, o: { user?: string; role?: string } = {}) => {
    const id = nextId++;
    messages.set(id, { role: o.role ?? "user", userId: o.user ?? "r1", sessionId: "amy-main", content });
    return String(id);
  };
  const lookup = async (id: number) => messages.get(id) ?? null;
  const conv = (content = "(turn)", user = "r1") => ({ type: "conversation", ref: "amy-main", messageRef: say(content, { user }) });
  const propose = (body: Record<string, unknown>, user: string | null = "r1", caller: Caller = agent): Promise<ProposalResponse> =>
    submitProposal(pool, lookup, caller, user, body);
  const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(sql, params)).rows[0].n);
  const entityNamed = (res: ProposalResponse, ref: string) => res.entities.find((e) => e.ref.includes(ref)) as EntityOutcome;
  const create = async (name: string, type: string, extra: Record<string, unknown> = {}) => {
    const res = await propose({ source: conv(), entities: [{ name, type, ...extra }] });
    assert.equal(res.entities[0].outcome, "created", `${name}: ${JSON.stringify(res.entities[0])}`);
    return res.entities[0].entityId!;
  };

  test("SQL rules: token and typo functions, including known false positives", async () => {
    const tok = async (s: string) => (await pool.query<{ t: string[] }>("SELECT memory_name_tokens($1) AS t", [s])).rows[0].t;
    assert.deepEqual(await tok("Contoso Ltd."), ["contoso"]);
    assert.deepEqual(await tok("The Inc"), [], "filler-only names have no tokens and match nothing");
    assert.deepEqual(await tok("Car 1"), ["1", "car"], "digits are kept");
    assert.deepEqual(await tok("J. Rivera"), ["rivera"], "single letters are dropped");
    const typo = async (a: string, b: string) =>
      (await pool.query<{ m: boolean }>("SELECT memory_typo_match(memory_name_key($1), memory_name_key($2)) AS m", [a, b])).rows[0].m;
    assert.equal(await typo("Fabrikm", "Fabrikam"), true);
    assert.equal(await typo("Jordan Smyth", "Jordan Smith"), true);
    for (const [a, b] of [
      ["Northwind", "Northwood"], // distance 2 at 9 chars
      ["Zeta City", "Delta City"], // differing word < 5 chars
      ["Apollo 11", "Apollo 13"], // digits
      ["Mark", "Mary"], // short
      ["Jordan Smyth", "Jordon Smith"], // two words differ
      ["Fabrikam", "Fabrikam"], // identical is an exact match, not a typo
    ]) {
      assert.equal(await typo(a, b), false, `${a} vs ${b}`);
    }
  });

  test("item 1: a partial name never silently creates a duplicate (subset and superset)", async () => {
    const full = await create("Jordan Avery", "person");
    const jordans = () => count("SELECT count(*) n FROM entities WHERE match_tokens @> ARRAY['jordan']");
    const before = await jordans();
    const res = await propose({ source: conv(), relations: [{ subject: "me", predicate: "knows", object: { name: "Jordan", type: "person" } }] });
    const jordan = entityNamed(res, "jordan");
    assert.equal(jordan.outcome, "needs_resolution");
    assert.equal(jordan.entityId, null);
    assert.deepEqual(jordan.candidates, [full]);
    assert.equal(jordan.resolution!.candidates[0].matchedBy, "token_subset");
    assert.equal(res.relations[0].outcome, "unresolved");
    assert.equal(await jordans(), before, "no Jordan entity was created");

    const short = await create("Priya", "person");
    const sup = await propose({ source: conv(), entities: [{ name: "Priya Natarajan", type: "person" }] });
    assert.equal(sup.entities[0].outcome, "needs_resolution");
    assert.deepEqual(sup.entities[0].candidates, [short]);
    assert.equal(sup.entities[0].resolution!.candidates[0].matchedBy, "token_superset");

    const org = await create("Woodgrove Bank", "organization");
    const legal = await propose({ source: conv(), entities: [{ name: "Woodgrove Bank Ltd", type: "organization" }] });
    assert.deepEqual(legal.entities[0].candidates, [org], "legal suffixes don't hide a near-match");

    const typo = await create("Lamnaprise", "organization");
    const t = await propose({ source: conv(), entities: [{ name: "Lamnaprse", type: "organization" }] });
    assert.equal(t.entities[0].resolution!.candidates[0].matchedBy, "typo");
    assert.deepEqual(t.entities[0].candidates, [typo]);
  });

  test("item 1: no plausible match -> normal creation (false-positive guards)", async () => {
    await create("Southwind", "organization");
    await create("Southwood", "organization"); // distance 2 at 9 chars: distinct
    await create("Vessel 1", "object");
    await create("Vessel 2", "object");
    await create("Zeta Plaza", "place");
    await create("Delta Plaza", "place");
    await create("Harbor", "place");
    await create("Harbor Lee", "person"); // different type: never a candidate
    await create("Inc", "organization"); // no tokens -> matches nothing
  });

  test("item 3: a selection must come from the recorded candidate set", async () => {
    const a = await create("Quinn Harper", "person");
    const ask = await propose({ source: conv(), entities: [{ name: "Quinn", type: "person" }] });
    const req = ask.entities[0].resolution!;
    assert.equal(req.kind, "possible");
    assert.ok(req.candidates[0].relations !== undefined && req.expiresAt);

    const stranger = await create("Unrelated Person", "person");
    const pick = (choose: string, o: { caller?: Caller; user?: string; name?: string; type?: string; requestId?: string } = {}) =>
      propose(
        { source: o.caller === ui ? { type: "human_correction", ref: "lab" } : conv("(pick)", o.user ?? "r1"),
          entities: [{ name: o.name ?? "Quinn", type: o.type ?? "person", resolution: { requestId: o.requestId ?? req.requestId, choose } }] },
        o.user ?? "r1", o.caller ?? agent,
      );
    const arbitrary = await pick(stranger);
    assert.equal(arbitrary.entities[0].outcome, "rejected");
    assert.match(arbitrary.entities[0].reason!, /not among the offered candidates/);
    assert.match((await pick(a, { user: "r2" })).entities[0].reason!, /different caller or user/);
    assert.match((await pick(a, { caller: ui })).entities[0].reason!, /different caller or user/);
    assert.match((await pick(a, { name: "Quin" })).entities[0].reason!, /different name/);
    assert.match((await pick(a, { type: "organization" })).entities[0].reason!, /different type/);
    assert.match((await pick(a, { requestId: "00000000-0000-4000-8000-000000000000" })).entities[0].reason!, /unknown resolution request/);

    const ok = await pick(a);
    assert.equal(ok.entities[0].outcome, "resolved");
    assert.equal(ok.entities[0].matchedBy, "selected");
    assert.equal(ok.entities[0].entityId, a);

    await pool.query("UPDATE memory_resolution_requests SET expires_at = now() - interval '1 second' WHERE id = $1", [req.requestId]);
    assert.match((await pick(a)).entities[0].reason!, /expired/);
  });

  test("item 3: choosing \"new\" creates only if no new candidates appeared", async () => {
    await create("Rowan Ellis", "person");
    const ask = await propose({ source: conv(), entities: [{ name: "Rowan", type: "person" }] });
    const requestId = ask.entities[0].resolution!.requestId;
    // A new near-match appears before the caller answers.
    const late = await create("Rowan Blake", "person").catch(async () => {
      // "Rowan Blake" is itself a possible match of "Rowan Ellis"? No - neither
      // token set contains the other. Created normally.
      throw new Error("unexpected");
    });
    const again = await propose({ source: conv(), entities: [{ name: "Rowan", type: "person", resolution: { requestId, choose: "new" } }] });
    assert.equal(again.entities[0].outcome, "needs_resolution");
    assert.ok(again.entities[0].candidates!.includes(late));
    assert.match(again.entities[0].reason!, /appeared since/);

    const fresh = again.entities[0].resolution!.requestId;
    const made = await propose({ source: conv(), entities: [{ name: "Rowan", type: "person", resolution: { requestId: fresh, choose: "new" } }] });
    assert.equal(made.entities[0].outcome, "created");
    const plain = await propose({ source: conv(), entities: [{ name: "Rowan", type: "person" }] });
    assert.equal(plain.entities[0].outcome, "resolved", "the new entity is now an exact match");
  });

  test("item 3: ambiguous exact matches use the same validated selection", async () => {
    await pool.query("INSERT INTO entities (type, name) VALUES ('person', 'Taylor Brooks'), ('person', 'Taylor Brooks')");
    const ask = await propose({ source: conv(), relations: [{ subject: "me", predicate: "works_with", object: { name: "Taylor Brooks", type: "person" } }] });
    const t = entityNamed(ask, "taylor brooks");
    assert.equal(t.outcome, "ambiguous");
    assert.equal(t.resolution!.kind, "ambiguous");
    assert.equal(t.candidates!.length, 2);
    const chosen = t.candidates![1];
    const res = await propose({
      source: conv(),
      relations: [{ subject: "me", predicate: "works_with", object: { name: "Taylor Brooks", type: "person", resolution: { requestId: t.resolution!.requestId, choose: chosen } } }],
    });
    assert.equal(res.relations[0].outcome, "created");
    assert.equal(await count("SELECT count(*) n FROM memory_relations WHERE predicate = 'works_with' AND object_entity_id = $1", [chosen]), 1);
  });

  test("item 3: candidates carry context so the caller's model can tell them apart", async () => {
    const lead = await create("Morgan Lee", "person", { description: "Team lead" });
    await propose({ source: conv(), relations: [{ subject: { id: lead }, predicate: "works_at", object: { name: "Tailspin Toys", type: "organization" } }] });
    const res = await resolveEntity(pool, "Morgan", "person", "r1");
    const c = res.possible.find((x) => x.id === lead)!;
    assert.equal(c.description, "Team lead");
    assert.deepEqual(c.relations, [{ predicate: "works_at", direction: "out", otherName: "Tailspin Toys" }]);
  });

  test("item 1: concurrent partial-name creates can't both win", async () => {
    const names = ["Skyler", "Skyler Grant", "Skyler", "Skyler Grant", "Skyler", "Skyler Grant"];
    await Promise.all(names.map((n) => propose({ source: conv(), entities: [{ name: n, type: "person" }] })));
    assert.equal(await count("SELECT count(*) n FROM entities WHERE match_tokens @> ARRAY['skyler']"), 1);
  });

  test("item 2: self aliases only from verified human authority", async () => {
    const self = (await propose({ source: conv("hi"), entities: [{ self: true }] })).entities[0].entityId!;

    const inferred = await propose({ source: { type: "model_inference", ref: "r" }, entities: [{ self: true, aliases: ["Alex Rivera"] }] });
    assert.match(inferred.entities[0].warnings![0], /verified user statement or a human UI/);
    const tool = await propose({ source: { type: "tool_observation", ref: "t" }, entities: [{ self: true, aliases: ["Alex Rivera"] }] });
    assert.match(tool.entities[0].warnings![0], /verified user statement/);
    const fake = await propose({ source: { type: "conversation", ref: "amy-main", messageRef: say("hello"), excerpt: "I'm Alex Rivera" }, entities: [{ self: true, aliases: ["Alex Rivera"] }] });
    assert.match(fake.entities[0].warnings![0], /verified user statement/, "a fabricated quote is not a verified statement");
    assert.equal(await count("SELECT count(*) n FROM entities WHERE id = $1 AND aliases @> ARRAY['alex rivera']", [self]), 0);

    const real = await propose({ source: { ...conv("By the way, I'm Alex Rivera."), excerpt: "I'm Alex Rivera" }, entities: [{ self: true, aliases: ["Alex Rivera"] }] });
    assert.equal(real.entities[0].warnings, undefined);
    const byName = await propose({ source: conv(), entities: [{ name: "Alex Rivera", type: "person" }] });
    assert.equal(byName.entities[0].entityId, self, "the user's name now resolves to the user");
    assert.equal(byName.entities[0].matchedBy, "alias");
    const partial = await propose({ source: conv(), entities: [{ name: "Alex", type: "person" }] });
    assert.equal(partial.entities[0].outcome, "needs_resolution");
    assert.ok(partial.entities[0].resolution!.candidates.some((c) => c.id === self && c.isSelf));

    const viaUi = await propose({ source: { type: "human_correction", ref: "amy-lab", excerpt: "added in Amy Lab" }, entities: [{ self: true, aliases: ["A. Rivera"] }] }, "r1", ui);
    assert.equal(viaUi.entities[0].warnings, undefined);
    assert.equal(await count("SELECT count(*) n FROM entities WHERE id = $1 AND aliases @> ARRAY['a. rivera']", [self]), 1);

    // Another user can't see r1's self entity at all.
    const other = await propose({ source: conv("(r9)", "r9"), entities: [{ name: "Alex Rivera", type: "person" }] }, "r9");
    assert.equal(other.entities[0].outcome, "created");
    assert.notEqual(other.entities[0].entityId, self);
  });

  test("item 2: a self alias that another person already uses is skipped and points at merge", async () => {
    await create("Casey Morgan", "person");
    const res = await propose({ source: { ...conv("I'm Casey Morgan"), excerpt: "Casey Morgan" }, entities: [{ self: true, aliases: ["Casey Morgan"] }] });
    assert.match(res.entities[0].warnings![0], /casey morgan' skipped: another person .* merge/);
  });

  test("aliases on an existing entity can't come from inference", async () => {
    const id = await create("Adventure Works", "organization");
    const res = await propose({ source: { type: "model_inference", ref: "x" }, entities: [{ id, aliases: ["AdvWorks"] }] }, null, knowledge);
    assert.match(res.entities[0].warnings![0], /can't come from inference/);
    assert.equal(await count("SELECT count(*) n FROM entities WHERE id = $1 AND cardinality(aliases) = 0", [id]), 1);
    const created = await propose({ source: { type: "model_inference", ref: "x" }, entities: [{ name: "Fourth Coffee", type: "organization", aliases: ["4th Coffee"] }] }, null, knowledge);
    assert.equal(created.entities[0].warnings, undefined, "aliases on an entity created by the same proposal are fine");
  });
});
