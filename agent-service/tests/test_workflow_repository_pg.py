"""POC 1 integration phase, part 1: AsyncpgWorkflowRepository against the
real, live 'events' postgres database (postgres/init/37-create-workflow-tables.sql,
already applied there). Runs only when that database is actually reachable
- skipped, not failed, otherwise, same convention as the rest of this suite
not hard-depending on live Ollama/postgres. This is deliberately a smaller,
narrower test than the full controller suite: it exists only to answer
"does the real database correctly persist and recover lifecycle transitions,
gaps, and invocation identities across actual transactions and a simulated
process restart" - the controller's own logic is already covered against
fakes in test_workflow_controller.py and is not re-tested here.
"""

from __future__ import annotations

import os
import uuid

import asyncpg
import pytest

from src.workflow_controller import (
    LifecycleState,
    RuntimeResult,
    VerificationOutcome,
    WorkflowController,
    WorkflowDefinition,
    WorkflowStatus,
)
from src.workflow_definitions import MORNING_BRIEFING_V1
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


class _FakeRuntime:
    def __init__(self, result: RuntimeResult):
        self._result = result
        self.accepted: dict[str, RuntimeResult] = {}
        self.dispatch_count = 0

    async def dispatch(self, invocation_id, operation_id, args):
        if invocation_id in self.accepted:
            return self.accepted[invocation_id]
        self.dispatch_count += 1
        self.accepted[invocation_id] = self._result
        return self._result

    async def status(self, invocation_id):
        return self.accepted.get(invocation_id)


async def test_postgres_repository_persists_and_recovers_a_real_workflow_run():
    conn = await _try_connect()
    if conn is None:
        pytest.skip("live 'events' postgres database not reachable from this environment")
    await conn.close()

    pool = await asyncpg.create_pool(
        host=os.environ.get("POSTGRES_HOST", "localhost"),
        port=int(os.environ.get("POSTGRES_PORT", "5432")),
        database=os.environ.get("EVENTS_DB_NAME", "events"),
        user=os.environ.get("POSTGRES_USER", "assistant"),
        password=os.environ.get("POSTGRES_PASSWORD", "test"),
    )
    try:
        # A real, distinct workflow_id per test run avoids colliding with any
        # other POC data already in the live table.
        test_workflow_id = f"poc1_pg_integration_test_{uuid.uuid4().hex[:8]}"
        definition = WorkflowDefinition(
            workflow_id=test_workflow_id, version="v1", steps=MORNING_BRIEFING_V1.steps
        )
        await pool.execute(
            "INSERT INTO workflow_definitions (workflow_id, version, steps) VALUES ($1, $2, $3)",
            definition.workflow_id,
            definition.version,
            "[]",  # steps column is informational for this test; the controller holds the real shape
        )

        repo = AsyncpgWorkflowRepository(pool)
        runtimes = {
            "calendar_event": _FakeRuntime(RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload="3 events")),
            "weather_get": _FakeRuntime(RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload="sunny")),
            "task_context_manage": _FakeRuntime(RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload="2 tasks")),
        }
        controller = WorkflowController(repo, runtimes)

        execution_id = await controller.start(definition)
        await controller.run_to_quiescence(execution_id, definition)

        execution = await repo.get_execution(execution_id)
        assert execution.status == WorkflowStatus.COMPLETED

        calendar_step = await repo.get_step(execution_id, "calendar")
        assert calendar_step.state == LifecycleState.VERIFIED
        assert calendar_step.result == "3 events"

        # Simulate a real process restart: a brand-new repository instance
        # (and brand-new controller) backed by the SAME durable postgres
        # rows - nothing carried over in-process.
        fresh_repo = AsyncpgWorkflowRepository(pool)
        fresh_controller = WorkflowController(fresh_repo, runtimes)
        recovered_execution = await fresh_repo.get_execution(execution_id)
        assert recovered_execution.status == WorkflowStatus.COMPLETED
        recovered_calendar_step = await fresh_repo.get_step(execution_id, "calendar")
        assert recovered_calendar_step.result == "3 events"
        assert recovered_calendar_step.invocation_id is not None

        # Re-running to quiescence against the recovered state must not
        # re-dispatch an already-verified step.
        dispatch_count_before = runtimes["calendar_event"].dispatch_count
        await fresh_controller.run_to_quiescence(execution_id, definition)
        assert runtimes["calendar_event"].dispatch_count == dispatch_count_before

        # Gap record upsert semantics against real postgres: a repeated
        # check updates the same row (unique index on requirement_id),
        # never creates a duplicate.
        requirement_id = f"{test_workflow_id}/artifact"
        gap1 = await repo.upsert_gap(
            requirement_id,
            expected_information="x",
            resolution_condition="y",
            supporting_evidence_refs=["ref1"],
            attempted_actions=["check 1"],
        )
        gap2 = await repo.upsert_gap(
            requirement_id,
            expected_information="x",
            resolution_condition="y",
            supporting_evidence_refs=["ref2"],
            attempted_actions=["check 2"],
        )
        assert gap1.gap_id == gap2.gap_id
        assert gap2.attempted_actions == ["check 1", "check 2"]

        row_count = await pool.fetchval("SELECT count(*) FROM gap_records WHERE requirement_id = $1", requirement_id)
        assert row_count == 1  # confirmed at the database level, not just through the repository's own read path
    finally:
        # Clean up this test's own rows - never touches any other data.
        await pool.execute("DELETE FROM gap_records WHERE requirement_id LIKE $1", f"{test_workflow_id}%")
        await pool.execute("DELETE FROM workflow_steps WHERE execution_id IN (SELECT execution_id FROM workflow_executions WHERE workflow_id = $1)", test_workflow_id)
        await pool.execute("DELETE FROM workflow_executions WHERE workflow_id = $1", test_workflow_id)
        await pool.execute("DELETE FROM workflow_definitions WHERE workflow_id = $1", test_workflow_id)
        await pool.close()
