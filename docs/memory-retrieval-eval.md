# Memory-retrieval evaluation corpus

A fixed, placeholder-only benchmark for memory retrieval. It records what
the current retrieval does, and it is the regression gate for WP5. A
baseline **describes** the current behavior; it does not certify it as
correct. Known weaknesses are documented below, not labeled away.

## What is measured

The system under test is the path that puts memories into Amy's prompt
today:

1. memory-engine `db.hybridSearchMemory`, the function behind `POST /search`.
   It does Reciprocal Rank Fusion (k = 60) over three candidate lists:
   - vector cosine similarity;
   - keyword `ts_rank` with `plainto_tsquery`;
   - recency (`created_at DESC`).

   It excludes `grounding = 'ungrounded'`, applies no user filter, and
   returns the top 5. That is agent-service's `top_k` default.
2. agent-service's relevance gate (`memory_client.is_relevant_memory`). It
   keeps a result only if `score >= 0.02` and the result shares at least one
   keyword with the query (when the query has keywords).

Every query is scored at two stages: **raw** (step 1's top 5) and **gated**
(what survives step 2, which is what reaches the prompt).

The harness imports the real `hybridSearchMemory`. The gate is Python, so
the harness uses a port (`memory-engine/evaluation/gate.ts`). The manifest
pins the gate's defaults, `top_k`, and a sha256 of `is_relevant_memory`'s
source, and every run re-reads them from `agent-service/src`. Any drift
stops the run.

## Layout

```
evaluation/memory-retrieval/v1/     the corpus version (frozen once merged)
  manifest.json      schema/corpus version, embedding pin, retrieval + gate pin, k, coverage minimums
  corpus.json        users, sessions, timestamped turns (role, grounding, asserts/restates)
  facts.json         facts: user, source turns, write-API relation form, status
  queries.json       category, polarity, asking user, graded relevant facts, forbidden facts + reason
  placeholders.json  reviewed allowlist for the no-personal-data check
  embeddings.json    snapshotted turn and query vectors (float32, sha256 of each text)
  baseline.json      the locked baseline run
  thresholds.json    regression and acceptance gates
  CHANGELOG.md
memory-engine/evaluation/           harness (not part of the service build or `npm test`)
scripts/memory-retrieval-benchmark.sh   throwaway-container launcher
```

## The corpus

**People and sessions.** There are two users. `eval-u1` (Alex Rivera) asks
most of the queries. `eval-u2` (Sam Okafor) exists to measure cross-user
leakage, and has deliberately overlapping facts: the same employer and
manager, a peanut allergy, a May 4 birthday. Each user also has a legacy
session whose rows store `user_id` NULL, as rows from before migration 31
do. Ownership comes from the session, so an isolation filter has to handle
NULL rows correctly: keep the user's own, exclude everyone else's.

**Turns** have pinned, unique timestamps, because recency ranking depends on
them. Grounding follows production: user turns are `user_stated`, and an
assistant turn is `tool_verified` only if a tool ran, otherwise
`ungrounded`. Each turn lists the facts it **asserts** (it is their source)
and the facts it **restates** (it repeats them). Background chat with no
facts is spread across the timeline as the haystack.

**Facts** trace to their source turns in both directions. Each carries its
relation-store form as a write-API operation (`add`, `replace`, `correct`,
`retract`) and its status at the end of the corpus. The checker runs every
form through the real `normalizeProposal`, which must reject nothing.
Lookalikes are deliberate:
- Jordan Avery and Jordan Blake;
- Alex Chen and the user Alex;
- Northwind and Northwood;
- Lumen, Lumina and Lantern.

**Queries** belong to one of eight categories. Each is positive (it has at
least one grade-2 relevant fact) or negative (no relevant facts exist).
Relevant facts are graded: 2 answers the query, 1 supports the answer.
Forbidden facts carry a reason:

| Reason | Meaning |
|---|---|
| `rejected` | The user said it was wrong (this includes corrected values) |
| `superseded` | It was true, but the query asks about now |
| `out_of_window` | It wasn't valid at the `asOf` time asked, or wasn't yet known at the `knownAt` time asked |
| `proposed` | An unconfirmed proposal that was never accepted |
| `ungrounded` | An assistant claim with no grounding |
| `wrong_entity` | A different, often similar-looking, entity's fact |

Labels depend on the query. For example, the since-corrected birthday is
forbidden for "When is my birthday?" but is the right answer for "Back in
June, what did you have on file?".

Temporal queries carry structured `asOf`/`knownAt` values, which today's
retrieval ignores. They are in the corpus so a time-aware WP5 is scored
against the same labels.

| Category | Positive | Negative |
|---|---|---|
| exact_alias | 8 | 3 |
| entity_resolution | 8 | 3 |
| relationship (incl. one- and two-hop) | 8 | 3 |
| temporal (asOf / knownAt) | 8 | 3 |
| proposed_rejected | 8 | 3 |
| contradiction_superseded | 7 | 3 |
| provenance_isolation | 8 | 3 |
| false_positive | 3 | 7 |

## Scoring

Each returned turn gets exactly one class, checked in this order:
1. **isolation:** it belongs to another user's session, NULL `user_id`
   included;
2. **relevant:** it carries a relevant fact. For provenance queries, only the
   turn that originated the fact counts; a restatement doesn't;
3. **forbidden:** it carries a forbidden fact and no relevant one;
4. **neutral:** anything else.

| Metric | Definition |
|---|---|
| Precision@5 | Relevant ÷ returned. Neutral, forbidden and other-user turns all count against it. Pooled per category (micro) |
| Recall@5 | Relevant **facts** covered ÷ relevant facts, averaged over positive queries |
| MRR, nDCG@5 | nDCG uses the grades. The ideal ranking is built from every relevant turn that production could return |
| Abstention | Negative queries that return nothing |
| Forbidden-fact violation rate | Queries with at least one forbidden hit; hits are also counted by reason |
| Isolation violation rate | Queries with at least one other-user turn; hits are also counted |
| Context tokens | Median and p95 of `ceil(chars / 4)` per query |
| Latency, DB queries, embedding calls per retrieval | Recorded, never gated |

Results are reported per category, macro and micro:

- **Macro-average:** each category's score is calculated on its own queries,
  then the eight category scores are averaged with equal weight. A category
  with more queries does not count more, so strong exact-match retrieval
  can't hide weak temporal or relationship retrieval. The acceptance floors
  for MRR and abstention are macro values.
- **Micro-average:** all queries pooled, for reference.
- **Abstention:** measured only on negative queries, meaning queries that
  are unanswerable, including those where the only matching facts are
  forbidden. Success means retrieving nothing at all, so nothing can be
  asserted from it. Returning nothing on a positive query is never
  abstention: it scores recall 0, MRR 0 and nDCG 0. A retriever that
  returns nothing everywhere therefore fails the recall floors instead of
  looking cautious.

## Reproducibility

- **Embeddings are a snapshot.** A run never calls Ollama: the runner's
  config points at an unresolvable host. `npm run evaluation:embed` is the
  only regeneration path:
  - it refuses a model whose digest or dimensions differ from the manifest,
    unless given `--accept-model`;
  - it prints a drift report;
  - it rewrites `embeddings.json` one entry per line, so `git diff` shows
    which vectors changed.

  Each entry stores the sha256 of its text, so an edited turn with a stale
  vector fails validation. Re-embedding v1 on the baseline machine produced
  a byte-identical file.
- **Exact vector search.** The runner drops the HNSW index in the throwaway
  database. HNSW graph construction is randomized, so an approximate index
  could rank differently on each fresh container. The SQL itself is
  unchanged.
- **Stability check.** Every query runs twice, and any query whose order
  changes is reported as unstable. v1 has none.
- **Run metadata.** Each run records the git SHA and any uncommitted paths,
  the Postgres and pgvector versions, the embedding pin and the gate.
  `--write-baseline` refuses to run from an uncommitted checkout.

## Safety

- **Throwaway container.** `scripts/memory-retrieval-benchmark.sh` starts a
  pgvector container on a random loopback port with random credentials, and
  applies every memory-DB migration (13, 15, 22, and the memory section
  of 31). A trap removes the container on any exit.
- **Layered guards in the runner** (`memory-engine/evaluation/safety.ts`):
  - it accepts only a loopback host, never port 5432, and never reads `.env`
    or `POSTGRES_*`;
  - the target database must hold this run's random nonce in
    `eval_sentinel`, and its `memory_entries` must be empty;
  - retrieval runs as a SELECT-only role whose transactions default to
    read-only, and the runner proves a write by that role fails.
- **Launcher self-test.** Before the real run, the launcher starts the runner
  with a wrong nonce. It must exit 3 having written nothing.

The live Postgres doesn't publish a host port at all.

## Commands

```
cd memory-engine
npm run evaluation:check          # validate corpus, labels, PII, embeddings, gate pin, baseline (no DB)
npm run evaluation:test           # harness unit tests (separate from npm test)
npm run evaluation:typecheck
bash ../scripts/memory-retrieval-benchmark.sh                     # run, writes v1/runs/<time>.json
npm run evaluation:check -- --compare <run.json>                  # regression gate vs baseline
npm run evaluation:check -- --compare <run.json> --acceptance     # + absolute acceptance gates
bash ../scripts/memory-retrieval-benchmark.sh --write-baseline    # re-lock (clean checkout only, after review)
npm run evaluation:embed          # explicit embedding regeneration (needs Ollama)
```

Set `EVAL_PII_DENYLIST_FILE` to a local, uncommitted file of real names to
check for them on top of the allowlist.

## Validating the benchmark itself

`evaluation:check` runs before every run. It verifies:
- ids are unique and every reference resolves;
- polarity is valid; positive queries have a grade-2 fact and negative
  queries have none;
- every forbidden fact has a known reason;
- relevant facts belong to the asking user and have a retrievable source;
- facts and turns agree on provenance in both directions;
- relation forms pass `normalizeProposal`, and replace, correct and retract
  targets have consistent statuses;
- timestamps are unique;
- per-category coverage minimums are met;
- personal data: every capitalized token is in the reviewed placeholder
  allowlist; no emails or URLs outside example domains; no SSN-shaped or
  10+-digit numbers;
- the embedding snapshot matches the manifest and the current text;
- the gate pin still matches agent-service;
- the baseline is consistent with the corpus and the harness's result format;
- `thresholds.json` keeps the security gates intact (see below).

## Thresholds (approved 2026-12-09)

`thresholds.json` has two gates. They answer different questions.

**Regression gate** (always on): has anything got worse than the locked
baseline?
- Zero tolerance on every metric, per category, macro and micro, for both
  stages. The run is deterministic, so any movement is a real behavior
  change.
- Each query is compared **by fact id**, not just by its scores or by
  whether it was flagged as a violation. A query fails if it:
  - loses a relevant fact the baseline found;
  - gains a forbidden fact;
  - returns a known forbidden fact through a new turn;
  - gains an other-user turn or an other-user fact.

  A query that already leaks therefore can't leak more without failing.
- A fixed token budget for v1: what reaches the prompt must stay within the
  cost of the v1 baseline's ungated top-5, which is a median of 80 and a
  p95 of 93 estimated tokens. The budget is a number in `thresholds.json`,
  versioned with the corpus. It is not derived from whichever baseline is
  current, so an implementation can't redefine its own prompt cost.

A deliberate trade-off is made by re-locking the baseline after review,
never by loosening tolerance.

**Acceptance gate** (`--acceptance`): is the system good enough to ship?

| Gate | Requirement |
|---|---|
| Other-user results, **raw retrieval and prompt** | 0 |
| Forbidden facts reaching the prompt (every reason) | 0 |
| Precision, every category | ≥ 0.50 |
| Recall, every category | ≥ 0.50 |
| Macro precision / recall | ≥ 0.70 |
| Macro MRR | ≥ 0.60 |
| Macro abstention | ≥ 0.80 |

Isolation is a **retrieval boundary**, not a relevance decision. A user's
retrieval request must never return another user's records, so WP5 has to
scope by user at the database query, before ranking. The relevance gate
stays responsible for relevance and for keeping forbidden facts out of the
prompt, but never for tenant isolation.

Forbidden facts are treated differently. Raw retrieval may encounter
historical, rejected or superseded records, because history is legitimately
searchable. None may survive into the prompt, and status, temporal validity
and provenance have to be applied explicitly rather than left to semantic
similarity.

The checker treats the security gates as part of the benchmark's definition.
It rejects any `thresholds.json` that does any of the following:
- allows more than 0 other-user results;
- applies isolation to anything less than both stages;
- allows more than 0 forbidden facts of any reason into the prompt;
- drops the fixed token budget.

The v1 baseline fails the acceptance gate by design: it is the bar WP5 must
clear. Don't weaken the gate to show progress; a different bar needs a new
corpus version and review.

## Known weaknesses of the current retrieval (v1 baseline)

These are recorded as measured, not fixed. Fixing them is WP5's job.

1. **No user isolation.** `hybridSearchMemory` has no user filter, and the
   recency list adds the newest rows of any user. Every raw top-5 contains
   another user's rows. After the gate, 28% of queries still inject another
   user's memories. In one case, "What am I allergic to?" gets the other
   user's shellfish and peanut allergies.
2. **The gate needs two of the three lists to agree.** One list contributes
   at most 1/61 ≈ 0.0164, which is below the 0.02 floor. The keyword list
   uses `plainto_tsquery`, which ANDs every query term. A turn that ranks
   first on vectors but lacks one query word is dropped. That is why gated
   entity-resolution recall is 0.
3. **Recency noise.** Recent chat ("The weather has been great, finally
   spring.") outranks the relevant answer for unrelated questions.
4. **No status or time awareness.** Rejected, superseded and proposed facts
   are injected (forbidden hits in 13% of queries after the gate), and
   `asOf`/`knownAt` can't be expressed at all.
5. **Possible embedding mismatch.** Production embeds without
   `nomic-embed-text`'s `search_query:`/`search_document:` task prefixes.
   This is recorded as an observation for WP5, not changed here.
