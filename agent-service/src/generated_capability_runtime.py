"""POC 2, steps 6-7: ties static validation, sandbox execution, and
authorization together for one PROMOTED capability record - the
end-to-end path "generate -> validate -> promote -> execute" that the
earlier, separately-proven pieces (static_contract_validator.py,
sandbox_runtime.py, sandbox_authorization.py,
generated_capability_pipeline.py) were each built and tested in
isolation to support. This module makes no new architectural decision;
it only sequences the existing ones in the one order that matters:
static validation already happened at propose() time (recorded on the
record itself), the sandbox executes, and authorization evaluates the
result - and ANY of the three finding a problem is enough to reject the
whole execution, never a majority vote.

Still not wired into workflow_controller.py - POC 1's controller remains
frozen. This is what a generated capability's CapabilityRuntime would
delegate to, standalone.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .generated_capability_pipeline import GeneratedCapabilityRecord
from .sandbox_authorization import InvocationGrant, Violation, evaluate_capability_requests, evaluate_sandbox_claims
from .sandbox_runtime import SandboxResult, run_in_sandbox


@dataclass
class ExecutionOutcome:
    accepted: bool
    result: Any = None
    violations: tuple[Violation, ...] = ()
    protocol_error: str | None = None
    timed_out: bool = False


async def execute_promoted_capability(
    record: GeneratedCapabilityRecord, args: dict[str, Any], grant: InvocationGrant,
) -> ExecutionOutcome:
    """Fails closed at every stage - a record that isn't 'promoted' is
    never executed at all, regardless of how it validated earlier;
    anything the sandbox or authorization layer flags rejects the WHOLE
    execution, never just the part that found the problem."""
    if record.status != "promoted":
        return ExecutionOutcome(accepted=False, protocol_error=f"capability status is '{record.status}', not 'promoted' - refusing to execute")

    sandbox_result: SandboxResult = await run_in_sandbox(record.code, args)

    if sandbox_result.timed_out:
        return ExecutionOutcome(accepted=False, timed_out=True)
    if sandbox_result.protocol_error:
        return ExecutionOutcome(accepted=False, protocol_error=sandbox_result.protocol_error)
    if sandbox_result.error:
        # The generated code itself raised/failed - not a security
        # violation, just a failed execution. Still not "accepted" as a
        # usable result, but distinct from the violation cases below.
        return ExecutionOutcome(accepted=False, protocol_error=sandbox_result.error)

    violations = list(evaluate_capability_requests(grant, sandbox_result.capability_requests))
    violations.extend(evaluate_sandbox_claims(grant, sandbox_result))
    if violations:
        return ExecutionOutcome(accepted=False, violations=tuple(violations))

    return ExecutionOutcome(accepted=True, result=sandbox_result.result)
