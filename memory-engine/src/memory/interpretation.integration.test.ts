// The Planner's interpretation, grounded against real rows (throwaway
// Postgres, scripts/test-memory-service.sh). The interpretation is
// untrusted: these tests pin that it can only narrow or bridge to the
// requesting user's own facts, in the stated direction, in the requested
// view - never widen to another user, a wrong direction, or a guessed name.
// Facts are written through the real write path. Placeholder names only.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { CALLER_POLICIES, type Caller } from "./auth.js";
import type { StoredMessage } from "./provenance.js";
import { submitProposal } from "./service.js";
import type { MemoryInterpretation, RelationHint } from "../retrieval/interpretation.js";
import { namedEntitiesIn, parseInterpretation, predicateVocabulary } from "../retrieval/interpretation.js";
import { retrieveMemory, type ContextItem } from "../retrieval/retrieve.js";
import express from "express";
import type { AddressInfo } from "node:net";
import { hybridSearchMemory } from "../db.js";
import { searchRouter } from "../search-route.js";

const port = process.env.MEMORY_TEST_PG_PORT;
const skip = !port && "MEMORY_TEST_PG_PORT not set (run scripts/test-memory-service.sh)";
const agent: Caller = { name: "agent-service", policy: CALLER_POLICIES["agent-service"] };
const EMBEDDING = Array(768).fill(0.01);

describe("Planner interpretation, grounded (integration)", { skip }, () => {
  let research: Pool, memory: Pool;
  const messages = new Map<number, StoredMessage>();
  let nextId = 70_000;
  const conv = (user: string) => {
    const id = nextId++;
    messages.set(id, { role: "user", userId: user, sessionId: `s-${user}`, content: "(turn)" });
    return { type: "conversation", ref: `s-${user}`, messageRef: String(id) };
  };
  const propose = async (user: string, body: Record<string, unknown>) => {
    const res = await submitProposal(research, async (id) => messages.get(id) ?? null, agent, user, { source: conv(user), ...body });
    for (const r of res.relations) assert.ok(!/rejected|error/.test(r.outcome), JSON.stringify(r));
    return res;
  };

  before(async () => {
    const opts = { host: "127.0.0.1", port: Number(port), user: "assistant", password: "test", max: 10 };
    research = new Pool({ ...opts, database: "research_retrieval" });
    memory = new Pool({ ...opts, database: "memory_retrieval" });
    // u1
    await propose("u1", {
      entities: [{ name: "Morgan Lee", type: "person", aliases: ["Mojo"] }],
      relations: [{ subject: "me", predicate: "reports_to", object: "Morgan Lee" }],
    });
    await propose("u1", { relations: [{ subject: { name: "Riley Park", type: "person" }, predicate: "reports_to", object: "me" }] });
    await propose("u1", {
      relations: [{ subject: { name: "Jamie Stone", type: "person" }, predicate: "married_to", object: { name: "Chris Vale", type: "person" } }],
    });
    await propose("u1", { relations: [{ subject: "me", predicate: "lives_in", object: { name: "Oakdale", type: "place" }, validFrom: "2023-01-01" }] });
    await propose("u1", {
      relations: [{ subject: "me", predicate: "lives_in", object: { name: "Riverton", type: "place" }, mode: "replace", validFrom: "2025-06-01" }],
    });
    await propose("u1", { relations: [{ subject: "me", predicate: "prefers", object: { name: "Dark Mode", type: "concept" }, confidence: 0.3 }] });
    await propose("u1", { relations: [{ subject: "me", predicate: "neighbor_of", object: { name: "Jordan Blake", type: "person" } }] });
    await propose("u1", {
      relations: [{ subject: { name: "Jordan Avery", type: "person" }, predicate: "works_on", object: { name: "Lumen", type: "project" } }],
    });
    await propose("u1", { relations: [{ subject: "me", predicate: "works_at", object: { name: "Fabrikam", type: "organization" } }] });
    // u2: a shared entity (Fabrikam), a predicate u1 never uses, a person
    // only u2 knows.
    await propose("u2", { relations: [{ subject: "me", predicate: "reports_to", object: { name: "Dana Cruz", type: "person" } }] });
    await propose("u2", {
      relations: [{ subject: { name: "Quinn Hart", type: "person" }, predicate: "sponsors", object: { name: "Fabrikam", type: "organization" } }],
    });
  });
  after(async () => {
    await research?.end();
    await memory?.end();
  });

  // Through the real parser, as /search does - never a hand-built contract.
  type Raw = Omit<Partial<MemoryInterpretation>, "time"> & { time?: { view: string; date: string } };
  const interp = (o: Raw = {}): MemoryInterpretation => parseInterpretation({
    fromMemory: true, entities: [], relations: [], time: { view: "current", date: "" }, includeProposed: false, ...o,
  });
  const rel = (predicate: string, concept: string, subject = "", object = ""): RelationHint => ({ concept, predicate, subject, object });
  const ask = (user: string, q: string, i?: MemoryInterpretation) =>
    retrieveMemory(memory, research, EMBEDDING, q, { userId: user, ...(i ? { interpretation: i } : {}) });
  const facts = (items: ContextItem[]) => items.filter((x) => x.kind === "fact").map((x) => (x.kind === "fact" ? x.text : "")).sort();

  test("the vocabulary is the user's own predicates, never another user's", async () => {
    const v1 = await predicateVocabulary(research, "u1");
    assert.ok(v1.includes("reports_to") && v1.includes("married_to"));
    assert.ok(!v1.includes("sponsors"), "sponsors is only u2's");
    assert.deepEqual(await predicateVocabulary(research, "u2"), ["reports_to", "sponsors"]);
  });

  test("a bridge answers the question's own word with the user's predicate, in the stated direction", async () => {
    const q = "Who is my manager?";
    assert.deepEqual(facts((await ask("u1", q)).items), [], "without the interpretation: a vocabulary gap");
    const r = await ask("u1", q, interp({ relations: [rel("reports_to", "manager", "user")] }));
    assert.deepEqual(facts(r.items), ["the user reports to Morgan Lee"], "Riley reports TO the user: wrong direction");
    assert.deepEqual(r.interpretation?.ignored, []);
  });

  test("a direction contradicting the bridge is withdrawn, even where the words match lexically", async () => {
    const q = "Who reports to me?";
    assert.deepEqual(facts((await ask("u1", q)).items), ["Riley Park reports to the user", "the user reports to Morgan Lee"],
      "uninterpreted: the word 'report' matches both directions");
    const r = await ask("u1", q, interp({ relations: [rel("reports_to", "reports", "", "user")] }));
    assert.deepEqual(facts(r.items), ["Riley Park reports to the user"]);
  });

  test("a named endpoint must fit: a directional predicate is never read backwards", async () => {
    const r = await ask("u1", "Who does Morgan Lee report to?", interp({ entities: [], relations: [rel("reports_to", "report", "Morgan Lee")] }));
    assert.deepEqual(facts(r.items), [], "the user reports to Morgan, not Morgan to anyone");
  });

  test("a symmetric predicate fits in either orientation", async () => {
    const r = await ask("u1", "Who is Chris Vale married to?", interp({ relations: [rel("married_to", "married", "Chris Vale")] }));
    assert.deepEqual(facts(r.items), ["Jamie Stone married to Chris Vale"]);
  });

  test("a relationship word that is not in the question is refused", async () => {
    const r = await ask("u1", "Where do I work?", interp({ relations: [rel("reports_to", "manager", "user")] }));
    assert.ok(!facts(r.items).some((t) => t.includes("Morgan")));
    assert.match(r.interpretation!.ignored.join(" | "), /concept "manager" is not words of the question/);
  });

  test("a predicate the user doesn't have is refused, even if another user has it", async () => {
    const r = await ask("u1", "Who sponsors Fabrikam?", interp({ relations: [rel("sponsors", "sponsors", "", "Fabrikam")] }));
    assert.match(r.interpretation!.ignored.join(" | "), /predicate sponsors: not in the user's relations/);
    assert.ok(!facts(r.items).some((t) => t.includes("Quinn")), "u2's fact never reaches u1");
  });

  test("names: an alias resolves; an ambiguous or unknown name is refused, never guessed", async () => {
    const alias = await ask("u1", "What about Mojo?", interp({ entities: ["Mojo"] }));
    assert.deepEqual(facts(alias.items), ["the user reports to Morgan Lee"]);
    const ambiguous = await ask("u1", "What does Jordan do?", interp({ entities: ["Jordan"] }));
    assert.match(ambiguous.interpretation!.ignored.join(" | "), /name "Jordan": ambiguous/);
    assert.deepEqual(ambiguous.interpretation!.entities, []);
    const unknown = await ask("u1", "What about Taylor?", interp({ entities: ["Taylor"] }));
    assert.match(unknown.interpretation!.ignored.join(" | "), /name "Taylor": not one of the user's entities/);
  });

  test("a bridge with an endpoint that doesn't ground is dropped whole, not loosened", async () => {
    const r = await ask("u1", "Who is Taylor's manager?", interp({ relations: [rel("reports_to", "manager", "Taylor")] }));
    assert.deepEqual(r.interpretation!.bridges, []);
    assert.match(r.interpretation!.ignored.join(" | "), /an endpoint does not resolve/);
    assert.deepEqual(facts(r.items), []);
  });

  test("an unanchored bridge (both sides open) is refused: it would credit every fact with that predicate", async () => {
    // The wrong-but-plausible reading: "phone number" -> works_at, anchored to nothing.
    const r = await ask("u1", "What's Jordan Blake's phone number?", interp({ relations: [rel("works_at", "phone number")] }));
    assert.deepEqual(r.interpretation!.bridges, []);
    assert.match(r.interpretation!.ignored.join(" | "), /no anchored endpoint/);
    assert.ok(!facts(r.items).some((t) => t.includes("works at")), "no works_at fact is credited with 'phone number'");
  });

  test("another user's entities and facts can't be requested", async () => {
    const r = await ask("u1", "What about Quinn Hart?", interp({ entities: ["Quinn Hart"] }));
    assert.match(r.interpretation!.ignored.join(" | "), /name "Quinn Hart": not one of the user's entities/);
    // A shared entity resolves, but only to the requesting user's facts.
    const shared = await ask("u1", "What about Fabrikam?", interp({ entities: ["Fabrikam"] }));
    assert.deepEqual(facts(shared.items), ["the user works at Fabrikam"]);
    for (const x of shared.items) if (x.kind === "fact") assert.equal(x.provenance.userId, "u1");
    const u2 = await ask("u2", "What about Fabrikam?", interp({ entities: ["Fabrikam"] }));
    assert.deepEqual(facts(u2.items), ["Quinn Hart sponsors Fabrikam"]);
  });

  test("proposals only when explicitly requested, current view only, labelled as proposed", async () => {
    const q = "Do I prefer dark mode?";
    assert.deepEqual(facts((await ask("u1", q, interp())).items), []);
    const r = await ask("u1", q, interp({ includeProposed: true }));
    assert.deepEqual(facts(r.items), ["the user prefers Dark Mode (proposed)"]);
    // Visible is not relevant: a proposal still has to cover the question.
    const loose = await ask("u1", "Am I thinking about dark mode?", interp({ includeProposed: true }));
    assert.deepEqual(facts(loose.items), [], "'thinking' is uncovered: below the fact coverage threshold");
    const past = await ask("u1", q, interp({ includeProposed: true, time: { view: "asOf", date: "2026-01-01" } }));
    assert.deepEqual(facts(past.items), [], "a temporal view never admits proposals");
    const home = await ask("u1", "Where do I live?", interp({ includeProposed: true }));
    assert.ok(!facts(home.items).some((t) => t.includes("Oakdale")), "proposals never admit superseded facts");
  });

  test("over HTTP, flag on vs off, against these databases", async () => {
    const config = {
      port: 0, postgres: { host: "127.0.0.1", port: Number(port), database: "memory_retrieval", user: "assistant", password: "test" },
      researchDatabase: "research_retrieval", ollamaHost: "", embeddingModel: "",
    };
    const serve = async (mode: "legacy" | "v2") => {
      const app = express();
      app.use(express.json());
      app.use(searchRouter({
        mode, embed: async () => EMBEDDING,
        legacySearch: (e, q, o) => hybridSearchMemory(config, e, q, o),
        memoryDb: () => memory, researchDb: () => research,
      }));
      const server = app.listen(0);
      const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const post = async (body: unknown) => {
        const r = await fetch(`${root}/search`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: r.status, json: (await r.json()) as Record<string, any> };
      };
      return { server, post, root };
    };
    // The wire form (what the Planner sends), not the parsed one.
    const question = {
      query: "Who is my manager?", userId: "u1",
      interpretation: { ...interp({ relations: [rel("reports_to", "manager", "user")] }), time: { view: "current", date: "" } },
    };

    const on = await serve("v2");
    try {
      const r = await on.post(question);
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.results.map((x: { content: string }) => x.content), ["the user reports to Morgan Lee"]);
      assert.ok(r.json.results.every((x: { engineDecided: boolean }) => x.engineDecided));
      assert.ok(r.json.items.every((x: ContextItem) => x.kind !== "fact" || x.provenance.userId === "u1"));
      assert.equal((await on.post({ ...question, interpretation: { ...question.interpretation, extra: 1 } })).status, 400);
      const u2 = await on.post({ ...question, userId: "u2" });
      assert.deepEqual(u2.json.results.map((x: { content: string }) => x.content), ["the user reports to Dana Cruz"], "u2 gets only u2's fact");
      const options = await fetch(`${on.root}/interpretation-options`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "u2", message: "Does Quinn Hart know Morgan Lee?" }),
      });
      assert.deepEqual(await options.json(), { mode: "v2", predicates: ["reports_to", "sponsors"], names: ["Quinn Hart"] }, "u2's menu: u2's predicates, u2's entities only");
    } finally {
      on.server.close();
    }

    const off = await serve("legacy");
    try {
      const r = await off.post(question);
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.json), ["results"], "legacy response shape");
      assert.deepEqual(r.json.results, [], "legacy searches turns only, and this user has none");
    } finally {
      off.server.close();
    }
  });

  test("asOf (true in the world) and knownAt (believed at the time) give different, correct answers", async () => {
    const q = "Where did I live?";
    const at = (view: "current" | "asOf" | "knownAt", date = "") => ask("u1", q, interp({ time: { view, date } })).then((r) => facts(r.items));
    assert.deepEqual(await at("current"), ["the user lives in Riverton (from 2025-06-01)"]);
    assert.deepEqual(await at("asOf", "2024-03-01"), ["the user lives in Oakdale (from 2023-01-01; until 2025-06-01; superseded)"]);
    assert.deepEqual(await at("asOf", "2025-08-01"), ["the user lives in Riverton (from 2025-06-01)"]);
    assert.deepEqual(await at("knownAt", "2024-03-01"), [], "nothing was recorded yet in 2024");
    assert.deepEqual(await at("knownAt", "2100-01-01"), ["the user lives in Riverton (from 2025-06-01)"]);
  });

  test("temporal precision: a year or month is a period, never an invented day", async () => {
    const q = "Where did I live?";
    const at = (view: "asOf" | "knownAt", date: string) => ask("u1", q, interp({ time: { view, date } })).then((r) => facts(r.items));
    const oakdale = "the user lives in Oakdale (from 2023-01-01; until 2025-06-01; superseded)";
    const riverton = "the user lives in Riverton (from 2025-06-01)";
    assert.deepEqual(await at("asOf", "2025"), [oakdale, riverton], "the move was in 2025: both homes of 2025");
    assert.deepEqual(await at("asOf", "2025-05"), [oakdale], "May 2025: before the move");
    assert.deepEqual(await at("asOf", "2025-06"), [riverton], "June 2025: the move took effect on the 1st");
    assert.deepEqual(await at("asOf", "2024"), [oakdale]);
    assert.deepEqual(await at("asOf", "2022"), [], "nothing was true yet in 2022");
    // Transaction time: these facts were recorded when this suite ran, so a
    // past year knew nothing and the current year knew the recorded state.
    assert.deepEqual(await at("knownAt", "2024"), []);
    assert.deepEqual(await at("knownAt", String(new Date().getUTCFullYear())), [oakdale, riverton],
      "this year the user first believed Oakdale, then Riverton: both beliefs overlap the year");
  });

  test("named-entity options: only names in the message that resolve uniquely to the user's own entities", async () => {
    const names = (user: string, m: string) => namedEntitiesIn(research, user, m);
    assert.deepEqual(await names("u1", "What does Morgan Lee's team work on?"), ["Morgan Lee"], "possessive stripped; longest phrase only");
    assert.deepEqual(await names("u1", "did mojo approve it?"), ["mojo"], "an alias, as written, even uncapitalised: it IS the alias");
    assert.deepEqual(await names("u1", "Is Jordan coming?"), [], "two Jordans: ambiguous, not offered");
    assert.deepEqual(await names("u1", "Is Jordan Blake coming?"), ["Jordan Blake"]);
    assert.deepEqual(await names("u1", "where did I park the car?"), [], "a common word that happens to be in a name is not a mention");
    assert.deepEqual(await names("u1", "Did Riley Park call?"), ["Riley Park"]);
    assert.deepEqual(await names("u1", "Did Morgan approve it?"), ["Morgan"], "part of a person's name, capitalised");
    assert.deepEqual(await names("u1", "Is Dark enabled? I prefer Dark Mode"), ["Dark Mode"], "part of a non-person's name is not a mention; its whole name is");
    assert.deepEqual(await names("u1", "Who sponsors Fabrikam?"), ["Fabrikam"], "a whole organization name");
    assert.deepEqual(await names("u1", "Did Quinn Hart call? And Dana Cruz?"), [], "u2's people are never on u1's menu");
    assert.deepEqual(await names("u2", "Did Quinn Hart call? And Morgan Lee?"), ["Quinn Hart"]);
    assert.deepEqual(await names("u1", "Who am I? What about me?"), [], "the self entity is never a name option");
    assert.deepEqual(await names("u1", ""), []);
  });
});
