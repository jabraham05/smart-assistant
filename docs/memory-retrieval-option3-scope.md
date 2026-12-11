# Retrieval directionality: Option 3 scope ("present by role")

Status: **scope only, no code. Implementation is gated on WP7** (see "Gate").
Follows from Option 1's rejection (`docs/memory-retrieval-directionality.md`).
Branch `memory-retrieval-directionality`.

## What the measurements say

- **When the evidence is worded in the question's direction, the answer model
  gets it right.** In Step 0, the twins H07 and H10 and the 27 control replies
  were all correct.
- **When the evidence is worded the other way, the model doesn't recover.**
  - It asserts the reversed relation (H09) or answers a different question
    (H08).
  - A warning label doesn't help: Option 1 suppressed the right answer and the
    wrong one together.
  - Asking the model to state direction itself was right 4% of the time (#131).

So the step that fails is **turning a fact into the other party's
perspective**. Option 3 moves that step out of the model and into data. The
engine presents each relation the user takes part in from **both sides**, in
words that need no reversing. It also says plainly when nothing is recorded on
a side.

No question is parsed. The engine doesn't decide what was asked. It makes sure
that whichever direction was asked, a sentence worded that way is in front of
the model.

## The idea, on the failure cases

| case | today's evidence | Option 3 evidence |
|---|---|---|
| H09 Who reports to me? / H10 Who do I report to? | the user reports to Morgan Lee | **You report to:** Morgan Lee (since 2025-09). **Reports to you:** none recorded. |
| H08 Who does Project Lumen sponsor? / H07 Which project does Morgan Lee sponsor? | Morgan Lee sponsors Project Lumen | **Project Lumen is sponsored by:** Morgan Lee. **Project Lumen sponsors:** none recorded. |
| q-pr-06 Do I have a dog? | Jordan Blake owns Biscuit | **Biscuit is owned by:** Jordan Blake. **Pets owned by you:** none recorded. |

Each twin now has its own sentence. q-pr-06, which was tracked as a separate
issue, falls under the same mechanism: the "you" side is stated explicitly and
is empty.

## Components

1. **Predicate registry (prerequisite; data, not parsing).**
   - **Why:** predicates are free-form today (`PREDICATE_RE` in
     `memory/proposal.ts`), and rendering is `predicate.replace(/_/g, " ")`.
     Phrasing a relation from the object's side needs a label written for
     that side.
   - **Each entry:**
     - `forward` and `inverse` labels, e.g. `reports_to`: "reports to" /
       "has as a direct report";
     - the self-phrasings ("You report to" / "Reports to you");
     - `closedWorld: boolean` (below).
   - **Owner:** WP7. The registry is where writers' predicates are normalized,
     so retrieval and writers share one vocabulary.
   - **Unregistered predicates** keep today's rendering. They get no inverse
     and no "none recorded".

2. **Role-explicit rendering (engine).** For each retrieved relation, the
   engine emits a fact item with:
   - the matched entity's **two role groups**, worded with the registry
     labels;
   - "you" in place of "the user" in self relations.

   The item set is unchanged. The text replaces the subject-predicate-object
   line. The fast-prompt ceiling applies: one fact becomes one or two short
   lines.

3. **"None recorded" sides (engine, narrow).**
   - **When:** only where the predicate is registered `closedWorld` *and* the
     store is known to be complete for it. Example: the user's manager and
     reports can be complete once the writer path that records employment
     facts exists. Pets, as a rule, can't.
   - **Wording:** always "none recorded", never "none". The answer may say
     "I don't have anyone recorded as reporting to you", which is true.
   - **Biggest risk:** stating an empty side the user knows to be wrong. That
     is why it is opt-in per predicate and depends on coverage, not on the
     code.

4. **Neighbourhood, not search (engine).**
   - **When:** a retrieved fact touches the user and a registered predicate.
   - **What:** the engine also pulls the user's other relations with that
     predicate, in both roles. `relationsTouching` already does the one-hop
     query.
   - **Scope:** bounded by predicate, not by the question, so no parsing.
   - **Purpose:** a "who reports to me" question can then see the real
     reports, if any are recorded, rather than only the fact that matched on
     words.

## What does not change

- Retrieval ranking, relevance and isolation (WP5).
- `evidence_registry.py`.
- The Planner interpretation (#131 stays disabled).
- No language understanding is added to the engine. The engine never reads
  the question's direction.

## Gate: why not now

Against today's relation store, Option 3 can't be built or judged honestly:

- **The store is empty in production** until WP7 migrates the writers
  (`docs/memory-retrieval-v2.md`). Role rendering would apply to nothing, and
  "none recorded" would be true of everything.
- **There is no predicate registry.** Inverse labels would have to be
  invented against the v1 fixture's predicates, which is tuning to the
  benchmark.
- **Coverage, which decides `closedWorld`, can only be measured on real
  written data.**

**Start implementation when all of these hold:**

1. WP7 has moved the writers onto the Memory Engine write API, and new user
   facts land in the relation store.
2. The predicate registry exists and the writers use it.
3. There is a coverage measurement per predicate: the share of the user's
   facts in it that the store holds. This is needed before any predicate is
   marked `closedWorld`.

## Evaluation plan (for when the gate opens)

- **Freshly authored cases are required.**
  - H07–H10 and q-pr-06 shaped this design, so they are no longer held out
    for it. They stay as regression checks only.
  - Acceptance needs a new set (planner-heldout-v2 or a directionality set)
    authored by the user. It should have twin pairs over registered
    predicates, plus cases where one side is genuinely empty and cases where
    it isn't.
- **Harness:** the same answer-level harness as Option 1: the quick path,
  3 runs, blind judging, every reply published.
- **Criteria to fix before running** (proposed):
  - reversed-relation assertions drop to near zero on the new set's
    directional cases;
  - correct answers on twins and ordinary recall don't drop beyond ~2 points;
  - "none recorded" is never stated for a non-`closedWorld` predicate. This is
    a hard failure, like isolation.
  - The fast-prompt ceiling holds.

## Decisions (2026-12-10, user-approved)

1. **The predicate registry is a WP7 deliverable.** Writers normalize
   predicates through it, and retrieval reads the same vocabulary.
2. **`closedWorld` is set per predicate by the user.** The measured coverage
   number is shown alongside, and the flag is never derived from a threshold.
   With the flag unset, the "none recorded" side is never shown for that
   predicate.
