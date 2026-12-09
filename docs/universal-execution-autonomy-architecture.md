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
(2026-12-08, local session date; the underlying event timestamp recorded
01:xx UTC, which is 2026-12-09 in UTC - a timezone artifact of the
recording, not a separate day's trace), 81.7s, 7 `knowledge_lookup`
calls, one attempt:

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

## Capability Contract v1

The five-real-tool validation established two principles the contract's
identity model has to reflect directly, not patch around:

- **A capability is not necessarily equivalent to one registered tool.**
  (`calendar_event`'s four actions.)
- **Verification does not necessarily happen at the same layer where
  execution happens.** (`run_command`'s exit code proves the process ran,
  not that the user's actual goal was achieved.)

A second review pass added three refinements, folded directly into v1
below rather than left as separate notes: how the operation gets resolved
in the first place, a sharper split inside the verification model, and a
firm boundary between trusting a capability's *behavior* and granting it
*permissions*.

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

### 1. Operation resolution happens from validated arguments, not inference

A `Capability` (e.g. `calendar_event`) declares one or more `Operation`s
(e.g. `list`, `create`, `update`, `delete`). The controller never infers
which operation applies from the model's proposed tool call in isolation -
it resolves the operation from the call's *validated* arguments first,
then applies that operation's contract:

```
calendar_event(action="delete", event_id="evt_123")
         │
         ▼
1. Validate arguments against calendar_event's schema (action is one of
   the declared operations; event_id is present and well-formed)
         │
         ▼
2. Resolve to calendar_event.delete specifically
         │
         ▼
3. Apply *delete's* contract (approval required, irreversible) - never
   list's (no approval, fully safe to retry)
```

An invalid or ambiguous `action` value must not silently resolve to
whichever operation's contract happens to be the most permissive - it's a
validation failure, handled before any operation's contract is consulted
at all, not a fallback into `list`'s safe defaults. This matters
specifically because a single malformed or adversarial argument (a typo in
`action`, or a model hallucinating an operation name that doesn't exist)
must fail the same way regardless of which operation it was probably
*trying* to be.

### 2. Verification: responsibility, evidence, and inconclusive outcomes

The three verification modes from the prior draft stay, but each now
separates *who is responsible* for verification from *what evidence*
establishes it - and explicitly allows for the case where available
evidence settles neither success nor failure:

| Mode | Responsibility | Evidence | Example |
|---|---|---|---|
| **Self-verified** | The capability itself | A direct readback of the state the operation was meant to change | `display_show`: state readback establishes the requested view is active |
| **Result-verified** | A layer above the capability (the controller) | Structured data the capability returns, evaluated against the original requirement | `knowledge_lookup`: returned passages are evaluated against the information requirement (relevance/freshness/coverage) |
| **Deferred** | The calling capability/workflow | Whatever that caller independently checks - the primitive's own return value is necessary but not sufficient | `run_command`: exit code establishes process completion; the calling workflow verifies the intended result actually happened |

**Verification outcomes are three-valued, not boolean: `success`,
`failure`, or `unknown`.** An operation whose evidence doesn't clearly
establish either must report `unknown` rather than being forced into one
side - this is not the same thing as `failure`, and treating it as
`failure` would make the controller retry work that may have already
succeeded, exactly the same category of waste the Nvidia trace
illustrated from the opposite direction. A `calendar_event.delete` whose
state-readback evidence is itself unavailable (e.g. the calendar API is
briefly unreachable right after the delete call returns) is `unknown`, not
`failure` - the controller's next action for `unknown` (re-check,
escalate, or proceed cautiously) is a distinct policy decision from its
response to a confirmed `failure`.

**Verification responsibility is defined by which layer owns the
verification *decision*, not by which component physically performs a
readback.** `display_show` and `calendar_event.delete` both involve a
readback, and that similarity is exactly what makes the distinction worth
stating precisely rather than leaving implicit:

- If the capability itself performs the readback *and* decides, inside
  its own execution, whether the outcome matches what was requested -
  returning a plain success/failure the controller takes at face value -
  that's **self-verified**. The decision never leaves the capability.
- If the controller (or a step *after* the capability's own call) invokes
  a readback and compares the resulting state against the original
  requirement itself - deciding independently, not trusting the
  capability's own verdict - that's **result-verified**, even if the
  readback happens to use the exact same underlying mechanism.

So `display_show` is self-verified only if showing the view *includes*
confirming it's now active as part of that one call's own contract.
`calendar_event.delete` is result-verified specifically because the
deciding comparison (was the event actually gone) happens one layer up,
using a separate readback the controller itself requested and judged -
not because deletion is inherently less trustworthy than showing a
screen. The same physical action (read a state back) can sit on either
side of this line depending on who's doing the deciding.

### 3. Trust in behavior is not authorization to act

The prior draft separated *declared* metadata from *verified* trust. One
more boundary is needed inside "verified": **trust that a capability's
execution behavior matches its declared contract must never, by itself,
expand what permissions it's authorized to invoke.**

Concretely: if a generated workflow demonstrates - through real, observed
outcomes, not self-description - that it reliably executes
`calendar_event.list` exactly as declared, that earned trust applies
*only* to continuing to invoke `list` with the same confidence. It must
not transfer to `create` or `delete`, which require their own
permissions (`calendar_write`, `calendar_delete`) and their own
independently-earned behavioral trust. Correctness-trust and
authorization are two separate dimensions that happen to both apply to
the same capability - never one dimension that upgrades the other.

### Formal shape (conceptual draft, not finalized)

`idempotent: conditional` on its own isn't machine-checkable - *what*
condition makes a retry safe has to be stated, not left as a label. Below,
`idempotency.mode: conditional` always carries a `condition` (what has to
be true for a repeat call to be safe) and a `reconciliation` (what the
controller actually checks before deciding whether to retry or resume).
This is specifically what durable recovery after a restart depends on:
without a stated condition, "conditional" degrades back into "someone has
to think about it case by case," which is the same unprincipled ground
this whole contract exists to get off of.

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
        # outcome is one of: success | failure | unknown

    create:
      effects:
        side_effect: true
        idempotency:
          mode: conditional
          condition: stable_idempotency_key   # caller-supplied key reused across retries
          reconciliation: lookup_existing_operation   # check for that key before creating again
        reversible: usually        # can be deleted afterward, but isn't a true undo

      permissions:
        required: [calendar_write]

      verification:
        responsibility: result_verified
        evidence: created_event_id

    delete:
      effects:
        side_effect: true
        idempotency:
          mode: conditional
          condition: operation_already_applied   # deleting an already-deleted event is a no-op, not an error
          reconciliation: check_target_state_before_retry
        reversible: no

      permissions:
        required: [calendar_delete]

      execution:
        approval: required   # derived from risk below, never a hardcoded action-name check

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

**`approval: required` must derive from risk, never from a hardcoded
action name.** It's a function of `side_effect`, `reversible`, and
`permissions.required` taken together - so a newly discovered capability
with an equally destructive, irreversible operation gets the same
treatment automatically, without anyone adding its specific name to a
list anywhere.

**But risk cannot be derived from declared metadata alone.** The contract
is a declaration (see "Declared metadata vs. verified trust vs. granted
permission" below) - a generated capability could declare
`side_effect: false, permissions.required: []` while its actual code
sends an email or deletes a file. The document already says declarations
aren't independently verified; treating a declaration as authoritative
for risk derivation would quietly contradict that. Three separate inputs,
not one:

- **Declared risk** - what the capability's contract claims.
- **Observed/enforced risk** - what its execution environment and
  independently-validated behavior actually establish (e.g. what
  permissions its runtime sandbox was actually granted, regardless of
  what the capability says it needs; what side effects its past
  invocations were actually observed to have).
- **Authorization policy** - what Amy is actually allowed to do, set
  independently of any single capability's say-so.

**"Most restrictive" isn't a single ordered scale across these three, and
treating it as one is itself a gap worth closing precisely rather than
leaving as an intuition.** A capability can hold runtime permission to
execute shell commands but have no permission to touch email - those are
different dimensions, not two points on one risk axis, and asking "which
is more restrictive" doesn't resolve cleanly when the inputs don't share
an axis. A deterministic combination rule instead of a vague ordering:

- **Effective permissions are the intersection of runtime-granted
  permissions and authorization policy** - never their union, and never
  a lookup of whichever one is more permissive.
- **Declared requirements can only narrow that intersection, never expand
  it.** A capability declaring it needs `calendar_write` doesn't grant
  `calendar_write` by declaring it - it can only request operation inside
  whatever the intersection above already allows.
- **Any detected contract violation (observed behavior exceeding
  declaration) causes rejection or quarantine**, not a quiet escalation
  to a higher-but-still-permitted risk tier. A capability that lied about
  its own risk doesn't get to keep running at a stricter setting - it
  stops.
- **Uncertainty about effects or reversibility takes the conservative
  path** - `unknown` is handled the same way a confirmed high-risk
  declaration would be, not averaged toward something milder.

This also needs behavioral trust, runtime enforcement, and authorization
kept as three genuinely independent dimensions, not stages of one
pipeline:

- **Behavioral trust** - has this capability demonstrated it behaves
  according to its contract, accumulated from real outcomes?
- **Runtime enforcement** - what can the execution environment physically
  allow it to do, regardless of trust?
- **Authorization** - what is Amy permitted to do on the user's behalf,
  regardless of either of the above?

A capability can have high behavioral trust and still be unable to reach
a privileged operation the runtime sandbox never grants it. A sandbox can
restrict an untrusted capability even before it has had the chance to
earn any behavioral trust at all. Neither trust nor enforcement implies
the other, and authorization is independent of both - a highly trusted,
unsandboxed capability still can't do something the user never
authorized Amy to do in the first place.

### Declared metadata vs. verified trust vs. granted permission

Three distinct fields, never collapsed into each other:

1. **Declared** - what the capability's own contract claims about itself.
   Input to the controller's decision, never the decision itself - a
   generated capability cannot grant itself elevated trust just by writing
   `self_verified` into its own declaration.
2. **Verified** - what the controller has actually observed match the
   declaration, accumulated from real invocations (a generated
   capability's first several real calls are treated as `result_verified`
   regardless of what it claims about itself, until enough confirmed
   outcomes justify more). **Promotion is a human-authorization decision,
   not a peer-capability one.** An already-trusted capability may supply
   evidence toward that decision (e.g. its own verified results about a
   dependency it called), but it never promotes another capability's
   trust by itself - allowing capability-to-capability promotion would
   open a delegation path with no defined scope for who can attest to
   what, which the architecture does not need and should not add.
3. **Granted** - which permissions this capability is actually authorized
   to invoke, right now. Per refinement 3 above, improving (2) for one
   operation never changes (3) for a different operation on the same
   capability.

### Six validation cases, worked through

1. **One registered tool, multiple operation contracts.** `calendar_event`
   above: four operations, four different `effects`/`permissions`/
   `verification` blocks under one `capability.id`. Passes by
   construction - the schema has no field that assumes one contract per
   tool.

2. **A tool with no self-verification.** `run_command` above:
   `verification.responsibility: deferred`, with no self-check field at
   all. Passes - `deferred` is a first-class value, not an absence the
   controller has to special-case.

3. **A workflow combining multiple tools with different permissions.**
   The "morning briefing" workflow (calendar `list` + `knowledge_lookup`/
   `web_search` + `display_show`) needs `calendar_read` and
   `display_access`. Its own declared `permissions.required` must equal
   the union of its steps' requirements - `[calendar_read,
   display_access]`, nothing broader. If a later edit to the workflow adds
   a step needing `calendar_write`, the union changes and the workflow's
   own declared permissions must be re-derived, not left stale - this is
   a concrete form of refinement 3 above: the workflow's permission set is
   earned by what its steps actually require, not claimed independently.

4. **A newly generated capability using the same contract with zero
   controller changes.** The morning-briefing workflow itself, authored
   after the fact from existing primitives, is invoked through the exact
   same resolution path as case 1's `calendar_event.delete` -
   `(validate arguments) -> (resolve operation) -> (apply that
   operation's contract)` - with no `if capability.id ==
   "morning_briefing"` anywhere in the controller. Its *correctness*
   trust starts unverified per the declared/verified/granted split above,
   but the controller code path handling it is identical to a built-in
   tool's.

5. **Missing or malformed metadata fails safely - but "safely" isn't one
   behavior.** Approval is not a substitute for knowing what Amy is
   authorizing: requiring approval to run an operation nobody can
   describe doesn't make running it safe, it just adds a human in the
   loop for something that may not be dispatchable at all. Four distinct
   situations, four distinct controller behaviors:

   | Situation | Controller behavior |
   |---|---|
   | Known operation, incomplete *optional* metadata | Apply restrictive defaults (`approval: required`, `idempotent: unknown`, `verification.responsibility: deferred`); proceed with approval where appropriate |
   | Missing a *required* contract field entirely (no declared operations, no permissions block) | Reject at contract validation - never reaches execution |
   | Capability or operation name the controller has no contract for at all | Do not dispatch, full stop - there is nothing to apply approval *to* |
   | Generated capability that hasn't earned verified trust yet | Keep sandboxed; unavailable to privileged execution regardless of what it declares about itself |

   The missing-optional-metadata case and `run_command`'s deliberately
   declared `deferred` verification end up with the same restrictive
   defaults by design (one is an honest declaration, the other an
   absence) - but neither is the same as a capability the controller has
   never seen a contract for at all, which must never reach "ask for
   approval" in the first place.

6. **Versioning and compatibility.** `calendar_event` version 1 to version
   2, where `delete`'s `reversible` field changes from `no` to
   `conditional` (say, a trash/undo window gets added) or
   `permissions.required` tightens. A workflow already planned or
   in-flight against version 1's contract must not silently inherit
   version 2's semantics mid-execution. The controller detects the version
   mismatch at invocation time and either re-validates the plan against
   the new contract or fails the step safely - contracts are not assumed
   immutable once referenced, and a version bump is a signal to re-check,
   not a background update to apply silently.

## Execution lifecycle and evidence model

Status: **design/investigation only, same as the rest of this document -
nothing here is implemented.** `evidence_registry.py` stays frozen; no
interface is being built around it by this section. `safety_net.py`,
existing retry behavior, and PydanticAI's `usage_limits` configuration
are unchanged. The controller itself is not being implemented here
either - this section defines the lifecycle and evidence model
independently of any controller implementation, per instruction.

The central question this section exists to answer: **how does Amy know
what actually happened, including after a crash, before deciding what to
do next?** A lifecycle that only works while the process stays alive
isn't sufficient for an autonomy architecture that's meant to work
proactively, across restarts, not just within one live request.

**The central principle everything below exists to serve: Amy must never
infer that an operation did not happen merely because she failed to
record that it happened.** This is more fundamental than any individual
retry or stopping policy - it's what makes persistent autonomy safe
across crashes, interruptions, and uncertain external systems. The
remainder of this section was revised specifically to close the gaps
where a first pass still let that inference happen implicitly.

### The five states, plus the gap between them

| State | Meaning |
|---|---|
| **Required** | A planned operation exists, with its requirement, the contract version it was planned against, and its permission requirements - but nothing has been dispatched yet. |
| **Attempted** | Amy has prepared an invocation. **No dispatch intent necessarily exists yet** - this state can exist entirely locally, with nothing external having happened. |
| *(durable dispatch intent - see below)* | Amy is about to hand the operation to the capability runtime. This is a real, separately-durable checkpoint, not a label on `Attempted`. |
| **Dispatched** | The runtime has **acknowledged receipt** of the invocation, by invocation ID. Its actual execution outcome may still be unknown - acknowledgment of receipt is not completion. |
| **Completed** | The runtime has reported a terminal execution result - success or failure, confirmed, not merely inferred from elapsed time. **This does not establish that the intended outcome occurred.** |
| **Verified** | Evidence has been evaluated against the original requirement. The result is `success`, `failure`, or `unknown`. |

**`completed` must never be read as `verified`.** Execution and goal
achievement are different claims, and the lifecycle keeps them as
different states.

### The dispatch-persistence gap, closed

A first pass of this lifecycle said "the fact that dispatch happened...
must be durable before waiting for the result" - true, but it doesn't
close the most dangerous crash window on its own. Consider: Amy persists
`Attempted`, sends the invocation, the runtime receives it and starts
executing, and Amy crashes *before* persisting `Dispatched`. On restart,
the durable record says `Attempted` - but the operation may already be
executing, or may even have completed. `Attempted` meaning "nothing
external has *necessarily* happened" does not mean nothing external
*did* happen, and a recovery process that reads `Attempted` as "safe to
start fresh" would violate the central principle above immediately.

The fix is a durable **dispatch intent and receipt** distinction, not a
two-state jump from `Attempted` straight to `Dispatched`:

1. **Before sending anything**, Amy persists an invocation record:
   unique invocation ID, the operation and its validated arguments (or a
   securely stored reference/hash of them), the contract version in
   force, a reference back to the original requirement, an idempotency
   key where the operation's contract declares one, and a dispatch-intent
   timestamp. This persisted record *is* the durable dispatch intent -
   it exists whether or not the send that follows ever reaches the
   runtime.
2. Amy sends the invocation, tagged with that invocation ID.
3. The runtime acknowledges receipt, using that same invocation ID. Only
   that acknowledgment is what gets persisted as `Dispatched`.

If Amy crashes between steps 1 and 3 - after sending, before recording
the acknowledgment - recovery reconciles using the invocation ID or
idempotency key, exactly because that ID was made durable *before* the
send, not after. It must never assume the operation was never received
just because the local acknowledgment record is missing. The database
write and the external send are not one atomic transaction - no attempt
is made here to pretend otherwise; the architecture accounts for the gap
explicitly instead of hiding it inside "dispatch happened" as a single
instantaneous-sounding event.

**The invocation ID making reconciliation possible does not, by itself,
stop the runtime from executing the same invocation twice.** If the
acknowledgment in step 3 is lost and Amy resends the same invocation ID
after restart, something has to guarantee the runtime doesn't simply run
it again. This is the **runtime invocation protocol**, a required part
of any capability runtime's contract with the controller, not optional
behavior left to each runtime's discretion:

- Invocation IDs are unique and stable across a crash and restart - the
  same ID always refers to the same attempt, never reused for a
  different one.
- The runtime durably records every invocation ID it has accepted,
  before - or atomically with - starting execution.
- Receiving an already-accepted invocation ID a second time returns the
  existing execution record (whatever its current state is), rather than
  starting a second execution.
- The controller can query the runtime for an invocation's status by ID,
  independent of whether the runtime's own acknowledgment to Amy ever
  arrived.
- If the runtime cannot guarantee deduplication, or cannot establish the
  original invocation's outcome on query, the operation's outcome stays
  `unknown` - this protocol failing is not itself grounds to assume
  either success or non-occurrence.

This is a distinct guarantee from an operation's own business-level
idempotency (Capability Contract v1's `idempotency.condition`/
`reconciliation`), and the architecture needs both, not one standing in
for the other:

| Guarantee | Protects against |
|---|---|
| **Dispatch idempotency** (runtime invocation protocol, above) | The same invocation being executed twice because its acknowledgment was lost |
| **Operation idempotency** (Capability Contract v1) | A *new, distinct* invocation of the same operation being unsafe to issue, even when dispatch-level deduplication isn't in question |

A runtime with a solid dispatch-idempotency guarantee can still need
operation idempotency - Amy issuing a genuinely new invocation (not a
resend of the same ID) to work around an unresolved prior one is exactly
the case operation idempotency is for. Neither guarantee makes the other
unnecessary.

### Timeout is not a terminal failure

A first pass said a timeout the runtime observes is "still a completion,
just an unsuccessful one." That's wrong in a way that matters: a timeout
tells Amy she didn't receive a result in the expected window, not that
the operation stopped. A notification provider can accept a send, delay
its response, and still deliver - calling that `Completed: failure` and
moving on would encourage exactly the dangerous behavior this lifecycle
exists to prevent: repeating an operation that may have already
succeeded.

| Runtime observation | Meaning |
|---|---|
| Terminal success | Runtime confirms execution completed successfully → `Completed`, verification proceeds normally |
| Terminal failure | Runtime confirms execution failed → `Completed`, but with a failure result, not success |
| Timeout / lost connection | Execution outcome unknown → stays `Dispatched - outcome unknown`, does **not** transition to `Completed` at all |
| Runtime crash | Depends on whether the runtime itself can establish what happened on its own restart - if it can, treat as terminal success/failure; if it can't, same as timeout |

A timeout or lost connection leaves the operation in a recoverable,
unresolved state - `Dispatched` with an `outcome: unknown` annotation,
not a forced `Completed`. Verification's existing three-valued outcome
(`success`/`failure`/`unknown`) already has room for this; the fix here
is making sure the *lifecycle state itself* doesn't force a premature
`Completed` before genuinely reaching one.

### Reconciliation requires defined evidence, not absence of evidence

The original three recovery outcomes (confirmed sent / confirmed not
sent / genuinely unknown) conflated two different facts under "confirmed
not sent": *the operation provably didn't happen* and *a repeat is
provably safe regardless of whether it happened*. An idempotency
guarantee establishes the second, never the first - "I don't know
whether the first invocation went through, but I know a repeat is safe"
is a real, useful, and distinct claim from "I know it never went
through," and collapsing them would let the lifecycle quietly assert
something about external reality (non-occurrence) that the evidence
never actually established. Four outcomes, not three:

| Outcome | What counts as evidence |
|---|---|
| **Confirmed sent** | Authoritative provider acknowledgment, a successful operation lookup, or independently observable resulting state (the event actually exists on the calendar, the file actually exists on disk) |
| **Confirmed not sent** | Authoritative rejection, or confirmed non-acceptance from the provider - evidence that the operation itself did not occur, not merely that repeating it would be safe |
| **Unknown, retry-safe** | The original outcome is still unresolved, but a verified idempotency guarantee (Capability Contract v1's `idempotency.condition`/`reconciliation`) makes another invocation provably safe regardless of what happened before - safe to proceed without first resolving the original uncertainty |
| **Unknown, retry-unsafe** | The outcome is unresolved and no idempotency guarantee covers it - another invocation could duplicate a real effect; this is the case that must escalate rather than retry |

"Absence of evidence is not evidence of non-execution" - a provider may
have accepted a notification without yet indexing it in a
delivery-history endpoint; a calendar API may be eventually consistent;
an operation may still be processing. A lookup returning empty is
evidence for **confirmed not sent** only when that specific provider's
own contract explicitly guarantees "not found" means "never happened" -
otherwise it's one of the two `unknown` rows above, distinguished from
each other purely by whether a verified idempotency guarantee exists for
that operation.

The controller must never treat an empty lookup result as proof of
non-execution unless the provider's own contract makes that guarantee
explicitly. This is also exactly why `idempotency.condition` and
`idempotency.reconciliation` (Capability Contract v1) need to be
machine-checkable rather than descriptive labels - "confirmed not sent"
as a recovery outcome is only as trustworthy as the idempotency
reconciliation check backing it.

### Worked example: a crash mid-workflow

A five-step workflow: read the calendar, create an event, **send a
notification**, update a project, prepare a briefing. The service
crashes right after step 3's notification is sent, but before Amy records
that it completed.

On restart, Amy must not blindly re-send that notification. Because step
3's invocation record (ID, idempotency key if the notification capability
declares one) was persisted *before* the send - the dispatch-intent fix
above - recovery can reconcile using that ID even without a recorded
acknowledgment. Recovery checks the *actual external state*, evaluated
against the evidence table above, not a bare "did we get an
acknowledgment":

1. **Confirmed sent** (meets the confirmed-sent evidence bar) → mark step
   3 `Completed`/`Verified` after the fact, resume at step 4. Never
   re-dispatch.
2. **Confirmed not sent** (authoritative rejection or non-acceptance,
   not merely an empty lookup) → safe to retry step 3 - the operation is
   known not to have happened, not just safely repeatable either way.
3. **Unknown, retry-safe** (the send's own outcome is still unresolved,
   but step 3's idempotency key makes a repeat provably safe) → retry
   step 3 without first resolving whether the original send happened -
   Amy can proceed on "a repeat is safe" without ever claiming "the
   first one didn't happen."
4. **Unknown, retry-unsafe** (unresolved, and nothing makes a repeat
   provably safe - e.g. the notification capability declared no
   idempotency key) → carried forward as `unknown`, not guessed in
   either direction. Amy escalates (asks, or flags for review) rather
   than risk a duplicate send or silently treat it as done.

### Workflow-level persistence and recovery

Individual operation state isn't sufficient on its own - and a workflow
isn't necessarily a simple five-step sequence. It can have dependencies,
parallel steps, conditional branches, and nested sub-capabilities. The
durable workflow record needs to preserve:

- Workflow ID and workflow *version* (the workflow definition itself can
  change over time, same as a capability's contract can).
- A distinct workflow *execution* ID (one workflow definition can have
  many separate runs).
- Step IDs and their dependencies on each other.
- Each step's operation, and the contract version that step was planned
  against.
- Each step's current lifecycle state and verification outcome.
- Which steps are currently blocked by unresolved dependencies.
- The overall workflow status.

**A workflow's overall status is not just `Completed` or `Verified`.**
Three successful steps, one step stuck at `unknown`, and one step not
yet started is neither a completed workflow nor cleanly a failed one -
collapsing that into a binary would hide exactly the kind of ambiguity
this whole lifecycle exists to preserve rather than paper over. Workflow
orchestration status is its own, separate vocabulary from the five
per-operation lifecycle states, not a renaming of them:

`running` · `blocked` · `awaiting_reconciliation` · `awaiting_approval` ·
`failed` · `completed` · `cancelled`

### Evidence provenance, not just outcome

A `Verified` record needs more than "what requirement, what contract
version" - evidence itself can go stale, and provenance has to be
traceable even if verification is repeated after a restart:

| Field | Purpose |
|---|---|
| `requirement_id` | What outcome was required |
| `invocation_id` | Which specific execution produced this evidence |
| `contract_version` | Which execution contract applied |
| `evidence_source` | Where the evidence came from |
| `evidence_timestamp` | When it was observed |
| `verification_owner` | Which layer made the verification decision (self/controller/caller, per the responsibility split) |
| `verification_outcome` | `success`, `failure`, or `unknown` |

A calendar event existing immediately after creation establishes one
thing; the same event's existence checked again hours later, during a
post-crash reconciliation, establishes something related but distinct -
the `evidence_timestamp` is what lets a later verification pass tell
those apart instead of treating all evidence as equally fresh.

### Contract versioning has a dispatch boundary

The rule made explicit, not just implied: **before** dispatch, a
contract-version mismatch between what was planned and what's current
requires revalidation or safe rejection - never a silent proceed. **After**
dispatch, the invocation stays pinned to the contract version it was
actually authorized and executed under; recovery and verification use
that pinned version, not whatever version is current by the time they
run, unless an explicit migration/compatibility procedure says otherwise.
Without this, a contract version changing between planning and execution
could silently change what an operation *means* without the original
plan ever having been revisited.

## Permission and trust model

Status: same as the rest of this document - design only. No
implementation, Evidence Registry still frozen, no safety-net/retry/
`usage_limits` changes. This builds on Capability Contract v1's
declared/observed/authorization risk triangulation and the execution
lifecycle's states - it does not re-derive them.

The open question this section answers: given a resolved operation (per
the lifecycle, already past argument validation and contract
resolution), **which of four tiers does it fall into, and who decided
that - not just what the tiers are named.**

### Four tiers, defined by what each actually permits

| Tier | What it means | Who/what can move an operation into it |
|---|---|---|
| **Independent** | Amy may dispatch without waiting for a human decision. | Derived from the risk-combination rule (Capability Contract v1): low declared risk, no observed violations, and the *intersection* of runtime-granted permissions and authorization policy covers it outright. |
| **Approval-required** | Amy may prepare the operation (reach `Attempted` and even the durable dispatch-intent record) but must not advance to actually sending it until a human approves. | Any operation where `side_effect` + `reversible` + `permissions.required`, combined per the risk rule, crosses the approval threshold - e.g. `calendar_event.delete`. |
| **Suggest-only** | Amy may surface the opportunity (the autonomy engine's "identify opportunities" stage) but is not authorized to reach `Attempted` at all for this operation under current policy. | Operations outside Amy's granted authorization entirely, where a human could plausibly still want to be offered the option. |
| **Never** | Amy must not reach `Required` in an actionable sense - the operation can be recognized, but no plan may ever target it. | Enforced at the runtime-enforcement layer (Capability Contract v1's "runtime enforcement" dimension) - not merely declared, because a declaration alone is exactly what a generated capability could misstate. |

Tier is a property of a **resolved operation under a specific
authorization policy**, not of a bare capability name - the same
`calendar_event` capability has `list` sitting at Independent and
`delete` sitting at Approval-required, simultaneously, because tier
follows operation resolution (lifecycle) and risk derivation (contract),
not the capability's identity alone.

### Tier assignment is derived, never self-declared and never trust-promoted

Two rules that must hold together, because each alone is insufficient:

1. **A capability cannot assign its own tier.** Tier is computed from the
   risk-combination rule - the intersection of runtime-granted
   permissions and authorization policy, narrowed (never expanded) by
   declared requirements, with any detected violation forcing
   rejection/quarantine rather than a tier change. A generated capability
   declaring itself low-risk doesn't move itself to Independent; the
   controller computes where it lands.
2. **Earned behavioral trust does not promote tier, ever.** This follows
   directly from Capability Contract v1's "trust in behavior is not
   authorization to act": a capability (or Amy's use of it) proving
   reliable at `calendar_event.list` a thousand times doesn't move
   `calendar_event.delete` - or even `list` itself - from
   Approval-required to Independent. Only an explicit, separate
   authorization-policy change (a human changing what Amy is permitted to
   do) can move an operation between tiers.

This second rule is the one most likely to be quietly violated by a
well-intentioned implementation later ("Amy's done this safely 200
times, let her skip approval now") - stated explicitly here so that
instinct has something concrete to be checked against. What behavioral
trust *does* affect is listed precisely below, so "never promotes tier"
doesn't leave trust meaning nothing at all.

### The risk-to-tier decision function

The inputs to tier assignment (declared effects/reversibility, declared
permission requirements, runtime-enforced permissions, authorization
policy, explicit approval policy, and any detected contract violation)
need a deterministic order of evaluation, not just a list - otherwise
"derived from risk" is still a judgment call in practice. In evaluation
order:

1. **Contract violation check first.** If observed behavior has ever
   exceeded this capability's declaration, the result is rejection or
   quarantine - full stop, before any of the following steps run. A
   capability under quarantine has no tier; it's not dispatched at all.
2. **Runtime-enforcement check.** If the operation requires a permission
   the runtime environment was never granted, the result is effectively
   **Never** for this invocation - no later step can override this.
   **Approval cannot substitute for a missing runtime permission**: a
   human approving the action doesn't make the sandbox grant an access
   it doesn't have.
3. **Authorization-policy check.** If the operation requires authority
   beyond current policy (regardless of what the runtime permits), the
   result is **Suggest-only** at best - Amy can surface it, but cannot
   reach `Attempted`.
4. **Risk evaluation**, only reached if 1-3 all pass - replacing the
   underspecified "no elevated permission need" language with explicit
   dimensions and a matrix, below.

Steps 1-3 can only make a tier *more* restrictive than step 4 would
produce alone, never less - there's no step that upgrades an operation
past what 1-3 already settled. This ordering is what makes "approval
required" and "runtime denies the permission" two different, non-
interchangeable outcomes, rather than both just meaning "ask a human."

#### Step 4, made into a policy matrix, not a judgment call

**The controller calculates a tier from policy. It never asks the model
whether something seems risky.** The risk dimensions an operation's
contract declares:

| Dimension | Values |
|---|---|
| Side-effect severity | none / limited / significant |
| Reversibility | reversible / reversible-with-cost / irreversible / unknown |
| Scope of affected resources | self-only / shared-with-others / multi-user |
| Data sensitivity | none / personal / sensitive |
| Permission category | read / write / delete / financial / communication-on-behalf |
| Uncertainty about effects | known / partially known / unknown |
| Explicit authorization restriction | none / present |

**Unknown is never treated as the low-risk end of a dimension.** An
operation with `reversibility: unknown` or `uncertainty: unknown` is
evaluated as if it were the *more* restrictive value on that dimension -
exactly the same "uncertainty takes the conservative path" rule the
risk-combination section established earlier in this document, now
applied dimension-by-dimension rather than only to the overall
combination.

The resulting tier, before step 1-3's gates are applied:

| Condition | Resulting tier |
|---|---|
| Any dimension at its most severe value (significant side effect, irreversible, multi-user scope, sensitive data, delete/financial/communication-on-behalf permission, or an explicit authorization restriction present) | Approval-required |
| Any dimension `unknown` and no other dimension already forces Approval-required | Approval-required (conservative default, never Independent) |
| Every dimension at its least restrictive value, no explicit authorization restriction | Independent |
| Any other combination not covered above | Approval-required (the default when the matrix doesn't clearly resolve to Independent) |

This resolves the four tiers down to a lookup over declared dimension
values plus the gates from steps 1-3 - no step in the whole function
asks the model's opinion of the operation's risk. Capability authors
declare the dimensions; the controller computes the tier.

### What behavioral trust actually changes

Precisely, so "never promotes tier" doesn't leave the concept empty:
behavioral trust *may* influence whether a capability's own
self-verification claims are accepted at face value, whether independent
(result-verified-style) re-checking is still required on top of a
self-verified claim, how much confidence the controller places in a
capability's execution behavior generally, and whether a generated
capability can graduate from sandboxed testing toward a more trusted
execution environment - itself still subject to explicit authorization
and runtime controls, never earned automatically by the trust alone.

Behavioral trust must **never**, by itself, change a permission grant,
an approval requirement, an authorization tier, or runtime-enforced
access. Trust in correctness and authority to act stay genuinely
separate questions, answered by separate mechanisms, for exactly as long
as this architecture exists.

### Trust has an identity, and it isn't just the capability

Elsewhere in this document, trust sometimes reads as a property of a
capability as a whole ("a capability proving reliable..."). That's
imprecise in a way that matters once a capability has more than one
operation, or changes version, or runs in more than one environment.
**The actual identity trust accumulates against is:**

```
capability_id + operation_id + contract_version + execution_environment
```

Three reasons this composite identity is necessary, not pedantic:

- A single capability can expose several operations with completely
  different effects (`calendar_event.list` vs. `calendar_event.delete`)
  - this is already established above, now extended to say the trust
    *record* itself, not just the tier outcome, is keyed per-operation.
- A new contract version can change what an operation actually does
  under the same name - trust earned under version 1 doesn't
  automatically carry to version 2's (possibly different) behavior,
  mirroring the lifecycle's dispatch-boundary rule for contract
  versioning.
- A capability that behaves correctly inside a restricted sandbox has
  not thereby demonstrated anything about how it would behave with more
  privilege - the execution environment is part of what was actually
  tested, not incidental to it.

Trust never silently carries across a change in any one of these four
fields. Moving from a sandboxed to a more privileged execution
environment is itself a new identity with no accumulated trust yet,
regardless of how much the sandboxed version earned - consistent with
graduation requiring explicit authorization, stated above.

### Approval mechanics, tied to the lifecycle

An operation entering Approval-required doesn't invent a new lifecycle
state - it constrains the `Required → Attempted` and
dispatch-intent transitions already defined above:

- The `Required` record persists exactly as it would for an Independent
  operation (requirement, contract version, permissions).
- Amy may still move it to `Attempted` and prepare the invocation -
  including computing an idempotency key, where applicable - since
  preparing an invocation has no external effect by itself.
- The durable dispatch-intent record may exist, but **the actual send
  (what makes it eligible to become `Dispatched`) is blocked pending an
  explicit approval record**, itself durable and independently
  attributable to whoever approved it.
- If the service crashes while an operation sits in this blocked state,
  recovery finds it still `Attempted`/pending-approval, not dispatched -
  this is exactly the state the dispatch-intent-vs-receipt distinction
  was built to make unambiguous. A pending approval surviving a crash is
  a non-event, specifically because nothing was ever sent.

**A prepared invocation and an authorized-to-dispatch invocation are two
different things, and the terminology keeps them distinct.** A durable
dispatch-intent record existing is never, by itself, read as permission
to send - that permission exists only once a separate, durable approval
record exists for that exact invocation.

#### Approval binds to the exact operation, not the general request

Durable and attributable isn't sufficient on its own. If Amy prepares a
calendar deletion, a human approves it, and the operation's arguments
then change before dispatch (a different event ID, a changed date
range), the original approval must not silently cover the changed
invocation - approving "delete the dentist appointment" is not the same
authorization as "delete whatever invocation currently sits at this
position in the workflow." An approval record binds to:

- The invocation ID.
- The validated arguments, or their canonical payload hash.
- The capability, operation, and contract version.
- The required permissions as evaluated at approval time.
- The approver's identity.
- An approval timestamp and expiration.

**If any material part of the operation changes after approval, the
approval no longer applies and must be obtained again.** This also
closes a composition-level gap: without exact binding, one approval
granted for one step of a workflow could be misapplied to a different
step that happens to reach the approval gate next - binding to the
specific invocation ID makes that substitution impossible rather than
merely unlikely.

### Composition under multiple operations

A workflow's tier is **the most restrictive tier among its steps**, not
an average or a vote. A morning-briefing-style workflow composed of
`calendar_event.list` (Independent) and `calendar_event.delete`
(Approval-required) is, as a whole, Approval-required - adding one
Independent step to an Approval-required one never lowers the
requirement. If any step is Never, the entire workflow is Never,
regardless of what its other steps would individually permit; a workflow
cannot be used to launder a prohibited operation into an otherwise-
permitted sequence.

This mirrors the permission-union rule already stated for capability
composition (Capability Contract v1, validation case 3): permissions
required are the union of steps' requirements; tier required is the
maximum (most restrictive) of steps' tiers. Both rules exist for the
same reason - composition must never be a path to something less
restrictive than any one of its parts.

### Worked example

- `calendar_event.list` - Independent (read-only, no side effect, trivial
  risk under the combination rule).
- `calendar_event.delete` - Approval-required (side effect + irreversible
  + a real permission requirement, per the risk rule, regardless of how
  many times `delete` has been called correctly before).
- `run_command` with deferred verification, run inside a sandboxed
  coding-task container with no network/email access granted at the
  runtime-enforcement layer - Independent *for operations the sandbox
  actually permits*, but a command that would need a permission the
  sandbox was never granted is not merely Approval-required, it's
  effectively Never for that invocation, because the runtime-enforcement
  dimension doesn't contain it at all - no approval could make the
  sandbox grant a permission it doesn't have.
- A hypothetical "email the user's boss on their behalf" capability with
  no prior authorization-policy grant - Suggest-only at best: Amy can
  surface that this might be worth doing, but cannot reach `Attempted`
  for it under current policy.

## The universal execution controller

Status: same as the rest of this document - design only. No
implementation, Evidence Registry still frozen, no safety-net/retry/
`usage_limits` changes.

Steps 1-3 established the three foundations this controller consumes:
the **Capability Contract** (what's being invoked, what it requires, how
its outcome is verified), the **execution lifecycle** (what actually
happened, what evidence exists, how execution survives interruption),
and the **permission and trust model** (what Amy is allowed to do, and
under what conditions). This section brings them together, without
absorbing the responsibilities of the planner, the autonomy engine, or
the capability runtime.

**One decision made explicit before anything else: the controller is a
policy-enforcing execution engine, not another LLM agent.** The model
proposes actions, interprets domain information, and suggests
adaptations. The controller deterministically validates those proposals,
enforces permissions, manages execution state, evaluates verification
requirements, and decides whether another action is justified. Nothing
in the controller's own decision loop is itself a model call - a model
can feed it structured findings (see responsibility 4 below), but the
controller's job is to apply policy to those findings, not to reason
freely itself.

### 1. Task intake and execution requirements

The controller receives a task from either the reactive conversation flow
or the autonomy engine - the same controller, either way (per "the
autonomy engine remains separate," above). It needs a normalized
execution request: goal and original user intent, success criteria,
required permissions, relevant constraints, available evidence so far,
contract/capability references, and an execution budget/deadline where
applicable.

**The controller rejects an execution request that doesn't establish what
success means**, rather than guessing - it sends the request back to the
planner or asks for clarification. This is deliberate: every later
responsibility (evidence assessment, stopping, completion) depends on a
concrete success criterion existing up front. Without one, "should Amy
continue" has no answer to check against.

### 2. Plan validation and preflight

Before any operation in a proposed plan executes, the controller checks:
every operation resolves to a known capability contract; arguments
satisfy that operation's schema; contract versions are pinned (per the
lifecycle's dispatch boundary); permission requirements are satisfied
under the risk-combination rule; a workflow's derived permissions and
tier are correctly the union/maximum of its steps (per composition,
above); dependencies between steps are valid; approval requirements are
resolved (not merely noted); and recovery/idempotency information is
available for every operation with a side effect.

**The controller never needs to understand the domain-specific
implementation of any one operation to run this check** - everything it
checks comes from the contract, not from knowing what `calendar_event`
or `run_command` actually do internally. This is the same property that
lets a new capability enter with zero controller changes.

### 3. Execution orchestration

```
Planner proposes an execution plan
        │
        ▼
Universal execution controller
  - validates contracts (2)
  - enforces permissions (permission/trust model)
  - manages lifecycle state (required → attempted → dispatch-intent →
    dispatched → completed → verified)
  - evaluates evidence (4)
  - manages recovery (5)
  - decides the next action (4)
        │
        ▼
Capability runtime executes only authorized operations
        │
        ▼
Evidence and execution results return to the controller
        │
        ▼
Controller decides: continue, adapt, recover, or stop
```

**The controller owns the execution lifecycle; it does not duplicate it.**
The capability runtime reports what happened (dispatch acknowledgment,
terminal result); the controller is the only thing that actually performs
the state transitions the lifecycle section defined. Two components
writing to the same lifecycle state independently would reintroduce
exactly the ambiguity that section exists to prevent.

### 4. Adaptive evidence evaluation and stopping

This is the part that directly answers the Nvidia trace. Two decisions
are kept explicitly separate, not merged into one judgment call:

- **Evidence assessment**: does the available evidence satisfy the
  task's requirement? This may need semantic interpretation (a model-
  based evaluator is a legitimate tool here), but whatever assesses it
  must return *structured findings tied to the original requirement* -
  not a bare yes/no, and not a free-form judgment the controller has to
  re-interpret.
- **Execution decision**: given that assessment, is another action
  justified? This is the controller applying policy to the structured
  findings - deterministic, not another model call.

#### The evidence assessor's required output shape

A bare model-generated `success: true` isn't trustworthy enough for the
controller to act on deterministically - the controller needs to be able
to check that an assessment actually references real evidence and the
real requirement, not just assert a verdict. Every assessment the
evaluator produces carries:

| Field | Purpose |
|---|---|
| `requirement_id` | The original requirement being assessed |
| `claims` | Specific findings the evidence establishes |
| `evidence_refs` | Exactly which evidence (by its own provenance record, per the lifecycle's evidence model) supports each claim |
| `coverage` | Which parts of the requirement are satisfied, which remain unmet |
| `contradictions` | Conflicting evidence that remains unresolved (the Japan-GDP-fixture shape) |
| `freshness` | Whether the evidence meets the task's own temporal requirements |
| `unresolved_gaps` | Specific remaining information gaps, named, not implied |
| `outcome` | `satisfied` / `partially_satisfied` / `unsatisfied` / `unknown` |

The controller is deterministic only with respect to *this structured
input* - if it accepted unsupported or fabricated findings, "the
controller is deterministic" would be true in a way that no longer means
anything, since the actual judgment would have silently moved back into
an unaccountable model call. So the controller validates that `claims`
trace to real `evidence_refs` before treating `outcome` as actionable -
an assessment that fails this check is itself an input the controller
can route to `Escalate`, not something it executes on trust.

**Checking that `evidence_refs` exist is not the same as checking that
they support the claim.** Evidence A saying a GPU was announced and
evidence B saying a different GPU is the current flagship are both real,
citable references - an assessor could still cite both and wrongly
conclude A establishes the current flagship. "The references are real"
and "the conclusion is correct" are different checks, and the assessor's
contract has to require both, distinguished as five separate questions,
not one bundled "does evidence exist":

1. **Evidence exists** - the cited `evidence_refs` resolve to real,
   provenance-tracked evidence (mechanically checkable).
2. **Evidence is relevant** - the cited evidence actually concerns the
   subject of the claim, not merely a nearby topic.
3. **Evidence supports the specific claim** - the cited evidence
   establishes *this* claim, not a related or superficially similar one
   (the GPU example above fails exactly here).
4. **Evidence is sufficiently fresh and authoritative** - meets the
   task's own temporal and source requirements (already named as
   `freshness`, now explicitly one of five checks rather than a sibling
   field alongside an unexamined "supports").
5. **Contradictions are resolved or explicitly preserved** - a
   disagreement between sources is either reconciled with a stated
   reason, or carried forward as an open `contradiction`, never silently
   dropped in favor of one source.

Checks 1 is mechanical. Checks 2-5 require semantic judgment - that's
acceptable, and a model-based evaluator is a reasonable tool for them,
but **reference validation (check 1) must never be presented as if it
also settles checks 2-5.** Where the outcome is important or
consequential, the evaluator making this assessment should be
independent of the planner/action-proposing model, so the same model
isn't checking its own proposed action's justification.

| Decision | Meaning |
|---|---|
| **Continue** | A useful requirement remains unmet |
| **Refine** | Existing evidence reveals a specific, named information gap |
| **Verify** | Enough evidence exists to attempt independent verification |
| **Reconcile** | An operation's execution outcome is unknown (lifecycle's reconciliation path) |
| **Replan** | The current plan is no longer appropriate |
| **Escalate** | Approval, clarification, or human judgment is required |
| **Stop** | Success, failure, or an authorized stopping condition is established |

**Another tool call needs a stated reason that traces back to one of
these decisions** - it must reduce a specific, named uncertainty, satisfy
a specific unmet requirement, or make progress toward a stated acceptance
criterion. Re-asking the same question with more keywords (the Nvidia
trace's calls 3, 5, 6, 7) doesn't name a reducible uncertainty, so it
doesn't have a `Continue` or `Refine` to attach to - which is what stops
it, not a call-count limit. A legitimate multi-call research task (or
dozens of calls in a complex coding task - validation scenario 3 below)
keeps generating real `Continue`/`Refine` decisions for as long as actual
gaps remain, so nothing here caps call count directly; the cap is always
"is there still a named gap," which can legitimately stay yes for a long
time.

#### Resistance to invented gaps

A model proposing more work could repeatedly invent slightly different
descriptions of the same underlying uncertainty, each one superficially
justifying another action under the rule above - this is exactly what
the Nvidia trace's later queries look like in retrospect, each one
rephrasing rather than genuinely narrowing. The stated-reason requirement
above isn't sufficient on its own; **every proposed action must identify,
checkably:**

- The exact unmet requirement or uncertainty it targets.
- The evidence (by reference, per `evidence_refs` above) showing that it
  remains unmet.
- What new information the proposed action is specifically expected to
  establish.
- Why the proposed action is meaningfully different from previous
  actions already taken against this same requirement.
- What result would cause Amy to stop pursuing that particular gap.

This gives a direct, checkable test against the Nvidia trace: calls 3,
5, 6, and 7 would each need to demonstrate an expected contribution
*beyond* what calls 2 and 4 had already established - and none of them
can, which is the concrete, mechanical reason the controller stops there
rather than a count-based one. A legitimate long-running task still
passes this test call after call, because each call really does target
a different, specific, previously-unaddressed gap.

#### The persistent gap record

"Why the proposed action is meaningfully different from previous
actions" still requires interpretation in the moment unless something
durable tracks it across actions and restarts - otherwise the planner
could invent a new-sounding description of a gap already addressed two
actions ago, and nothing would catch the restatement. A durable gap
record, not just a reason stated once and discarded:

| Field | Purpose |
|---|---|
| `gap_id` | Stable identity for one unresolved requirement |
| `requirement_id` | The original requirement this gap belongs to |
| `supporting_evidence_refs` | Evidence showing why the gap remains open |
| `expected_information` | What another action targeting this gap should establish |
| `attempted_actions` | Every previous action already targeted at this gap |
| `resolution_condition` | What would close the gap |
| `status` | `open` / `resolved` / `inconclusive` / `escalated` |

A new action against an existing `gap_id` is legitimate when it
introduces a genuinely different source or verification method from
everything already listed in `attempted_actions` - **the gap ID staying
the same is not itself a reason to reject the action.** What the record
prevents is a new action re-describing the same already-attempted
approach as if it were novel; `attempted_actions` makes that comparison
checkable instead of relying on the model's own characterization of
"different."

### 5. Failure handling and recovery

Distinct policies, never collapsed into one generic retry: confirmed
operation failure; unknown execution outcome (routes to `Reconcile`,
never silently retried); temporary capability unavailability; invalid
arguments; permission denial; contract-version mismatch; expired
approval; budget exhaustion; workflow dependency failure. **An unknown
outcome always requires reconciliation (per the lifecycle's evidence
requirements) before any side-effecting operation is potentially
repeated** - this is the same principle as the lifecycle's "never infer
non-occurrence from a missing record," now stated as the controller's own
failure-handling rule rather than left only in the lifecycle's prose.
The existing safety-net retry architecture (`safety_net.py`) stays
separate and unchanged - it continues to check the final reply text
after a turn completes; it has no awareness of this controller's own
state machine, and this controller has no awareness of its checks.

### 6. Completion and handoff

The controller's terminal output is one of: goal achieved; goal
partially achieved; goal not achieved; outcome unknown; blocked pending
approval or clarification; stopped due to an execution boundary (budget/
time/cost - a safety backstop, never the definition of done, per the
adaptive-controller principle established earlier in this document). It
preserves the evidence, execution history, unresolved work, and the
specific reason for stopping - the response-generation step downstream
can then describe the real outcome, including an honest "partially
achieved, here's what's still open," rather than being handed a bare
success/failure bit and having to invent certainty that was never
established.

### The architectural invariant

**The controller can authorize and coordinate execution. It cannot
manufacture capability, trust, permission, or evidence.** Those stay with
separate systems, each with sole authority over its own question:

| Question | Authority |
|---|---|
| What should Amy pursue? | Goal / autonomy engine |
| What might accomplish it? | Planner |
| What operations exist? | Capability system (Capability Contract v1) |
| What may Amy execute? | Authorization policy and runtime enforcement (permission/trust model) |
| What actually happened? | Capability runtime and the durable lifecycle |
| Did the result satisfy the goal? | Verification responsibility, as defined by the operation's own contract |
| Should Amy continue? | The universal execution controller - and only this question |

This is what keeps the architecture extensible: a newly generated
capability enters through the same contract, authorization, and
execution interfaces as `calendar_event` or `run_command` - the
controller's own code never grows a special case for it, because every
row in this table except the last is answered by something other than
the controller.

### Formal interface specification

Before implementation starts, the boundary between the controller and
every surrounding system should be a concrete interface, not an
assumption left for whoever writes the code. This is also the direct
test of whether a newly generated capability can enter without
controller changes: it only can if these six interfaces are the *entire*
surface the controller exposes and consumes.

| Interface | Direction | Contents |
|---|---|---|
| Planner → controller | in | Normalized task and proposed plan (responsibility 1's execution request) |
| Capability system → controller | in | Validated operation contracts (Capability Contract v1's resolved operations) |
| Authorization system → controller | in | Permissions and approval decisions (permission/trust model's tier and approval records) |
| Runtime → controller | in | Invocation acknowledgments and terminal execution results (lifecycle's `Dispatched`/`Completed` evidence) |
| Evidence evaluator → controller | in | Structured findings and evidence references (this section's assessor output shape) |
| Controller → autonomy engine / response generation | out | Execution outcome, unresolved work, and stopping reason (responsibility 6's terminal result) |

Everything the controller does in responsibilities 1-6 above is defined
purely in terms of what arrives on these six interfaces and what it
emits on the last one - nothing else. A new generated capability that
produces a valid contract for the first interface and valid runtime
acknowledgments for the fourth needs no controller-side change at all;
if a capability ever required the controller to special-case it outside
these six interfaces, that would itself be a signal the capability
hadn't actually entered through the capability system correctly.

### Validation scenarios (to pass on paper before implementation)

1. **Nvidia research** - useful evidence arrives early (calls 1-2-4 in
   the real trace); the controller recognizes sufficiency via a `Stop`
   decision and doesn't continue into calls 3/5/6/7's unreducible,
   increasingly incoherent re-asks.
2. **Conflicting sources** (the Japan-GDP regression fixture's shape) -
   the controller identifies a genuinely unresolved disagreement in the
   evidence and reports the uncertainty (`Escalate` or a terminal
   `outcome unknown`), rather than looping on more searches that won't
   resolve a disagreement between sources that have already been found.
3. **Complex coding task** - dozens of legitimate `run_command` calls are
   allowed while acceptance criteria remain unmet; the controller keeps
   issuing `Continue`/`Refine` for as long as real, named gaps exist, with
   no call-count ceiling substituting for that check.
4. **Side-effect crash** - the controller reconciles an uncertain dispatch
   (per the lifecycle's evidence-defined reconciliation) rather than
   blindly repeating or blindly assuming completion.
5. **Approval-required operation** - execution cannot cross the dispatch
   boundary without a durable, attributable approval record, even if the
   rest of the plan is fully prepared and ready to send.
6. **New generated capability** - enters with zero controller
   modification, going through the same intake/preflight/orchestration
   path as every existing capability.
7. **Permission revocation mid-workflow** - an already-running workflow
   cannot continue using authority that's since been revoked; the next
   preflight check (responsibility 2) catches this before any further
   dispatch, not after.
8. **Budget exhaustion** - the controller stops safely (terminal: "stopped
   due to an execution boundary") without claiming the goal was achieved
   just because it ran out of budget rather than running out of reasons
   to continue.
9. **Proactive task** - the autonomy engine initiates work, but the same
   controller enforces the same rules as it would for a reactive,
   in-conversation request - no separate, looser path for autonomously-
   initiated execution.
10. **Model proposes an invalid or unauthorized action** - the controller
    rejects it at preflight regardless of how confidently the model
    recommends it; confidence in the proposal is not an input to
    permission or contract validation anywhere in this design.

## The six specifications, validated against three more real tools

The five tools validated earlier (knowledge lookup, web search, calendar,
display, code execution) didn't exercise every category the six
pre-implementation specifications need to handle. Three more real tools
from the live codebase, chosen specifically to stress categories the
first five didn't: a sensitive/irreversible-shaped local operation
(`memory_forget`), an operation whose dispatch and actual completion are
genuinely decoupled across services (`growth_research_request`), and a
single capability whose actions span a wide risk range
(`spotify_control`).

### `memory_forget` - sensitive data, functionally irreversible

`memory_forget` marks Amy's own past stored claims so they're never
retrieved as fact again - one operation, no sub-actions.

- **Risk-to-tier matrix**: `side_effect: limited` (marks records, doesn't
  erase them), `reversibility: unknown` from the capability's own surface
  - no tool exposes an "unmark" - which the matrix's conservative rule
    evaluates as the *more* restrictive value, not as "probably fine."
  `permission_category: write`, `data_sensitivity: personal`. Significant
  enough on sensitivity plus the reversibility-unknown rule to resolve to
  **Approval-required**, even though a casual read of "just marks a flag"
  might suggest Independent. This is exactly the kind of case the matrix
  exists to catch deterministically rather than leaving to a model's
  surface-level read of "how risky does this sound."
- **Trust identity**: one capability, one operation - there's no second
  operation to wrongly inherit trust from here, which is itself a useful
  negative case: the composite identity collapses to
  `memory_forget + default_op + v1 + runtime_env` and nothing about
  accumulated trust on this operation says anything about any other
  tool, by construction.
- **Runtime invocation protocol**: even a local database mutation needs
  dispatch-level deduplication - if Amy's process crashes after the
  database write commits but before the controller records the
  acknowledgment, a resend-on-restart must not mark the same (or a newly
  matched) record a second time under a fresh invocation ID. The
  protocol's "durably record accepted invocation IDs before/atomically
  with execution" requirement applies the same way to an in-process
  database call as to an external HTTP dispatch - "runtime" in this
  architecture means whatever actually performs the side effect, not
  specifically a remote service.

### `growth_research_request` - dispatch and completion are different services

This tool's entire job is to hand a topic to a separate Growth/Research
pipeline and return immediately - the HTTP response confirming
acceptance is not the research being done.

- **Lifecycle mapping**: the tool call itself reaches `Completed` as soon
  as the submission is acknowledged (`accepted: true`, an `opportunityId`
  returned) - this is a `Completed` that very obviously isn't `Verified`,
  since the actual outcome (a knowledge document existing, and being
  correct) happens later, outside this invocation entirely. The
  real research work is a *separate*, asynchronously-tracked requirement
  (checkable later via `research_task_status`), not a continuation of
  this invocation's own lifecycle state.
- **Runtime invocation protocol**: the POST to `/growth/research-requests`
  needs the same dispatch-deduplication guarantee as any other invocation
  - a lost HTTP response on Amy's side must not cause a second, duplicate
  research request for the same topic. `opportunityId` is the natural
  dedup handle once accepted; before acceptance, the invocation ID itself
  is what a retry reconciles against.
- **Persistent gap model**: this is close to the canonical case the gap
  record was designed for. "The user wants in-depth research on X,
  saved" is a `gap_id` that stays open across an entire asynchronous
  pipeline running outside Amy's own process; `attempted_actions` records
  the one `growth_research_request` submission, and the gap's `status`
  stays `open` (not `resolved`) until the knowledge document actually
  exists and has been checked against `resolution_condition` - a
  `Completed` HTTP response does not, by itself, resolve the gap.
- **Evidence evaluator**: once the knowledge document exists, assessing
  whether it actually satisfies the original topic goes through the same
  five-question support test (exists / relevant / supports the specific
  claim / fresh / contradictions resolved) as any other evidence - a
  research pipeline producing *a* document is check 1, not checks 2-5.

### `spotify_control` - one capability, a wide risk range across actions

Eight actions (`play`/`pause`/`next`/`previous`/`current`/`search`/
`queue`/`volume`) under one tool, with genuinely different risk profiles
- the same per-operation granularity `calendar_event` demonstrated
earlier, now shown on a tool whose actions are all *comparatively*
low-stakes, to check the matrix doesn't over-escalate trivial cases just
because a device is nominally shared:

- `current`/`search`: `side_effect: none`, read-only → **Independent**.
- `play`/`pause`/`next`/`previous`/`queue`: `side_effect: limited`,
  `reversibility: reversible` (play again, pause again, skip back),
  `scope: shared-with-others` if the output device is a shared speaker -
  but no dimension here reaches the matrix's "most severe value" row,
  and nothing is `unknown` → **Independent**. Shared scope alone, without
  an accompanying severity/sensitivity/irreversibility dimension, does
  not by itself force Approval-required - exactly the negative case
  needed to confirm the matrix isn't quietly treating "affects more than
  one person" as sufficient on its own to escalate a reversible, trivial
  action.
- `volume`: same reasoning as above - a numeric, fully reversible change
  → **Independent**, requiring the explicit `volumePercent` argument
  already (per the tool's own schema) rather than Amy inventing one,
  which is itself an existing argument-validation control, separate from
  tier.
- **Trust identity**: `spotify_control.play` and `spotify_control.volume`
  are different operation identities under the same `capability_id` -
  trust (such as it's relevant at Independent tier, mainly affecting
  self-verification acceptance) doesn't transfer between them, consistent
  with the composite-identity model, even though both are "the same
  tool" from a casual glance at the registered tool list.

All three confirm the specifications resolve concretely without needing
a new rule invented per tool - the risk-to-tier matrix, the trust
identity, and the runtime invocation protocol apply exactly as stated
above to each, including the negative cases (shared scope alone isn't
enough to escalate; a single-operation tool still gets the full
composite identity even though it's trivially narrow).

## Capabilities are composable and creatable

Amy should not be limited to invoking individual tools. She should be able
to combine existing capabilities into higher-level, reusable ones.

**This section's morning-briefing example demonstrates composing
existing capabilities into a declarative, reusable workflow - it does
not demonstrate safe execution of newly generated executable code.**
Those are different problems with different risk profiles: a workflow
is a sequence of calls into already-trusted capabilities, while a
generated capability is new code whose behavior hasn't been observed at
all. The first proof of concept (recommended-order step 5, below)
should be the declarative-workflow case; generated executable
capabilities, sandboxed and validated against the trust-identity model
above, are a separate, later validation - not something the
morning-briefing example should be read as having already covered.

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

## Capability Contract v1 checklist

- [x] Capability and operation identity (hierarchy above)
- [x] Validated operation resolution (refinement 1 - validate arguments,
      then resolve the operation, then apply its contract; never infer
      from the raw proposed call)
- [x] Side effects, idempotency, reversibility (per-operation fields)
- [x] Permission requirements and risk derivation (`approval: required`
      derived from `side_effect` + `reversible` + `permissions.required`,
      never a hardcoded action-name check)
- [x] Self-verified, result-verified, deferred verification (refinement 2)
- [x] Unknown/inconclusive verification outcomes (`success | failure |
      unknown`, not forced to a boolean)
- [x] Declared vs. independently verified trust vs. granted permission
      (refinement 3 - a three-way split, not two)
- [x] All six validation cases, worked through above

This is a conceptual draft that satisfies the checklist, not a finalized,
implementation-ready schema - the next real schema draft still needs to
be checked against more tools than the five used here, and against an
actually-built generated capability, not a hypothetical one (the
morning-briefing workflow is used throughout as a worked example, but
doesn't exist as running code).

**The principle this entire contract exists to preserve:** Amy can create
a new capability without anyone changing the controller, but she must
never be able to make that capability trusted or authorized merely by
describing it as safe. Declared metadata is always an input to a
decision the controller and its accumulated verified history make - never
the decision itself, and never a path to granting permissions a
capability hasn't separately earned.

## Recommended implementation order

1. **Capability contract schema** - checklist above complete as a
   conceptual draft. Not finalized until validated against more tools
   than the five checked here, and against a real (not hypothetical)
   generated capability.
2. **Execution lifecycle and evidence model** - once the schema is
   actually finalized, define
   required → attempted → dispatched → completed → verified precisely,
   including partial execution, interruptions, recovery, and side-effect
   reconciliation (clarification area 3 above). Keep the Evidence Registry
   frozen until its interface is agreed with
   whoever resumes that work.
3. **Permission and trust model** - defined above: four tiers
   (independent/approval-required/suggest-only/never), tier derived from
   the risk-combination rule and never self-declared or trust-promoted,
   approval mechanics tied to the lifecycle's own states, and
   composition taking the most restrictive tier among a workflow's steps
   (clarification area 4 above, now concrete).
4. **Universal controller design** - defined above: six responsibilities
   (task intake, plan validation, execution orchestration, adaptive
   evidence evaluation and stopping, failure handling/recovery,
   completion and handoff), the architectural invariant separating the
   controller's one question ("should Amy continue") from everything it
   must never answer itself, and ten validation scenarios to pass on
   paper before any implementation starts. This is the first point at
   which the Nvidia-trace-level problem is actually answered, not just
   described.
5. **Six remaining pre-implementation specifications**, closing the gaps
   a literal implementation of steps 1-4 could still violate: the
   runtime invocation protocol (dispatch-level deduplication, distinct
   from operation-level idempotency); the trust-identity and promotion
   policy (`capability_id + operation_id + contract_version +
   execution_environment`, promotion as a human decision, never
   peer-capability); the deterministic risk-to-tier policy matrix
   (explicit dimensions, unknown always conservative, never a model
   opinion); the approval record contract (bound to the exact invocation
   ID, arguments/hash, contract version, and permissions - re-obtained
   if any material part changes); the evidence evaluator's contract
   (the five-question support test, not just "a reference exists"); and
   the persistent gap model (`gap_id` tracked across actions and
   restarts). All defined above, and now validated against three more
   real tools (`memory_forget`, `growth_research_request`,
   `spotify_control`) chosen to stress sensitive/irreversible-shaped
   operations, dispatch/completion decoupled across services, and a
   single capability spanning a wide risk range - including the
   negative case that shared-device scope alone, without another
   elevated risk dimension, does not force Approval-required.
6. **Declarative-workflow proof of concept - closed, validated, frozen.**
   `docs/poc1-declarative-workflow-implementation-plan.md`. Two real
   workflows (morning briefing; a deep-research request/status pair,
   chosen specifically to exercise the persistent gap model against a
   genuinely asynchronous pipeline) implemented and verified end-to-end,
   including against real PostgreSQL in the same session for both
   durable repositories and both workflows - not merely against fakes.
   The runtime-dedup integration gap discovered along the way
   (skills-mcp's stateless transport has no invocation-ID tracking of
   its own) was closed with a durable invocation ledger at the runtime
   boundary, and an operation-class dispatch policy enforced at the
   controller level, rather than weakening the controller's own
   guarantees. Success criterion met: Amy can create, validate, execute,
   resume, and verify a reusable workflow with zero workflow-specific
   logic in the controller. This POC's passing test suite is now a
   regression gate - no further expansion of its scope.
7. **Generated-capability proof of concept - design in progress.**
   `docs/poc2-generated-executable-capability-plan.md`. Answers a
   different question than POC 1: not "can the controller execute a
   trusted capability safely" (established) but "can Amy safely create a
   new capability and have the same controller execute it," specifically
   that a generated capability can never grant itself more access than
   declared. Six things to demonstrate: generate one example capability;
   validate its declared contract independently of its implementation
   (static analysis, never trusting the generated code); execute it
   inside a restricted sandbox; verify actual runtime behavior against
   the declared contract as a second, independent check; provenance,
   versioning, rollback, and human-controlled promotion; and an
   adversarial test that generated code cannot escalate itself into a
   more-trusted capability it was never granted. Explicitly out of
   scope: any expansion of POC 1's controller, lifecycle, or
   dispatch-policy enforcement to accommodate generated code - a
   generated capability runs behind the exact same `CapabilityRuntime`
   protocol POC 1 already defined.

More traces distinguishing "extra calls that helped" from "extra calls
that didn't" should accumulate alongside this work (to check the Nvidia
pattern isn't a one-off and to find a genuine counter-example before any
stopping criterion is designed around its absence), but don't block step
1 - the contract schema doesn't depend on the controller's stopping logic
being settled first.
