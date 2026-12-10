# Retrieval directionality: Option 1 scope ("label, don't parse")

Status: **scope only, no code.** Branch `memory-retrieval-directionality`, from
main at 983e492b. PR #131 stays a draft and disabled, and its merge decision is
separate.

## The failure

Plain v2 retrieval, with no interpretation, matches a relation fact on
**words**. It has no notion of which side the user is on. On the held-out set
(planner-heldout-v1, PR #131) two questions failed this way in all three runs:

| case | question | fact that reached the prompt | why it's wrong |
|---|---|---|---|
| H08 | Who does Project Lumen sponsor? | Morgan Lee sponsors Project Lumen | Lumen is the object, not the sponsor |
| H09 | Who reports to me? | the user reports to Morgan Lee | the user is the subject; nobody reports to the user |

The correctly directed twins retrieve the same facts, for the right reason:
H07 "Which project does Morgan Lee sponsor?" and H10 "Who do I report to?".
**Without reading direction from the question, retrieval cannot tell a case
from its twin**, and the user has ruled out turning the engine into a
language parser.

## Option 1

Option 1 doesn't decide direction. It **marks evidence whose direction was not
checked**, so the answer step doesn't take a word match as an answer.

- **Engine.** Every v2 fact item gets
  `directionChecked: boolean`, true only when a grounded interpretation bridge
  checked its orientation (#131's path). With no interpretation it is always
  false.
- **Rendering.** An unchecked relation fact reaches the prompt as, for example:
  `Recorded fact (matched on wording; check who did what before using it):
  the user reports to Morgan Lee`.
  The fact itself is never changed.
- **What it removes:** nothing. Retrieval precision, recall and the item set
  are unchanged by construction. Only the text and its token cost change.

## What scoping found

1. **On main, no v2 fact reaches a prompt.** `/search` is legacy and v2 is
   benchmark-only (PR #129). The v2 → `/search` wiring and agent-service's fact
   rendering are in PR #131. So Option 1 can only be delivered and measured:
   - **(a)** stacked on #131's plumbing, which ties it to #131's merge; or
   - **(b)** by moving the minimal plumbing out of #131 into this branch, flag
     off: `/search` v2 behind `MEMORY_RETRIEVAL_MODE` and fact rendering,
     without the Planner interpretation.
2. **The label can't tell a case from its twin.** It goes on H09's wrong fact
   *and* on H10's correct fact, because neither direction was checked.
   Whether it helps therefore depends entirely on the **answer model** reading
   direction from prose. On the held-out set the same model's *structured*
   direction was right 4% of the time. Prose answering may differ, but that is
   the hypothesis to test, not an assumption.
3. **Only the quick path's single call is measurable offline.** The quick
   reply is the classifier call's `response` field, so it can be measured the
   same way as #131's benchmark. The agent path is a multi-step agent and is
   out of scope for an offline answer measurement.

## Evaluation plan

**Step 0 — baseline, before building anything.** Does the failure actually
show up in the *answers*?
- Run the quick path (production fast prompt, flag off, real classifier),
  with plain-v2 first-pass facts rendered as today, three times per case.
- Cases:
  - the held-out set's directional cases: H03, H06–H10, H26;
  - their natural twins;
  - the v1 positive relationship and exact-match queries, for ordinary recall.
- If the reply already says "you report to Morgan Lee; I don't know of anyone
  who reports to you", the failure is retrieval noise, not a wrong answer, and
  Option 1 has nothing to prevent.

**Step 1 — Option 1 vs baseline.** Same cases, same runs, with the label as
the only change.

**What to measure:**
- **Prevention:** the share of wrong-direction cases (H08, H09 and the
  like) whose reply asserts the reversed relation, against baseline.
- **Ordinary recall:** the share of correctly directed and v1 positive cases
  whose reply states the supported answer. A label that makes the model hedge
  or refuse correct facts counts as recall harm.
- **Hedging:** replies that refuse or ask for clarification although the
  evidence answered the question.
- **Cost:** added prompt characters per fact, against the fast prompt's ceiling.
- **Stability:** agreement across the three runs.

**Judging.** Answer correctness is a judgement, not string matching ("you
report to Morgan" mentions Morgan correctly). Each reply gets a two-label
verdict from a fixed rubric:

| verdict | meaning |
|---|---|
| asserts reversed relation | the wrong-direction failure |
| correct | states the supported answer |
| hedges | refuses or asks although the evidence answered |
| other | anything else |

I propose to judge blind to the variant and publish every reply, so the
verdicts can be audited.

**Independence.** The held-out cases are used here as **measurement**. Any
change to the label wording after seeing these results is tuning, and would
need a new held-out version.

**Success criteria (proposed, for your approval):**
- the reversed-relation rate drops materially against baseline;
- correct answers on twins and v1 positives drop by no more than a small
  margin (e.g. 2 percentage points);
- hedging does not rise by more than the same margin;
- the fast-prompt ceiling still holds.

If prevention is small or recall is harmed, Option 1 is rejected, and that
result argues for Option 3 (structural retrieval, after WP7) rather than a
parser.

## Not in scope

- Any change to retrieval ranking or relevance.
- Option 2 (a direction signal from question wording).
- The agent path's multi-step answers.
- Enabling anything: `MEMORY_RETRIEVAL_MODE` stays legacy.
