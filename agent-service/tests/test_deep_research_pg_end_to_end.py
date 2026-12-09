"""POC 1 integration phase, part 3: deep_research run end-to-end against
the real postgres-backed workflow repository AND the real postgres-backed
invocation ledger together, including the single most important recovery
case from the plan's acceptance test 4b: a crash after the real Growth
call returns but before the controller's own DISPATCHED/COMPLETED
transition is durably recorded. This is the actual architectural claim
still being demonstrated - that recovering from real postgres state,
through the real ledger, never re-sends. growth_db itself is monkeypatched
(not a real database dependency of this POC), everything else - workflow
repository, invocation ledger, controller recovery - is real postgres."""

from __future__ import annotations

import os
import uuid

import asyncpg
import pytest

from src import growth_db, growth_research_runtime
from src.invocation_ledger import AsyncpgInvocationLedger
from src.workflow_controller import LifecycleState, VerificationOutcome, WorkflowController, WorkflowDefinition, WorkflowStatus
from src.workflow_definitions import DEEP_RESEARCH_V1
from src.workflow_repository_pg import AsyncpgWorkflowRepository


async def _try_connect() -> asyncpg.Connection | None:
    try:
        conn = await asyncpg.connect(
            host=os.environ.get("POSTGRES_HOST", "localhost"),
            port=int(os.environ.get("POSTGRES_PORT", "5432")),
            database=os.environ.get("EVENTS_DB_NAME", "events"),
            user=os.environ.get("POSTGRES_USER", "assistant"),
            password=os.environ.get("POSTGRES_PASSWORD", "test"),
            timeout=2,
        )
        return conn
    except Exception:
        return None


async def test_deep_research_submit_survives_a_real_postgres_crash_after_acceptance_before_ack(monkeypatch):
    conn = await _try_connect()
    if conn is None:
        pytest.skip("live 'events' postgres database not reachable from this environment")
    await conn.close()

    call_count = 0

    async def fake_record_observation(config, user_id, source, summary, evidence, **kwargs):
        nonlocal call_count
        call_count += 1
        return 555

    async def fake_promote(config, opportunity_id):
        pass

    monkeypatch.setattr(growth_db, "record_observation", fake_record_observation)
    monkeypatch.setattr(growth_db, "promote_observation_opportunity", fake_promote)

    pool = await asyncpg.create_pool(
        host=os.environ.get("POSTGRES_HOST", "localhost"),
        port=int(os.environ.get("POSTGRES_PORT", "5432")),
        database=os.environ.get("EVENTS_DB_NAME", "events"),
        user=os.environ.get("POSTGRES_USER", "assistant"),
        password=os.environ.get("POSTGRES_PASSWORD", "test"),
    )
    test_workflow_id = f"poc1_deep_research_pg_test_{uuid.uuid4().hex[:8]}"
    try:
        definition = WorkflowDefinition(
            workflow_id=test_workflow_id, version="v1", steps=(DEEP_RESEARCH_V1.steps[0],)  # just `submit`
        )
        await pool.execute(
            "INSERT INTO workflow_definitions (workflow_id, version, steps) VALUES ($1, $2, $3)",
            definition.workflow_id, definition.version, "[]",
        )

        repo = AsyncpgWorkflowRepository(pool)
        ledger = AsyncpgInvocationLedger(pool)
        runtime = growth_research_runtime.build_growth_research_runtime(config=None, ledger=ledger)
        controller = WorkflowController(repo, {"growth_research_request": runtime})

        execution_id = await controller.start(definition)
        await controller.run_to_quiescence(execution_id, definition)

        step = await repo.get_step(execution_id, "submit")
        assert step.state == LifecycleState.VERIFIED
        assert step.verification_outcome == VerificationOutcome.SUCCESS
        assert step.external_task_id == "555"
        assert call_count == 1

        # The single most important recovery case (acceptance test 4b):
        # simulate a crash after the real call was accepted but before the
        # DISPATCHED/COMPLETED transition was durably recorded - roll the
        # step back to DISPATCH_INTENT exactly as a crash mid-transition
        # would leave it, with send_attempted still True from before the
        # crash (never reset).
        step.state = LifecycleState.DISPATCH_INTENT
        await repo.save_step(step)

        # Fresh repository, fresh ledger, fresh controller - nothing
        # in-process carried over, simulating an actual process restart
        # against the same durable postgres rows.
        fresh_repo = AsyncpgWorkflowRepository(pool)
        fresh_ledger = AsyncpgInvocationLedger(pool)
        fresh_runtime = growth_research_runtime.build_growth_research_runtime(config=None, ledger=fresh_ledger)
        fresh_controller = WorkflowController(fresh_repo, {"growth_research_request": fresh_runtime})

        await fresh_controller.run_to_quiescence(execution_id, definition)

        assert call_count == 1  # never resent the real Growth call after the simulated crash
        recovered = await fresh_repo.get_step(execution_id, "submit")
        assert recovered.state == LifecycleState.VERIFIED
        assert recovered.external_task_id == "555"  # recovered from the ledger, not re-dispatched

        execution = await fresh_repo.get_execution(execution_id)
        assert execution.status == WorkflowStatus.COMPLETED
    finally:
        await pool.execute(
            "DELETE FROM invocation_ledger WHERE capability_id = 'growth_research_request' AND external_task_id = '555'"
        )
        await pool.execute(
            "DELETE FROM workflow_steps WHERE execution_id IN (SELECT execution_id FROM workflow_executions WHERE workflow_id = $1)",
            test_workflow_id,
        )
        await pool.execute("DELETE FROM workflow_executions WHERE workflow_id = $1", test_workflow_id)
        await pool.execute("DELETE FROM workflow_definitions WHERE workflow_id = $1", test_workflow_id)
        await pool.close()
