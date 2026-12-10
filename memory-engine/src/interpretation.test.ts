// The Planner's interpretation is untrusted model output: the parser
// accepts only the bounded contract shape. (Grounding in the user's data is
// covered by the database-backed suite, interpretation.integration.test.ts.)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  INTERPRETATION_LIMITS, InterpretationError, SYMMETRIC_PREDICATES, parseInterpretation, viewOf,
} from "./retrieval/interpretation.js";
import { visibleIn } from "./retrieval/evidence.js";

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
  assert.deepEqual(parseInterpretation(raw), { ...valid(), entities: ["Morgan"], time: { view: "current", date: "", precision: "" } });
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

test("time: known views only; a temporal view needs a real year, month or day", () => {
  rejects({ ...valid(), time: { view: "past", date: "" } }, /time.view/);
  for (const date of ["", "2025-3-1", "2025-13", "2025-02-30", "2025-13-45", "last year", "25", "1850", "2025-04-17T10:00"]) {
    rejects({ ...valid(), time: { view: "asOf", date } }, /YYYY|longer/);
  }
  rejects({ ...valid(), time: { view: "asOf", date: "2025", precision: "year" } }, /unknown field "precision" in time/);
  assert.deepEqual(viewOf(parseInterpretation({ ...valid(), time: { view: "current", date: "2025-03-15" } })), { kind: "current" });
});

test("temporal precision is what the question said: a day is an instant, a month or year a period", () => {
  const at = (date: string, view = "asOf") => parseInterpretation({ ...valid(), time: { view, date } });
  assert.equal(at("2025-04-17").time.precision, "day");
  assert.deepEqual(viewOf(at("2025-04-17")), { kind: "asOf", at: "2025-04-17T12:00:00Z" });
  assert.equal(at("2025-04").time.precision, "month");
  assert.deepEqual(viewOf(at("2025-04")), { kind: "asOf", at: "2025-04-01T00:00:00.000Z", until: "2025-05-01T00:00:00.000Z" });
  assert.deepEqual(viewOf(at("2025-12", "knownAt")), { kind: "knownAt", at: "2025-12-01T00:00:00.000Z", until: "2026-01-01T00:00:00.000Z" });
  assert.equal(at("2025").time.precision, "year");
  assert.deepEqual(viewOf(at("2025")), { kind: "asOf", at: "2025-01-01T00:00:00.000Z", until: "2026-01-01T00:00:00.000Z" });
  assert.equal(at("2024-02-29").time.precision, "day"); // a real leap day
  assert.equal(parseInterpretation(valid()).time.precision, "");
});

test("a period view shows facts that overlap it; an instant only facts true at that instant", () => {
  const f = (validFrom: string | null, validUntil: string | null) =>
    ({ status: "superseded", validFrom, validUntil, acceptedAt: "2020-01-01T00:00:00Z", closedAt: null });
  const year2025 = viewOf(parseInterpretation({ ...valid(), time: { view: "asOf", date: "2025" } }));
  const day = viewOf(parseInterpretation({ ...valid(), time: { view: "asOf", date: "2025-01-15" } }));
  const movedOutJune = f("2023-01-01T00:00:00Z", "2025-06-01T00:00:00Z");
  const movedInJune = f("2025-06-01T00:00:00Z", null);
  assert.ok(visibleIn(movedOutJune, year2025) && visibleIn(movedInJune, year2025), "both homes of 2025 are in the year");
  assert.ok(visibleIn(movedOutJune, day) && !visibleIn(movedInJune, day), "a January day saw only the first");
  assert.ok(!visibleIn(f("2026-01-01T00:00:00Z", null), year2025), "starting at the period's end is outside it");
  assert.ok(!visibleIn(f("2020-01-01T00:00:00Z", "2025-01-01T00:00:00Z"), year2025), "ending at its start is outside it");
});

test("nested objects reject unknown fields too", () => {
  rejects({ ...valid(), relations: [{ ...valid().relations[0], confidence: 0.9 }] }, /unknown field "confidence" in relations\[0\]/);
});

test("proposals are a current-view request only, and never implied", () => {
  assert.equal(parseInterpretation({ ...valid(), includeProposed: true }).includeProposed, true);
  assert.equal(parseInterpretation({ ...valid(), includeProposed: true, time: { view: "asOf", date: "2025-03" } }).includeProposed, false);
  assert.equal(parseInterpretation(valid()).includeProposed, false);
});

test("symmetric predicates are a short reviewed list; directional ones are not on it", () => {
  for (const p of ["married_to", "sibling_of"]) assert.ok(SYMMETRIC_PREDICATES.has(p));
  for (const p of ["reports_to", "leads", "owns", "works_at", "lives_in"]) assert.ok(!SYMMETRIC_PREDICATES.has(p));
});
