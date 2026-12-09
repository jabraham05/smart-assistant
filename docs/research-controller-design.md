# Research controller design (Stage 2 of the retry/latency investigation)

Status: **design/investigation only - nothing in this document is implemented.**
No production behavior has changed as a result of it. The Evidence Registry
(`evidence_registry.py`) stays frozen; the existing safety-net retry behavior
in `agent-service/src/safety_net.py` and `main.py` is unchanged.

## Why this document exists

This is the next step in the investigation that started with "why can a
single turn make 11-14 retries/tool calls" (session amy-main, 2026-12).
Stage 1 (PR #118) added per-turn observability. Reviewing the first 71 live
`turn_metrics` events found that excessive retries are rare (7/71 turns, 10%)
and duplicate-argument tool calls are nearly nonexistent (1/71) - the real
cost driver in the expensive turns is a single uncapped agent loop making
many *distinct* tool calls in one attempt. This document is about that
specific failure mode: not retries, but a model that doesn't know when to
stop researching.

## The motivating trace

Live reproduction, "What's the latest flagship graphics card from Nvidia?"
(2026-12-09), 81.7s, 7 `knowledge_lookup` calls, one attempt (after an
earlier `unwarranted_checking_opener` retry discarded a prior attempt):

| # | Query (abridged) | Result size | Assessment |
|---|---|---|---|
| 1 | "latest flagship graphics card Nvidia current model 2026" | 1,105 chars | Reasonable first query, found something |
| 2 | "...RTX 50 series flagship... Blackwell" | **2,842 chars** (richest result of the turn) | Genuine, well-targeted refinement |
| 3 | "...RTXA L RTOX5080RTX 4090 released today..." | 1,038 chars | Query itself is garbled (typo'd model names), not a real refinement |
| 4 | "NVIDIA Blackwell architecture RTX 5090 flagship GPU..." | 2,536 chars | Good result, but substantively re-asks query 2 |
| 5 | "...RTX 4090 versus 50 series... which GPU is latest best seller..." | 661 chars | Thin result, redundant framing |
| 6 | "...release dates... mid-to-late this calendar month November to end of next week..." | 751 chars | Long, rambling restatement |
| 7 | "...NVIDIA announced new graphics card release December January February... today now end of this year..." | 791 chars | Same pattern, even more diffuse |

Separately, the same question type ("Who holds the world record for the
100m sprint?") was reproduced live twice: once taking 100.3s with 8
`web_search` calls, once taking 4.1s with zero tool calls and a clean
fast-path answer. Same underlying research workload, wildly different
execution cost - the variability itself is a finding, not just the slow
case alone.

## What this trace establishes

1. **The model doesn't reliably recognize evidence sufficiency.** A strong
   result arrived by call 2, and a second good one by call 4. Nothing
   stopped the loop at either point.
2. **Additional calls can reduce query quality, not improve it.** Calls 3,
   5, 6, and 7 are progressively more keyword-stuffed and incoherent, and
   return progressively thinner results than the good calls that preceded
   them. The model isn't converging on better search terms as it goes; it's
   diverging.
3. **Research execution is nondeterministic for the same question shape.**
   High tool-call counts are not inevitable for a given question - the
   sprint question proves the same workload can resolve in 4s or 100s
   depending on the run.

**Important qualification:** this is one concrete, traced example of
unnecessary research (calls 3, 5, 6, 7), not proof that extra calls are
*always* unnecessary. A controller built from this single trace risks
encoding "stop after 2 calls" as a new arbitrary rule in place of the old
arbitrary non-rule. Any stopping criterion below needs validation against
more traces - including ones where a 5th or 6th call genuinely resolved a
real ambiguity - before being treated as settled, not just plausible.

## Central design principle

**The model proposes what to investigate. A separate, deterministic
controller decides whether more investigation is justified.**

This is a split of responsibility, not a budget. After Nvidia's call 2, for
example, the controller should be evaluating questions like:

- Does the result answer the original question?
- Is the information sufficiently current for this kind of question?
- Is there a meaningful, specific unresolved uncertainty - not just "could
  always know more"?
- Would another search plausibly resolve that uncertainty, or is this the
  same question in different words?
- Is corroboration actually needed here (a single source is often fine for
  "what's Nvidia's current flagship GPU"; it may not be for a disputed
  figure like a GDP estimate - see the Japan GDP regression fixture), or is
  this routine confirmation that doesn't change the answer?

If those are satisfied, research stops and Amy formulates the answer from
what she has. The controller must not default to "stop after N calls" as
its actual mechanism - that's the same category of arbitrary rule this
investigation exists to get away from, just with a different number.

## Five open design questions

### 1. Research requirements - what must Amy establish?

Today, `respond.py`'s classifier emits `relevantGroups`/`toolsNeeded` -
which *categories* of tool are relevant, not what specific fact or claim
needs resolving. A research controller needs the latter: something closer
to "the current flagship GPU model name" than "web lookup needed." This is
the same shift the other session's routing proposal was reaching for
(structured action/information requirements rather than tool names) -
worth designing once, for both research and action-verification needs,
not twice independently. Needs: what does this structured requirement
look like, who emits it (the existing classifier call, or a separate
pass), and how does it survive across retries within the same turn.

### 2. Evidence tracking - what did each call actually establish?

Per-call, not just per-turn: did this specific `knowledge_lookup`/
`web_search` call return something that advances the requirement from
question 1, or restate what a prior call already found? The Nvidia trace
shows result length alone is a weak but real signal (the two genuinely
useful calls were also the two longest results) - not sufficient alone,
but a candidate low-cost heuristic to combine with something closer to the
requirement match itself. This is explicitly NOT asking the model "was that
result good enough" at every step (the architectural principle above rules
that out) - it needs to be computed from the requirement and the result
content, not from another LLM call per iteration.

### 3. Stopping criteria - when is the evidence sufficient?

Direct elaboration of the central design principle's bullet list above.
Needs a concrete, checkable form - not "the controller uses judgment," but
specific conditions tied to the requirement from question 1 and the
evidence from question 2. Also needs an explicit answer for "what if
nothing conclusively resolves the requirement after a reasonable number of
calls" - that's a real case (the GDP question's genuinely conflicting
sources is one), and the controller's answer needs to be "report the
uncertainty" or "escalate," not "loop until something else stops it,"
which is the status quo this document is trying to replace.

### 4. Execution lifecycle - attempted vs. dispatched vs. completed vs. verified

Surfaced independently, from the metrics-anomaly investigation (PR #122):
a tool-call name the model emits but that fails PydanticAI's own
validation (the `displayShow` vs. `display_show` case) is currently
indistinguishable, in Amy's own tracking, from a call that actually ran.
The research controller needs these as real, distinct states - not to
rebuild the Evidence Registry's job (frozen, out of scope here), but
because "did research produce evidence" and "did an action actually
execute" are the same underlying lifecycle question for two different
tool categories, and whatever state machine Stage 2 ends up needing for
research evidence should be checked against what the (currently frozen,
separately-owned) Evidence Registry is trying to do for actions, once that
work resumes, so the two don't diverge by accident.

### 5. Safety-net integration - how does this coexist with existing retries?

The 15 existing safety-net checks in `safety_net.py` operate on the
*final reply text* after a turn completes - they're a last-line check on
what shipped, not a mechanism for deciding mid-turn whether to keep
researching. A research controller sits earlier in the pipeline, inside a
single attempt's tool-calling loop, deciding whether to let PydanticAI's
agent loop continue or to force a stop and hand off to response synthesis.
These need to stay clearly separated: the controller should never need to
know about `unwarranted_checking_opener` or `has_fabricated_id_reference`,
and the safety net should never need to know whether the controller cut a
research loop short. The interface between them is just: the controller
decides when research is done; the existing safety net still independently
checks whatever reply comes out of that research, unchanged.

## What this document is not

- Not a budget proposal. A hard cap ("stop after N calls") is explicitly
  the wrong mechanism per the central design principle, even though it
  would "fix" the Nvidia trace - it would also cut off the legitimate case
  where call 5 or 6 resolves a real ambiguity, which we have not yet traced
  an example of but have no reason to assume never happens.
- Not a change to retry limits, safety-net checks, or PydanticAI's own
  `usage_limits` configuration (still unset, per the original Priority 4
  finding).
- Not an implementation plan. The next real decision is which of the five
  open questions to answer first and with how many more traces - this
  document doesn't pick that order.

## What would de-risk moving to implementation

- More traces, specifically ones distinguishing "extra calls that helped"
  from "extra calls that didn't," to check the Nvidia pattern isn't a
  one-off and to find a genuine counter-example before any stopping rule
  is designed around its absence.
- A concrete answer to question 1 (what a structured research requirement
  looks like) tested against a handful of real questions from the 30-
  question batteries this session (`scripts/lookup-questions-test.mjs`,
  `scripts/lookup-questions-test-2.mjs`), not just the Nvidia case.
- Confirmation from whoever resumes the Evidence Registry/enforcement work
  that question 4's lifecycle states are compatible with what they design
  for actions, so the two don't need reconciling later.
