import { test } from "node:test";
import assert from "node:assert/strict";
import { cosineSimilarity, keywordOverlapScore, pageToCandidates, candidateToRankedPassage } from "./web-search.js";

test("cosineSimilarity is 1 for identical vectors", () => {
  assert.equal(cosineSimilarity([1, 2, 3], [1, 2, 3]), 1);
});

test("cosineSimilarity is 0 for orthogonal vectors", () => {
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
});

test("cosineSimilarity is 0 (not NaN) when either vector is all zeros", () => {
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
  assert.equal(cosineSimilarity([1, 1], [0, 0]), 0);
});

test("keywordOverlapScore is 1 when every significant query keyword appears in the passage", () => {
  assert.equal(keywordOverlapScore("Warframe damage modding", "This page explains Warframe damage and modding."), 1);
});

test("keywordOverlapScore is 0 when the passage shares none of the query's significant keywords", () => {
  assert.equal(keywordOverlapScore("Warframe damage modding", "This page is about gardening tips and recipes."), 0);
});

test("keywordOverlapScore is 0 for an all-stopword query (no significant keywords to check)", () => {
  assert.equal(keywordOverlapScore("is the a of", "anything at all"), 0);
});

test("keywordOverlapScore reflects partial overlap", () => {
  // "warframe" and "modding" present, "veknom" absent - 2 of 3 significant keywords.
  const score = keywordOverlapScore("warframe veknom modding", "A guide to warframe modding mechanics.");
  assert.equal(score, 2 / 3);
});

// Fix #1 (evidence grounding, 2026-12-08, session amy-main): publishedDate
// was being silently dropped between the search result and the final
// ranked passage the model sees - these two pure helpers are the exact
// two spots that used to drop it, now split out so a future change
// can't quietly regress them without a failing test, no real network/
// embedding call required.

test("pageToCandidates: every chunk of a page carries that page's own publishedDate", () => {
  const page = { url: "https://example.com/a", title: "A", text: "x".repeat(50), publishedDate: "2026-02-08" };
  const candidates = pageToCandidates(page);
  assert.ok(candidates.length > 0);
  for (const c of candidates) {
    assert.equal(c.publishedDate, "2026-02-08");
    assert.equal(c.url, page.url);
    assert.equal(c.title, page.title);
  }
});

test("pageToCandidates: a page with no known publishedDate produces candidates with it undefined, not fabricated", () => {
  const page = { url: "https://example.com/b", title: "B", text: "some content here" };
  const candidates = pageToCandidates(page);
  assert.ok(candidates.length > 0);
  for (const c of candidates) {
    assert.equal(c.publishedDate, undefined);
  }
});

test("candidateToRankedPassage: carries publishedDate through into the ranked form", () => {
  const candidate = { text: "t", url: "https://example.com/c", title: "C", publishedDate: "2025-02-09" };
  const ranked = candidateToRankedPassage(candidate, 0.75);
  assert.equal(ranked.publishedDate, "2025-02-09");
  assert.equal(ranked.score, 0.75);
  assert.equal(ranked.text, "t");
});

test("candidateToRankedPassage: a candidate with no publishedDate stays undefined, not defaulted to something misleading", () => {
  const candidate = { text: "t", url: "https://example.com/d", title: "D" };
  const ranked = candidateToRankedPassage(candidate, 0.5);
  assert.equal(ranked.publishedDate, undefined);
});
