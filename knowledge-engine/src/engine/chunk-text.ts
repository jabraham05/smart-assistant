// Naive fixed-size chunking on paragraph boundaries, matching
// research_pipeline's known-working ~1000-char target baseline rather than
// inventing a new size with no evidence behind it. Split out as its own
// pure function (no I/O) so it's directly unit-testable, same reasoning as
// event-bus's matchKeywords() extraction.
//
// Real, live-verified incident (2026-12-02, session amy-main): a single
// oversized paragraph used to become its own unsplit chunk, no matter how
// large - the original design bet that "paragraphs" would stay reasonably
// sized in practice. A real movie-watch-order page broke that bet: list
// items extracted with no blank lines between them collapsed into one
// ~6,000-char "paragraph," which the embedding ranker correctly scored as
// relevant (something in it matched), but the downstream per-passage
// truncation (skills-mcp's slice(0, N)) then kept only its first few
// hundred characters - the article's ad-copy intro, not the list that
// earned the score. splitOversizedParagraph below gives any paragraph
// past targetSize a real fallback split (sentence boundaries, then a hard
// character window as a last resort for punctuation-free runs like a bare
// list), so truncation downstream has an actually-sized unit to work
// with instead of an arbitrarily large one.
const SENTENCE_BOUNDARY = /(?<=[.?!])\s+/;

function splitOversizedParagraph(paragraph: string, targetSize: number): string[] {
  const sentences = paragraph.split(SENTENCE_BOUNDARY).filter(Boolean);
  const pieces: string[] = [];
  let current = "";

  for (const sentence of sentences) {
    // A single "sentence" can itself exceed targetSize (a bare list with
    // no punctuation at all, e.g. one newline-separated run with no
    // periods) - hard-slice that case into fixed windows rather than
    // leaving it whole.
    const units = sentence.length > targetSize ? hardSplit(sentence, targetSize) : [sentence];
    for (const unit of units) {
      if (current && current.length + unit.length + 1 > targetSize) {
        pieces.push(current);
        current = unit;
      } else {
        current = current ? `${current} ${unit}` : unit;
      }
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function hardSplit(text: string, windowSize: number): string[] {
  const windows: string[] = [];
  for (let i = 0; i < text.length; i += windowSize) {
    windows.push(text.slice(i, i + windowSize));
  }
  return windows;
}

export function chunkText(text: string, targetSize = 1000): string[] {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = "";

  for (const rawParagraph of paragraphs) {
    const units = rawParagraph.length > targetSize ? splitOversizedParagraph(rawParagraph, targetSize) : [rawParagraph];
    for (const paragraph of units) {
      if (current && current.length + paragraph.length + 2 > targetSize) {
        chunks.push(current);
        current = paragraph;
      } else {
        current = current ? `${current}\n\n${paragraph}` : paragraph;
      }
    }
  }
  if (current) chunks.push(current);

  return chunks;
}
