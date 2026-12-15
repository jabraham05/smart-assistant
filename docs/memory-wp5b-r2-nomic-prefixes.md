# WP5b R2: nomic task-prefix experiment (plan)

Status: **plan; criteria proposed for approval; nothing run.** Branch
`memory-wp5b-r2-nomic-prefixes`, from main at ee7f2408. Evaluation only: no
production embedding, ranking or threshold changes. The v1 floors are
unchanged.

## Question

`nomic-embed-text` (v1.5) is trained with task prefixes: `search_query: ` on
questions and `search_document: ` on stored text. Production embeds raw text
for both (`memory-engine/src/lib/ollama-embeddings.ts`; corpus v1 pins this,
see `v1/CHANGELOG.md`). The WP5 diagnosis found weak query embeddings:
- relevant turns' similarity overlaps neutral ones (median 0.64 vs 0.42,
  relevant p10 0.47);
- 10%+ of relevant turns share no word with the question.

**Does using the prefixes the model was trained with separate relevant from
irrelevant memory better?**

## Design

**Corpus v2 = v1 content, new embedding pin.**
- Turns, facts, queries and labels are byte-identical to v1.
- Only the embedding scheme changes: turns are embedded as
  `search_document: <text>`, queries as `search_query: <text>`. Same model
  digest (`0a109f42…`, verified installed).
- The manifest records the prefix scheme, and a v2 CHANGELOG entry states
  that v2 differs from v1 only in embeddings.
- The changelog rule (an embedding pin change makes a new version and a new
  baseline) is followed, so runs are never compared across versions by the
  checker. The v1 vs v2 comparison below is a separate, explicit report.

**The confound, and how the plan avoids it.** v2 retrieval's relevance
cutoffs are absolute similarities (`turnSimilarity 0.75`,
`comboSimilarity 0.7`, `factRankSimilarity 0.6`), grid-searched on
unprefixed v1 vectors. Prefixing shifts the similarity distribution, so
those cutoffs don't transfer. Measured naively, a stale threshold would look
like a better or worse embedding. So the primary measurement doesn't depend
on any threshold.

| layer | what | depends on a tuned threshold? |
|---|---|---|
| **A: primary (embedding quality)** | For each positive query, its own user's turns ranked by cosine alone. Relevant turns are those the existing scorer labels relevant (`classifyTurn`). Measures: **recall@5, recall@10, MRR**, and **ROC AUC** of relevant vs non-relevant similarity, pooled and per category. Also reported: the median and p10 similarity of relevant vs neutral turns (the WP5 diagnosis numbers) | no |
| **B: legacy end to end** | `hybridSearchMemory` (RRF over vector, keyword and recency ranks; topK 5; the live gate), the live path today. RRF uses ranks, so prefixing affects it only through the vector rank list | no (the 0.02 gate is on RRF score, which is rank-based) |
| **C: v2 end to end (secondary, optimistic)** | v2 with **(i)** the unchanged `DEFAULT_POLICY` and **(ii)** the policy re-fit by the *same* grid-search procedure on v2 vectors. Both reported. (ii) is tuned on its own test corpus, as v1's was, so it is labelled optimistic and is **not** evidence for acceptance | yes, which is why it's secondary |

**Fixed in advance:**
- the prefix strings, exactly `search_query: ` and `search_document: `;
- the model digest;
- the corpus content;
- the metrics and the criteria below;
- the grid and procedure for C(ii), the same as v1's.

The same three layers are run on v1 (unprefixed) from the same code, so the
comparison is like for like.

## Proposed criteria (for your approval before anything runs)

**R2 adopts prefixes** (i.e. recommends a production change, itself a
separate decision) only if **all** of these hold:
1. **Layer A improves materially.** Pooled recall@5 rises by ≥ 0.05 *and*
   AUC by ≥ 0.02.
2. **Layer A has no category regression.** No category's recall@5 drops by
   more than 0.05.
3. **Layer B, the live path, doesn't regress.**
   - Gated macro recall doesn't drop.
   - No new forbidden or isolation hits.
   - Per-query: no positive query loses a relevant item it had under v1, or
     each such loss is listed and explained.
4. Layer C is reported only; it doesn't decide.

If 1–3 hold, the next step is a **production change proposal**: query/document
prefixes in memory-engine, plus re-embedding stored rows. Live
`memory_entries` currently holds 188 test-user rows. That proposal, its
migration, and deployment are separate approvals.

If they don't hold, the prefixes are rejected for now. The negative result
is published, and v1 stays the corpus of record.

## Independence and limits

- v1 is the only labelled corpus, and its policy was tuned on it. Layer A is
  threshold-free, which is why it is primary, but it is still measured on a
  corpus the team has seen. Final acceptance stays with R4 (the held-out
  retrieval set) and both gates, as decided on 2026-12-15.
- No labels, queries or turns change. If a label problem turns up, it is
  reported, not fixed in v2.
- Runs are deterministic (pinned vectors, no sampling), so one run per
  configuration.

## Work items (after approval)

1. Corpus v2 directory: copy v1 content, manifest with the prefix scheme,
   CHANGELOG entry.
2. `evaluation:embed` gains a prefix option, recorded in the manifest and
   checked by the loader, so a v2 snapshot can't be loaded unprefixed. Then
   regenerate the v2 embeddings.
3. Layer A report (new, read-only over the pinned vectors and existing
   labels).
4. Run B and C on v1 and v2, then the comparison report and the decision
   against the criteria.

## Outcome (2026-12-15)

**Prefixes not adopted.** Criterion 1 fails: layer A recall@5 rose by only
+0.020 and AUC by +0.003. Criteria 2 and 3 hold. Layer C(ii) was not run
because v1's grid-search procedure is not recorded. Full results:
`evaluation/memory-retrieval/r2/RESULTS.md`.
