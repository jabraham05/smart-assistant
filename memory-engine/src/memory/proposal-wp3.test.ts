// Unit tests for the WP3 envelope additions: resolution choices, "correct",
// relationId / expectedVersion, and the merge envelope.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeMerge } from "./merge.js";
import { ProposalError, SINGLE_VALUED_PREDICATES, normalizePredicate, normalizeProposal, parseEntityRef } from "./proposal.js";

test("single-valued predicate list stays conservative and normalized", () => {
  assert.deepEqual([...SINGLE_VALUED_PREDICATES].sort(), ["born_in", "lives_in", "married_to", "reports_to"]);
  for (const p of SINGLE_VALUED_PREDICATES) assert.equal(normalizePredicate(p), p, `${p} must be in normalized form`);
  for (const multi of ["works_at", "owns", "uses", "knows", "member_of", "studied_at"]) {
    assert.ok(!SINGLE_VALUED_PREDICATES.has(multi), `${multi} can legitimately have several current values`);
  }
});

const UUID = "3f2a1c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const UUID2 = "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b";
const source = { type: "conversation", ref: "amy-main", messageRef: "12" };
const fixSource = { ...source, type: "human_correction" };

test("parseEntityRef: resolution choices must cite a request id and choose an id or \"new\"", () => {
  const ok = parseEntityRef({ name: "Jordan", type: "person", resolution: { requestId: UUID, choose: "new" } });
  assert.ok(typeof ok !== "string" && ok.kind === "name" && ok.resolution?.choose === "new");
  assert.equal(typeof parseEntityRef({ name: "Jordan", resolution: { requestId: "nope", choose: "new" } }), "string");
  assert.equal(typeof parseEntityRef({ name: "Jordan", resolution: { requestId: UUID, choose: "Jordan Avery" } }), "string",
    "a model can't choose by name, only by an offered id");
});

test("normalizeProposal: correct needs a human_correction source and an actual change", () => {
  const rel = { subject: "me", predicate: "works_at", object: "Fabrikam", mode: "correct", correction: { properties: { role: "Manager" } } };
  const ok = normalizeProposal({ source: fixSource, relations: [rel] });
  assert.equal(ok.relations[0].mode, "correct");
  assert.deepEqual(ok.relations[0].correction!.properties, { role: "Manager" });
  assert.match(normalizeProposal({ source, relations: [rel] }).rejections[0].reason, /correct requires a human_correction source/);
  assert.match(normalizeProposal({ source: fixSource, relations: [{ ...rel, correction: {} }] }).rejections[0].reason, /changes nothing/);
  assert.equal(normalizeProposal({ source: fixSource, relations: [{ ...rel, correction: undefined }] }).relations.length, 0);
});

test("normalizeProposal: relationId must be a uuid, expectedVersion a positive integer", () => {
  const rel = { subject: "me", predicate: "uses", object: "Postgres" };
  const ok = normalizeProposal({ source, relations: [{ ...rel, relationId: UUID, expectedVersion: 3 }] });
  assert.equal(ok.relations[0].relationId, UUID);
  assert.equal(ok.relations[0].expectedVersion, 3);
  for (const bad of [{ relationId: "12" }, { expectedVersion: 0 }, { expectedVersion: 1.5 }, { expectedVersion: "2" }]) {
    assert.equal(normalizeProposal({ source, relations: [{ ...rel, ...bad }] }).relations.length, 0, JSON.stringify(bad));
  }
  assert.equal(normalizeProposal({ source, relations: [rel] }).relations[0].expectedVersion, null);
});

test("normalizeMerge: two distinct entity ids and a human_correction source, nothing else", () => {
  const m = normalizeMerge({ sourceEntityId: UUID.toUpperCase(), targetEntityId: UUID2, source: fixSource, idempotencyKey: "k" });
  assert.equal(m.sourceEntityId, UUID);
  assert.equal(m.idempotencyKey, "k");
  for (const bad of [
    { sourceEntityId: UUID, targetEntityId: UUID, source: fixSource },
    { sourceEntityId: "Litware", targetEntityId: UUID2, source: fixSource },
    { sourceEntityId: UUID, targetEntityId: UUID2 },
    { sourceEntityId: UUID, targetEntityId: UUID2, source },
    { sourceEntityId: UUID, targetEntityId: UUID2, source: { type: "model_inference", ref: "x" } },
    { sourceEntityId: UUID, targetEntityId: UUID2, source: fixSource, idempotencyKey: "" },
    [],
  ]) {
    assert.throws(() => normalizeMerge(bad), ProposalError, JSON.stringify(bad));
  }
});
