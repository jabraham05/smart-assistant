# Memory retrieval: isolation (live) and v2 (evaluation only) — WP5

Status update (2026-12-15): **isolation merged (#129) and deployed
(migration 40 applied 2026-12-15, verified live).** Retrieval remains
unaccepted. See `docs/memory-wp5-reconciliation.md` for what remains and
the proposed split.

Status (reviewed 2026-12-09): **isolation approved for merge; WP5 stays
open.** Retrieval v2 is implemented and benchmarked, but it fails the
approved acceptance floors (below). It stays benchmark-only: it is not wired
into `/search`, and live retrieval stays on the legacy ranking (now
user-scoped). The floors in `evaluation/memory-retrieval/v1/thresholds.json`
are unchanged.

What comes next, per the review:
- **Planner interpretation:** the existing Planner judgment emits a bounded
  structure: entities, relationship concepts and direction, `asOf`/`knownAt`,
  requested status (proposals only when the question asks about them), and
  whether memory can answer. Retrieval still enforces ownership, provenance,
  status, time and relevance. No synonym table built from benchmark
  questions.
- **Nomic task prefixes:** a separate experiment on corpus v2, with
  re-embedding, a new baseline and a review.
- **Held-out set:** a held-out evaluation set that was not used for tuning
  is required before final retrieval acceptance. Until then, v2 numbers are
  development measurements.

## 1. User isolation (ships with this PR)

Isolation is a retrieval boundary: another user's memory is never a
candidate, so neither the relevance gate nor the model ever sees it.

- **memory-engine `/search` and `/entries/forget`** require `userId` (400
  without). `hybridSearchMemory` restricts all three candidate lists to the
  user BEFORE ranking: `user_id = $u`, or a legacy row with `user_id` NULL
  whose session is registered to `$u` in `memory_session_owners`. An
  unregistered NULL row is returned to nobody.
- **Message lookup** (write-path provenance) resolves a legacy row's owner
  the same way, so a legacy turn is evidence only for the user who can
  retrieve it.
- **agent-service** sends the acting user on every search (no user: no
  call). The skills-mcp URL carries `?userId=` the way it carries
  `chatSessionId`. **skills-mcp** `memory_recall` / `memory_forget` use that
  user and refuse without one. The model can't choose another user.
- **Relations are owned** (`memory_relations.user_id`, migration 40).
  Entities are shared (one "Fabrikam" for everyone), so a fact's owner
  can't be derived from its endpoints. Every relation insert is stamped with
  the acting user. Every write-path lookup (same triple, `relationId`
  target, retract, replace, single-valued check, proposal dedupe,
  correction chain) only sees the actor's own rows. Another user's
  `relationId` is answered exactly like a wrong id. Entity context
  (`X-Amy-User-Id` now required), resolution candidate context and merge
  conflict checks are per owner. The active-unique index is per owner.

Benchmark: other-user results **0 in raw and gated** retrieval, in every
mode (baseline: other-user rows in 28% of queries).

### Deploy order (fail closed)

1. Apply migration 40 to both databases. Live has 0 relations and 0
   NULL-user memory rows, so there is nothing to backfill or register.
   memory-engine needs `memory_session_owners`, so this comes first.
2. Deploy memory-engine with mandatory user scoping. From this point there
   is no unscoped search. The old callers get 400 and memory is empty for
   them until step 3. That is intended: an old memory-engine would silently
   ignore a new caller's `userId`.
3. Deploy agent-service and skills-mcp, which propagate the user. Keep the
   gap between steps 2 and 3 short.

The rollback n8n Chat workflow (`9YdYYhVGfsKgj4yz`) calls skills-mcp
without `userId`, so its `memory_recall` refuses. That is expected. There is
deliberately no unscoped fallback.

## 2. Retrieval v2 (`memory-engine/src/retrieval/`, evaluation only)

The steps below run in order, and every step is deterministic.

1. **Candidates** (`candidates.ts`): turns for one user, from vector
   similarity plus an OR keyword match weighted by IDF over that user's turns
   (`coverage` = the share of the query's word weight a turn contains).
   Recency is only a tie-breaker; it no longer pushes unrelated recent chat
   into every result.
2. **Facts** (`evidence.ts`): the user's relations whose text (predicate
   words, non-self entity names, property values) matches query words.
3. **Status and time, evidence-aware** (safeguard 1). A turn is dropped only
   if it is evidence for at least one fact and none of its facts is visible
   in the view. A turn that also supports a still-valid fact stays. A
   correction turn ("Biscuit isn't my dog") is never stale.
   - Views: current = `active`. `asOf T` = valid time. A fact with no stated
     start counts from when it was recorded, which is deliberately more
     conservative than `getEntityContext`. `knownAt T` = transaction time,
     and turns recorded after T are excluded.
   - In a temporal view, the question's calendar words are not matched as
     content.
4. **Relevance is decided in the engine.** The thresholds on coverage and
   similarity are in `DEFAULT_POLICY`.
5. **One-hop expansion** (safeguard 2). A fact joined to a matched fact
   through a shared non-self entity is added when the pair covers the
   question clearly better than either fact alone ("the project I lead" +
   "Lumen uses Postgres"). Every fact item carries its relation id, owner,
   status, validity, accepted/closed times and sources. It comes only from
   the same per-user, view-filtered reads.
6. **Budget** (safeguard 3). Direct matches (facts and turns) are ranked and
   placed first. Expansion only fills what is left. There is a hard item cap
   and a hard token ceiling (`tokenBudget`, default 300 estimated tokens).
   An item that doesn't fit is skipped, never split. A turn longer than
   `maxItemTokens` (120) is cut at a word boundary and marked `truncated`.
   The benchmark's 80/93 figures are measurements against the fixed
   budget, not the budget.

### How the relation store is populated for the benchmark

`evaluation/facts-loader.ts` replays every corpus fact through the real
`submitProposal`, in `recordedAt` order, citing the `memory_entries` row of
its source turn:

- **Timestamps:** load-time "now" stamps are rewritten to `recordedAt`.
- **Facts still current when recorded:** stored as a live write would have
  stored them (reported as replay adjustments).
- **Ungrounded-only claims:** 2 are skipped, because production never uses
  them as a source.
- **Entity types:** every entity gets one harness type, because the corpus
  names entities without types.

Result: 72 facts loaded through 137 proposals, with **0 status mismatches**
against `facts.json`.

### Results (gated: what would reach the prompt)

| run | macro P | macro R | MRR | abstention | forbidden in prompt | other-user (raw/gated) | tokens median/p95 |
|---|---|---|---|---|---|---|---|
| legacy + isolation (live after deploy) | 0.22 | 0.35 | 0.33 | 0.65 | 14 | 0/0 | 14/70 |
| v2, empty relation store (what live has today) | 0.71 | 0.47 | 0.48 | 0.83 | 7 | 0/0 | 0/39 |
| v2 + relation store (benchmark only) | 0.76 | 0.60 | 0.62 | 0.83 | 2 | 0/0 | 0/30 |
| v2 + relation store + oracle time (benchmark only) | 0.81 | 0.63 | 0.66 | 0.88 | 0 | 0/0 | 0/30 |

| category (gated P / R) | legacy + isolation | v2, empty store | v2 + store | v2 + store + oracle time |
|---|---|---|---|---|
| exact_alias | 0.44 / 0.81 | 1.00 / 0.81 | 1.00 / 0.81 | 1.00 / 0.81 |
| entity_resolution | 0.00 / 0.00 | 0.80 / 0.44 | 1.00 / 0.69 | 1.00 / 0.69 |
| relationship | 0.20 / 0.25 | 1.00 / 0.25 | 1.00 / 0.38 | 1.00 / 0.38 |
| temporal | 0.09 / 0.25 | 0.40 / 0.25 | 0.33 / 0.12 | 0.75 / 0.38 |
| proposed_rejected | 0.31 / 0.44 | 0.60 / 0.25 | 0.75 / 0.56 | 0.75 / 0.56 |
| contradiction_superseded | 0.12 / 0.21 | 0.25 / 0.21 | 0.36 / 0.43 | 0.36 / 0.43 |
| provenance_isolation | 0.50 / 0.50 | 0.86 / 0.56 | 0.89 / 0.81 | 0.89 / 0.81 |
| false_positive | 0.10 / 0.33 | 0.75 / 1.00 | 0.75 / 1.00 | 0.75 / 1.00 |

How to read these:
- **Live vs benchmark:** relationship gains come from the relation store,
  which is empty in production until WP7 migrates the writers. The "empty
  store" column is what v2 would do live today.
- **Oracle runs:** they hand v2 the corpus's structured `asOf`/`knownAt`;
  production does not parse time from questions yet.

### Acceptance (`evaluation:check --compare <run> --acceptance`)

**v2 + store + oracle time** has 5 failures:
- relationship recall 0.375
- temporal recall 0.375
- contradiction_superseded precision 0.36 and recall 0.43
- macro recall 0.63 (floor 0.7)

It has 0 forbidden and 0 isolation hits, and MRR, abstention and precision
clear their floors.

**v2 + store, no oracle** has 7 failures. These add 2 out-of-window
forbidden hits and temporal precision/recall.

**Per-query gated regressions vs the legacy baseline:**
- **q-pr-01 / q-pi-06 (manager):** no lexical bridge from "manager" to
  `reports_to`, and the turn's similarity is under the threshold.
- **q-pr-05 ("are we thinking about moving?"):** it wants proposals, which
  every other question treats as forbidden.
- **q-pr-06 (dog retraction):** the correction turn matches fully but its
  similarity is low.

The raw stage also regresses. For v2, raw is the ranked candidate list
before the relevance decision, which now includes matched facts.

### Why the floors aren't met, and what would close them

The remaining misses are vocabulary and question understanding, not
storage:
- "manager" vs `reports_to`, "husband/wife" vs `married_to`, "coffee
  order" vs `prefers flat white`, "car" vs `owns electric crossover`;
- time expressions without the oracle;
- "thinking about" meaning proposals are wanted.

The query embeddings are weak: nomic is used without task prefixes. Relevant
turns' similarity overlaps neutral ones (median 0.64 vs 0.42, but p10 0.47),
and 10%+ of relevant turns share no word with the question.

Closing these deterministically would mean a synonym table written from the
test questions. That is test-set leakage, and it was deliberately not done.

Candidates for the next step (each a decision for the reviewer):
- a planner step that rewrites a question into predicates, entities and a
  time view (the `asOf`/`knownAt` follow-up already planned);
- nomic task prefixes, which need corpus v2 with a new embedding snapshot;
- fact embeddings.

### Caveats

- **Tuning:** `DEFAULT_POLICY` was chosen by grid search on this corpus, the
  only labelled data. The numbers above are optimistic for unseen data. An
  evaluation run with `--dump-candidates <file>` writes the signals used.
- **Fixed policy:** the 86 queries are not split into tune/test sets, so
  re-tuning on them should be treated as fitting, not evidence.

## Running it

```
bash scripts/memory-retrieval-benchmark.sh [--mode legacy|v2] [--no-facts] [--oracle-time] --out run.json
cd memory-engine && npm run evaluation:check -- --compare run.json --acceptance
```
