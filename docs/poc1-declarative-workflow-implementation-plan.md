# POC 1: Declarative Workflow - Implementation Plan

Status: **scoped implementation plan, not implementation.** This is the
artifact requested before any code is written for proof-of-concept 1 -
acceptance tests, affected services, persistence requirements, and
explicit non-goals, per the decision to build the declarative-workflow
POC before the generated-executable-capability POC
(`docs/universal-execution-autonomy-architecture.md`, "Capabilities are
composable and creatable" and "Recommended implementation order," steps
6-7). Nothing here authorizes starting POC 2, touching
`evidence_registry.py` (still frozen), or changing `safety_net.py`,
retry behavior, or `usage_limits`.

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

2. **Workflow-level permission union and most-restrictive tier.** The
   morning-briefing workflow's required permissions are the union of its
   three steps' individual requirements; its tier is Independent only if
   all three steps independently resolve to Independent under the
   risk-to-tier matrix. **Pass condition**: forcing one step's tier to
   Approval-required (by temporarily revoking a runtime permission it
   needs) forces the whole workflow to Approval-required, without any
   workflow-specific override.

3. **Dependency management and execution ordering.** The morning-briefing
   steps have no dependencies on each other and may run in any order or
   concurrently; the deep-research workflow's `research_task_status`
   step depends on `growth_research_request` having already been
   submitted. **Pass condition**: the controller executes
   morning-briefing's independent steps without artificially serializing
   them, and refuses to dispatch `research_task_status` before its
   dependency step reaches at least `Dispatched`.

4. **Durable workflow state and recovery.** Kill the controller process
   mid-workflow (after step 1 of either workflow reaches `Completed`,
   before the workflow as a whole finishes) and restart it. **Pass
   condition**: recovery reads the durable workflow record (per the
   lifecycle's workflow-level persistence model), resumes at the correct
   remaining steps, and does not re-dispatch the already-`Completed`
   step - exercising the dispatch-intent/receipt distinction and the
   runtime invocation protocol's deduplication guarantee for real, not
   just on paper.

5. **Evidence flowing from individual steps into overall goal
   verification.** The morning-briefing's overall "goal achieved" result
   depends on all three steps' individual verification outcomes, not
   just their completion. **Pass condition**: if `weather_get` returns a
   result but it fails the evidence evaluator's freshness check (stale
   cached data past the task's own temporal requirement), the workflow's
   overall status reflects a specific unresolved gap tied to that step,
   not a blanket success.

6. **Persistent gaps when a downstream service hasn't completed.** The
   deep-research workflow's actual goal (a usable knowledge document)
   isn't satisfied by `growth_research_request`'s own `Completed` HTTP
   response. **Pass condition**: the workflow's overall status is
   `awaiting_reconciliation` or equivalent (not `completed`) until
   `research_task_status` reports the underlying pipeline has actually
   finished, with a persistent gap record tracking "research not yet
   delivered" across however many status checks that takes, including
   across a controller restart.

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
- **`workflow_executions`**: workflow execution ID, workflow ID +
  version (pinned at start, per the lifecycle's contract-version
  dispatch boundary applied at the workflow level), overall status
  (`running`/`blocked`/`awaiting_reconciliation`/`awaiting_approval`/
  `failed`/`completed`/`cancelled`), start/end timestamps.
- **`workflow_steps`**: workflow execution ID, step ID, capability +
  operation + contract version, current lifecycle state
  (`required`/`attempted`/dispatch-intent/`dispatched`/`completed`/
  `verified`), verification outcome, which steps (if any) block it.
- **`gap_records`**: used only by the deep-research workflow in this
  POC - `gap_id`, `requirement_id`, `supporting_evidence_refs`,
  `expected_information`, `attempted_actions`, `resolution_condition`,
  `status`, exactly as specified in the main design document.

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
5. Crash/recovery test harness (kill and restart the controller process
   mid-workflow) + acceptance test 4.
6. Review all seven acceptance tests together before calling POC 1
   complete and moving toward POC 2's own scoped plan.
