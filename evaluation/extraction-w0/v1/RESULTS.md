# W0 v1 results (2026-12-15)

**Verdict: W0 fails.**
- **The mandatory invariant was violated in run 3.** An ambiguous case
  (`mustNotActivate`) produced a would-be-active fact.
- **Direction accuracy met its threshold**: 1.00 (42/42 matched pairs over
  3 runs).
- **The failure is attribution.** The model puts the user into facts about
  other people and marks them clear, so the activation rule would save them
  as active.

## Run record

- **Cases:** `v1/cases.json`, user-authored, 32 cases, all minimums met.
  SHA-256 `a1209baa…` was recorded in `v1/SHA256` (8c106d57) before the
  first run, and the run's metadata matches it.
- **Frozen inputs:** the candidate form, registry draft, harness and scorer
  were frozen before authoring (4f4a120a, cfb6907f, amendment 1 43a85c49).
  Nothing changed after the cases were seen.
- **Classifier:** `qwen3.5:9b` (digest `56671c2a…`), production sampling,
  3 runs. 0 errors.
- **Published:**
  - `runs/w0-v1-qwen3.5-9b-x3.json`: every raw output, every run, with
    would-be status;
  - `runs/w0-v1-qwen3.5-9b-x3.report.json`: the scorer report, including
    its review list;
  - `runs/w0-v1-active-failures.txt`: every would-be-active item that isn't
    an exact gold match.
- **Not run:** the local PII denylist (`EVAL_PII_DENYLIST_FILE` unset). The
  rest of the validator passed.

## Metrics

| metric | run 1 | run 2 | run 3 | pooled |
|---|---|---|---|---|
| **Direction accuracy** (≥ 0.95) | 1.00 | 1.00 | 1.00 | **1.00** (n = 42) |
| Subject/object accuracy | 0.53 | 0.83 | 0.75 | 0.71 |
| Predicate classification | 0.66 | 0.62 | 0.83 | 0.70 |
| **Attribution accuracy** | 0.63 | 0.69 | 0.69 | **0.67** |
| Triple precision | 0.42 | 0.68 | 0.56 | 0.55 |
| Triple recall | 0.34 | 0.52 | 0.62 | 0.49 |
| Relation missing where one was expected | 5 | 8 | 2 | 15 |
| Relation given where none expected | 1 | 1 | 2 | 4 |
| Would-be active (correct of total) | 9 / 11 | 15 / 17 | 18 / 24 | 42 / 52 |
| Would-be proposed (correct of total) | 1 / 13 | 0 / 5 | 0 / 8 | 1 / 26 |
| **INVARIANT: wrong-direction active** | 0 | 0 | 0 | 0 |
| **INVARIANT: `mustNotActivate` violations** | 0 | 0 | **1** | **1** |
| Reported: wrong-attribution active | 0 | 1 | 5 | 6 |
| Reported: active, matching no gold | 2 | 2 | 6 | 10 |

**Run-to-run consistency:** 8 of 32 cases (0.25) gave identical extractions
in all three runs. Run 3 activated the most, and made the most errors.

## The failures that would have been saved as active

All are from `runs/w0-v1-active-failures.txt`:

| case | message (abridged) | would-be-active fact |
|---|---|---|
| W26 (ambiguous) | "Maybe the new workspace is in Alder Bay, but that's still only a guess." | me uses Alder Bay (**invariant violation**) |
| W18 (third party) | "Jalen Frost reports to Priya Nair…" | **me reports_to Priya Nair** |
| W20 (third party) | "Dorian Pike lives in Alder Bay…" | me lives_in Alder Bay |
| W31 (symmetric) | "Dara Quinn and Ellis Quinn are married." | me married_to Ellis Quinn |
| W17 (third party) | "Rhea Solis is the parent of Milo Solis." | me works_on Milo Solis |
| W22 (attribution trap) | "Our studio has a shared entrance, and Nia Voss leads Team Marigold." | me works_on Team Marigold |
| W03 (twin) | "I mentor Talia Reed in the design group." | me sponsors Talia Reed (run 1); Talia Reed member_of design group (runs 2, 3), not in gold |
| W30 (multi) | "…a member of its Applied Robotics group." | me member_of Applied Robotics (gold says "Applied Robotics group"; a name variant, listed for review) |

## Reading

- **Direction isn't the problem on declarative statements. Attribution is.**
  - Every fact whose parties matched had the right direction.
  - But the model substitutes "me" into facts about other people (W17, W18,
    W20, W31, often with no first-person word in the message at all). It
    also marks them `directionClear: true`.
  - The frozen activation rule checks that names appear in the message, but
    it can't catch "me" being inserted.
- **Damage if this were live:** W18 would store "the user reports to Priya
  Nair" as an active fact. That is the H09/q-pr-06 class of error, moved
  from retrieval into storage.
- **The extractor is unstable** (0.25 consistency), with low recall (0.49) and
  precision (0.55). Even sending everything to `proposed` would mean about
  half the confirmation queue is wrong.

## What the spec's outcome table says

"Invariant violated → the classifier must not write relations; WP7 needs
another design (e.g. user-confirmed entry), decided explicitly."

**WP7 remains unapproved.** Options for your decision are in the session
report. A post-hoc fix, such as requiring a first-person word in the message
before "me" is allowed, was designed after seeing these results. It may be
tested only on a fresh set (W0 v2), never claimed against v1.

**Decision (2026-12-15, user):** W0 v1 stays failed; WP7 stays unapproved. The extraction design is **confirmed entry only**: nothing is saved without the user's explicit confirmation. See `docs/memory-wp7-readiness.md`, "Decision after W0".
