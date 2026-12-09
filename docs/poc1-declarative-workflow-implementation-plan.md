# POC 1: Declarative Workflow - Implementation Plan

Status: **closed - validated.** Controller logic, both repositories
(workflow state, invocation ledger), and the real Growth wiring are all
implemented and verified, including against real PostgreSQL (see
"Integration-phase findings" below). POC 1 is **frozen**: its passing
test suite (unit tests against fakes plus the real-postgres integration
tests) is now a regression gate, not a target for further expansion.
Work on `docs/poc2-generated-executable-capability-plan.md` has begun;
POC 2 must not require changes to POC 1's controller, schema, or
dispatch-policy enforcement to accommodate generated code - if it seems
to, that is a signal POC 2's own scope has drifted, not a reason to
reopen POC 1.

### Authorization boundary, recorded explicitly

- **Approved and complete**: the architecture direction, this POC 1
  plan's direction, controller implementation, both real repositories,
  the invocation ledger, and real-postgres validation of all of the
  above (workflow repository, invocation ledger, and both workflows
  end-to-end).
- Evidence Registry remains frozen.
- Existing retry, safety-net, and `usage_limits` behavior remains
  untouched.
- POC 2 is now in the design phase - see
  `docs/poc2-generated-executable-capability-plan.md`. No POC 2 code is
  authorized yet; that plan itself needs review first, same as this one did.

## Why this POC exists, and why it's separated from POC 2

POC 1 and POC 2 answer different architectural questions and must not be
combined - if something fails during a combined attempt, there would be
no way to tell whether the fault is in workflow orchestration,
capability generation, or sandbox enforcement. POC 1 answers: **can the
universal execution architecture (capability contracts, the lifecycle,
the permission/trust model, the controller's six responsibilities)
coordinate a real multi-step task end-to-end, using only
already-existing, already-trusted capabilities - with no
workflow-specific logic hand-written into the controller?** POC 2 is
deferred until this passes.

## The workflow under test

A real, useful workflow built from capabilities that already exist in
this codebase - not a hypothetical:

**Morning briefing**: read the calendar for today
(`calendar_event.list`), get the current weather
(`weather_get`), review outstanding tasks (`task_context_manage`,
read mode), then compose a single summary response. Chosen because its
steps are read-only (no side-effect/approval complexity to resolve
before orchestration itself is proven), genuinely independent of each
other (no step's output gates whether another step runs), and each
already has a real, registered capability contract - nothing here
requires writing a new tool.

A second, deliberately different workflow is included specifically to
exercise persistent gaps and asynchronous completion:

**Deep-research request**: submit a topic via
`growth_research_request`, then later check its status via
`research_task_status`. The submission's own `Completed` state is
reached almost immediately; the workflow's actual goal isn't satisfied
until the asynchronous Growth/Research pipeline finishes - this is the
real case the persistent gap model and the `Completed`-without-
`Verified` distinction were built around, and the morning-briefing
workflow alone wouldn't exercise it (all of its steps complete and
verify synchronously).

**The external research task's identity must be durable and must
survive a restart independently of the workflow's own invocation ID.**
`growth_research_request`'s response includes an `opportunityId` -
once received, that ID is persisted immediately alongside the step's own
invocation ID, before any status check is attempted. Every later
`research_task_status` call uses the persisted `opportunityId`, never a
newly-derived one, and a restart that resumes a workflow already in
`awaiting_reconciliation` must look up that persisted ID rather than
re-deriving or re-requesting it. **A status lookup must never, as a
side effect of being unable to find the mapping, submit another
research request** - if the `opportunityId` mapping is ever missing on
a restart, that is itself a recovery-protocol failure to surface
(`unknown`, escalate), not a reason to fall back to resubmission.
(Exercised directly by acceptance test 4's case 4d, below.)

## Success criterion

**Amy can create, validate, execute, resume, and verify a reusable
workflow using only existing, already-registered capabilities - with
zero workflow-specific logic added to the controller.** "Zero
workflow-specific logic" is the actual bar: if making either workflow
work requires the controller to special-case morning-briefing or
deep-research by name, the POC has failed regardless of whether the
workflow itself runs correctly.

## Acceptance tests

Each maps directly to one of the seven capabilities the workflow POC is
meant to demonstrate, per the design document's six specifications and
the controller's six responsibilities.

1. **Capability discovery and contract resolution.** Given the workflow
   definition's capability references (`calendar_event.list`,
   `weather_get`, `task_context_manage` read-mode,
   `growth_research_request`, `research_task_status`), the controller
   resolves each to its real, registered contract and validates
   arguments against that contract's schema - using the existing
   capability-system interface, not a workflow-specific lookup.
   **Pass condition**: an unregistered or misspelled capability
   reference fails preflight with a specific, named error, before any
   dispatch.

2. **Workflow-level permission union and most-restrictive tier, checked
   again at dispatch time, not only at preflight.** The morning-briefing
   workflow's required permissions are the union of its three steps'
   individual requirements; its tier is Independent only if all three
   steps independently resolve to Independent under the risk-to-tier
   matrix. **Pass condition**: forcing one step's tier to
   Approval-required (by temporarily revoking a runtime permission it
   needs) forces the whole workflow to Approval-required, without any
   workflow-specific override. **Additionally**: a workflow that passed
   preflight validation while fully authorized, then has one step's
   runtime permission revoked *after* preflight but *before* that
   specific step dispatches, must not proceed on the stale,
   already-validated authorization - the revocation must be caught at
   that step's own dispatch-time check, not only possible to catch by
   re-running preflight from scratch. A workflow is not "valid" for its
   full duration merely because it was valid when it started.

3. **Dependency management and execution ordering, with independently
   recorded parallel outcomes.** The morning-briefing steps have no
   dependencies on each other and may run in any order or concurrently;
   the deep-research workflow's `research_task_status` step depends on
   `growth_research_request` having already been submitted. **Pass
   condition**: the controller executes morning-briefing's independent
   steps without artificially serializing them, and refuses to dispatch
   `research_task_status` before its dependency step reaches at least
   `Dispatched`. **Additionally**: force one morning-briefing step to
   fail or time out (e.g. `weather_get` unreachable) while the other two
   succeed - each step's own `workflow_steps` record must reach its own
   correct terminal/verification state independently, the successful
   steps' results must not be discarded or overwritten by the failing
   one, and the workflow's aggregate outcome must accurately represent
   partial completion (e.g. "calendar and tasks verified; weather
   unknown") rather than collapsing to a single pass/fail bit for the
   whole workflow.

4. **Durable workflow state and recovery, tested at the actual
   durability boundaries, not just "mid-workflow."** A single
   kill-and-restart after some step reaches `Completed` proves durable
   workflow *resumption*, not dispatch *recovery* - the dispatch-intent/
   receipt distinction specifically exists to handle the ambiguous
   window around the send itself, so the test has to kill the process
   inside that window, not just after it's safely closed. Four separate
   kill points, each with its own pass condition:

   - **4a. Before send** - kill after the durable dispatch-intent record
     is persisted, but before the invocation is actually sent to the
     runtime. Restart. **Pass condition**: recovery recognizes this
     invocation was never sent (confirmed not sent, per the lifecycle's
     evidence requirements - there is nothing to reconcile against), and
     it is safe to dispatch using the same invocation ID, not a new one.
   - **4b. After runtime acceptance, before acknowledgment
     persistence** - kill after the runtime has received and accepted
     the invocation, but before Amy persists the `Dispatched`
     acknowledgment. Restart. **Pass condition**: recovery's
     status-by-ID query against the runtime (the runtime invocation
     protocol) finds the already-accepted invocation and records
     `Dispatched` after the fact - it recovers the original invocation
     without executing it a second time. This is the single most
     important case in this test: a controller that only ever crashes
     cleanly before a send or cleanly after a `Completed` has never
     actually exercised the ambiguity the dispatch-intent/receipt split
     was built to resolve.
   - **4c. After Completed** - kill after a step reaches `Completed`,
     before the workflow as a whole finishes. Restart. **Pass
     condition**: recovery resumes the remaining workflow steps without
     re-dispatching the already-`Completed` step - this is the
     "resumption" case, useful but not sufficient on its own, which is
     why 4a/4b exist alongside it.
   - **4d. During asynchronous research** - kill while the deep-research
     workflow is waiting on external completion (after
     `growth_research_request` succeeds, before `research_task_status`
     reports done). Restart. **Pass condition**: recovery resumes
     polling `research_task_status` using the durable external-task-id
     mapping (below) - it does not resubmit `growth_research_request`,
     and the workflow's overall status correctly shows
     `awaiting_reconciliation` immediately on restart, not `blocked` or
     `failed`, with its open gap record intact.

   Each of 4a-4d is a distinct pass condition, not four attempts at the
   same test - a POC that passes 4a, 4c, and 4d but silently
   double-executes under 4b has not passed acceptance test 4.

5. **Evidence flowing from individual steps into overall goal
   verification.** The morning-briefing's overall "goal achieved" result
   depends on all three steps' individual verification outcomes, not
   just their completion. **Pass condition**: if `weather_get` returns a
   result but it fails the evidence evaluator's freshness check, the
   workflow's overall status reflects a specific unresolved gap tied to
   that step, not a blanket success. **Freshness is defined relative to
   this workflow's own requirement, not an arbitrary global cache
   threshold** - "current weather for a morning briefing" has a
   tolerance on the order of tens of minutes; a different workflow using
   the same `weather_get` capability could legitimately declare a
   different tolerance. The freshness check reads the requirement this
   workflow step actually declared, never a single fixed constant
   shared by every caller of the capability.

6. **Persistent gaps when a downstream service hasn't completed, with a
   terminal condition that verifies the actual deliverable, not just a
   status label.** The deep-research workflow's real goal is a usable
   knowledge document - and a research pipeline reporting "finished" is
   not the same claim as a usable document actually existing. The
   workflow's resolution condition is explicitly four things, all
   required:

   - The research pipeline reports terminal completion (`research_task_status`
     says done).
   - The expected knowledge artifact exists.
   - That artifact is retrievable and is actually associated with the
     original research request (not a coincidentally similar, unrelated
     document).
   - The artifact satisfies the workflow's own minimum output
     requirements (non-empty, on-topic per a basic relevance check - not
     a deep correctness review, which belongs to the evidence
     evaluator's five-question support test, not this resolution
     condition).

   **Pass condition**: if `research_task_status` reports terminal
   completion but the expected artifact is missing, unretrievable, or
   not actually linked to the original request, the workflow remains
   unresolved - its gap record is updated (never duplicated, see
   persistence requirements below) to reflect "pipeline reports done,
   deliverable missing," not silently closed just because the status
   label said finished. This is the direct test of whether Amy verifies
   the original goal rather than trusting a downstream service's status
   label at face value.

7. **Reuse and versioning without generated executable code.** The same
   morning-briefing workflow definition runs successfully on two
   different days with different real calendar/task/weather data, and a
   version-2 definition (e.g., adding a fourth read-only step) can be
   introduced without touching the first version's already-durable
   execution records or breaking contract-version pinning for runs still
   in flight under version 1. **Pass condition**: no part of this
   requires writing, generating, or sandboxing new executable code - the
   entire workflow is declarative composition of capabilities that
   already existed before this POC started.

## Affected services and components

- **`agent-service`** - hosts the minimal controller slice this POC
  needs: task intake for a workflow request, preflight validation against
  real capability contracts, orchestration of the two workflows above,
  and the lifecycle state transitions (dispatch-intent/receipt,
  completed, verified) for each step. This is the only service that
  needs new code for this POC.
- **`skills-mcp`** - no new tools. The existing `calendar_event`,
  `weather_get`, `task_context_manage`, `growth_research_request`, and
  `research_task_status` registrations are used exactly as they are
  registered today; this POC is a test of whether the controller can
  orchestrate them, not a reason to change any of them.
- **postgres** - durable storage for the new workflow-level records
  (below). No change to `evidence_registry.py`'s own schema or interface
  - this POC's evidence handling reads from capability results directly,
  the same way `turn_metrics` already persists structured data today,
  not through any Evidence Registry interface.
- **No changes** to `safety_net.py`, the existing retry architecture, or
  PydanticAI `usage_limits` configuration - none of this POC's workflows
  touch the conversational reply-generation path these govern.

## Persistence requirements (conceptual - no migration authored here)

Durable records this POC needs, matching the lifecycle and permission/
trust model's existing design rather than inventing new shapes:

- **`workflow_definitions`**: workflow ID, version, declarative step
  list (capability/operation references, dependencies), created/updated
  timestamps. Two rows for this POC: morning-briefing and deep-research.
- **`workflow_executions`**: a distinct **execution ID**, never the
  workflow definition ID reused as the invocation/execution identity -
  the definition identifies *what* can be run; the execution ID
  identifies *one actual run* of it, which is what every lifecycle and
  gap record below actually keys against. Also: workflow ID + workflow
  *definition* version (pinned at start, per the lifecycle's
  contract-version dispatch boundary applied at the workflow level),
  overall status
  (`running`/`blocked`/`awaiting_reconciliation`/`awaiting_approval`/
  `failed`/`completed`/`cancelled`), start/end timestamps.
- **`workflow_steps`**: workflow execution ID, step ID, capability +
  operation + **its own contract version, pinned independently of the
  workflow definition's version** (a workflow definition bump doesn't
  retroactively change what version an already-dispatched step was
  authorized and executed under, any more than it does for a single
  non-workflow operation), current lifecycle state
  (`required`/`attempted`/dispatch-intent/`dispatched`/`completed`/
  `verified`), verification outcome, which steps (if any) block it, and
  an optional durable `external_task_id` (e.g. `growth_research_request`'s
  `opportunityId`) - persisted as soon as it's received, looked up on
  every subsequent status check and on recovery, never re-derived.
- **`gap_records`**: used only by the deep-research workflow in this
  POC - `gap_id`, `requirement_id`, `supporting_evidence_refs`,
  `expected_information`, `attempted_actions`, `resolution_condition`,
  `status`, exactly as specified in the main design document. **A
  repeated status check against an already-open gap updates that same
  record** (appending to `attempted_actions`, refreshing
  `supporting_evidence_refs`) **rather than creating a new `gap_id`** -
  the gap's identity is the unresolved requirement, not the individual
  check that most recently observed it still open.

This POC does not require, and must not add, any interface around
`evidence_registry.py` - step-level evidence for this POC is read
directly from each capability's own result at verification time, kept
intentionally simple since none of these five capabilities have
ambiguous-outcome side effects requiring reconciliation evidence beyond
what the capability itself returns.

## Explicit non-goals

- **No generated executable capabilities.** Every capability used by
  both workflows already exists and is already registered; POC 2 is
  where new, generated code is addressed, not here.
- **No changes to `evidence_registry.py`**, frozen, or to its eventual
  interface - this POC's evidence handling is a narrower, POC-scoped
  mechanism that does not presuppose what that interface will look like.
- **No changes to `safety_net.py`, retry behavior, or `usage_limits`.**
- **No Approval-required workflow exercised end-to-end with a real
  pending-approval UI.** Both chosen workflows resolve to Independent
  under the risk-to-tier matrix; acceptance test 2 proves tier
  composition using a *forced* permission revocation, not a real
  approval-required operation actually blocked on a human. A real
  approval flow is deliberately out of scope for this POC - it would
  pull in UI/notification work this POC doesn't need in order to prove
  orchestration itself.
- **No autonomy-engine-initiated execution.** Both workflows are
  triggered directly (by a test harness or an explicit request), not by
  the autonomy engine deciding to pursue them - proactive initiation is
  a different system, out of scope here per the architecture document's
  own scope boundary between the controller and the autonomy engine.
- **No performance or scale requirements.** This POC proves correctness
  of orchestration, recovery, and verification - not throughput, latency
  budgets, or concurrent-workflow load.

## Integration-phase findings (recorded, not silently compensated for)

Per the instruction that if a real backend can't currently guarantee what
the controller assumes, that gets documented as an integration gap rather
than papered over with an assumption that a resend is safe:

**1. The real skills-mcp runtime cannot currently honor the runtime
invocation protocol as specified.** `skills-mcp/src/index.ts` runs
"stateless mode: a fresh McpServer + transport per request, no session" -
every tool call (`calendar_event`, `weather_get`, `task_context_manage`,
`growth_research_request`) is a one-shot request/response with no
server-side record of invocation IDs, no idempotent-receipt-on-resend
behavior, and no status-by-invocation-ID lookup endpoint. Concretely:
`CapabilityRuntime.status()` against a real HTTP-backed implementation of
these tools has nothing to query - it would have to always return `None`,
which means the controller's "query before ever resending" step (the
mechanism behind acceptance test 4's case 4b) cannot actually prevent a
duplicate side effect for any of these four capabilities today. For the
three read-only ones (`calendar_event.list`, `weather_get.current`,
`task_context_manage` read-mode) this is low-consequence - repeating a
read has no duplication risk - but it is not something this plan should
claim is handled when it isn't. **This is an open integration gap, not a
limitation worked around by assuming a resend is safe.**

**1a. Closed at the controller level, pending runtime wiring.**
`workflow_controller.py` now declares a `DispatchPolicy` per step
(`read_only_repeat_safe` / `side_effecting_runtime_dedup` /
`side_effecting_no_dedup` / `side_effecting_external_reconciliation`,
defaulting conservatively to `side_effecting_no_dedup` - a step must opt
into a weaker guarantee, never fall into one by omission) and a durable
`send_attempted` flag on each step record, set True *before* `dispatch()`
is called, not after. On recovery, if `status()` comes back `None` and
`send_attempted` is already `True` for a `side_effecting_no_dedup` step,
the controller now refuses to resend - it leaves the step at
`DISPATCH_INTENT` with `verification_outcome = UNKNOWN` and an explicit
error, rather than guessing either way. This directly enforces the
operation-class table (read-only is always safe to retry; side-effecting
with no dedup/reconciliation path must never be blindly resent). The
three morning-briefing steps are declared `read_only_repeat_safe`.

**2. `growth_research_request`'s submission step had the same gap, even
though its downstream status check does not - now addressed by a durable
invocation ledger at the runtime boundary, per the recommended design.**
`src/invocation_ledger.py` adds `InvocationLedger` (claim/record_dispatched/
record_completed/get - `InMemoryInvocationLedger` for tests,
`AsyncpgInvocationLedger` against
`postgres/init/38-create-invocation-ledger.sql` for real use) and
`LedgeredCapabilityRuntime`, a `CapabilityRuntime` wrapper that claims an
invocation ID atomically (`INSERT ... ON CONFLICT DO NOTHING`) before
ever making the real one-shot call, then records its result durably -
giving a stateless transport durable idempotency without skills-mcp
itself needing to change. `claim()`'s atomicity is unit-tested against
`InMemoryInvocationLedger` (same contract as the real asyncpg version):
a second `dispatch()` for the same `invocation_id` never calls the
wrapped function again, and a claimed-but-not-yet-completed row (the
crash-after-claim case) reports `UNKNOWN`, never a guessed success or
failure. `workflow_definitions.py`'s `submit` step is now declared
`side_effecting_runtime_dedup` **on the explicit condition that it is
wired to a `LedgeredCapabilityRuntime`** - if it is ever connected to a
plain, unwrapped HTTP call instead, that declaration must revert to
`side_effecting_no_dedup`. Whether `agent-service`'s own
`/growth/research-requests` endpoint *also* deduplicates by content
server-side remains unconfirmed and is no longer load-bearing: the ledger
is what the controller now actually depends on.

**3. Live database integration is schema-verified but not yet
execution-verified against the real database from within this session.**
`postgres/init/37-create-workflow-tables.sql` was applied directly to the
live `events` database and confirmed to create all four tables cleanly.
`agent-service/src/workflow_repository_pg.py` (an `AsyncpgWorkflowRepository`
implementing the exact same `WorkflowRepository` interface the controller
already uses against fakes) was written and is consistent with that
schema. A standalone integration check
(`agent-service/tests/poc1_pg_integration_check.py`) exists to run this
scenario against the real database end-to-end: persist a run; simulate a
process restart with a fresh repository instance and confirm no
re-dispatch; confirm an execution's `definition_version` and a step's
`contract_version` both stay pinned even after a second, later
definition version is inserted; confirm gap-upsert semantics at the
database level; confirm a failed multi-statement transaction (a forced FK
violation partway through) leaves no partial state behind, checked
directly against the schema rather than through the repository; and
confirm execution/gap state survives closing and reopening the
connection pool entirely, the closest approximation to a real process
restart available without a second process - but this session's own
permission boundary correctly
declined both routes available to actually run it: reading the real
postgres password out of the live `.env`, and executing code inside the
live, running `assistant-agent-service-1` production container. Running
`poc1_pg_integration_check.py` (or `pytest tests/test_workflow_repository_pg.py`,
which skips rather than fails when it can't reach postgres) from an
environment that already has the real credentials - the user's own
terminal, or a session explicitly authorized for it - is the next step to
actually close this out, not something this session should work around.

## Sequencing

1. Durable schema for the four record types above (migration, not
   authored in this plan).
2. Minimal controller slice: task intake, preflight/contract resolution,
   orchestration loop, lifecycle state transitions - built against the
   six specifications in the main design document, not reinvented for
   this POC.
3. Morning-briefing workflow definition + acceptance tests 1-3, 5, 7.
4. Deep-research workflow definition + acceptance tests 1, 3, 6
   (reusing most of step 2's controller slice; this step is where the
   gap-record mechanism gets exercised for the first time against a real
   external pipeline).
5. Crash/recovery test harness capable of killing the controller process
   at each of acceptance test 4's four specific boundaries (before send,
   after runtime acceptance before acknowledgment, after `Completed`,
   and during asynchronous research) and restarting it + acceptance
   test 4 in full, including case 4b specifically - not just a single
   generic "kill mid-workflow" run.
6. Review all seven acceptance tests together before calling POC 1
   complete and moving toward POC 2's own scoped plan.
