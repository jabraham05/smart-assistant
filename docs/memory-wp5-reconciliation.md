# WP5 reconciliation (2026-12-15)

WP5 had two goals with different outcomes. This document separates them and
lists what remains. **Decisions marked (proposed) are yours to make; nothing
here changes thresholds or enables anything.**

## 1. User isolation: delivered

| | |
|---|---|
| Code | PR #129, merged (983e492b) |
| Deployed | 2026-12-15, step 1 of the execution plan: migration 40 applied after backups. memory-engine, agent-service and skills-mcp were already on main's code |
| Live verification | no user → 400 · scoped search → 200 · a different user sees 0 results · no errors after the migration |
| Incident | memory-engine with mandatory scoping was rebuilt on 2026-12-10 without migration 40, so every search failed (`memory_session_owners` missing) until 2026-12-15. It failed closed: Amy answered without memory recall; no cross-user leak was possible. Confirmed failing on 2026-12-15; earlier logs weren't checked |

**(Proposed)** Close isolation as done.

**Lesson for later deploys:** a migration and the service that needs it go
out together, and verification reads the service's logs, not just the
schema.

## 2. Relationship-aware retrieval: not accepted

**Live today:** legacy ranking plus isolation, gated macro P 0.22 and R 0.35
on the v1 benchmark. Retrieval v2 stays benchmark-only (user decision
2026-12-09). The acceptance floors in
`evaluation/memory-retrieval/v1/thresholds.json` are unchanged.

### What has been tried since #129, and the outcomes

| attempt | outcome | where |
|---|---|---|
| Planner interpretation (mq-2) + constrained decoding | **Failed the held-out set**: direction 0.04, predicate 0.47, time view 0.38, 48 critical failures, 0/30 cases correct in every run. Kept as an experimental, disabled capability | PR #131 (draft) |
| Directionality Option 1 (label unchecked facts) | **Rejected**: suppressed the reversed answer (H09) only by also breaking its correct twin (H10, 3/3 → 0/3) | `docs/memory-retrieval-directionality.md` |
| Directionality Option 3 (present relations from both roles) | **Scoped, not built**; gated on WP7 + P2–P5 | `docs/memory-retrieval-option3-scope.md`, `docs/memory-wp7-readiness.md` |
| W0: can the classifier write correct relations? | **Failed**: the invariant was violated; the model inserts the user into third-party facts (attribution 0.67). Decision: WP7 uses **confirmed entry only** | `evaluation/extraction-w0/v1/RESULTS.md` |

**What the evidence says:**
- The model can't be the component that decides direction or attribution,
  whether reading questions (#131) or writing facts (W0).
- Relationship retrieval therefore depends on data the user has confirmed
  (WP7) and on structural presentation (Option 3), not on interpretation.
- No prompt-only path remains open.

### What remains of WP5's retrieval goal (proposed)

| # | item | depends on | can start |
|---|---|---|---|
| R1 | **Option 3**, relationship retrieval by role | WP7 (confirmed entry, predicate registry), coverage (P3), your flags (P4), a fresh acceptance set (P5) | after WP7 |
| R2 | **Nomic task prefixes**: a separate experiment on corpus v2 with re-embedding and a new baseline (already decided as separate) | nothing | now |
| R3 | **Temporal questions without the oracle** (`asOf`/`knownAt` from question wording). #131 got time views right 38% of the time, so no current approach works | an approach decision; not interpretation by prompt | undecided |
| R4 | **A held-out retrieval set** for final acceptance (required by the 2026-12-09 review). planner-heldout-v1 measures interpretation, not retrieval | you author it, after R1/R2 designs freeze | later |
| R5 | **Whether v2 should replace legacy as the live ranking.** Even with an empty relation store, v2 beats legacy on the v1 benchmark (P 0.71 / R 0.47 vs 0.22 / 0.35) but still misses the floors. Today's rule is "pass the floors, then wire". A separate question, *not* answered here: should "no worse than legacy on every held-out query, 0 isolation/forbidden hits" be its own gate for replacing legacy, while the floors stay the gate for relationship retrieval? This must not loosen the floors | R4 | your decision |

**(Proposed)** Close WP5 as "isolation delivered". Move R1–R5 into a
new work package (e.g. **WP5b: retrieval quality**), which keeps the
unchanged floors as its acceptance contract. That stops one open WP from
standing in for three unrelated threads.

## 3. Unmerged branches

| branch | contents | proposed |
|---|---|---|
| `memory-planner-interpretation` (PR #131, draft) | Planner interpretation, temporal precision, constrained decoding, held-out tooling and results | **Close the PR without merging; keep the branch.** It's preserved as a reference. Its user-authored held-out set and authoring pack land on main through the record PR (below) |
| `memory-retrieval-directionality` (no PR) | `/search` v2 plumbing behind an off flag, agent-service fact rendering, the deterministic tie-break, the Step 0/1 answer harness (`quick_answers.py`, `run.ts --dump-first-pass`) | **Don't merge.** The plumbing wires v2 into `/search`, which the 2026-12-09 decision rules out until retrieval passes. Keep the branch as Option 3's starting point. The tie-break is pure determinism and could be split out on its own if wanted |
| `memory-retrieval-record` (this PR) | docs (this file, Option 1 results, Option 3 scope, WP7 readiness), all published runs (directionality, W0), the W0 harness, scorer and validator, planner-heldout-v1, the authoring pack | **Merge.** Records only; no runtime code path changes |

The Step 0/1 replies in `evaluation/directionality/runs/` were produced by
the harness on `memory-retrieval-directionality` (4dca6366–82a70d1d). That
harness depends on the plumbing, so it stays on that branch. The W0 harness
has no such dependency and is included here.
