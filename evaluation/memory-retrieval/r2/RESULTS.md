# WP5b R2 results: nomic task prefixes (2026-12-15)

**Verdict: prefixes not adopted.** Criterion 1 (a material embedding gain)
fails. Criteria 2 and 3 hold. v1 stays the corpus of record, and no
production change is proposed.

Plan and approved criteria: `docs/memory-wp5b-r2-nomic-prefixes.md`. Corpus
v2 (`evaluation/memory-retrieval/v2/`) has v1's content, verified field by
field, with prefixed embeddings: `search_document: ` on turns,
`search_query: ` on queries, same model digest `0a109f42…`. Runs are
deterministic (pinned vectors), with one run per configuration.

## Layer A: embedding quality, threshold-free (decides)

58 positive queries with at least one relevant turn. Each query's own
user's turns are ranked by cosine alone. Relevance comes from the scorer's
`classifyTurn`.

| metric | v1 raw | v2 prefixed | change | criterion |
|---|---|---|---|---|
| **recall@5** | 0.845 | 0.865 | **+0.020** | ≥ +0.05: **fails** |
| **pooled AUC** | 0.965 | 0.968 | **+0.003** | ≥ +0.02: **fails** |
| recall@10 | 0.908 | 0.922 | +0.014 | — |
| MRR | 0.804 | 0.837 | +0.033 | — |
| mean per-query AUC | 0.975 | 0.971 | −0.004 | — |

**Per-category recall@5** (criterion 2: no drop > 0.05). **Holds**, with no
category dropping:

| category | n | v1 → v2 |
|---|---|---|
| relationship | 8 | 0.562 → 0.646 (+0.083) |
| contradiction_superseded | 7 | 0.643 → 0.714 (+0.071) |
| temporal | 8 | 0.750 → 0.750 |
| entity_resolution, exact_alias | 8 each | 0.938 → 0.938 |
| false_positive, proposed_rejected, provenance_isolation | 3–8 | 1.000 → 1.000 |

**Similarity distribution** (relevant vs neutral turns):

| | relevant median | relevant p10 | neutral median | neutral p90 |
|---|---|---|---|---|
| v1 | 0.640 | 0.465 | 0.378 | 0.455 |
| v2 | 0.668 | 0.547 | 0.442 | 0.523 |

Prefixing raises *all* similarities. The margin between relevant p10 and
neutral p90 grows only from 0.010 to 0.024, so the separation barely
changes.

The neutral median in WP5's diagnosis (0.42) was measured over a different
set of turns than this per-user ranking. This report recomputes both
versions on the same definition.

## Layer B: legacy end to end, the live path (criterion 3)

| gated, macro | v1 | v2 |
|---|---|---|
| precision | 0.220 | 0.224 |
| recall | 0.350 | 0.350 |
| MRR | 0.332 | 0.339 |
| abstention | 0.649 | 0.649 |
| forbidden / isolation hits | 14 / 0 | 14 / 0 |

No query loses or gains a relevant item, and there are no new forbidden or
isolation hits. **Holds.** Legacy combines ranks (RRF), so prefixes reach it
only through the vector rank list, which barely moves.

## Layer C: v2 end to end (reported only)

**C(i), unchanged `DEFAULT_POLICY`:**

| gated, macro | v1 | v2 |
|---|---|---|
| precision | 0.761 | 0.692 |
| recall | 0.600 | 0.640 |
| MRR | 0.628 | 0.660 |
| abstention | 0.833 | 0.792 |
| forbidden hits | 2 | 4 |

**Gained:** q-er-02, plus q-pr-01 and q-pi-06, the two "manager" queries
listed as regressions in WP5. **Lost:** none. **New forbidden:**
- q-ex-10: a wrong-entity turn;
- q-cs-06: a superseded launch date.

This is the confound the plan predicted. The policy's absolute similarity
cutoffs were tuned on raw vectors. Prefixed similarities run higher, so
more passes the cutoffs, raising both recall and wrong admissions. It
doesn't decide.

**C(ii), re-fit with v1's grid-search procedure: not run.** That procedure
isn't recorded in the repo; the WP5 docs say only that a grid search chose
`DEFAULT_POLICY`. Building a new grid after seeing layer A wouldn't be the
pre-registered procedure. It was report-only, and the decision was already
determined by layer A.

## Reading

- Prefixes give a small, consistent gain, with the most help on relationship
  and contradiction questions. But it is well under the agreed bar for
  changing production embeddings and re-embedding stored memory.
- The live path is unaffected either way.
- The weak relevant/neutral separation that WP5 diagnosed is not fixed by
  prefixes. The causes named there (vocabulary such as "manager" vs
  `reports_to`, and time expressions) aren't embedding-prefix problems.
- **Note for later work:** if a future change does re-embed, v2's numbers
  suggest prefixing is safe for the live path and mildly helpful. It isn't
  justified on its own.

## Files

- `layer-a-v1.json`, `layer-a-v2.json`: per-query ranks and metrics
  (`memory-engine/evaluation/layer-a.ts`).
- `run-v{1,2}-{legacy,v2}.json`: full benchmark runs, plus logs.
- `comparison.json`: per-query v1 vs v2 differences
  (`compare.py`).
- `memory-engine/evaluation/prefix-check.ts`: shows that v1 and v2 load
  cleanly, that a v2 snapshot is refused under a prefix-less pin, and that
  the prefixed vectors differ (median cosine 0.887 to the raw ones).
