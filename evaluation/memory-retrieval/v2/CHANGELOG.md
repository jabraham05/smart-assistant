# Memory-retrieval corpus v2

## v2 (2026-12-15, WP5b R2)

- **Content is identical to v1**: turns, facts, queries, labels, placeholders
  and floors (`thresholds.json`). Only the `corpusVersion` field changes.
- **Only the embedding scheme differs**: nomic task prefixes. Turns are
  embedded as `search_document: <text>`, queries as `search_query: <text>`.
  Same model and digest as v1 (`nomic-embed-text` `0a109f422b47…`).
- Pinned in `manifest.json` (`embedding.prefixes`), recorded in
  `embeddings.json`, and checked by the loader.
- Purpose and criteria: `docs/memory-wp5b-r2-nomic-prefixes.md`. v1 stays the
  corpus of record unless R2's criteria are met and a production change is
  approved.
