// Retrieval v2's pure parts (the database parts are exercised end to end by
// the evaluation benchmark).
import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleIn } from "./retrieval/evidence.js";
import { contentTerms, renderFact, retrievalMode, retrieveMemory, tieBreak } from "./retrieval/retrieve.js";

const fact = (o: Partial<Parameters<typeof visibleIn>[0]>) => ({
  status: "active", validFrom: null, validUntil: null, acceptedAt: "2025-01-01T00:00:00Z", closedAt: null, ...o,
});

test("current view: only active facts", () => {
  for (const status of ["proposed", "superseded", "rejected"]) assert.equal(visibleIn(fact({ status }), { kind: "current" }), false);
  assert.equal(visibleIn(fact({}), { kind: "current" }), true);
});

test("asOf view: validity window; no stated start counts from when it was recorded", () => {
  const oakdale = fact({ status: "superseded", validUntil: "2025-06-01T00:00:00Z", acceptedAt: "2024-11-18T00:00:00Z" });
  assert.equal(visibleIn(oakdale, { kind: "asOf", at: "2025-03-15" }), true);
  assert.equal(visibleIn(oakdale, { kind: "asOf", at: "2025-07-01" }), false, "ended");
  assert.equal(visibleIn(oakdale, { kind: "asOf", at: "2019-06-01" }), false, "nothing supports it before it was recorded");
  assert.equal(visibleIn(fact({ validFrom: "2010-01-01T00:00:00Z" }), { kind: "asOf", at: "2019-06-01" }), true, "a stated start is trusted");
  assert.equal(visibleIn(fact({ status: "rejected", validFrom: "2010-01-01T00:00:00Z" }), { kind: "asOf", at: "2019-06-01" }), false);
});

test("knownAt view: what was believed current at T", () => {
  const f = fact({ status: "superseded", acceptedAt: "2025-01-01T00:00:00Z", closedAt: "2025-06-01T00:00:00Z" });
  assert.equal(visibleIn(f, { kind: "knownAt", at: "2024-12-31" }), false);
  assert.equal(visibleIn(f, { kind: "knownAt", at: "2025-03-01" }), true);
  assert.equal(visibleIn(f, { kind: "knownAt", at: "2025-06-01" }), false);
  assert.equal(visibleIn(fact({ acceptedAt: null, status: "proposed" }), { kind: "knownAt", at: "2030-01-01" }), false);
});

test("a temporal view drops calendar words from the query, a current view keeps them", () => {
  const terms = { weights: { live: 2, march: 1, "2025": 1, summer: 1 } };
  assert.deepEqual(Object.keys(contentTerms(terms, { kind: "asOf", at: "2025-03-15" }).weights), ["live"]);
  assert.deepEqual(contentTerms(terms, { kind: "current" }), terms);
});

test("facts render with status and validity; the user's own entity is 'the user'", () => {
  const text = renderFact({
    id: "x", userId: "u1", subjectId: "s", subject: "Alex", subjectIsSelf: true, predicate: "lives_in", objectId: "o",
    object: "Oakdale", objectIsSelf: false, properties: {}, status: "superseded", validFrom: null,
    validUntil: "2025-06-01T00:00:00.000Z", acceptedAt: null, closedAt: null, sources: [],
  });
  assert.equal(text, "the user lives in Oakdale (until 2025-06-01; superseded)");
});

test("mode flag: legacy by default, v2 on request, anything else refused", () => {
  assert.equal(retrievalMode(undefined), "legacy");
  assert.equal(retrievalMode("v2"), "v2");
  assert.throws(() => retrievalMode("V2 "));
});

test("equal rank is broken by the data, never by a database-generated id", () => {
  const fact = (factId: string, text: string, acceptedAt: string | null) => ({
    kind: "fact" as const, via: "direct" as const, subject: "s", predicate: "p", object: "o", properties: {}, text, coverage: 1, matched: [],
    provenance: { factId, userId: "u1", status: "active", validFrom: null, validUntil: null, acceptedAt, closedAt: null, sources: [] }, tokens: 5,
  });
  const turn = (id: number) => ({
    kind: "turn" as const, via: "direct" as const, id, sessionId: "s", role: "user", content: "c", truncated: false, createdAt: new Date(0),
    grounding: "user_stated", domain: null, taskContextId: null, similarity: 0, coverage: 1, matched: [], supports: [], tokens: 5,
  });
  const older = fact("ffff", "b fact", "2025-01-01T00:00:00Z"), newer = fact("0000", "z fact", "2026-01-01T00:00:00Z");
  assert.ok(tieBreak(newer, older) < 0, "more recently accepted first, whatever the ids");
  // The same two facts with ids swapped (another database): same order.
  assert.ok(tieBreak(fact("0000", "a", "2025-01-01T00:00:00Z"), fact("ffff", "b", "2025-01-01T00:00:00Z")) < 0);
  assert.ok(tieBreak(fact("ffff", "a", "2025-01-01T00:00:00Z"), fact("0000", "b", "2025-01-01T00:00:00Z")) < 0, "text before id");
  assert.ok(tieBreak(older, turn(1)) < 0 && tieBreak(turn(1), older) > 0, "facts before turns");
  assert.ok(tieBreak(turn(3), turn(7)) < 0, "turns in insertion order");
});

test("v2 refuses to run without a user", async () => {
  const never = { query: () => { throw new Error("must not query"); } } as never;
  await assert.rejects(() => retrieveMemory(never, never, [0], "q", { userId: " " }), /userId is required/);
});
