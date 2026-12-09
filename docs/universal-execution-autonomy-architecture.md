# Amy universal execution & autonomy architecture (Stage 2)

Status: **design/investigation only - nothing in this document is
implemented.** No production behavior has changed as a result of it. The
Evidence Registry (`evidence_registry.py`) stays frozen; the existing
safety-net retry behavior in `agent-service/src/safety_net.py` and
`main.py` is unchanged.

This supersedes an earlier, narrower draft of this document scoped only to
a "research controller." That scope was too small: a controller that needs
custom policy per MCP tool becomes a bottleneck the moment Amy gains a new
tool, capability, or MCP server - every addition would require teaching the
controller how that specific tool works. **The goal is a
capability-independent execution architecture.** The controller should
govern *how Amy works*, not dictate *which tools Amy is allowed to use*.

## Why this document exists

This is Stage 2 of the retry/latency investigation that started with "why
can a single turn make 11-14 retries/tool calls" (session amy-main,
2026-12). Stage 1 (PR #118) added per-turn observability. Reviewing the
first 71 live `turn_metrics` events found that excessive retries are rare
(7/71 turns) and duplicate-argument tool calls are nearly nonexistent
(1/71) - the real cost driver in the expensive turns is a single uncapped
agent loop making many *distinct* tool calls in one attempt, with no
mechanism deciding whether to keep going.

**The Nvidia trace below is our first test case, not the definition of the
architecture.** We're designing for the Amy we want in a year - one that
can discover new capabilities, combine them, create reusable workflows,
and act proactively within permission boundaries - not just for fewer
redundant GPU searches today.

## The motivating trace (one concrete data point, not the spec)

Live reproduction, "What's the latest flagship graphics card from Nvidia?"
(2026-12-09), 81.7s, 7 `knowledge_lookup` calls, one attempt:

| # | Query (abridged) | Result size | Assessment |
|---|---|---|---|
| 1 | "latest flagship graphics card Nvidia current model 2026" | 1,105 chars | Reasonable first query, found something |
| 2 | "...RTX 50 series flagship... Blackwell" | **2,842 chars** (richest result of the turn) | Genuine, well-targeted refinement |
| 3 | "...RTXA L RTOX5080RTX 4090 released today..." | 1,038 chars | Query itself is garbled (typo'd model names), not a real refinement |
| 4 | "NVIDIA Blackwell architecture RTX 5090 flagship GPU..." | 2,536 chars | Good result, but substantively re-asks query 2 |
| 5 | "...RTX 4090 versus 50 series... which GPU is latest best seller..." | 661 chars | Thin result, redundant framing |
| 6 | "...release dates... mid-to-late this calendar month November to end of next week..." | 751 chars | Long, rambling restatement |
| 7 | "...NVIDIA announced new graphics card release December January February... today now end of this year..." | 791 chars | Same pattern, even more diffuse |

A strong result arrived by call 2, a second good one by call 4, and the
model never recognized either as sufficient. Later calls didn't refine the
search - they degraded in coherence while returning thinner results.
Separately, the 100m-sprint question reproduced at 4.1s with zero tools one
run and 100.3s with 8 `web_search` calls another - the same question shape
producing wildly different execution cost. Both are useful evidence for
*one* piece of a much larger architecture (the execution controller,
section 3 below) - not the whole design problem.

**Qualification that still applies:** this is one traced example of
unnecessary research, not proof extra calls are always unnecessary. Any
stopping criterion needs validation against more traces - including a case
where a later call genuinely resolves real ambiguity - before being
treated as settled.

## The five systems

| # | System | Role |
|---|---|---|
| 1 | **Goal & intent engine** | Understands what the user wants, maintains goals, identifies opportunities, determines what needs to happen |
| 2 | **Planner** | Breaks goals into tasks, dependencies, information requirements, and possible actions |
| 3 | **Universal execution controller** | Manages execution, evaluates evidence, handles failures, decides whether more work is necessary, controls stopping conditions |
| 4a | **Capability system** | MCP tools, APIs, skills, generated tools, reusable workflows |
| 4b | **Knowledge & memory** | Past executions, learned procedures, context, evidence, preferences |
| 5 | **Evaluation & learning** | Determines whether the goal was achieved, identifies failures, improves future execution |

The planner, controller, and capability runtime stay **logically
separate**. The controller should not become another enormous agent that
owns everything - it should be deterministic wherever correctness and
safety matter. The planner can use the model's own reasoning to propose
plans and adapt when circumstances change; the controller's job is to
decide, not to reason about domain content.

The load-bearing idea: **the execution controller does not need to
understand the internal implementation of every capability. It needs to
understand a common contract.**

## A standard capability contract

Every capability (MCP tool, API, skill, generated workflow) exposes
machine-readable metadata describing itself, instead of the controller
carrying hardcoded, tool-specific rules:

```yaml
name: display_show
description: Display a specific application view

capability:
  category: interface
  actions:
    - read
    - modify

requirements:
  permissions:
    - display_access

execution:
  side_effect: true
  idempotent: true

verification:
  method: state_readback
  expected_result: requested_view_active

limits:
  timeout_seconds: 15
```

From this, the controller knows what the capability does, what permissions
it needs, whether it changes something, whether it's safe to repeat, how
success can be verified, and what execution limits apply - without the
controller containing a single line of `display_show`-specific logic.
When Amy gains a new MCP server with 30 tools tomorrow, the controller
doesn't change; the 30 tools each carry this contract instead.

There must be a **generic fallback** for a capability that doesn't provide
full metadata: Amy can still use it, but the controller treats its success
as less certain (e.g., no `verification.method` means the controller can
only trust a plain tool-return success, not confirm an outcome - this is
exactly the `displayShow`/`display_show` gap found in the metrics-anomaly
investigation, PR #122: an unverifiable "attempted" call was indistinguishable
from a confirmed "completed" one).

## Capabilities are composable and creatable

Amy should not be limited to invoking individual tools. She should be able
to combine existing capabilities into higher-level, reusable ones:

- A **tool** performs an operation (e.g., `knowledge_lookup`).
- A **capability** achieves an outcome, potentially using multiple tools
  (e.g., "find Nvidia's current flagship GPU" - itself possibly a
  parameterized capability built from `knowledge_lookup` plus the stopping
  logic in section 3, rather than a single raw tool call).
- A **workflow** coordinates capabilities toward a larger goal (e.g.,
  "prepare my morning briefing" = check calendar, search email for unread
  important messages, check weather, review outstanding tasks, combine
  into a summary - built once, invoked repeatedly afterward instead of
  reconstructed from scratch each time).

Generated capabilities need versioning, test cases, provenance, and
rollback. Amy must not be able to silently grant herself new permissions or
deploy arbitrary code into her trusted execution environment - capability
creation is itself a privileged action subject to the permission tiers in
section 5, not a side effect of ordinary conversation.

## The controller is adaptive, not prescriptive

The wrong mechanism: "you may only make three search calls." That trades
one arbitrary rule (today's uncapped loop) for another, with no principled
way to preserve a genuine multi-call research case.

The right mechanism: the controller continually asks, of whatever capability
category is in play -

- What are you trying to accomplish?
- What do you already know?
- What evidence do you have?
- What remains uncertain?
- What action would reduce that uncertainty?
- Is that action worth its cost and risk?
- Have you achieved the goal?

For the Nvidia trace, this means the controller could recognize that call
2's result already answers the question, and stop unless a genuine
unresolved requirement is identified - not because "two calls" is the
rule, but because the evidence-vs-requirement check resolves. For a complex
software task, the same controller could legitimately allow dozens of tool
calls - run tests, inspect errors, modify code, repeat - until acceptance
criteria are met or a safety boundary is reached. **The number of calls
should emerge from the task, not a universal arbitrary limit.**

Configurable budgets (time, tokens, cost, tool-call count) still matter -
but as safety boundaries against runaway execution, not as the definition
of "done." A budget is the backstop; evidence-vs-requirement resolution is
the actual stopping criterion.

## The autonomous operating loop

Executing tools well is necessary but not sufficient for autonomy. A
persistent, goal-oriented loop is the other half:

1. **Observe** - monitor authorized information sources, events, changes.
2. **Identify opportunities** - recognize problems, unmet goals, useful
   improvements, upcoming events.
3. **Plan** - determine whether action is worthwhile, establish success
   criteria.
4. **Act** - use or create capabilities to make progress.
5. **Evaluate and learn** - verify outcomes, update memory, improve future
   plans. Continue when useful and authorized.

This loop needs an explicit permission taxonomy, not an implicit one:

- Actions Amy can perform independently.
- Actions requiring approval.
- Actions she can suggest but not perform.
- Actions she must never perform.

Proactivity without permission boundaries is uncontrolled automation, not
autonomy.

## Design principles for Stage 2

| Principle | Requirement |
|---|---|
| Capability agnostic | No controller changes required for every new tool |
| Discoverable | Capabilities describe themselves through standard metadata |
| Composable | Amy can combine tools into reusable capabilities |
| Verifiable | Success is measured against outcomes, not just tool returns |
| Adaptive | Execution depth depends on task complexity and evidence |
| Safe | Permissions, budgets, and approval boundaries are enforced |
| Persistent | Goals and unfinished work can survive across turns |
| Proactive | Amy can identify and pursue useful work without waiting for every instruction |

## Five open design questions (narrower, still unresolved)

These were the original scope of this document and remain real questions
inside the broader architecture above - now understood as instances of the
capability contract and universal controller, not bespoke research logic:

1. **Research requirements** - what structured information requirement
   does a question like "what's Nvidia's current flagship GPU" produce?
   This is the capability-contract's `verification.expected_result`
   concept applied to a read-only lookup, not a new mechanism.
2. **Evidence tracking** - what did each call actually establish, relative
   to the requirement? Result length alone (the Nvidia trace's weak
   signal) is not sufficient alone; needs combining with requirement match.
   Must not be "ask the model if that was good enough" at every step - the
   adaptive-controller principle above rules that out.
3. **Stopping criteria** - the adaptive-controller bullet list above, made
   concrete and checkable. Needs an explicit answer for "evidence stays
   genuinely inconclusive after a reasonable number of calls" (e.g. the
   Japan-GDP regression fixture's conflicting-sources case) - "report the
   uncertainty" or "escalate," not "loop until something else stops it."
4. **Execution lifecycle** - attempted vs. dispatched vs. completed vs.
   verified, surfaced independently by the `displayShow`/`display_show`
   metrics gap (PR #122). This is exactly what `verification.method` in
   the capability contract exists to make checkable, and needs to be
   reconciled with the separately-owned, currently-frozen Evidence
   Registry work once that resumes, so the two don't diverge by accident.
5. **Safety-net integration** - the 15 existing safety-net checks in
   `safety_net.py` operate on the *final reply text* after a turn
   completes - a last-line check on what shipped, not a mechanism for
   mid-turn stopping decisions. The universal execution controller sits
   earlier, inside a single attempt's tool-calling loop. These stay
   cleanly separated: the controller decides when execution is done: the
   existing safety net still independently checks whatever reply comes out
   of that execution, unchanged.

## What this document is not

- Not a budget proposal, and not a hardcoded per-tool policy set - both
  are exactly the architecture this document argues against.
- Not a change to retry limits, safety-net checks, or PydanticAI's own
  `usage_limits` configuration (still unset, per the original Priority 4
  finding).
- Not an implementation plan. The next real decision is which piece to
  design in enough detail to build first (the capability contract schema,
  the controller's evidence-vs-requirement check, or the permission
  taxonomy for autonomous action) and with how many more traces - this
  document doesn't pick that order.

## What would de-risk moving to implementation

- A capability-contract schema validated against a handful of Amy's
  existing real tools (not just the `display_show` example above), to
  confirm the fields generalize rather than quietly assuming every tool
  looks like a display action.
- More traces distinguishing "extra calls that helped" from "extra calls
  that didn't," to check the Nvidia pattern isn't a one-off and to find a
  genuine counter-example before any stopping criterion is designed around
  its absence.
- Confirmation from whoever resumes the Evidence Registry/enforcement work
  that this document's execution-lifecycle states (attempted/dispatched/
  completed/verified) are compatible with what they design for actions.
- A concrete first instance of a *generated* capability (section on
  composability above) small enough to review end-to-end - versioning,
  test cases, provenance, rollback - before any capability-creation
  pathway is exposed more broadly.
