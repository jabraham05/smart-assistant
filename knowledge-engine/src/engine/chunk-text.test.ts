import { test } from "node:test";
import assert from "node:assert/strict";
import { chunkText } from "./chunk-text.js";

test("chunkText: short text under target size stays one chunk", () => {
  const chunks = chunkText("Paragraph one.\n\nParagraph two.", 1000);
  assert.deepEqual(chunks, ["Paragraph one.\n\nParagraph two."]);
});

test("chunkText: splits once accumulated paragraphs would exceed target size", () => {
  const a = "a".repeat(600);
  const b = "b".repeat(600);
  const chunks = chunkText(`${a}\n\n${b}`, 1000);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0], a);
  assert.equal(chunks[1], b);
});

test("chunkText: a single oversized paragraph with no punctuation is hard-split by character window", () => {
  const long = "x".repeat(1500);
  const chunks = chunkText(long, 1000);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 1000);
  assert.equal(chunks[1].length, 500);
  assert.equal(chunks.join(""), long);
});

test("chunkText: a single oversized paragraph with sentences splits on sentence boundaries", () => {
  const sentence = "This is one sentence about Avengers Doomsday release plans and timing details here.";
  const long = Array(15).fill(sentence).join(" ");
  const chunks = chunkText(long, 300);
  assert.ok(chunks.length > 1, "expected more than one chunk from an oversized paragraph");
  for (const c of chunks) {
    assert.ok(c.length <= 300, `chunk exceeded target size: ${c.length} chars`);
  }
  // No content lost, just re-joined with single spaces instead of the
  // original (irrelevant for a run of same-length sentences joined by " ").
  assert.equal(chunks.join(" "), long);
});

test("chunkText: a real-world list-like paragraph (no blank lines between items) still gets split", () => {
  // Reproduces the real incident: list items with no blank-line separators
  // collapse into one giant "paragraph" under the naive \n\s*\n split.
  const items = Array.from({ length: 40 }, (_, i) => `Movie Title ${i} (202${i % 7}).`);
  const long = items.join("\n");
  const chunks = chunkText(long, 500);
  assert.ok(chunks.length > 1, "expected the oversized list to be split into multiple chunks");
  for (const c of chunks) {
    assert.ok(c.length <= 500, `chunk exceeded target size: ${c.length} chars`);
  }
});

test("chunkText: blank lines and whitespace-only paragraphs are dropped", () => {
  const chunks = chunkText("Para one.\n\n\n\n   \n\nPara two.", 1000);
  assert.deepEqual(chunks, ["Para one.\n\nPara two."]);
});

test("chunkText: empty input produces zero chunks", () => {
  assert.deepEqual(chunkText(""), []);
  assert.deepEqual(chunkText("   \n\n   "), []);
});
