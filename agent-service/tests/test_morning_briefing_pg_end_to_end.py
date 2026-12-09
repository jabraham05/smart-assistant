"""POC 1 integration phase, part 4: morning_briefing's three independent,
read-only steps run end-to-end against the real postgres-backed workflow
repository. Distinct claim from test_deep_research_pg_end_to_end.py (that
one demonstrates durable side-effect dispatch recovery through the
ledger); this one demonstrates real PostgreSQL orchestration of
independent steps - no new controller behavior, just the existing
generic controller exercised against a real database instead of fakes."""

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
    def __init__(self, result: RuntimeResult | None = None, raises: bool = False):
        self._result = result
        self._raises = raises
        self.dispatch_count = 0
        self.accepted: dict[str, RuntimeResult] = {}

    async def dispatch(self, invocation_id, operation_id, args):
        self.dispatch_count += 1
        if self._raises:
            raise RuntimeError("weather service unavailable")
        self.accepted[invocation_id] = self._result
        return self._result

    async def status(self, invocation_id):
        return self.accepted.get(invocation_id)


async def test_morning_briefing_runs_independent_steps_through_real_postgres(monkeypatch):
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
    test_workflow_id = f"poc1_morning_briefing_pg_test_{uuid.uuid4().hex[:8]}"
    try:
        definition = WorkflowDefinition(workflow_id=test_workflow_id, version="v1", steps=MORNING_BRIEFING_V1.steps)
        await pool.execute(
            "INSERT INTO workflow_definitions (workflow_id, version, steps) VALUES ($1, $2, $3)",
            definition.workflow_id, definition.version, "[]",
        )

        repo = AsyncpgWorkflowRepository(pool)
        # weather_get is made to fail (raises) - calendar_event and
        # task_context_manage succeed. All three are independent (no
        # depends_on between them in MORNING_BRIEFING_V1), so none of
        # them waits on another before the controller attempts it.
        runtimes = {
            "calendar_event": _FakeRuntime(RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload="3 events")),
            "weather_get": _FakeRuntime(raises=True),
            "task_context_manage": _FakeRuntime(RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload="2 tasks")),
        }
        controller = WorkflowController(repo, runtimes)

        execution_id = await controller.start(definition)
        await controller.run_to_quiescence(execution_id, definition)

        # 1 & 2: all three ready steps were attempted in this one pass,
        # with no ordering dependency among them - each runtime was
        # reached exactly once, none waited on another to be attempted.
        assert runtimes["calendar_event"].dispatch_count == 1
        assert runtimes["weather_get"].dispatch_count == 1
        assert runtimes["task_context_manage"].dispatch_count == 1

        # 3: each step's lifecycle and result, independently persisted in
        # postgres - read directly at the database level, not just
        # through the repository's own read path.
        rows = await pool.fetch(
            "SELECT step_id, state, verification_outcome, result, error FROM workflow_steps WHERE execution_id = $1",
            uuid.UUID(execution_id),
        )
        by_step = {r["step_id"]: r for r in rows}
        assert by_step["calendar"]["state"] == "verified"
        assert by_step["calendar"]["verification_outcome"] == "success"
        assert by_step["tasks"]["state"] == "verified"
        assert by_step["tasks"]["verification_outcome"] == "success"

        # 4: weather's failure didn't erase or alter calendar/tasks'
        # already-persisted successful results.
        import json
        assert json.loads(by_step["calendar"]["result"]) == "3 events"
        assert json.loads(by_step["tasks"]["result"]) == "2 tasks"
        assert by_step["weather"]["state"] == "completed"  # exception path never reaches VERIFIED
        assert by_step["weather"]["verification_outcome"] == "unknown"
        assert "weather service unavailable" in by_step["weather"]["error"]

        # 5: a fresh repository/controller instance (simulated process
        # restart) recovers the execution and aggregates verification
        # outcomes correctly - weather's UNKNOWN outcome means the
        # workflow is AWAITING_RECONCILIATION overall, even though two of
        # the three steps individually succeeded. Re-running to
        # quiescence must not re-dispatch the two already-verified steps.
        fresh_repo = AsyncpgWorkflowRepository(pool)
        fresh_controller = WorkflowController(fresh_repo, runtimes)
        await fresh_controller.run_to_quiescence(execution_id, definition)

        assert runtimes["calendar_event"].dispatch_count == 1  # unchanged - not re-dispatched
        assert runtimes["task_context_manage"].dispatch_count == 1  # unchanged - not re-dispatched

        recovered_execution = await fresh_repo.get_execution(execution_id)
        assert recovered_execution.status == WorkflowStatus.AWAITING_RECONCILIATION
        recovered_calendar = await fresh_repo.get_step(execution_id, "calendar")
        assert recovered_calendar.state == LifecycleState.VERIFIED
        assert recovered_calendar.result == "3 events"
    finally:
        await pool.execute(
            "DELETE FROM workflow_steps WHERE execution_id IN (SELECT execution_id FROM workflow_executions WHERE workflow_id = $1)",
            test_workflow_id,
        )
        await pool.execute("DELETE FROM workflow_executions WHERE workflow_id = $1", test_workflow_id)
        await pool.execute("DELETE FROM workflow_definitions WHERE workflow_id = $1", test_workflow_id)
        await pool.close()
