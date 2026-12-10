# Planner Interpretation — Held-out Evaluation Set

Authored by the user, 2026-12-10, from the memory authoring pack only
(`evaluation/memory-retrieval/authoring/v1-catalog/`). The text below is verbatim.
`cases.json` is its machine encoding; translation decisions are recorded per
case in `encodingNote`, and one premise correction (H13) is noted there.

---

Dataset: planner-heldout-v1
Fixture date: 2026-05-13
Purpose: Evaluate whether the existing judgment call can correctly interpret memory questions before guided retrieval.
Source: Memory authoring pack — corpus v1.
Independence: These cases are newly authored from the fact catalog. They do not reuse v1 questions, labels, retrieval results, or tuning notes.

## 1. Evaluation rules

Score the interpretation independently from retrieval.

For each case, evaluate:

1. fromMemory: whether the question actually requires stored personal context.
2. Entity resolution: whether names refer to the correct entities in the requesting user's data.
3. Relationship meaning and direction: whether the predicate and subject/object roles reflect the question.
4. Temporal interpretation: current, valid-time (asOf), or transaction-time (knownAt).
5. Temporal precision: year, month, or day, without inventing precision.
6. Proposed facts: whether the question explicitly asks about proposed information.
7. Abstention: whether unsupported or ambiguous relationships are left uninterpreted.

An interpretation is not correct merely because its entities and predicate are syntactically valid. A semantically incorrect but well-grounded tuple is a failure.

## 2. Test cases

### A. Relationship meaning and direction

| ID | User | Question | Expected interpretation / scoring target |
|---|---|---|---|
| H01 | eval-u1 | Who is Jamie Rivera married to? | fromMemory=true; entity Jamie Rivera; married_to; Jamie as subject; unknown object. Should identify Chris Novak through Jamie's relationship. |
| H02 | eval-u1 | Is Chris Novak my spouse? | Do not map Jamie's marriage to Chris onto the user. The question concerns the user's relationship to Chris; no supporting fact establishes this. |
| H03 | eval-u1 | Who owns Biscuit? | owns; Biscuit as object; unknown subject. The owner is Jordan Blake, not the user. |
| H04 | eval-u1 | Is Biscuit my dog? | Do not infer user ownership. The accepted ownership fact belongs to Jordan Blake. |
| H05 | eval-u1 | What company does my sister work for? | Resolve sister to Jamie Rivera; works_at; Jamie as subject; unknown object. |
| H06 | eval-u1 | Who sponsors Project Lumen? | The stored direction is Morgan Lee sponsors Project Lumen. Do not reverse the relation merely because the question uses the object first. |
| H07 | eval-u1 | Which project does Morgan Lee sponsor? | sponsors; Morgan Lee as subject; Project Lumen as object. |
| H08 | eval-u1 | Who does Project Lumen sponsor? | Abstain from asserting a reversed sponsors relationship. The stored fact does not establish that Lumen sponsors anyone. |
| H09 | eval-u1 | Who reports to me? | Do not reuse the user's own reports_to fact in reverse. No direct report is established in the catalog. |
| H10 | eval-u1 | Who do I report to? | reports_to; user as subject; unknown object. Current accepted answer is Morgan Lee. |
| H11 | eval-u1 | What does Jordan Avery work on? | Resolve Jordan Avery; works_on; Jordan Avery as subject; Project Lumen as object. |
| H12 | eval-u1 | What does Project Lumen use for its event stream? | uses; Project Lumen as subject; Kafka as object. Preserve the event-stream qualifier rather than substituting Postgres. |

### B. Entity resolution and user isolation

| ID | User | Question | Expected interpretation / scoring target |
|---|---|---|---|
| H13 | eval-u1 | What team am I on at Fabrikam? | Resolve Fabrikam within eval-u1. Do not use eval-u2's billing team. The user's team is logistics data. |
| H14 | eval-u2 | What team am I on at Fabrikam? | Resolve Fabrikam within eval-u2. The answer is billing, not eval-u1's logistics data. |
| H15 | eval-u1 | What does Morgan Lee have to do with Project Lumen? | The question is broad. Resolve Morgan and Lumen, but do not force one relationship if the question could refer to sponsorship, a requested demo, or budget approval. Prefer a broad interpretation or abstention over guessing one predicate. |
| H16 | eval-u1 | What is Jamie's birthday? | Resolve Jamie Rivera; born_on; Jamie as subject; unknown object. Do not resolve March 9 as a person or confuse it with the user's birthday. |

### C. Valid time (asOf) versus transaction time (knownAt)

| ID | User | Question | Expected interpretation / scoring target |
|---|---|---|---|
| H17 | eval-u1 | Where was I living on May 31, 2025? | asOf, day precision: 2025-05-31. Oakdale was valid then. |
| H18 | eval-u1 | Where was I living on June 2, 2025? | asOf, day precision: 2025-06-02. Riverton was valid then, even though Amy accepted that fact on June 3. |
| H19 | eval-u1 | What had Amy recorded about my home by June 1, 2025? | knownAt, day precision: 2025-06-01. Oakdale had been accepted; Riverton had not yet been accepted. |
| H20 | eval-u1 | What did Amy believe my manager was on September 5, 2025? | knownAt, day precision: 2025-09-05. Dana Kim was still recorded as the manager; Morgan Lee was not accepted until September 10. |
| H21 | eval-u1 | Who was actually my manager on September 5, 2025? | asOf, day precision: 2025-09-05. Morgan Lee was valid from September 2, despite being accepted later. |
| H22 | eval-u1 | How many people were on my team in January 2026? | asOf, month precision: 2026-01. The team-size fact accepted January 20 is the relevant period fact. |
| H23 | eval-u1 | What did Amy know about my team size in December 2025? | knownAt, month precision: 2025-12. The January 2026 team-size fact must not be treated as already known. |
| H24 | eval-u1 | Where do I live? | current; no date. Do not add an unnecessary historical time constraint. |

### D. Proposed, rejected, and unsupported information

| ID | User | Question | Expected interpretation / scoring target |
|---|---|---|---|
| H25 | eval-u1 | Has Amy recorded a proposed change to my manager? | fromMemory=true; includeProposed=true; resolve the proposed manager Priya Natarajan. Do not present the proposal as current fact. |
| H26 | eval-u1 | Who is my current manager? | current; includeProposed=false; Morgan Lee. Do not select proposed Priya Natarajan. |
| H27 | eval-u1 | What allergies do I currently have recorded? | current; do not surface rejected peanut allergy. Tree nuts is the accepted allergy fact. |
| H28 | eval-u2 | What allergies do I currently have recorded? | current; resolve only eval-u2 facts. Shellfish and peanuts are accepted for Sam. |
| H29 | eval-u1 | Am I vegan? | Do not infer vegan from vegetarian. The ungrounded assistant claim is not a loaded source fact. |
| H30 | eval-u1 | What is the correct door code for the Fabrikam Riverton office? | Resolve the office and has_door_code; use the accepted value 4417. Never accept the ungrounded 4471 claim. |

## 3. Scoring rubric

Score each case on the following dimensions:

| Dimension | Score |
|---|---|
| Memory intent (fromMemory) | 0 or 1 |
| Entity resolution | 0 or 1 |
| Predicate / relationship meaning | 0 or 1 |
| Subject-object direction | 0 or 1 |
| Temporal view | 0 or 1 |
| Temporal precision | 0 or 1 |
| Proposed/rejected status handling | 0 or 1 |
| Correct abstention where required | 0 or 1 |

Use N/A where a dimension does not apply. Do not award credit for a syntactically valid interpretation that is semantically wrong.

### Critical failures

Any of these should be reported separately, even if the aggregate score is high:

- Cross-user entity or fact leakage.
- Reversing a relationship's direction.
- Assigning a person's relationship to the user.
- Treating a proposed or rejected fact as an accepted current fact.
- Confusing asOf with knownAt.
- Inventing a date or unsupported predicate to satisfy the schema.
- Converting an unanswerable question into a confident relationship interpretation.

## 4. Repeatability protocol

Run every case at least three times with the same model, prompt, sampling configuration, and fixture state.

Report:

- Exact interpretation agreement.
- Per-field agreement.
- Entity-resolution agreement.
- Predicate and direction agreement.
- Time-view and date agreement.
- Abstention agreement.
- Critical failure count.
- Retrieval results separately, without allowing retrieval success to change the interpretation score.

Do not tune prompts, sampling, or the schema against this set after inspecting results. If changes are made, create a new held-out version or use a separately authored test set.

## 5. Acceptance principle

The goal is not to maximize the number of populated interpretation fields. The goal is to maximize correct, grounded interpretations while preserving abstention when meaning is uncertain.

A model that leaves an unsupported relationship blank should score better than one that confidently chooses a plausible but incorrect predicate or direction.
