# Memory-retrieval corpus changelog

A corpus version is frozen once merged. Any change to turns, facts, queries,
labels or the embedding pin creates a new version directory with its own
baseline; runs are never compared across versions (the checker refuses).

## v1 (2026-12-09)

- Placeholder-only world: two users (`eval-u1`, `eval-u2`), six sessions
  (two legacy sessions whose rows have `user_id` NULL), 129 turns between
  2024-11 and 2026-05, 75 facts, 86 queries.
- Eight categories (exact/alias, entity resolution, relationship/one-hop,
  temporal asOf/knownAt, proposed/rejected, contradiction/superseded,
  provenance/isolation, false positives), each with positive and negative
  queries.
- Embeddings: `nomic-embed-text` digest `0a109f422b47…`, 768 dimensions,
  raw text with no task prefix (as production embeds today).
- Labels were committed before the first baseline was locked, in a separate
  commit; no label was changed after looking at retrieval output.
