import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ProposalError,
  canonicalJson,
  compareProperties,
  decideStatus,
  normalizePredicate,
  normalizeProposal,
  normalizeType,
  parseEntityRef,
} from "./proposal.js";

const source = { type: "conversation", ref: "amy-main", messageRef: "t1" };

test("normalizePredicate snake-cases model output and rejects garbage", () => {
  assert.equal(normalizePredicate("Works At"), "works_at");
  assert.equal(normalizePredicate(" works-at "), "works_at");
  assert.equal(normalizePredicate("USES"), "uses");
  assert.equal(normalizePredicate("!!!"), null);
  assert.equal(normalizePredicate("2fast"), null);
  assert.equal(normalizePredicate(""), null);
});

test("normalizeType lowercases and validates", () => {
  assert.equal(normalizeType("Organization"), "organization");
  assert.equal(normalizeType("Programming Language"), "programming_language");
  assert.equal(normalizeType("??"), null);
});

test("parseEntityRef: self markers resolve to the user, never by name", () => {
  for (const s of ["me", "User", " I ", "myself", { name: "user", type: "person" }, { self: true }]) {
    assert.deepEqual(parseEntityRef(s), { kind: "self" }, JSON.stringify(s));
  }
  // "me" typed as something other than a person is just a name.
  assert.deepEqual(parseEntityRef({ name: "me", type: "band" }), { kind: "name", name: "me", type: "band" });
});

test("parseEntityRef: ids, names, and knowledge records", () => {
  assert.deepEqual(parseEntityRef({ id: "00000000-0000-0000-0000-00000000000A" }), {
    kind: "id",
    id: "00000000-0000-0000-0000-00000000000a",
  });
  assert.equal(typeof parseEntityRef({ id: "nope" }), "string");
  assert.deepEqual(parseEntityRef({ name: "Fabrikam", type: "Organization" }), {
    kind: "name",
    name: "Fabrikam",
    type: "organization",
  });
  assert.match(parseEntityRef({ name: "x", type: "fact" }) as string, /knowledge record/);
  assert.equal(typeof parseEntityRef({}), "string");
});

test("decideStatus: inference and low confidence are held as proposed", () => {
  assert.equal(decideStatus("human", 0.9), "active");
  assert.equal(decideStatus("human", 0.59), "proposed");
  assert.equal(decideStatus("inference", 1), "proposed");
  assert.equal(decideStatus("attested", 0.6), "active");
});

test("compareProperties distinguishes same / enrich / conflict", () => {
  assert.equal(compareProperties({ role: "Engineer" }, { role: "Engineer" }).kind, "same");
  assert.equal(compareProperties({ role: "Engineer" }, {}).kind, "same");
  const enrich = compareProperties({ role: "Engineer" }, { team: "Data" });
  assert.equal(enrich.kind, "enrich");
  assert.deepEqual(enrich.merged, { role: "Engineer", team: "Data" });
  const conflict = compareProperties({ role: "Engineer", team: "Data" }, { role: "Manager" });
  assert.equal(conflict.kind, "conflict");
  assert.deepEqual(conflict.conflictingKeys, ["role"]);
});

test("canonicalJson is key-order independent", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } }), canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
});

test("normalizeProposal: envelope errors throw", () => {
  assert.throws(() => normalizeProposal(null), ProposalError);
  assert.throws(() => normalizeProposal({ relations: [{}] }), /source is required/);
  assert.throws(() => normalizeProposal({ source: { type: "vibes", ref: "x" }, relations: [{}] }), /source.type/);
  assert.throws(() => normalizeProposal({ source: { type: "document" }, relations: [{}] }), /source.ref/);
  assert.throws(() => normalizeProposal({ source }), /no entities or relations/);
  assert.throws(
    () => normalizeProposal({ source, relations: Array.from({ length: 51 }, () => ({})) }),
    /at most/,
  );
});

test("normalizeProposal: bad items are rejected individually, good ones pass", () => {
  const p = normalizeProposal({
    source,
    relations: [
      { subject: "me", predicate: "Works At", object: { name: "Fabrikam", type: "organization" }, properties: { role: "Engineer" } },
      { subject: "me", predicate: "!!", object: "Fabrikam" },
      { subject: "Fabrikam", predicate: "owns", object: "fabrikam" },
      { subject: "me", predicate: "uses", object: "Postgres", confidence: 2 },
      { subject: "me", predicate: "uses", object: "Postgres", validFrom: "2026-02-01", validUntil: "2026-01-01" },
      { subject: "me", predicate: "uses", object: "Postgres", properties: ["x"] },
      { subject: "me", predicate: "uses", object: "Postgres", mode: "obliterate" },
    ],
  });
  assert.equal(p.relations.length, 1);
  assert.equal(p.relations[0].predicate, "works_at");
  assert.equal(p.relations[0].mode, "add");
  assert.deepEqual(
    p.rejections.map((r) => r.index),
    [1, 2, 3, 4, 5, 6],
  );
  // Index 2: "Fabrikam" -> "fabrikam" differs only by case, so it's a
  // self-relation and is rejected before touching the database.
  assert.match(p.rejections[1].reason, /same entity/);
});

test("normalizeProposal: retract needs a human_correction source (conversation is not enough)", () => {
  const rel = { subject: "me", predicate: "works_at", object: "Fabrikam", mode: "retract" };
  assert.equal(normalizeProposal({ source: { ...source, type: "human_correction" }, relations: [rel] }).relations.length, 1);
  assert.equal(normalizeProposal({ source, relations: [rel] }).relations.length, 0);
  const inferred = normalizeProposal({ source: { type: "model_inference", ref: "x" }, relations: [rel] });
  assert.equal(inferred.relations.length, 0);
  assert.match(inferred.rejections[0].reason, /retract requires/);
});

test("normalizeProposal: excerpt is capped, dates normalized to ISO", () => {
  const p = normalizeProposal({
    source: { ...source, excerpt: "a".repeat(5000) },
    relations: [{ subject: "me", predicate: "uses", object: "Postgres", validFrom: "2026-12-01" }],
  });
  assert.equal(p.source.excerpt!.length, 2000);
  assert.equal(p.relations[0].validFrom, "2026-12-01T00:00:00.000Z");
});

test("normalizeProposal: identity can't be asserted in the body", () => {
  const rel = { subject: "me", predicate: "uses", object: "Postgres" };
  assert.throws(() => normalizeProposal({ userId: "admin", source, relations: [rel] }), /X-Amy-User-Id/);
  assert.throws(() => normalizeProposal({ caller: "chat-ui", source, relations: [rel] }), /API token/);
});
