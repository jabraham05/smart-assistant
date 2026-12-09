"""Confirms the real wiring (src/growth_research_runtime.py) that connects
DEEP_RESEARCH_V1's `submit` step to Growth's actual research-request path
through the invocation ledger - and that the resulting external_task_id
(the real opportunity ID) ends up durably associated with BOTH the
ledger entry and the workflow step record for the same invocation_id,
per the integration-phase findings in
docs/poc1-declarative-workflow-implementation-plan.md.

growth_db itself is monkeypatched rather than hitting a real database -
this test is about the WIRING (ledger -> dispatch function -> controller
-> step record), not about growth_db's own persistence, which is outside
this POC's scope."""

from __future__ import annotations

from src import growth_db, growth_research_runtime
from src.invocation_ledger import InMemoryInvocationLedger
from src.workflow_controller import InMemoryWorkflowRepository, LifecycleState, VerificationOutcome, WorkflowController
from src.workflow_definitions import DEEP_RESEARCH_V1


async def test_opportunity_id_is_durably_associated_with_the_invocation_and_the_step(monkeypatch):
    recorded_calls = []

    async def fake_record_observation(config, user_id, source, summary, evidence, **kwargs):
        recorded_calls.append((user_id, source, summary))
        return 4242  # the real opportunity id Growth would assign

    async def fake_promote(config, opportunity_id):
        assert opportunity_id == 4242

    monkeypatch.setattr(growth_db, "record_observation", fake_record_observation)
    monkeypatch.setattr(growth_db, "promote_observation_opportunity", fake_promote)

    ledger = InMemoryInvocationLedger()
    runtime = growth_research_runtime.build_growth_research_runtime(config=None, ledger=ledger)

    repo = InMemoryWorkflowRepository()
    # Only wire the submit step's runtime - DEEP_RESEARCH_V1's status step
    # depends on submit and won't be reached in one pass since it has no
    # runtime registered here; that's fine, this test only checks submit.
    controller = WorkflowController(repo, {"growth_research_request": runtime})

    definition = type(DEEP_RESEARCH_V1)(
        workflow_id=DEEP_RESEARCH_V1.workflow_id,
        version=DEEP_RESEARCH_V1.version,
        steps=(DEEP_RESEARCH_V1.steps[0],),  # just `submit`
    )
    execution_id = await controller.start(definition)
    await controller.run_to_quiescence(execution_id, definition)

    assert recorded_calls == [
        ("explicit_research_request", "placeholder - set per invocation", "placeholder - set per invocation")
    ]

    step = await repo.get_step(execution_id, "submit")
    assert step.state == LifecycleState.VERIFIED
    assert step.verification_outcome == VerificationOutcome.SUCCESS
    # The real external task ID (opportunity ID) is durable on the step record.
    assert step.external_task_id == "4242"

    # And independently recoverable from the ledger by the same invocation_id -
    # two durable places tied to the same invocation_id, either can recover
    # the mapping if the other were ever lost.
    ledger_entry = await ledger.get(step.invocation_id)
    assert ledger_entry is not None
    assert ledger_entry.external_task_id == "4242"
    assert ledger_entry.status == "completed"


async def test_a_resend_after_the_original_call_already_completed_never_calls_growth_again(monkeypatch):
    """The actual case the ledger exists for: an ack is lost, the
    controller's recovery path re-enters DISPATCH_INTENT for the same
    invocation_id, and the real Growth call must not fire twice - a
    second research request is a real, unwanted side effect."""
    call_count = 0

    async def fake_record_observation(config, user_id, source, summary, evidence, **kwargs):
        nonlocal call_count
        call_count += 1
        return 7

    async def fake_promote(config, opportunity_id):
        pass

    monkeypatch.setattr(growth_db, "record_observation", fake_record_observation)
    monkeypatch.setattr(growth_db, "promote_observation_opportunity", fake_promote)

    ledger = InMemoryInvocationLedger()
    runtime = growth_research_runtime.build_growth_research_runtime(config=None, ledger=ledger)

    repo = InMemoryWorkflowRepository()
    controller = WorkflowController(repo, {"growth_research_request": runtime})
    definition = type(DEEP_RESEARCH_V1)(
        workflow_id=DEEP_RESEARCH_V1.workflow_id, version=DEEP_RESEARCH_V1.version, steps=(DEEP_RESEARCH_V1.steps[0],),
    )
    execution_id = await controller.start(definition)
    await controller.run_to_quiescence(execution_id, definition)
    assert call_count == 1

    # Simulate recovery: roll the step back to DISPATCH_INTENT as if the
    # process crashed right after dispatch() returned but before the
    # COMPLETED transition was durably recorded - send_attempted is still
    # True, exactly as it was left before the crash.
    step = await repo.get_step(execution_id, "submit")
    step.state = LifecycleState.DISPATCH_INTENT
    await repo.save_step(step)

    await controller.run_to_quiescence(execution_id, definition)

    assert call_count == 1  # never called Growth a second time
    recovered = await repo.get_step(execution_id, "submit")
    assert recovered.state == LifecycleState.VERIFIED
    assert recovered.external_task_id == "7"
