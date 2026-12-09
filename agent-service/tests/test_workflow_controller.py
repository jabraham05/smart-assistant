"""POC 1 acceptance tests, per docs/poc1-declarative-workflow-implementation-plan.md.
Fakes stand in for real capability runtimes (calendar/weather/tasks/
growth-research/research-status) - same testing philosophy as the rest of
this suite (test_run_turn_streaming.py's _FakeAgent, etc.): no live network,
no live postgres, exercising the controller's real lifecycle/recovery logic
against a repository interface it would use identically in production."""

from __future__ import annotations

import pytest

from src.workflow_controller import (
    DispatchPolicy,
    InMemoryWorkflowRepository,
    LifecycleState,
    RuntimeResult,
    StepDefinition,
    UnknownCapabilityError,
    VerificationOutcome,
    WorkflowController,
    WorkflowDefinition,
    WorkflowStatus,
    validate_definition,
)
from src.workflow_definitions import MORNING_BRIEFING_V1


class _FakeRuntime:
    """Enforces the runtime invocation protocol's dedup guarantee itself -
    dispatch() on an already-accepted invocation_id returns the existing
    result rather than executing again, exactly like a real runtime must."""

    def __init__(self, result: RuntimeResult, fail_on_dispatch: bool = False):
        self._result = result
        self._fail_on_dispatch = fail_on_dispatch
        self.accepted: dict[str, RuntimeResult] = {}
        self.dispatch_count = 0

    async def dispatch(self, invocation_id, operation_id, args):
        if invocation_id in self.accepted:
            return self.accepted[invocation_id]
        self.dispatch_count += 1
        if self._fail_on_dispatch:
            raise RuntimeError("capability unreachable")
        self.accepted[invocation_id] = self._result
        return self._result

    async def status(self, invocation_id):
        return self.accepted.get(invocation_id)


def _success(payload="ok", external_task_id=None):
    return RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload=payload, external_task_id=external_task_id)


# --- Acceptance test 1: capability discovery and contract resolution ----


def test_unregistered_capability_fails_preflight_before_any_dispatch():
    bad = WorkflowDefinition(
        workflow_id="x", version="v1", steps=(StepDefinition(step_id="s1", capability_id="not_a_real_tool", operation_id="go"),)
    )
    with pytest.raises(UnknownCapabilityError):
        validate_definition(bad, registered_capabilities={"calendar_event", "weather_get"})


def test_registered_capabilities_pass_preflight():
    validate_definition(MORNING_BRIEFING_V1, registered_capabilities={"calendar_event", "weather_get", "task_context_manage"})


def test_unknown_dependency_fails_preflight():
    bad = WorkflowDefinition(
        workflow_id="x",
        version="v1",
        steps=(StepDefinition(step_id="s1", capability_id="weather_get", operation_id="current", depends_on=("nope",)),),
    )
    with pytest.raises(UnknownCapabilityError):
        validate_definition(bad, registered_capabilities={"weather_get"})


# --- Acceptance test 2: dispatch-time authorization, not just preflight -


async def test_permission_revoked_after_preflight_is_caught_at_dispatch_time():
    repo = InMemoryWorkflowRepository()
    runtimes = {
        "calendar_event": _FakeRuntime(_success()),
        "weather_get": _FakeRuntime(_success()),
        "task_context_manage": _FakeRuntime(_success()),
    }
    # Fully authorized at preflight; revoked for one capability before dispatch.
    revoked = {"weather_get"}
    controller = WorkflowController(repo, runtimes, is_authorized=lambda cap, op: cap not in revoked)

    execution_id = await controller.start(MORNING_BRIEFING_V1)
    await controller.run_to_quiescence(execution_id, MORNING_BRIEFING_V1)

    weather_step = await repo.get_step(execution_id, "weather")
    assert weather_step.state == LifecycleState.COMPLETED
    assert weather_step.verification_outcome == VerificationOutcome.UNKNOWN
    assert "permission revoked" in weather_step.error
    assert runtimes["weather_get"].dispatch_count == 0  # never actually sent

    calendar_step = await repo.get_step(execution_id, "calendar")
    assert calendar_step.state == LifecycleState.VERIFIED  # unaffected by the other step's revocation


# --- Acceptance test 3: independent ordering + independent parallel ------
# outcomes


async def test_independent_steps_run_without_serialization_and_survive_a_sibling_failure():
    repo = InMemoryWorkflowRepository()
    runtimes = {
        "calendar_event": _FakeRuntime(_success(payload="3 events")),
        "weather_get": _FakeRuntime(_success(), fail_on_dispatch=True),
        "task_context_manage": _FakeRuntime(_success(payload="2 tasks")),
    }
    controller = WorkflowController(repo, runtimes)

    execution_id = await controller.start(MORNING_BRIEFING_V1)
    await controller.run_to_quiescence(execution_id, MORNING_BRIEFING_V1)

    calendar_step = await repo.get_step(execution_id, "calendar")
    tasks_step = await repo.get_step(execution_id, "tasks")
    weather_step = await repo.get_step(execution_id, "weather")

    # The failing step's own record is terminal and unknown...
    assert weather_step.verification_outcome == VerificationOutcome.UNKNOWN
    # ...but the successful steps' results are untouched by that failure.
    assert calendar_step.state == LifecycleState.VERIFIED
    assert calendar_step.result == "3 events"
    assert tasks_step.state == LifecycleState.VERIFIED
    assert tasks_step.result == "2 tasks"

    # Aggregate status reflects partial completion, not a blanket pass/fail.
    execution = await repo.get_execution(execution_id)
    assert execution.status == WorkflowStatus.AWAITING_RECONCILIATION


async def test_dependent_step_never_dispatches_before_its_dependency():
    from src.workflow_definitions import DEEP_RESEARCH_V1

    repo = InMemoryWorkflowRepository()
    submit_runtime = _FakeRuntime(_success(external_task_id="opp-1"))
    status_runtime = _FakeRuntime(RuntimeResult(outcome=VerificationOutcome.UNKNOWN))
    controller = WorkflowController(
        repo, {"growth_research_request": submit_runtime, "research_task_status": status_runtime}
    )

    execution_id = await controller.start(DEEP_RESEARCH_V1)
    await controller.run_to_quiescence(execution_id, DEEP_RESEARCH_V1)

    assert submit_runtime.dispatch_count == 1
    # status never even attempted dispatch before submit completed - but
    # since submit succeeds in one pass here, status should have started.
    status_step = await repo.get_step(execution_id, "status")
    assert status_step.state in (LifecycleState.DISPATCH_INTENT, LifecycleState.DISPATCHED)


# --- Acceptance test 4: recovery at the actual durability boundaries ----


async def test_4a_crash_before_send_is_safe_to_dispatch_on_recovery():
    repo = InMemoryWorkflowRepository()
    runtime = _FakeRuntime(_success())
    controller = WorkflowController(repo, {"calendar_event": runtime})
    single_step_def = WorkflowDefinition(
        workflow_id="x", version="v1", steps=(StepDefinition(step_id="s", capability_id="calendar_event", operation_id="list"),)
    )
    execution_id = await controller.start(single_step_def)

    # Manually advance only as far as dispatch-intent (simulating a crash
    # after that record persisted, before any send was attempted).
    step = await repo.get_step(execution_id, "s")
    step.invocation_id = "fixed-invocation-id"
    step.state = LifecycleState.DISPATCH_INTENT
    await repo.save_step(step)
    assert runtime.dispatch_count == 0  # nothing was ever sent

    # "Restart": run_to_quiescence again against the same (surviving) repo.
    await controller.run_to_quiescence(execution_id, single_step_def)

    assert runtime.dispatch_count == 1
    assert (await repo.get_step(execution_id, "s")).state == LifecycleState.VERIFIED


async def test_4b_crash_after_runtime_acceptance_before_ack_never_double_executes():
    """The single most important recovery case: the runtime already accepted
    and executed the invocation; only Amy's own Dispatched acknowledgment
    was lost. Recovery must find the existing result via the same
    invocation_id, never send a second, distinct invocation for this step."""
    repo = InMemoryWorkflowRepository()
    runtime = _FakeRuntime(_success(payload="only-once"))
    controller = WorkflowController(repo, {"calendar_event": runtime})
    single_step_def = WorkflowDefinition(
        workflow_id="x", version="v1", steps=(StepDefinition(step_id="s", capability_id="calendar_event", operation_id="list"),)
    )
    execution_id = await controller.start(single_step_def)

    step = await repo.get_step(execution_id, "s")
    step.invocation_id = "fixed-invocation-id"
    step.state = LifecycleState.DISPATCH_INTENT
    await repo.save_step(step)

    # Simulate the runtime having already accepted the invocation directly
    # (as if the real send happened, then the process died before the
    # Dispatched acknowledgment was persisted).
    runtime.accepted[step.invocation_id] = _success(payload="only-once")

    await controller.run_to_quiescence(execution_id, single_step_def)

    assert runtime.dispatch_count == 0  # recovery never called dispatch() again
    assert (await repo.get_step(execution_id, "s")).result == "only-once"
    assert (await repo.get_step(execution_id, "s")).state == LifecycleState.VERIFIED


async def test_4c_crash_after_completed_resumes_remaining_steps_without_redispatch():
    repo = InMemoryWorkflowRepository()
    runtimes = {
        "calendar_event": _FakeRuntime(_success(payload="events")),
        "weather_get": _FakeRuntime(_success(payload="sunny")),
        "task_context_manage": _FakeRuntime(_success(payload="tasks")),
    }
    controller = WorkflowController(repo, runtimes)
    execution_id = await controller.start(MORNING_BRIEFING_V1)

    # Drive only the calendar step to Completed, as if the process then died.
    calendar_step = await repo.get_step(execution_id, "calendar")
    calendar_step.invocation_id = "cal-inv"
    calendar_step.state = LifecycleState.DISPATCH_INTENT
    await repo.save_step(calendar_step)
    await controller._advance_step(execution_id, MORNING_BRIEFING_V1.steps[0])
    assert (await repo.get_step(execution_id, "calendar")).state in (LifecycleState.COMPLETED, LifecycleState.VERIFIED)
    calendar_dispatch_count = runtimes["calendar_event"].dispatch_count

    # "Restart": resume the whole workflow.
    await controller.run_to_quiescence(execution_id, MORNING_BRIEFING_V1)

    assert runtimes["calendar_event"].dispatch_count == calendar_dispatch_count  # not re-dispatched
    assert (await repo.get_step(execution_id, "weather")).state == LifecycleState.VERIFIED
    assert (await repo.get_step(execution_id, "tasks")).state == LifecycleState.VERIFIED


async def test_4d_crash_during_async_research_preserves_external_task_mapping():
    from src.workflow_definitions import DEEP_RESEARCH_V1

    repo = InMemoryWorkflowRepository()
    submit_runtime = _FakeRuntime(_success(external_task_id="opp-42"))
    status_runtime = _FakeRuntime(RuntimeResult(outcome=VerificationOutcome.UNKNOWN))
    controller = WorkflowController(
        repo, {"growth_research_request": submit_runtime, "research_task_status": status_runtime}
    )
    execution_id = await controller.start(DEEP_RESEARCH_V1)
    await controller.run_to_quiescence(execution_id, DEEP_RESEARCH_V1)

    submit_step = await repo.get_step(execution_id, "submit")
    assert submit_step.external_task_id == "opp-42"
    status_step = await repo.get_step(execution_id, "status")
    assert status_step.state == LifecycleState.DISPATCHED  # still waiting - unknown, not forced Completed

    execution = await repo.get_execution(execution_id)
    assert execution.status == WorkflowStatus.AWAITING_RECONCILIATION

    # "Restart": the external_task_id mapping survives, so recovery resumes
    # polling rather than resubmitting the research request.
    assert submit_runtime.dispatch_count == 1
    await controller.run_to_quiescence(execution_id, DEEP_RESEARCH_V1)
    assert submit_runtime.dispatch_count == 1  # never resubmitted
    assert (await repo.get_step(execution_id, "submit")).external_task_id == "opp-42"


# --- Acceptance test 5: freshness relative to the workflow's own ---------
# requirement, evidence flowing into overall verification


async def test_a_failed_step_produces_a_specific_unresolved_gap_not_a_blanket_success():
    repo = InMemoryWorkflowRepository()
    runtimes = {
        "calendar_event": _FakeRuntime(_success()),
        "weather_get": _FakeRuntime(RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload=None)),  # stale/empty
        "task_context_manage": _FakeRuntime(_success()),
    }
    controller = WorkflowController(repo, runtimes)
    execution_id = await controller.start(MORNING_BRIEFING_V1)
    await controller.run_to_quiescence(execution_id, MORNING_BRIEFING_V1)

    weather_step = await repo.get_step(execution_id, "weather")
    assert weather_step.verification_outcome == VerificationOutcome.FAILURE
    assert (await repo.get_step(execution_id, "calendar")).verification_outcome == VerificationOutcome.SUCCESS
    assert (await repo.get_step(execution_id, "tasks")).verification_outcome == VerificationOutcome.SUCCESS


# --- Acceptance test 6: terminal condition verifies the deliverable, ----
# not just a status label


async def test_pipeline_reporting_done_with_no_artifact_leaves_the_workflow_unresolved():
    """The fake research-status runtime encodes the real-world distinction:
    status()'s payload separately reports pipeline completion and artifact
    existence. Outcome stays UNKNOWN until both hold - this logic lives in
    the capability's own runtime/evidence layer, not in the controller,
    which stays workflow-agnostic throughout."""

    class _ArtifactAwareStatusRuntime:
        def __init__(self):
            self.dispatch_count = 0

        async def dispatch(self, invocation_id, operation_id, args):
            self.dispatch_count += 1
            # Pipeline reports terminal completion, but no artifact exists yet.
            return RuntimeResult(outcome=VerificationOutcome.UNKNOWN, payload={"pipeline_done": True, "artifact": None})

        async def status(self, invocation_id):
            return None

    from src.workflow_definitions import DEEP_RESEARCH_V1

    repo = InMemoryWorkflowRepository()
    submit_runtime = _FakeRuntime(_success(external_task_id="opp-7"))
    status_runtime = _ArtifactAwareStatusRuntime()
    controller = WorkflowController(
        repo, {"growth_research_request": submit_runtime, "research_task_status": status_runtime}
    )
    execution_id = await controller.start(DEEP_RESEARCH_V1)
    await controller.run_to_quiescence(execution_id, DEEP_RESEARCH_V1)

    status_step = await repo.get_step(execution_id, "status")
    assert status_step.state == LifecycleState.DISPATCHED  # never forced to Completed
    execution = await repo.get_execution(execution_id)
    assert execution.status == WorkflowStatus.AWAITING_RECONCILIATION

    gap = await controller.record_gap(
        "deep_research/" + execution_id,
        expected_information="a retrievable knowledge document linked to the submitted topic",
        resolution_condition="pipeline_done AND artifact is retrievable AND artifact.linked_request == opp-7",
        evidence_ref=f"workflow_steps:{execution_id}:status",
        attempted_action="checked research_task_status; pipeline_done=true, artifact=None",
    )
    assert gap.status == "open"

    # A second check against the same unresolved requirement updates the
    # existing gap rather than creating a duplicate.
    gap_again = await controller.record_gap(
        "deep_research/" + execution_id,
        expected_information="a retrievable knowledge document linked to the submitted topic",
        resolution_condition="pipeline_done AND artifact is retrievable AND artifact.linked_request == opp-7",
        evidence_ref=f"workflow_steps:{execution_id}:status#2",
        attempted_action="checked research_task_status again; still no artifact",
    )
    assert gap_again.gap_id == gap.gap_id
    assert len(gap_again.attempted_actions) == 2


# --- Acceptance test 7: reuse and versioning without generated code ------


async def test_the_same_workflow_definition_runs_independently_across_two_executions():
    repo = InMemoryWorkflowRepository()
    runtimes = {
        "calendar_event": _FakeRuntime(_success(payload="run A events")),
        "weather_get": _FakeRuntime(_success(payload="run A weather")),
        "task_context_manage": _FakeRuntime(_success(payload="run A tasks")),
    }
    controller = WorkflowController(repo, runtimes)

    exec_a = await controller.start(MORNING_BRIEFING_V1)
    await controller.run_to_quiescence(exec_a, MORNING_BRIEFING_V1)
    assert (await repo.get_execution(exec_a)).status == WorkflowStatus.COMPLETED

    exec_b = await controller.start(MORNING_BRIEFING_V1)
    assert exec_b != exec_a  # execution ID is distinct from the definition and from any other run
    await controller.run_to_quiescence(exec_b, MORNING_BRIEFING_V1)
    assert (await repo.get_execution(exec_b)).status == WorkflowStatus.COMPLETED
    assert (await repo.get_step(exec_a, "calendar")).result == (await repo.get_step(exec_b, "calendar")).result  # same definition, same (fake) data


async def test_a_version_bump_does_not_touch_an_existing_version_contract_pinning():
    v2 = WorkflowDefinition(
        workflow_id="morning_briefing",
        version="v2",
        steps=MORNING_BRIEFING_V1.steps + (StepDefinition(step_id="extra", capability_id="task_context_manage", operation_id="list"),),
    )
    repo = InMemoryWorkflowRepository()
    exec_v1 = await repo.create_execution(MORNING_BRIEFING_V1.workflow_id, MORNING_BRIEFING_V1.version)
    for s in MORNING_BRIEFING_V1.steps:
        await repo.init_step(exec_v1.execution_id, s)
    v1_calendar_contract = (await repo.get_step(exec_v1.execution_id, "calendar")).contract_version

    exec_v2 = await repo.create_execution(v2.workflow_id, v2.version)
    for s in v2.steps:
        await repo.init_step(exec_v2.execution_id, s)

    # The v1 execution's already-pinned step contract version is untouched
    # by v2's definition existing.
    assert (await repo.get_step(exec_v1.execution_id, "calendar")).contract_version == v1_calendar_contract
    assert (await repo.get_execution(exec_v1.execution_id)).definition_version == "v1"
    assert (await repo.get_execution(exec_v2.execution_id)).definition_version == "v2"


# --- Dispatch policy: ambiguous outcome must never be resent when the ----
# operation's own policy provides no dedup or reconciliation path


async def test_ambiguous_dispatch_with_no_dedup_policy_is_never_resent():
    """Simulates exactly the real skills-mcp gap documented in the plan:
    a runtime whose status() always returns None (no invocation-ID
    tracking at all) for an operation declared SIDE_EFFECTING_NO_DEDUP.
    A send_attempted=True left over from a prior attempt must leave the
    step ambiguous on the next pass, never cause a second dispatch()."""

    class _NoStatusRuntime:
        """A real-shaped stand-in for the current skills-mcp runtime: it
        can execute dispatch(), but status() has nothing to look up and
        always returns None."""

        def __init__(self):
            self.dispatch_count = 0

        async def dispatch(self, invocation_id, operation_id, args):
            self.dispatch_count += 1
            return RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload="submitted")

        async def status(self, invocation_id):
            return None

    repo = InMemoryWorkflowRepository()
    runtime = _NoStatusRuntime()
    controller = WorkflowController(repo, {"growth_research_request": runtime})
    definition = WorkflowDefinition(
        workflow_id="x",
        version="v1",
        steps=(
            StepDefinition(
                step_id="submit",
                capability_id="growth_research_request",
                operation_id="submit",
                dispatch_policy=DispatchPolicy.SIDE_EFFECTING_NO_DEDUP,
            ),
        ),
    )
    execution_id = await controller.start(definition)

    # Manually simulate: a prior attempt reached DISPATCH_INTENT, called
    # dispatch() (send_attempted persisted True), then the process crashed
    # before the DISPATCHED transition was ever recorded.
    step = await repo.get_step(execution_id, "submit")
    step.invocation_id = "fixed-id"
    step.state = LifecycleState.DISPATCH_INTENT
    step.send_attempted = True
    await repo.save_step(step)

    await controller.run_to_quiescence(execution_id, definition)

    assert runtime.dispatch_count == 0  # never resent
    recovered = await repo.get_step(execution_id, "submit")
    assert recovered.state == LifecycleState.DISPATCH_INTENT  # stays ambiguous, not forced to any terminal state
    assert recovered.verification_outcome == VerificationOutcome.UNKNOWN
    assert "not resending" in recovered.error

    execution = await repo.get_execution(execution_id)
    assert execution.status == WorkflowStatus.AWAITING_RECONCILIATION


async def test_a_fresh_step_with_no_dedup_policy_still_dispatches_once():
    """The no-dedup policy only blocks a RESEND after send_attempted was
    already True - it must not prevent the very first legitimate attempt."""

    class _NoStatusRuntime:
        def __init__(self):
            self.dispatch_count = 0

        async def dispatch(self, invocation_id, operation_id, args):
            self.dispatch_count += 1
            return RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload="submitted")

        async def status(self, invocation_id):
            return None

    repo = InMemoryWorkflowRepository()
    runtime = _NoStatusRuntime()
    controller = WorkflowController(repo, {"growth_research_request": runtime})
    definition = WorkflowDefinition(
        workflow_id="x",
        version="v1",
        steps=(
            StepDefinition(
                step_id="submit",
                capability_id="growth_research_request",
                operation_id="submit",
                dispatch_policy=DispatchPolicy.SIDE_EFFECTING_NO_DEDUP,
            ),
        ),
    )
    execution_id = await controller.start(definition)
    await controller.run_to_quiescence(execution_id, definition)

    assert runtime.dispatch_count == 1
    step = await repo.get_step(execution_id, "submit")
    assert step.state == LifecycleState.VERIFIED
    assert step.send_attempted is True
