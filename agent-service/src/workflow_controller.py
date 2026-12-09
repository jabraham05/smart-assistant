"""POC 1: minimal declarative-workflow controller slice.

Implements exactly what docs/poc1-declarative-workflow-implementation-plan.md
scopes - the lifecycle state machine (required -> attempted -> dispatch_intent
-> dispatched -> completed -> verified), the runtime invocation protocol's
dedup guarantee (query-by-invocation-id before ever re-dispatching), the
persistent gap model, and parallel-step independence. No workflow-specific
logic: WorkflowController never branches on a workflow_id or step_id by name
anywhere below - everything it does is driven by the declarative
WorkflowDefinition and the CapabilityRuntime protocol.

Deliberately NOT here (per the plan's explicit non-goals): no interface onto
evidence_registry.py (frozen), no change to safety_net.py/retry/usage_limits,
no real approval-UI flow, no autonomy-engine-initiated execution, no generated
executable capabilities. Persistence below is defined against an abstract
WorkflowRepository so these can be unit-tested without a live postgres -
postgres/init/37-create-workflow-tables.sql defines the real schema this
repository interface is meant to be backed by; wiring an asyncpg-backed
implementation is a following, separable step, not required to validate the
controller logic itself.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Callable, Protocol


class LifecycleState(str, Enum):
    REQUIRED = "required"
    ATTEMPTED = "attempted"
    DISPATCH_INTENT = "dispatch_intent"
    DISPATCHED = "dispatched"
    COMPLETED = "completed"
    VERIFIED = "verified"


class WorkflowStatus(str, Enum):
    RUNNING = "running"
    BLOCKED = "blocked"
    AWAITING_RECONCILIATION = "awaiting_reconciliation"
    AWAITING_APPROVAL = "awaiting_approval"
    FAILED = "failed"
    COMPLETED = "completed"
    CANCELLED = "cancelled"


class VerificationOutcome(str, Enum):
    SUCCESS = "success"
    FAILURE = "failure"
    UNKNOWN = "unknown"


class DispatchPolicy(str, Enum):
    """What's safe to do when a dispatch's outcome is ambiguous (status()
    returns None after a send may already have happened), per operation
    class - never a controller-wide default, since the right answer
    genuinely differs by what the operation itself and its runtime can
    guarantee."""

    # Repeating a read has no duplication risk - safe to resend under the
    # operation's own contract regardless of runtime dedup support.
    READ_ONLY_REPEAT_SAFE = "read_only_repeat_safe"
    # The runtime (or a ledger wrapping it) can answer status(invocation_id)
    # authoritatively - safe to resend, since a duplicate send is caught.
    SIDE_EFFECTING_RUNTIME_DEDUP = "side_effecting_runtime_dedup"
    # No runtime dedup and no reconciliation path - must never be resent
    # once a send may have happened; stays unknown until a human or a
    # separate reconciliation mechanism resolves it.
    SIDE_EFFECTING_NO_DEDUP = "side_effecting_no_dedup"
    # No runtime dedup, but a downstream system can be queried for the
    # operation's actual outcome independently (e.g. an external task ID).
    SIDE_EFFECTING_EXTERNAL_RECONCILIATION = "side_effecting_external_reconciliation"


# --- Declarative workflow definition -----------------------------------


@dataclass(frozen=True)
class StepDefinition:
    step_id: str
    capability_id: str
    operation_id: str
    contract_version: str = "v1"
    depends_on: tuple[str, ...] = ()
    args: dict[str, Any] = field(default_factory=dict)
    # Defaults conservatively - a step must opt INTO a weaker guarantee by
    # declaring it, never fall into one by omission.
    dispatch_policy: DispatchPolicy = DispatchPolicy.SIDE_EFFECTING_NO_DEDUP


@dataclass(frozen=True)
class WorkflowDefinition:
    workflow_id: str
    version: str
    steps: tuple[StepDefinition, ...]


# --- Durable records -----------------------------------------------------


@dataclass
class StepRecord:
    execution_id: str
    step_id: str
    capability_id: str
    operation_id: str
    contract_version: str
    state: LifecycleState = LifecycleState.REQUIRED
    invocation_id: str | None = None
    external_task_id: str | None = None
    # Durable - set True the moment dispatch() is actually called, BEFORE
    # the call, so a crash during the call still leaves this persisted.
    # This is what lets the controller tell "never sent" apart from
    # "sent, outcome unknown" on recovery, independent of whether the
    # runtime itself can answer that question.
    send_attempted: bool = False
    verification_outcome: VerificationOutcome | None = None
    result: Any = None
    error: str | None = None


@dataclass
class WorkflowExecution:
    execution_id: str
    workflow_id: str
    definition_version: str
    status: WorkflowStatus = WorkflowStatus.RUNNING


@dataclass
class GapRecord:
    gap_id: str
    requirement_id: str
    supporting_evidence_refs: list[str] = field(default_factory=list)
    expected_information: str = ""
    attempted_actions: list[str] = field(default_factory=list)
    resolution_condition: str = ""
    status: str = "open"


class WorkflowRepository(Protocol):
    """Durable storage interface - async throughout, so a real asyncpg-
    backed implementation (workflow_repository_pg.py's
    AsyncpgWorkflowRepository) and the in-memory one below satisfy exactly
    the same shape and the controller's own code never changes based on
    which one backs it. postgres/init/37-create-workflow-tables.sql defines
    the real schema AsyncpgWorkflowRepository is backed by."""

    async def create_execution(self, workflow_id: str, version: str) -> WorkflowExecution: ...
    async def get_execution(self, execution_id: str) -> WorkflowExecution: ...
    async def save_execution(self, execution: WorkflowExecution) -> None: ...
    async def init_step(self, execution_id: str, step_def: StepDefinition) -> StepRecord: ...
    async def get_step(self, execution_id: str, step_id: str) -> StepRecord: ...
    async def save_step(self, step: StepRecord) -> None: ...
    async def all_steps(self, execution_id: str) -> list[StepRecord]: ...
    async def upsert_gap(self, requirement_id: str, **fields: Any) -> GapRecord: ...
    async def get_gap(self, requirement_id: str) -> GapRecord | None: ...


class InMemoryWorkflowRepository:
    """Reference implementation used by tests and by the crash/recovery
    harness (a fresh InMemoryWorkflowRepository simulates 'process restart
    with only what was durably persisted' when the test only copies over
    what was explicitly saved before the simulated kill). Methods are
    async for interface parity with AsyncpgWorkflowRepository even though
    nothing here actually awaits I/O."""

    def __init__(self) -> None:
        self._executions: dict[str, WorkflowExecution] = {}
        self._steps: dict[tuple[str, str], StepRecord] = {}
        self._gaps: dict[str, GapRecord] = {}

    async def create_execution(self, workflow_id: str, version: str) -> WorkflowExecution:
        execution = WorkflowExecution(
            execution_id=str(uuid.uuid4()), workflow_id=workflow_id, definition_version=version
        )
        self._executions[execution.execution_id] = execution
        return execution

    async def get_execution(self, execution_id: str) -> WorkflowExecution:
        return self._executions[execution_id]

    async def save_execution(self, execution: WorkflowExecution) -> None:
        self._executions[execution.execution_id] = execution

    async def init_step(self, execution_id: str, step_def: StepDefinition) -> StepRecord:
        step = StepRecord(
            execution_id=execution_id,
            step_id=step_def.step_id,
            capability_id=step_def.capability_id,
            operation_id=step_def.operation_id,
            contract_version=step_def.contract_version,
        )
        self._steps[(execution_id, step_def.step_id)] = step
        return step

    async def get_step(self, execution_id: str, step_id: str) -> StepRecord:
        return self._steps[(execution_id, step_id)]

    async def save_step(self, step: StepRecord) -> None:
        self._steps[(step.execution_id, step.step_id)] = step

    async def all_steps(self, execution_id: str) -> list[StepRecord]:
        return [s for (eid, _sid), s in self._steps.items() if eid == execution_id]

    async def upsert_gap(self, requirement_id: str, **fields: Any) -> GapRecord:
        existing = self._gaps.get(requirement_id)
        if existing is None:
            gap = GapRecord(gap_id=str(uuid.uuid4()), requirement_id=requirement_id, **fields)
            self._gaps[requirement_id] = gap
            return gap
        for key, value in fields.items():
            if key == "attempted_actions":
                existing.attempted_actions.extend(value)
            elif key == "supporting_evidence_refs":
                existing.supporting_evidence_refs = value
            else:
                setattr(existing, key, value)
        return existing

    async def get_gap(self, requirement_id: str) -> GapRecord | None:
        return self._gaps.get(requirement_id)


# --- Capability runtime protocol (the dispatch-dedup guarantee) ---------


@dataclass
class RuntimeResult:
    outcome: VerificationOutcome
    payload: Any = None
    external_task_id: str | None = None


class CapabilityRuntime(Protocol):
    """One runtime invocation protocol requirement per the design doc:
    dispatch() must be idempotent on invocation_id - calling it twice with
    the same invocation_id must return the existing execution's result,
    never start a second execution. status() must answer "what happened to
    this invocation_id" independent of whether dispatch()'s own caller ever
    received its response."""

    async def dispatch(self, invocation_id: str, operation_id: str, args: dict[str, Any]) -> RuntimeResult: ...
    async def status(self, invocation_id: str) -> RuntimeResult | None: ...


# --- Controller ------------------------------------------------------------


class UnknownCapabilityError(ValueError):
    """Raised at preflight when a workflow definition references a
    capability_id with no registered runtime - before any dispatch, per
    acceptance test 1."""


def validate_definition(definition: WorkflowDefinition, registered_capabilities: set[str]) -> None:
    for step_def in definition.steps:
        if step_def.capability_id not in registered_capabilities:
            raise UnknownCapabilityError(
                f"workflow {definition.workflow_id!r} step {step_def.step_id!r} references unregistered "
                f"capability {step_def.capability_id!r}"
            )
        unknown_deps = [d for d in step_def.depends_on if d not in {s.step_id for s in definition.steps}]
        if unknown_deps:
            raise UnknownCapabilityError(
                f"workflow {definition.workflow_id!r} step {step_def.step_id!r} depends on unknown step(s) "
                f"{unknown_deps!r}"
            )


class WorkflowController:
    """Owns lifecycle state transitions and gap tracking. Never branches on
    a specific workflow_id or step_id - only on the declarative
    WorkflowDefinition/StepDefinition passed in, and on each step's own
    current LifecycleState. This is the concrete test of "zero
    workflow-specific logic in the controller.\""""

    def __init__(
        self,
        repo: WorkflowRepository,
        runtimes: dict[str, CapabilityRuntime],
        is_authorized: Callable[[str, str], bool] | None = None,
    ) -> None:
        self._repo = repo
        self._runtimes = runtimes
        # dispatch-time permission check (capability_id, operation_id) -> bool.
        # Checked again immediately before each send, not only once at
        # preflight - a workflow valid at preflight is not treated as valid
        # for its full duration (acceptance test 2).
        self._is_authorized = is_authorized or (lambda _cap, _op: True)

    async def start(self, definition: WorkflowDefinition) -> str:
        execution = await self._repo.create_execution(definition.workflow_id, definition.version)
        for step_def in definition.steps:
            await self._repo.init_step(execution.execution_id, step_def)
        return execution.execution_id

    async def _ready_steps(self, execution_id: str, definition: WorkflowDefinition) -> list[StepDefinition]:
        steps_by_id = {s.step_id: s for s in await self._repo.all_steps(execution_id)}
        ready = []
        for step_def in definition.steps:
            record = steps_by_id[step_def.step_id]
            if record.state in (LifecycleState.COMPLETED, LifecycleState.VERIFIED):
                continue
            deps = [steps_by_id[dep_id] for dep_id in step_def.depends_on]
            if all(d.state in (LifecycleState.COMPLETED, LifecycleState.VERIFIED) for d in deps):
                ready.append(step_def)
        return ready

    async def run_to_quiescence(self, execution_id: str, definition: WorkflowDefinition) -> None:
        """Advance every currently-ready step as far as it will go in one
        pass. Independent steps are driven in any order with no artificial
        serialization - acceptance test 3's ordering requirement. A step
        that errors leaves its own record in a terminal, correct state and
        never touches another step's record - acceptance test 3's
        parallel-independence requirement."""
        # Loop to a fixpoint within this call: a dependency satisfied by one
        # step's advance within this same pass must immediately unblock a
        # dependent step, rather than waiting for a separate external call.
        while True:
            ready = await self._ready_steps(execution_id, definition)
            progressed = False
            for step_def in ready:
                before = (await self._repo.get_step(execution_id, step_def.step_id)).state
                try:
                    await self._advance_step(execution_id, step_def)
                except Exception as exc:  # noqa: BLE001 - isolate one step's failure from the rest
                    step = await self._repo.get_step(execution_id, step_def.step_id)
                    step.state = LifecycleState.COMPLETED
                    step.verification_outcome = VerificationOutcome.UNKNOWN
                    step.error = str(exc)
                    await self._repo.save_step(step)
                after = (await self._repo.get_step(execution_id, step_def.step_id)).state
                if after != before:
                    progressed = True
            if not progressed:
                break
        await self._recompute_workflow_status(execution_id, definition)

    async def _advance_step(self, execution_id: str, step_def: StepDefinition) -> None:
        step = await self._repo.get_step(execution_id, step_def.step_id)
        runtime = self._runtimes[step_def.capability_id]

        if step.state == LifecycleState.REQUIRED:
            step.invocation_id = step.invocation_id or str(uuid.uuid4())
            step.state = LifecycleState.ATTEMPTED
            await self._repo.save_step(step)

        if step.state == LifecycleState.ATTEMPTED:
            # Durable dispatch-intent record persisted BEFORE anything is sent.
            step.state = LifecycleState.DISPATCH_INTENT
            await self._repo.save_step(step)

        if step.state == LifecycleState.DISPATCH_INTENT:
            # Dispatch-time authorization check - immediately before the
            # send, not reused from whatever preflight decided. A workflow
            # that was valid when it started is not valid for its full
            # duration merely because of that (acceptance test 2).
            if not self._is_authorized(step_def.capability_id, step_def.operation_id):
                step.state = LifecycleState.COMPLETED
                step.verification_outcome = VerificationOutcome.UNKNOWN
                step.error = f"permission revoked for {step_def.capability_id}.{step_def.operation_id} at dispatch time"
                await self._repo.save_step(step)
                return

            # Runtime invocation protocol: query before ever sending. This is
            # what makes 4a (never sent) and 4b (sent, ack lost) both safe -
            # dispatch() itself is idempotent on invocation_id regardless,
            # but checking status() first avoids even attempting a redundant
            # send when the runtime already has an answer.
            existing = await runtime.status(step.invocation_id)

            if existing is None and step.send_attempted and step_def.dispatch_policy in (
                DispatchPolicy.SIDE_EFFECTING_NO_DEDUP,
            ):
                # A send may already have happened (send_attempted was
                # persisted before the previous attempt's dispatch() call),
                # the runtime can't tell us either way (status() came back
                # None), and this operation's own policy provides no dedup
                # or external reconciliation path. Per the system-wide
                # contract that a controller can only guarantee safe
                # recovery to the extent the runtime provides durable
                # evidence of what happened: this must NOT be resent. It
                # stays ambiguous - DISPATCH_INTENT, outcome unknown -
                # rather than risk a duplicate side effect.
                step.verification_outcome = VerificationOutcome.UNKNOWN
                step.error = (
                    f"ambiguous dispatch for {step_def.capability_id}.{step_def.operation_id}: send may have "
                    "already happened, runtime provides no dedup/reconciliation for this operation's policy "
                    f"({step_def.dispatch_policy.value}) - not resending"
                )
                await self._repo.save_step(step)
                return

            if existing is not None:
                result = existing
            else:
                step.send_attempted = True
                await self._repo.save_step(step)  # durable BEFORE the call, not after
                result = await runtime.dispatch(step.invocation_id, step_def.operation_id, step_def.args)

            step.external_task_id = result.external_task_id or step.external_task_id
            if result.outcome in (VerificationOutcome.SUCCESS, VerificationOutcome.FAILURE):
                # Trust a terminal outcome returned directly by dispatch()
                # (or found via status() above) immediately - a runtime
                # with no status()-by-ID support at all (the real
                # skills-mcp shape) would otherwise never let this step
                # leave Dispatched, since there would be nothing further
                # to poll. The DISPATCHED state below is for operations
                # that are genuinely still pending after dispatch returns
                # (the async-pipeline case), not a mandatory extra round
                # trip for every operation.
                step.result = result.payload
                step.state = LifecycleState.COMPLETED
            else:
                step.state = LifecycleState.DISPATCHED
            await self._repo.save_step(step)

        if step.state == LifecycleState.DISPATCHED:
            result = await runtime.status(step.invocation_id)
            if result is not None and result.outcome in (VerificationOutcome.SUCCESS, VerificationOutcome.FAILURE):
                step.result = result.payload
                step.state = LifecycleState.COMPLETED
                await self._repo.save_step(step)
            else:
                # Outcome still unknown (e.g. async pipeline not finished) -
                # stays Dispatched. Never forced to Completed on a timeout.
                return

        if step.state == LifecycleState.COMPLETED:
            step.verification_outcome = self._verify_step(execution_id, step)
            if step.verification_outcome != VerificationOutcome.UNKNOWN:
                step.state = LifecycleState.VERIFIED
            await self._repo.save_step(step)

    def _verify_step(self, execution_id: str, step: StepRecord) -> VerificationOutcome:
        """Deliberately simple for this POC: trust the capability's own
        result unless it's explicitly None/empty. A real evidence
        evaluator (the five-question support test) is a later concern this
        POC doesn't need for read-only, single-source steps."""
        if step.error:
            return VerificationOutcome.UNKNOWN
        if step.result is None:
            return VerificationOutcome.FAILURE
        return VerificationOutcome.SUCCESS

    async def _recompute_workflow_status(self, execution_id: str, definition: WorkflowDefinition) -> None:
        execution = await self._repo.get_execution(execution_id)
        steps = await self._repo.all_steps(execution_id)
        if any(s.verification_outcome == VerificationOutcome.UNKNOWN for s in steps) or any(
            s.state == LifecycleState.DISPATCHED for s in steps
        ):
            # Either a step's own outcome is explicitly unknown, or a step
            # is still outstanding (dispatched, outcome not yet resolved) -
            # per the lifecycle, a step waiting on an external result is
            # never read as failure, only as not-yet-settled.
            execution.status = WorkflowStatus.AWAITING_RECONCILIATION
        elif all(s.state == LifecycleState.VERIFIED for s in steps):
            execution.status = WorkflowStatus.COMPLETED
        else:
            execution.status = WorkflowStatus.RUNNING
        await self._repo.save_execution(execution)

    async def record_gap(self, requirement_id: str, *, expected_information: str, resolution_condition: str,
                          evidence_ref: str, attempted_action: str) -> GapRecord:
        """Upserts - a repeated check against an already-open gap updates
        the same gap_id rather than creating a duplicate."""
        return await self._repo.upsert_gap(
            requirement_id,
            expected_information=expected_information,
            resolution_condition=resolution_condition,
            supporting_evidence_refs=[evidence_ref],
            attempted_actions=[attempted_action],
        )
