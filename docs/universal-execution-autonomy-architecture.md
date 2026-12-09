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

## Three levels, not one

The autonomous operating loop (below) is not the same thing as the
execution controller, and neither is the same thing as the capability
runtime. Conflating them matters once Amy works proactively between
conversations, not just reactively within one:

- **Autonomy engine** - decides *what* Amy should pursue: monitors goals,
  identifies opportunities, schedules work. Operates across conversations
  and time, not within a single turn's tool loop.
- **Execution controller** - determines *how* a particular task gets
  completed safely and correctly, once something has been decided worth
  doing. This is the Nvidia-trace-level problem: evidence-vs-requirement,
  stopping conditions, retries.
- **Capability runtime** - actually executes the available capabilities
  (dispatches the tool call, gets the result back).

The autonomy engine proposes; the execution controller enforces execution
rules; the capability runtime performs actions. A task started by the
autonomy engine still goes through the same execution controller a
reactive, in-conversation task would - there's one controller, not one per
operating mode.

## Capability contract validated against five real tools

The contract schema below was checked against five of Amy's actual tools,
chosen to span categories: `knowledge_lookup` (read-only lookup),
`web_search` (read-only lookup), `calendar_event` (scheduling, with a
`create`/`update`/`delete`/`list` action parameter), `display_show`
(interface, stateful), and `run_command` (arbitrary shell execution inside
a coding task's container). It does not generalize cleanly, in two
specific ways:

1. **One tool name does not mean one contract.** `calendar_event` is a
   single registered tool whose `action` parameter switches between
   fundamentally different operations: `list` is a pure read
   (`side_effect: false`), `create`/`update` have side effects and are not
   straightforwardly idempotent (calling `create` twice makes two events,
   not one), and `delete` is a side effect its own description calls out
   as irreversible ("cannot be undone"). A flat per-tool contract can't
   express this - the contract needs to attach to the
   tool-name-plus-action pair, or carry a list of sub-contracts keyed by
   action, not a single top-level `execution`/`verification` block.
2. **Not every tool can self-verify.** `display_show` can genuinely
   support `verification.method: state_readback` - the display has a
   checkable state. `run_command` has no equivalent: it returns an exit
   code and arbitrary stdout/stderr text, but "did this achieve the goal"
   depends entirely on what the command was *for* (did the test suite
   pass? did the file get created with the right content?), which is a
   property of the calling task, not of `run_command` itself. The contract
   needs a real third option beyond "has a verification method" and "falls
   back to trusting the tool's own success return": verification that is
   explicitly deferred to the capability or workflow that invoked the
   tool, rather than attempted at the tool level at all. This is exactly
   the autonomy-engine/execution-controller/capability-runtime split above
   - `run_command` is a capability-runtime primitive; verifying whether a
   goal was achieved through it belongs to the execution controller or
   evaluation & learning, never to `run_command`'s own contract.

## A standard capability contract

The five-real-tool validation above established two principles the
contract's identity model has to reflect directly, not patch around:

- **A capability is not necessarily equivalent to one registered tool.**
  (`calendar_event`'s four actions.)
- **Verification does not necessarily happen at the same layer where
  execution happens.** (`run_command`'s exit code proves the process ran,
  not that the user's actual goal was achieved.)

So the contract's identity is a hierarchy, not a flat record:

```
Capability
  └── Operation
       └── Execution contract
            ├── Permissions
            ├── Side effects
            ├── Idempotency
            ├── Reversibility
            ├── Execution constraints
            └── Verification responsibility
```

A `Capability` (e.g. `calendar_event`) declares one or more `Operation`s
(e.g. `list`, `create`, `update`, `delete`). **The controller resolves the
operation before applying its execution policy** - never the bare
capability name. A capability with exactly one operation (most tools) is
just the degenerate case of this hierarchy, not a different shape.

### Three verification responsibilities

Every operation declares which of three verification modes applies -
"how do we know this worked" is answered differently depending on what
the operation actually is, and the contract must say which answer applies
rather than assume one:

| Mode | Who establishes success | Example |
|---|---|---|
| **Self-verified** | The capability independently confirms its own outcome | `display_show` reads back the active screen state |
| **Result-verified** | The capability returns evidence; another layer evaluates whether it satisfies the requirement | `knowledge_lookup` returns passages; the controller judges relevance/freshness/coverage |
| **Deferred** | The primitive cannot establish task-level success at all; the calling capability/workflow must verify the outcome | `run_command`'s exit code 0 proves the process succeeded, not that the requested software change works |

This exists specifically so the architecture never confuses *successful
execution* with *successful completion of the user's goal* - those are
different claims, and the contract has to let them be different claims
instead of collapsing them into one boolean.

### Formal shape (conceptual draft, not finalized)

```yaml
capability:
  id: calendar_event
  version: 1

  operations:
    list:
      effects:
        side_effect: false
        idempotent: true
        reversible: not_applicable

      permissions:
        required: [calendar_read]

      verification:
        responsibility: result_verified
        evidence: returned_events

    create:
      effects:
        side_effect: true
        idempotent: conditional   # calling twice makes two events, not one
        reversible: usually        # can be deleted afterward, but isn't a true undo

      permissions:
        required: [calendar_write]

      verification:
        responsibility: result_verified
        evidence: created_event_id

    delete:
      effects:
        side_effect: true
        idempotent: conditional
        reversible: no

      permissions:
        required: [calendar_delete]

      execution:
        approval: required   # see note below - this must not be a hardcoded action name

      verification:
        responsibility: result_verified
        evidence: calendar_state_readback
```

```yaml
capability:
  id: run_command
  version: 1

  operations:
    run:
      effects:
        side_effect: true
        idempotent: unknown   # depends entirely on the command string itself
        reversible: unknown

      permissions:
        required: [container_exec]

      verification:
        responsibility: deferred
        evidence_owner: calling_capability   # exit code alone is not sufficient
```

**Important qualification on `approval: required`:** this must not be a
hardcoded per-action-name rule (today's equivalent of "if action ==
'delete'"). It needs to derive from the operation's declared risk
(side-effect + irreversibility + permission scope together), so a newly
discovered capability with an equally destructive, irreversible operation
gets the same treatment without anyone having to add its specific action
name to a list anywhere. The contract schema should carry enough
structured risk information (`side_effect`, `reversible`,
`permissions.required`) for the controller to *derive* the approval
requirement, not be told it directly per operation.

### Declared metadata vs. verified trust

A capability's contract is a *declaration*, not a fact the controller has
independently confirmed. A generated capability must not be able to grant
itself elevated trust just by writing `verification.responsibility:
self_verified` into its own contract - that would make trust self-
assigned, which defeats the point of having a contract at all. The
controller needs to track, separately from the declaration itself,
whether that declaration has actually been exercised and checked (e.g., a
generated capability's first several real invocations are treated as
`result_verified` regardless of what it claims about itself, until enough
real outcomes confirm the claim, or a human/existing-trusted-capability
explicitly promotes it). "Declared" and "verified" are different fields,
never collapsed into one.

### Six cases the next schema draft needs to demonstrate

1. **One registered tool, multiple operation contracts** -
   `calendar_event`'s four operations above.
2. **A tool with no self-verification** - `run_command`'s deferred
   verification above.
3. **A workflow combining multiple tools with different permissions** -
   e.g. the "morning briefing" workflow (calendar `list` +
   `knowledge_lookup`/`web_search` + `display_show`) needs
   `calendar_read` and `display_access` together; the workflow's own
   permission requirement must be the union of its steps' requirements,
   never silently broader than that union (this is clarification area 4,
   permission inheritance under composition, made concrete).
4. **A newly generated capability using the same contract with zero
   controller changes** - the morning-briefing workflow itself,
   authored after the fact from existing primitives, must be invocable
   by the same controller code path as `calendar_event` or `run_command`,
   with no `if capability.id == "morning_briefing"` anywhere.
5. **Missing or malformed metadata fails safely** - a capability with no
   contract, or one missing required fields, must default to the most
   restrictive interpretation (approval required, no idempotency assumed,
   verification deferred) - never to the most permissive one. Silence
   must never be read as a grant.
6. **Versioning and compatibility** - if `calendar_event` bumps from
   version 1 to version 2 and `delete`'s `reversible` field changes (or a
   permission requirement is tightened), an already-planned or in-flight
   workflow built against version 1's contract must not silently inherit
   version 2's semantics mid-execution - the controller needs to detect
   the version mismatch and treat it explicitly (re-validate, or fail
   safely), not assume contracts are immutable once referenced.

A capability's declared contract and the controller's verified trust in it
are tracked as separate fields for exactly the reason case 5 exists:
self-declaration is input to the controller's decision, never the decision
itself.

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

## Four areas that need clarification before implementation

1. **Capability discovery** - how does Amy discover, evaluate, and
   register a new capability (a new MCP server's tools, a newly generated
   workflow)? "The contract exists" isn't the same as "the controller
   knows it exists and trusts it enough to use it."
2. **Capability creation** - how are generated tools/workflows tested,
   sandboxed, versioned, and promoted from experimental to trusted? This
   is where "Amy creates a new capability" and "Amy silently grants
   herself new permissions or deploys arbitrary code into her trusted
   execution environment" must stay clearly distinguishable, by
   construction, not by review discipline alone.
3. **Execution recovery** - if Amy completes 3 of 5 steps of a workflow
   and the service restarts, she needs to know what actually happened
   before resuming - not re-run already-completed side effects (re-
   sending a notification, re-creating a calendar event) just because the
   in-memory record of having done so was lost. This needs the execution
   lifecycle (attempted/dispatched/completed/verified) to be durable
   across a restart, not just tracked in memory for one turn.
4. **Trust and permission inheritance** - a generated workflow must not
   inherit permissions its individual components wouldn't otherwise have.
   If `run_command` can edit files inside a coding task's own container
   but a workflow composes it with something that emails the result, the
   workflow doesn't automatically gain "send email on the user's behalf"
   just because one of its steps had file-edit access. Composition must
   not be a privilege-escalation path.

## What this document is not

- Not a budget proposal, and not a hardcoded per-tool policy set - both
  are exactly the architecture this document argues against.
- Not a change to retry limits, safety-net checks, or PydanticAI's own
  `usage_limits` configuration (still unset, per the original Priority 4
  finding).
- Not an implementation plan.

## Recommended implementation order

1. **Capability contract schema** - now formalized as the
   Capability/Operation/Execution-contract hierarchy above, with the three
   verification responsibilities and the six validation cases it needs to
   demonstrate. Not finalized until all six pass, including against a
   generated capability, not just the five pre-existing tools checked so
   far.
2. **Execution lifecycle and evidence model** - once the schema passes
   those six cases, define
   required → attempted → dispatched → completed → verified precisely,
   including partial execution, interruptions, recovery, and side-effect
   reconciliation (clarification area 3 above). Keep the Evidence Registry
   frozen until its interface is agreed with
   whoever resumes that work.
3. **Permission and trust model** - independent execution,
   approval-required actions, prohibited actions, and how permissions
   behave under composition (clarification area 4 above).
4. **Universal controller design** - bring 1-3 together into a
   deterministic execution engine with adaptive stopping criteria. This is
   the first point at which the Nvidia-trace-level problem actually gets
   solved, not before.
5. **Generated-capability proof of concept** - have Amy create one small
   reusable capability from existing tools, test it, version it, and
   demonstrate rollback, before expanding capability-creation further.

More traces distinguishing "extra calls that helped" from "extra calls
that didn't" should accumulate alongside this work (to check the Nvidia
pattern isn't a one-off and to find a genuine counter-example before any
stopping criterion is designed around its absence), but don't block step
1 - the contract schema doesn't depend on the controller's stopping logic
being settled first.
