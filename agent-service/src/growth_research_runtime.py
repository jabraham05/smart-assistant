"""Wires the deep_research workflow's `submit` step
(src/workflow_definitions.py's DEEP_RESEARCH_V1) to the real Growth
research-request path, through the invocation ledger
(src/invocation_ledger.py), closing the integration gap recorded in
docs/poc1-declarative-workflow-implementation-plan.md.

The underlying call here is the exact same pair of calls
src/growth_routes.py's `POST /growth/research-requests` route makes
(growth_db.record_observation then promote_observation_opportunity) -
not a second HTTP hop back into agent-service's own process, since
nothing else in this codebase makes an agent-service-to-itself HTTP
call and introducing one here would add a needless network dependency
for no behavioral difference. skills-mcp's growth_research_request tool
reaches this same code by calling that HTTP route from OUTSIDE the
process; this module is agent-service's own internal path to it, which
is what the workflow controller (itself running inside agent-service)
uses.

Durability of the opportunity ID as external_task_id: once
dispatch_growth_research_request() returns, LedgeredCapabilityRuntime
has already called ledger.record_dispatched(invocation_id,
external_task_id) before returning to the controller
(invocation_ledger.py's dispatch()), and the controller persists
step.external_task_id immediately after (workflow_controller.py's
DISPATCH_INTENT handling). So the opportunity ID is durable in TWO
places tied to the same invocation_id: the ledger row and the workflow
step row - either can recover it if the other is ever lost.
"""

from __future__ import annotations

from typing import Any

from . import growth_db
from .config import Config
from .invocation_ledger import InvocationLedger, LedgeredCapabilityRuntime
from .workflow_controller import CapabilityRuntime, RuntimeResult, VerificationOutcome


async def dispatch_growth_research_request(config: Config, operation_id: str, args: dict[str, Any]) -> RuntimeResult:
    """The real one-shot call, with NO dedup awareness of its own - exactly
    like the real skills-mcp/growth_routes.py path. LedgeredCapabilityRuntime
    is what supplies the missing dedup guarantee around this."""
    topic = str(args.get("topic") or "").strip()
    if not topic:
        return RuntimeResult(outcome=VerificationOutcome.FAILURE, payload={"error": "topic is required"})

    opportunity_id = await growth_db.record_observation(
        config,
        "explicit_research_request",
        topic[:200],
        topic[:200],
        {"request": topic[:2000], "explicitUserRequest": True},
        session_id=str(args.get("sessionId") or "") or None,
        category="knowledge",
        auto_promote=False,
    )
    if opportunity_id is None:
        return RuntimeResult(outcome=VerificationOutcome.FAILURE, payload={"error": "Growth could not record the request"})

    await growth_db.promote_observation_opportunity(config, opportunity_id)
    return RuntimeResult(
        outcome=VerificationOutcome.SUCCESS,
        payload={"accepted": True, "opportunityId": opportunity_id, "status": "planning"},
        external_task_id=str(opportunity_id),
    )


def build_growth_research_runtime(config: Config, ledger: InvocationLedger) -> CapabilityRuntime:
    """The runtime to register for the 'growth_research_request' capability
    in a real WorkflowController - DEEP_RESEARCH_V1's `submit` step is
    declared DispatchPolicy.SIDE_EFFECTING_RUNTIME_DEDUP explicitly on the
    condition that it's wired to exactly this, not a plain unwrapped call."""

    async def _call(operation_id: str, args: dict[str, Any]) -> RuntimeResult:
        return await dispatch_growth_research_request(config, operation_id, args)

    return LedgeredCapabilityRuntime(ledger, "growth_research_request", _call)
