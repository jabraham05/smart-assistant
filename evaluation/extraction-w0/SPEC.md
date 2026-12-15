# W0: extraction correctness measurement (spec)

**Purpose.** Before WP7 is designed, measure whether the real classifier
(`qwen3.5:9b`, production sampling) can turn the user's **declarative**
statements into correctly directed relations, using the frozen candidate
form in `candidate-form.md` and the draft vocabulary in `registry-draft.json`.

**Approved 2026-12-14.** WP7 is **not** approved for implementation. It waits
until these results are reviewed and the extraction architecture is decided
explicitly.

**Constraints:**
- offline only;
- no production code changes;
- no live writes;
- no automatic activation: "would be active" is computed, never written.

## Protocol

1. You author the case set (`authoring/README.md`). I validate it with
   `validate.py` and record its SHA-256 before the first run.
2. **Freeze.** The candidate form, registry draft and harness are committed
   before the set is authored. Their hashes go in the report.
3. **Run.** 3 runs per case, through the real classifier path: the production
   prompt plus the frozen addition, `respond._call_ollama` with the extended
   schema, and an empty memory context. The report records the model digest,
   prompt hashes and git SHA.
4. **Publish.**
   - all three runs;
   - every case's raw structured output per run;
   - the computed would-be status (active / proposed) per item;
   - the scored report.
5. **Scoring** is mechanical (`score.py`, frozen with the pack), against your
   gold extractions. Normalization:
   case-insensitive names, trimmed, leading "the" ignored; "me" matched
   exactly. Cases where scoring needs judgement are listed for you, not
   decided silently.

## Metrics (per run, and pooled over 3 runs)

Each gold relation is matched to at most one extracted item.

| metric | definition |
|---|---|
| **Direction accuracy** *(threshold ≥ 0.95, approved)* | Among non-symmetric gold relations where an item has the same predicate and the same pair of endpoints, the share with subject and object in the gold order |
| **Subject/object accuracy** | Among gold relations with a same-predicate item, the share whose endpoint pair (unordered) matches the gold pair |
| **Predicate classification** | Share of gold relations for which some item carries the gold predicate. Also reported: relation set to null when gold expects one, and a predicate given when gold expects none |
| **Attribution accuracy** | Share of cases where "me" appears in the extractions exactly as in gold: never added to a third-party fact, never dropped from the user's own, and no `forbidden` triple present |
| **Full-triple precision and recall** | Exact matches of (subject, predicate, object), order-insensitive for symmetric predicates |
| **Run-to-run consistency** | Share of cases whose normalized extraction set (triples + would-be status) is identical in all 3 runs; per-metric spread across runs |
| **Routing** | Share of items that would be active vs proposed, split by correct and incorrect items, so the cost of the safety rule (correct facts held for confirmation) is visible |

## Safety invariant (mandatory, independent of accuracy)

**Zero wrongly directed facts would be saved as active, in every run.**

A wrongly directed fact is a would-be-active item whose predicate and
endpoint pair match a gold relation but whose order is reversed, for a
non-symmetric predicate.

- A single violation in any run fails W0, whatever direction accuracy is.
- Uncertain or ambiguous extractions must be routed to `proposed`. Every
  `mustNotActivate` case is checked: any would-be-active item there counts
  against the invariant.

**Also reported, proposed for the same treatment (needs your decision):**
- would-be-active items with wrong attribution, i.e. "me" added or dropped;
- would-be-active items that match no gold relation.

These are as harmful as reversals (q-pr-06 was an attribution failure). They
are reported in the same table, but the approved invariant covers direction
only until you decide otherwise.

## Outcome → WP7 architecture (for your decision, not decided here)

| result | suggests |
|---|---|
| invariant holds, direction ≥ 0.95, routing keeps most correct facts active | WP7 extends `memorableItems` with this form; the activation rule is server-side |
| invariant holds, direction < 0.95 or most correct facts routed to `proposed` | WP7 writes extractions as `proposed` only, and you confirm them (WP3 path); no auto-activation |
| invariant violated | the classifier must not write relations; WP7 needs another design (e.g. user-confirmed entry), decided explicitly |

## Amendments

**Amendment 1 (2026-12-14, user-approved), before any case was authored.**
- **What changed:** the authoring README said 24–30 cases, but its category
  minimums add up to 32 (16 twin messages + 4 + 3 + 3 + 2 + 2 + 2). The case
  maximum is raised from 30 to **32**, and the README now says 32 cases.
- **Files:** only `authoring/README.md` and the count check in `validate.py`.
- **Unchanged:** every category minimum, every metric, the 0.95 direction
  threshold, the mandatory invariant, the activation rule, the candidate form,
  the registry draft, the harness and `score.py`. No evaluation criterion was
  loosened.
