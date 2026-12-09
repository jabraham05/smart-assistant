// The checker validates the benchmark itself: the real corpus must be clean,
// and each kind of malformation must be caught with a specific message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cloneCorpus, indexCorpus, loadCorpus, validateCorpus, type Corpus } from "./corpus.js";
import { readEmbeddingsFile, validateEmbeddings, encodeVector } from "./embeddings.js";

const base = loadCorpus();
const errorsAfter = (mutate: (c: Corpus) => void, denylist: string[] = []) => {
  const c = cloneCorpus(base);
  mutate(c);
  return validateCorpus(indexCorpus(c), { denylist });
};
const expectError = (errors: string[], re: RegExp) =>
  assert.ok(errors.some((e) => re.test(e)), `expected an error matching ${re}, got:\n  ${errors.join("\n  ")}`);

test("the committed corpus and embedding snapshot are valid", () => {
  assert.deepEqual(validateCorpus(base), []);
  assert.deepEqual(validateEmbeddings(base, readEmbeddingsFile(base)), []);
});

test("query ids must be unique; polarity must be valid", () => {
  expectError(errorsAfter((c) => { c.queries[1].id = c.queries[0].id; }), /duplicate id/);
  expectError(errorsAfter((c) => { (c.queries[0] as any).polarity = "maybe"; }), /polarity must be positive or negative/);
});

test("positive needs a grade-2 fact; negative can't have relevant facts", () => {
  const pos = base.queries.findIndex((q) => q.polarity === "positive");
  const neg = base.queries.findIndex((q) => q.polarity === "negative");
  expectError(errorsAfter((c) => { c.queries[pos].relevant = {}; }), /need at least one grade-2/);
  expectError(errorsAfter((c) => { c.queries[neg].relevant = { "f.u1.ffn": 2 }; }), /negative queries cannot have relevant/);
});

test("every referenced fact must exist; forbidden facts need a known reason", () => {
  const i = base.queries.findIndex((q) => Object.keys(q.forbidden).length > 0);
  expectError(errorsAfter((c) => { c.queries[0].relevant = { "f.nope": 2 }; }), /relevant fact f\.nope does not exist/);
  expectError(errorsAfter((c) => { c.queries[i].forbidden = { "f.nope": "rejected" }; }), /forbidden fact f\.nope does not exist/);
  expectError(errorsAfter((c) => {
    const [fid] = Object.keys(c.queries[i].forbidden);
    (c.queries[i].forbidden as any)[fid] = true;
  }), /needs a reason from/);
});

test("relevant facts must belong to the asking user and be retrievable", () => {
  const u1 = base.queries.findIndex((q) => q.user === "eval-u1" && q.polarity === "positive");
  expectError(errorsAfter((c) => { c.queries[u1].relevant = { "f.u2.ffn": 2 }; }), /belongs to eval-u2, not the asking user/);
  expectError(errorsAfter((c) => { c.queries[u1].relevant = { "f.u1.diet.vegan.claim": 2 }; }), /no retrievable \(grounded\) turn/);
});

test("facts must trace to source turns that assert them", () => {
  expectError(errorsAfter((c) => { c.facts[0].sourceTurns = ["t002"]; }), /does not assert it/);
  expectError(errorsAfter((c) => { c.facts[0].sourceTurns = []; }), /no source turns/);
  expectError(errorsAfter((c) => { c.turns.find((t) => t.asserts.length === 0)!.asserts.push("f.u1.ffn"); }), /asserts it but is not a source turn/);
});

test("relation-store form must pass the real normalizeProposal", () => {
  expectError(errorsAfter((c) => { c.facts[0].relation.predicate = "9_lives"; }), /rejected by normalizeProposal: invalid predicate/);
  expectError(errorsAfter((c) => { c.facts[0].relation.validFrom = "not a date"; }), /ISO dates/);
});

test("turn timestamps must be unique and user turns are user_stated", () => {
  expectError(errorsAfter((c) => { c.turns[1].createdAt = c.turns[0].createdAt; }), /is not unique/);
  expectError(errorsAfter((c) => { c.turns.find((t) => t.role === "user")!.grounding = "tool_verified"; }), /always user_stated/);
});

test("coverage minimums per category are enforced", () => {
  expectError(errorsAfter((c) => { c.queries = c.queries.filter((q) => !(q.category === "temporal" && q.polarity === "negative")); }),
    /coverage: temporal has 0 negative/);
});

test("personal data: unknown proper nouns, contact details and denylisted terms fail", () => {
  expectError(errorsAfter((c) => { c.turns[0].content += " I met Zebulon yesterday."; }), /"Zebulon" is not in placeholders\.json/);
  expectError(errorsAfter((c) => { c.turns[0].content += " mail me at someone@gmail.com"; }), /email address outside example domains/);
  assert.equal(errorsAfter((c) => { c.turns[0].content += " mail me at someone@example.com"; }).length, 0);
  expectError(errorsAfter((c) => { c.turns[0].content += " call 415 555 0134 x"; }), /phone\/card\/account-shaped/);
  expectError(errorsAfter((c) => { c.turns[0].content += " see https://real-site.test/x"; }), /URL outside example domains/);
  expectError(errorsAfter(() => {}, ["riverton"]), /matches a denylisted term/);
});

test("embedding snapshot: stale text, wrong dimensions, wrong model pin and missing vectors fail", () => {
  const file = readEmbeddingsFile(base)!;
  const edited = cloneCorpus(base);
  edited.turns[0].content += " (edited)";
  assert.ok(validateEmbeddings(edited, file).some((e) => /text changed since it was embedded/.test(e)));
  const short = structuredClone(file);
  short.turns[0].vector = encodeVector([1, 2, 3]);
  assert.ok(validateEmbeddings(base, short).some((e) => /has 3 dimensions, manifest pins 768/.test(e)));
  const otherModel = structuredClone(file);
  otherModel.ollamaDigest = "deadbeef";
  assert.ok(validateEmbeddings(base, otherModel).some((e) => /ollamaDigest deadbeef != manifest/.test(e)));
  const missing = structuredClone(file);
  missing.queries.pop();
  assert.ok(validateEmbeddings(base, missing).some((e) => /has no vector/.test(e)));
  assert.deepEqual(validateEmbeddings(base, null), ["embeddings.json is missing: run the explicit regeneration (npm run evaluation:embed)"]);
});
