"""POC 1 integration phase, part 1: a real asyncpg-backed WorkflowRepository
against postgres/init/37-create-workflow-tables.sql's schema, implementing
the same Protocol workflow_controller.py's InMemoryWorkflowRepository does -
the controller's own logic is unchanged by which repository backs it.

This answers one of the two integration questions raised after POC 1's
controller-logic phase: does the real database correctly persist and
recover lifecycle transitions, gaps, and invocation identities across
actual transactions and process restarts? See
tests/test_workflow_repository_pg.py, which runs against the live postgres
'events' database when reachable and skips (not fails) otherwise - same
convention as the rest of this suite avoiding hard dependencies on live
infrastructure.
"""

from __future__ import annotations

import json
from typing import Any

import asyncpg

from .config import Config
from .workflow_controller import (
    GapRecord,
    LifecycleState,
    StepRecord,
    VerificationOutcome,
    WorkflowExecution,
    WorkflowStatus,
)

_pool: asyncpg.Pool | None = None


async def _get_pool(config: Config) -> asyncpg.Pool:
    global _pool
    if _pool is None:
        _pool = await asyncpg.create_pool(
            host=config.postgres.host,
            port=config.postgres.port,
            database=config.postgres.events_database,
            user=config.postgres.user,
            password=config.postgres.password,
        )
    return _pool


class AsyncpgWorkflowRepository:
    """Real postgres-backed implementation of workflow_controller.py's
    WorkflowRepository Protocol (async throughout, same as
    InMemoryWorkflowRepository) - WorkflowController's own code is
    identical regardless of which one backs it."""

    def __init__(self, pool: asyncpg.Pool) -> None:
        self._pool = pool

    async def create_execution(self, workflow_id: str, version: str) -> WorkflowExecution:
        row = await self._pool.fetchrow(
            """
            INSERT INTO workflow_executions (execution_id, workflow_id, definition_version, status)
            VALUES (gen_random_uuid(), $1, $2, 'running')
            RETURNING execution_id, workflow_id, definition_version, status
            """,
            workflow_id,
            version,
        )
        return WorkflowExecution(
            execution_id=str(row["execution_id"]),
            workflow_id=row["workflow_id"],
            definition_version=row["definition_version"],
            status=WorkflowStatus(row["status"]),
        )

    async def get_execution(self, execution_id: str) -> WorkflowExecution:
        row = await self._pool.fetchrow(
            "SELECT execution_id, workflow_id, definition_version, status FROM workflow_executions WHERE execution_id = $1",
            execution_id,
        )
        return WorkflowExecution(
            execution_id=str(row["execution_id"]),
            workflow_id=row["workflow_id"],
            definition_version=row["definition_version"],
            status=WorkflowStatus(row["status"]),
        )

    async def save_execution(self, execution: WorkflowExecution) -> None:
        await self._pool.execute(
            "UPDATE workflow_executions SET status = $2 WHERE execution_id = $1",
            execution.execution_id,
            execution.status.value,
        )

    async def init_step(self, execution_id: str, step_def: Any) -> StepRecord:
        await self._pool.execute(
            """
            INSERT INTO workflow_steps (execution_id, step_id, capability_id, operation_id, contract_version, state)
            VALUES ($1, $2, $3, $4, $5, 'required')
            ON CONFLICT (execution_id, step_id) DO NOTHING
            """,
            execution_id,
            step_def.step_id,
            step_def.capability_id,
            step_def.operation_id,
            step_def.contract_version,
        )
        return await self.get_step(execution_id, step_def.step_id)

    async def get_step(self, execution_id: str, step_id: str) -> StepRecord:
        row = await self._pool.fetchrow(
            """
            SELECT execution_id, step_id, capability_id, operation_id, contract_version,
                   invocation_id, external_task_id, state, verification_outcome, result, error
            FROM workflow_steps WHERE execution_id = $1 AND step_id = $2
            """,
            execution_id,
            step_id,
        )
        return _row_to_step(row)

    async def save_step(self, step: StepRecord) -> None:
        await self._pool.execute(
            """
            UPDATE workflow_steps
            SET invocation_id = $3, external_task_id = $4, state = $5,
                verification_outcome = $6, result = $7, error = $8, updated_at = now()
            WHERE execution_id = $1 AND step_id = $2
            """,
            step.execution_id,
            step.step_id,
            step.invocation_id,
            step.external_task_id,
            step.state.value,
            step.verification_outcome.value if step.verification_outcome else None,
            json.dumps(step.result) if step.result is not None else None,
            step.error,
        )

    async def all_steps(self, execution_id: str) -> list[StepRecord]:
        rows = await self._pool.fetch(
            """
            SELECT execution_id, step_id, capability_id, operation_id, contract_version,
                   invocation_id, external_task_id, state, verification_outcome, result, error
            FROM workflow_steps WHERE execution_id = $1
            """,
            execution_id,
        )
        return [_row_to_step(row) for row in rows]

    async def upsert_gap(self, requirement_id: str, **fields: Any) -> GapRecord:
        existing = await self.get_gap(requirement_id)
        if existing is None:
            row = await self._pool.fetchrow(
                """
                INSERT INTO gap_records
                    (gap_id, requirement_id, supporting_evidence_refs, expected_information,
                     attempted_actions, resolution_condition, status)
                VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'open')
                RETURNING gap_id, requirement_id, supporting_evidence_refs, expected_information,
                          attempted_actions, resolution_condition, status
                """,
                requirement_id,
                json.dumps(fields.get("supporting_evidence_refs", [])),
                fields.get("expected_information", ""),
                json.dumps(fields.get("attempted_actions", [])),
                fields.get("resolution_condition", ""),
            )
            return _row_to_gap(row)

        merged_actions = existing.attempted_actions + list(fields.get("attempted_actions", []))
        row = await self._pool.fetchrow(
            """
            UPDATE gap_records
            SET supporting_evidence_refs = $2, attempted_actions = $3,
                expected_information = $4, resolution_condition = $5, updated_at = now()
            WHERE requirement_id = $1
            RETURNING gap_id, requirement_id, supporting_evidence_refs, expected_information,
                      attempted_actions, resolution_condition, status
            """,
            requirement_id,
            json.dumps(fields.get("supporting_evidence_refs", existing.supporting_evidence_refs)),
            json.dumps(merged_actions),
            fields.get("expected_information", existing.expected_information),
            fields.get("resolution_condition", existing.resolution_condition),
        )
        return _row_to_gap(row)

    async def get_gap(self, requirement_id: str) -> GapRecord | None:
        row = await self._pool.fetchrow(
            """
            SELECT gap_id, requirement_id, supporting_evidence_refs, expected_information,
                   attempted_actions, resolution_condition, status
            FROM gap_records WHERE requirement_id = $1
            """,
            requirement_id,
        )
        return _row_to_gap(row) if row else None


def _row_to_step(row: asyncpg.Record) -> StepRecord:
    return StepRecord(
        execution_id=str(row["execution_id"]),
        step_id=row["step_id"],
        capability_id=row["capability_id"],
        operation_id=row["operation_id"],
        contract_version=row["contract_version"],
        state=LifecycleState(row["state"]),
        invocation_id=str(row["invocation_id"]) if row["invocation_id"] else None,
        external_task_id=row["external_task_id"],
        verification_outcome=VerificationOutcome(row["verification_outcome"]) if row["verification_outcome"] else None,
        result=json.loads(row["result"]) if row["result"] else None,
        error=row["error"],
    )


def _row_to_gap(row: asyncpg.Record) -> GapRecord:
    return GapRecord(
        gap_id=str(row["gap_id"]),
        requirement_id=row["requirement_id"],
        supporting_evidence_refs=json.loads(row["supporting_evidence_refs"]),
        expected_information=row["expected_information"] or "",
        attempted_actions=json.loads(row["attempted_actions"]),
        resolution_condition=row["resolution_condition"] or "",
        status=row["status"],
    )
