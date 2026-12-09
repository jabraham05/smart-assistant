// The Planner's interpretation is untrusted model output: the parser
// accepts only the bounded contract shape. (Grounding in the user's data is
// covered by the database-backed suite, interpretation.integration.test.ts.)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  INTERPRETATION_LIMITS, InterpretationError, SYMMETRIC_PREDICATES, parseInterpretation, viewOf,
} from "./retrieval/interpretation.js";

const valid = () => ({
  fromMemory: true,
  entities: ["Morgan"],
  relations: [{ concept: "manager", predicate: "reports_to", subject: "user", object: "" }],
  time: { view: "current", date: "" },
  includeProposed: false,
});
const rejects = (raw: unknown, re: RegExp) => assert.throws(() => parseInterpretation(raw), (e: unknown) => e instanceof InterpretationError && re.test(e.message));

test("a well-formed contract parses unchanged (trimmed)", () => {
  const raw = valid();
  raw.entities = ["  Morgan "];
  assert.deepEqual(parseInterpretation(raw), { ...valid(), entities: ["Morgan"] });
});

test("malformed top level is refused", () => {
  for (const raw of [null, "x", 3, [], undefined]) rejects(raw, /must be an object/);
  rejects({ ...valid(), fromMemory: "yes" }, /fromMemory/);
  rejects({ ...valid(), includeProposed: 1 }, /includeProposed/);
  rejects({ ...valid(), time: null }, /time must be an object/);
  rejects({ ...valid(), entities: "Morgan" }, /entities/);
  rejects({ ...valid(), entities: [7] }, /entities\[0\] must be a string/);
  rejects({ ...valid(), relations: [null] }, /relations\[0\] must be an object/);
  rejects({ ...valid(), relations: [{ concept: "x", predicate: "p", subject: "" }] }, /relations\[0\]\.object/);
});

test("unknown fields are refused, at the top level", () => {
  rejects({ ...valid(), userId: "eval-u2" }, /unknown field "userId"/);
  rejects({ ...valid(), facts: [] }, /unknown field "facts"/);
});

test("oversized arrays and strings are refused", () => {
  rejects({ ...valid(), entities: Array.from({ length: INTERPRETATION_LIMITS.entities + 1 }, (_, i) => `E${i}`) }, /at most/);
  const r = valid().relations[0];
  rejects({ ...valid(), relations: Array(INTERPRETATION_LIMITS.relations + 1).fill(r) }, /at most/);
  rejects({ ...valid(), entities: ["x".repeat(INTERPRETATION_LIMITS.nameLength + 1)] }, /longer than/);
  rejects({ ...valid(), relations: [{ ...r, concept: "x".repeat(INTERPRETATION_LIMITS.conceptLength + 1) }] }, /longer than/);
});

test("a predicate must look like a predicate", () => {
  rejects({ ...valid(), relations: [{ ...valid().relations[0], predicate: "Reports To" }] }, /not a predicate/);
  rejects({ ...valid(), relations: [{ ...valid().relations[0], predicate: "x'; drop table" }] }, /not a predicate/);
  assert.equal(parseInterpretation({ ...valid(), relations: [{ ...valid().relations[0], predicate: "" }] }).relations[0].predicate, "");
});

test("time: known views only; a temporal view needs a real date", () => {
  rejects({ ...valid(), time: { view: "past", date: "" } }, /time.view/);
  rejects({ ...valid(), time: { view: "asOf", date: "" } }, /YYYY-MM-DD/);
  rejects({ ...valid(), time: { view: "asOf", date: "2025-3-1" } }, /YYYY-MM-DD|longer/);
  rejects({ ...valid(), time: { view: "knownAt", date: "2025-13-45" } }, /YYYY-MM-DD/);
  rejects({ ...valid(), time: { view: "asOf", date: "last year" } }, /YYYY-MM-DD|longer/);
  const i = parseInterpretation({ ...valid(), time: { view: "asOf", date: "2025-03-15" } });
  assert.deepEqual(viewOf(i), { kind: "asOf", at: "2025-03-15T12:00:00Z" });
  assert.deepEqual(viewOf(parseInterpretation({ ...valid(), time: { view: "current", date: "2025-03-15" } })), { kind: "current" });
});

test("proposals are a current-view request only, and never implied", () => {
  assert.equal(parseInterpretation({ ...valid(), includeProposed: true }).includeProposed, true);
  assert.equal(parseInterpretation({ ...valid(), includeProposed: true, time: { view: "asOf", date: "2025-03-15" } }).includeProposed, false);
  assert.equal(parseInterpretation(valid()).includeProposed, false);
});

test("symmetric predicates are a short reviewed list; directional ones are not on it", () => {
  for (const p of ["married_to", "sibling_of"]) assert.ok(SYMMETRIC_PREDICATES.has(p));
  for (const p of ["reports_to", "leads", "owns", "works_at", "lives_in"]) assert.ok(!SYMMETRIC_PREDICATES.has(p));
});
