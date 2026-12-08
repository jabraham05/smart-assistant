import { test } from "node:test";
import assert from "node:assert/strict";
import { cosineSimilarity, keywordOverlapScore, selectDiversePassages, type RankedPassage } from "./web-search.js";

function passage(url: string, score: number): RankedPassage {
  return { text: `text for ${url}`, url, title: url, score };
}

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

test("selectDiversePassages: a dominant domain is capped when a genuinely diverse alternative exists", () => {
  // Reproduces the real incident (narrow-current-event, session amy-main):
  // one domain scores well on 6 of its own chunks, but two other distinct
  // domains also cleared the floor - diversity should win over raw score
  // for those two slots instead of a 7th/8th disneyplus.com chunk.
  const sorted = [
    ...Array.from({ length: 6 }, (_, i) => passage(`https://disneyplus.com/page-${i}`, 1 - i * 0.01)),
    passage("https://comicbookmovie.com/a", 0.5),
    passage("https://polygon.com/b", 0.4),
  ];
  // Requesting exactly as many slots as genuine diversity provides (2
  // capped disneyplus.com + the 2 alternatives) - large enough to show
  // the cap holds, small enough that backfill isn't needed to explain it.
  const selected = selectDiversePassages(sorted, 4, 2);
  const domains = selected.map((p) => new URL(p.url).hostname);
  assert.equal(domains.filter((d) => d === "disneyplus.com").length, 2, "dominant domain capped at 2 when alternatives exist");
  assert.ok(domains.includes("comicbookmovie.com"));
  assert.ok(domains.includes("polygon.com"));
});

test("selectDiversePassages: backfills from the dominant domain only when no other sources cleared the floor", () => {
  // The 100%-single-domain case from the real test suite (narrow-current-
  // event: all 8 qualifying passages were disneyplus.com) - there's
  // nothing to diversify with, so returning fewer than requested just to
  // enforce the cap would throw away real, qualifying signal for no gain.
  const sorted = Array.from({ length: 8 }, (_, i) => passage(`https://disneyplus.com/page-${i}`, 1 - i * 0.01));
  const selected = selectDiversePassages(sorted, 8, 2);
  assert.equal(selected.length, 8, "no alternative sources exist, so the cap must not withhold available signal");
});

test("selectDiversePassages: backfills from the capped domain when no other sources exist to fill remaining slots", () => {
  // Same single-domain pool, but asking for only 2 passages total - no
  // backfill needed since the cap already satisfies maxPassages.
  const sorted = Array.from({ length: 8 }, (_, i) => passage(`https://disneyplus.com/page-${i}`, 1 - i * 0.01));
  const selected = selectDiversePassages(sorted, 2, 2);
  assert.equal(selected.length, 2);
  assert.equal(selected[0].url, "https://disneyplus.com/page-0");
  assert.equal(selected[1].url, "https://disneyplus.com/page-1");
});

test("selectDiversePassages: mixed domains - cap applies per domain, diverse sources all get a slot", () => {
  const sorted = [
    passage("https://kaxo.io/a", 0.9),
    passage("https://kaxo.io/b", 0.88),
    passage("https://kaxo.io/c", 0.85),
    passage("https://kaxo.io/d", 0.8),
    passage("https://github.com/x", 0.75),
    passage("https://medium.com/y", 0.7),
  ];
  const selected = selectDiversePassages(sorted, 4, 2);
  const domains = selected.map((p) => new URL(p.url).hostname);
  assert.equal(selected.length, 4);
  assert.equal(domains.filter((d) => d === "kaxo.io").length, 2, "kaxo.io should be capped at 2");
  assert.ok(domains.includes("github.com"), "github.com should get a slot instead of a 3rd kaxo.io passage");
  assert.ok(domains.includes("medium.com"), "medium.com should get a slot instead of a 4th kaxo.io passage");
});
