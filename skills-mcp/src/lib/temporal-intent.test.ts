import { test } from "node:test";
import assert from "node:assert/strict";
import { hasExplicitDateReference, hasRelativeTemporalIntent, resolveTopic } from "./temporal-intent.js";

// Fix #3 (temporal query construction, 2026-12-08, session amy-main) -
// test table is the user's own approved query-boundary set. A fixed `now`
// keeps these stable regardless of which year the suite actually runs in.
const NOW = new Date("2026-12-08T00:00:00Z");

test("resolveTopic: relative-only query forces news (gets recency + publishedDate)", () => {
  assert.equal(resolveTopic("What is the latest stable version of Node.js?", undefined, NOW), "news");
  assert.equal(resolveTopic("who won the most recent Super Bowl", undefined, NOW), "news");
  assert.equal(resolveTopic("who is the current Microsoft CEO", undefined, NOW), "news");
});

test("resolveTopic: explicit non-current year preserves the caller's topic, never forced to news", () => {
  assert.equal(resolveTopic("Super Bowl in 2025", undefined, NOW), "general");
  assert.equal(resolveTopic("Microsoft's 2024 revenue", undefined, NOW), "general");
  // Even if the caller explicitly asked for "news" with an explicit year,
  // that's still respected as-is - explicit date just means "don't force it".
  assert.equal(resolveTopic("Microsoft's 2024 revenue", "news", NOW), "news");
});

test("resolveTopic: explicit non-current year wins over a relative word in the same query", () => {
  // Ambiguous combination - explicit beats implicit, so this must not be
  // forced toward "news" just because "most recent" is also present.
  assert.equal(resolveTopic("most recent Super Bowl in 2025", undefined, NOW), "general");
});

test("resolveTopic: a relative query anchored only to the CURRENT year still forces news", () => {
  // Real, live-verified finding: the model's own retry query for "most
  // recent Super Bowl" was "most recent super bowl winner 2026" - the
  // model tacking the current year onto its own query while resolving
  // "most recent", not a deliberate historical anchor. Must not be
  // treated the same as "Super Bowl in 2025".
  assert.equal(resolveTopic("most recent super bowl winner 2026", undefined, NOW), "news");
  assert.equal(resolveTopic("latest news 2026", undefined, NOW), "news");
});

test("resolveTopic: a month name plus year is also an explicit date reference", () => {
  assert.equal(resolveTopic("What happened in February 2025?", undefined, NOW), "general");
});

test("resolveTopic: no temporal signal at all preserves the caller's topic/default", () => {
  assert.equal(resolveTopic("what is RAG", undefined, NOW), "general");
  assert.equal(resolveTopic("what is RAG", "news", NOW), "news");
});

test("hasRelativeTemporalIntent/hasExplicitDateReference are independently correct", () => {
  assert.equal(hasRelativeTemporalIntent("the latest release"), true);
  assert.equal(hasRelativeTemporalIntent("a release from last year"), false);
  assert.equal(hasExplicitDateReference("in 2025", NOW), true);
  assert.equal(hasExplicitDateReference("in 2026", NOW), false);
  assert.equal(hasExplicitDateReference("recently", NOW), false);
});
