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

        # Workflow and contract versions remain pinned, independently of
        # each other, exactly as docs/poc1-declarative-workflow-implementation-plan.md
        # requires - a second definition version must never retroactively
        # change what an already-created execution/step is pinned to.
        v2_definition = WorkflowDefinition(workflow_id=test_workflow_id, version="v2", steps=MORNING_BRIEFING_V1.steps)
        await pool.execute(
            "INSERT INTO workflow_definitions (workflow_id, version, steps) VALUES ($1, $2, $3)",
            v2_definition.workflow_id, v2_definition.version, "[]",
        )
        checks.append(("execution stays pinned to its own definition_version after a v2 definition exists",
                       (await repo.get_execution(execution_id)).definition_version == "v1"))
        checks.append(("step stays pinned to its own contract_version after a v2 definition exists",
                       (await repo.get_step(execution_id, "calendar")).contract_version == "v1"))

        # Transaction behavior: a write that fails partway through a
        # transaction must not leave partial state behind - test this
        # directly against the schema rather than through the repository,
        # since the repository itself doesn't currently wrap multi-
        # statement sequences in an explicit transaction (each repository
        # method is one statement). This confirms the SCHEMA's own
        # constraints enforce atomicity, not merely that the repository's
        # Python-level logic behaves as expected.
        rollback_workflow_id = f"{test_workflow_id}_rollback"
        try:
            async with pool.acquire() as conn:
                async with conn.transaction():
                    await conn.execute(
                        "INSERT INTO workflow_definitions (workflow_id, version, steps) VALUES ($1, $2, $3)",
                        rollback_workflow_id, "v1", "[]",
                    )
                    # Force a failure partway through - FK violation (step
                    # referencing a nonexistent execution) inside the same
                    # transaction as the definition insert above.
                    await conn.execute(
                        "INSERT INTO workflow_steps (execution_id, step_id, capability_id, operation_id, contract_version) "
                        "VALUES ($1, 'bad', 'x', 'y', 'v1')",
                        uuid.uuid4(),  # a fresh execution_id that was never created - FK violation
                    )
        except asyncpg.PostgresError:
            pass
        rollback_def_count = await pool.fetchval(
            "SELECT count(*) FROM workflow_definitions WHERE workflow_id = $1", rollback_workflow_id
        )
        checks.append(("a failed multi-statement transaction leaves no partial state (definition insert rolled back too)",
                       rollback_def_count == 0))
        await pool.execute("DELETE FROM workflow_definitions WHERE workflow_id = $1", rollback_workflow_id)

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

        # Database state survives closing and reopening the connection
        # pool entirely - the closest this script can get to simulating an
        # actual process restart without a second process.
        await pool.close()
        pool = await asyncpg.create_pool(
            host=os.environ.get("POSTGRES_HOST", "postgres"),
            port=int(os.environ.get("POSTGRES_PORT", "5432")),
            database=os.environ.get("EVENTS_DB_NAME", "events"),
            user=os.environ.get("POSTGRES_USER", "assistant"),
            password=os.environ["POSTGRES_PASSWORD"],
        )
        reopened_repo = AsyncpgWorkflowRepository(pool)
        post_reopen_execution = await reopened_repo.get_execution(execution_id)
        checks.append(("execution status survives a closed and reopened connection pool",
                       post_reopen_execution.status == WorkflowStatus.COMPLETED))
        post_reopen_gap = await reopened_repo.get_gap(requirement_id)
        checks.append(("gap record survives a closed and reopened connection pool",
                       post_reopen_gap is not None and post_reopen_gap.gap_id == gap1.gap_id))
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
