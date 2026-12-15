# WP7 readiness checkpoint for retrieval directionality Option 3

Status: **checkpoint, no code.** Written 2026-12-14 on branch
`memory-retrieval-directionality`.
- Option 3 is scoped in `docs/memory-retrieval-option3-scope.md`. It is not
  built, and implementation is gated on the five prerequisites below.
- This document states, for each prerequisite:
  - where it stands today, checked against the code and main at 78f70476;
  - the acceptance tests that will mark it met.

## Summary

| # | prerequisite | owner | state today |
|---|---|---|---|
| P1 | Writers put the user's relational facts into the relation store through the write API | WP7 | **Not met, and not covered by WP7 as written** (below) |
| P2 | Predicate registry, used by writers and retrieval | WP7 (decided 2026-12-10) | Not started. Predicates are free-form (`PREDICATE_RE`) |
| P3 | Per-predicate coverage measurement | WP7 + evaluation | Not started. There is no ground-truth source yet |
| P4 | `closedWorld` flags, set per predicate by the user | user, after P3 | Not possible before P2 and P3 |
| P5 | A freshly authored Option 3 acceptance set | user | Not started |

**Not verified live:** Docker wasn't running when this was written, so
production relation counts weren't read. P1-T6 below is the read-only query
that settles it. On main, the write API still has no caller
(`docs/memory-engine-write-api.md`, Status), so the store is expected to be
empty.

## The finding that changes WP7's scope

WP7 is defined in the architecture audit as "knowledge-engine's
`POST /entities` becomes a caller of [the Memory Engine] API". Today the facts
Option 3 needs reach storage only as **prose**:

- **Classifier `memorableItems`** (`respond.py`) are `{type, content}`, with
  `type` "fact", "preference", "decision" or "learning". `main.py` sends each
  one to knowledge-engine `POST /entities` (`create_entity_from_chat`) as a
  free-text `entities` row. No subject, predicate, object or direction is
  recorded.
- **Honcho peer cards** are prose lines.
- **The Graphiti writers** (growth, projects, goals) carry project and goal
  knowledge, not the user's personal relations.

**So redirecting the existing calls to the write API would still write no
`reports_to`, `sponsors` or `owns` relations.** WP7 needs a step that turns a
statement such as "I report to Morgan Lee" into a structured proposal:
- subject: the user;
- predicate: `reports_to`, taken from the registry;
- object: Morgan Lee;
- provenance: the turn.

**Where that step goes.** Following the standing preference to fold judgement
into an existing LLM call, it belongs in the classifier's existing
`memorableItems` output as an optional structured form. That means no second
call, and no regex extraction.

**The main risk.** The same model, `qwen3.5:9b`, chose direction correctly
4% of the time when it had to state it in structured form from *questions*
(#131). Extracting from the user's own *declarative* statements may be easier,
but that is untested. If a writer gets direction wrong, the error is stored,
and storing it is worse than retrieving it. That is why P1 has an
extraction-correctness gate (P1-T4), and why the next step measures this
before WP7 is built.

## Acceptance tests

Thresholds marked *(proposed)* need your approval before the work they gate
starts. All tests use placeholder fixtures; no live personal data is
committed.

### P1: Writers populate the relation store through the write API

| id | test | kind | passes when |
|---|---|---|---|
| P1-T1 | **Single write path.** Nothing outside memory-engine writes `entities`, `memory_relations` or `memory_relation_sources`. knowledge-engine `POST /entities` delegates to `POST /memory/proposals` | static check in CI (grep for INSERT/UPDATE on those tables outside `memory-engine/src/memory/`) + knowledge-engine route test | 0 hits; the route test shows a proposal call and no direct insert |
| P1-T2 | **End to end, chat to relation.** A chat turn "I report to Morgan Lee" (placeholder user) gives one `memory_relations` row: subject = the user's self entity, `reports_to`, object = Morgan Lee, citing that turn's `memory_entries` id, with an audit row | integration (throwaway DB, real services, stubbed classifier output) | row, provenance and audit row all present; replaying the turn is idempotent (one row) |
| P1-T3 | **The chat path doesn't depend on the writer.** If memory-engine is down or rejects the proposal, the reply is unaffected and the failure is logged | integration | the reply is delivered; the error is logged; no retry storm |
| P1-T4 | **Extraction correctness (gate).** On a user-authored set of declarative statements with twins ("I report to X" / "X reports to me", "X sponsors P" / "P is sponsored by X", "my dog" / "Jordan's dog", statements about third parties), the classifier's structured items get predicate and orientation right | offline harness on the real classifier, 3 runs, published outputs | *(proposed)* orientation ≥ 0.95 on items it writes; wrong-orientation **active** writes = 0, because anything below the confidence or trust policy lands as `proposed`, which WP3 already supports; no third-party fact attributed to the user |
| P1-T5 | **Isolation and trust.** A proposal can't write for another user or raise its own grounding | existing write-API tests, extended to the new caller | all pass |
| P1-T6 | **Live population** (read-only, after deploy) | read-only SQL on production: active relations per predicate, created through the API, by week | > 0 and growing; every row has provenance; no unregistered predicate (with P2-T3) |

### P2: Predicate registry

| id | test | passes when |
|---|---|---|
| P2-T1 | Every registry entry has `forward`, `inverse`, a self-subject phrasing, a self-object phrasing and `closedWorld` (default **false**) | schema or unit test |
| P2-T2 | Writers validate against it. An unregistered predicate is rejected or mapped through a registered alias, and never stored raw | write-API test |
| P2-T3 | Production holds no unregistered predicates | read-only SQL: 0 rows |
| P2-T4 | The two phrasings are consistent. For each entry, rendering (A, p, B) from A's side and from B's side describes the same fact. Spot-checked by you, not generated from the eval set | unit test plus a one-time user review of the label table |
| P2-T5 | Retrieval and writers read the **same** registry, with no copy | a single module or table with both consumers; a test asserts it |

### P3: Coverage measurement

**Definition.** For predicate p and the user, coverage is the share of the
user's true p-facts that are held as active relations. Truth comes from a
**user-confirmed checklist**: a short list per predicate, kept outside the
repo, never committed.

| id | test | passes when |
|---|---|---|
| P3-T1 | A read-only coverage report runs against production and the checklist and prints, per predicate: n true, n stored, coverage, wrong-orientation count, last write | the script exists; read-only DB role (as in the benchmark's safety checks); output carries no personal values, only counts |
| P3-T2 | Wrong-orientation stored facts are counted separately, not as "covered" | unit test on a fixture |
| P3-T3 | The report is reproducible: two consecutive runs give the same output | run twice and diff |

### P4: `closedWorld` flags

| id | test | passes when |
|---|---|---|
| P4-T1 | The flag is set only by you, through an audited change (who, when, the coverage number at that time) | an audit row per change; no code path sets it automatically |
| P4-T2 | Unflagged predicates never produce "none recorded" | engine unit test + benchmark hard failure (like isolation) |
| P4-T3 | Flagging is refused when the predicate has wrong-orientation facts stored (P3) | test |

### P5: Fresh Option 3 acceptance set

| id | test | passes when |
|---|---|---|
| P5-T1 | Authored by you after P2's label table is final, over registered predicates only | the set's spec cites the registry version |
| P5-T2 | It contains twin pairs, cases with a genuinely empty side (flagged predicate), cases with a non-empty side, unflagged-predicate cases where "none recorded" must not appear, and third-party misattribution cases like q-pr-06 | a coverage table in the spec |
| P5-T3 | Frozen before any Option 3 run (content hash in the spec); success criteria fixed before running | hash matches; criteria commit predates the first run |
| P5-T4 | Placeholders only | the existing PII denylist check passes |

H07–H10 and q-pr-06 stay as **regression** checks only.

## Option 3 implementation checkpoint (after P1–P5)

Order, each step with its own test:

1. **Role-explicit rendering** from the registry. The item set is unchanged.
   - Tests: retrieval P/R unchanged (benchmark); fast-prompt ceiling holds.
2. **Same-predicate neighbourhood** for the user, both roles, via
   `relationsTouching`.
   - Tests: precision floor unchanged; isolation 0.
3. **"None recorded"** for flagged predicates only.
   - Test: P4-T2 as a hard gate.
4. **Answer-level acceptance** on P5's set, with the existing harness (quick
   path, 3 runs, blind judging, every reply published), against criteria
   fixed in advance:
   - reversed-relation assertions near zero;
   - twins and ordinary recall drop no more than about 2 points;
   - no "none recorded" on unflagged predicates;
   - the ceiling holds.

Nothing is enabled by default at any step. `MEMORY_RETRIEVAL_MODE` stays
legacy until you decide otherwise.

## Next step (recommended)

**Run W0, a cheap check on whether the extractor is right, before writing the
WP7 design.** P1-T4 is the prerequisite most likely to fail, and its result
decides WP7's shape:
- if the classifier orients declarative statements reliably, WP7 extends
  `memorableItems`;
- if not, WP7 needs a design where writes land as `proposed` and wait for your
  confirmation (WP3's existing path).

**What W0 involves:**
1. You author about 20–30 placeholder declarative statements with twins (I'll
   send an authoring pack, as for planner-heldout-v1).
2. I run the real classifier offline with a candidate structured
   `memorableItems` form: 3 runs, outputs published.
3. I report orientation, predicate and attribution accuracy against the
   P1-T4 threshold.

**Limits:**
- No production code changes.
- No live writes.
- The prompt is frozen before your set is run.

If you'd rather not measure first, the alternative is to write the WP7 design
now with both branches open. I don't recommend it: W0 is about an afternoon,
and it picks the branch.

## Decision after W0 (2026-12-15, user)

- **W0 v1 stays failed.** Results: `evaluation/extraction-w0/v1/RESULTS.md`.
- **WP7 stays unapproved for implementation.**
- **Extraction design chosen: option 1, confirmed entry only.** A structured
  relation is saved only after the user explicitly confirms it. The model may
  suggest a relation, but no extraction is ever saved, active or otherwise,
  without the user's yes. Classifier extractions are not auto-activated under
  any confidence rule.

**Consequences for this checkpoint** (to be settled when WP7 is scoped; not
approved here):
- **P1-T4 no longer gates on extraction accuracy.** Its safety role moves to
  the confirmation step. Replacement tests are yet to be written and approved.
  At minimum:
  - nothing reaches `memory_relations` without a recorded user confirmation;
  - what the user is shown is the exact triple that would be stored (subject,
    relation, object, in plain words);
  - declining or ignoring a suggestion stores nothing.
- **Suggestion quality still matters for usability, not safety.** At W0's
  0.55 precision, about half of all suggestions would be wrong. How often Amy
  may ask, if at all, is a design question for WP7, and falls under the
  proactive-message cooldown convention.
- P2 to P5 are unchanged.

## Amendment (2026-12-15, user decision D5)

One phrase of the post-W0 decision is superseded: "no extraction is ever
saved, active or otherwise, without the user's yes". It now reads:

> Nothing becomes an active relation without explicit, recorded user
> confirmation. Unconfirmed suggestions may be persisted as proposed
> relations for review, but are never treated as facts.

This lets chat (WP7) and the web review (WP10) share one proposal record
(D4). It does **not** reverse W0's failed result, and it authorizes no
automatic activation. The transitions, the expiry rule and the tests are in
`docs/memory-programme-scope.md` (WP7, C-T1…C-T10).
