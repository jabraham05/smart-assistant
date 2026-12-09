"""Standalone (no pytest) integration check, meant to be run with `docker
exec` inside a container that already has the real postgres credentials in
its environment - never pass-or-print the password anywhere. Exercises the
exact same real-postgres scenario as test_workflow_repository_pg.py:
persist a real workflow run, simulate a process restart with a fresh
repository instance, confirm no re-dispatch, and confirm gap upsert
semantics at the database level. Prints PASS/FAIL; exits non-zero on
failure. Deletes its own test rows (unique workflow_id) on the way out,
touches nothing else."""

from __future__ import annotations

import asyncio
import os
import sys
import uuid

import asyncpg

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


async def main() -> int:
    pool = await asyncpg.create_pool(
        host=os.environ.get("POSTGRES_HOST", "postgres"),
        port=int(os.environ.get("POSTGRES_PORT", "5432")),
        database=os.environ.get("EVENTS_DB_NAME", "events"),
        user=os.environ.get("POSTGRES_USER", "assistant"),
        password=os.environ["POSTGRES_PASSWORD"],
    )
    test_workflow_id = f"poc1_pg_integration_check_{uuid.uuid4().hex[:8]}"
    checks: list[tuple[str, bool]] = []
    try:
        definition = WorkflowDefinition(workflow_id=test_workflow_id, version="v1", steps=MORNING_BRIEFING_V1.steps)
        await pool.execute(
            "INSERT INTO workflow_definitions (workflow_id, version, steps) VALUES ($1, $2, $3)",
            definition.workflow_id, definition.version, "[]",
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
        checks.append(("workflow completed", execution.status == WorkflowStatus.COMPLETED))

        calendar_step = await repo.get_step(execution_id, "calendar")
        checks.append(("calendar step verified", calendar_step.state == LifecycleState.VERIFIED))
        checks.append(("calendar step result persisted", calendar_step.result == "3 events"))

        fresh_repo = AsyncpgWorkflowRepository(pool)
        fresh_controller = WorkflowController(fresh_repo, runtimes)
        recovered_execution = await fresh_repo.get_execution(execution_id)
        checks.append(("recovered execution status survives new repo instance", recovered_execution.status == WorkflowStatus.COMPLETED))
        recovered_calendar_step = await fresh_repo.get_step(execution_id, "calendar")
        checks.append(("recovered step result survives new repo instance", recovered_calendar_step.result == "3 events"))
        checks.append(("recovered invocation_id present", recovered_calendar_step.invocation_id is not None))

        dispatch_count_before = runtimes["calendar_event"].dispatch_count
        await fresh_controller.run_to_quiescence(execution_id, definition)
        checks.append(("no re-dispatch on recovery resume", runtimes["calendar_event"].dispatch_count == dispatch_count_before))

        requirement_id = f"{test_workflow_id}/artifact"
        gap1 = await repo.upsert_gap(
            requirement_id, expected_information="x", resolution_condition="y",
            supporting_evidence_refs=["ref1"], attempted_actions=["check 1"],
        )
        gap2 = await repo.upsert_gap(
            requirement_id, expected_information="x", resolution_condition="y",
            supporting_evidence_refs=["ref2"], attempted_actions=["check 2"],
        )
        checks.append(("gap upsert reuses same gap_id", gap1.gap_id == gap2.gap_id))
        checks.append(("gap upsert appends attempted_actions", gap2.attempted_actions == ["check 1", "check 2"]))

        row_count = await pool.fetchval("SELECT count(*) FROM gap_records WHERE requirement_id = $1", requirement_id)
        checks.append(("exactly one gap_records row at the database level", row_count == 1))
    finally:
        await pool.execute("DELETE FROM gap_records WHERE requirement_id LIKE $1", f"{test_workflow_id}%")
        await pool.execute(
            "DELETE FROM workflow_steps WHERE execution_id IN (SELECT execution_id FROM workflow_executions WHERE workflow_id = $1)",
            test_workflow_id,
        )
        await pool.execute("DELETE FROM workflow_executions WHERE workflow_id = $1", test_workflow_id)
        await pool.execute("DELETE FROM workflow_definitions WHERE workflow_id = $1", test_workflow_id)
        await pool.close()

    all_passed = True
    for name, ok in checks:
        print(("PASS" if ok else "FAIL") + f": {name}")
        all_passed = all_passed and ok
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
