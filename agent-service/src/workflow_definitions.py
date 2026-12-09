"""The two POC 1 workflow definitions, per
docs/poc1-declarative-workflow-implementation-plan.md. Purely declarative -
step/capability/operation references and dependencies, nothing executable.
Composed entirely from capabilities already registered in skills-mcp today."""

from __future__ import annotations

from .workflow_controller import DispatchPolicy, StepDefinition, WorkflowDefinition

MORNING_BRIEFING_V1 = WorkflowDefinition(
    workflow_id="morning_briefing",
    version="v1",
    steps=(
        StepDefinition(
            step_id="calendar", capability_id="calendar_event", operation_id="list",
            dispatch_policy=DispatchPolicy.READ_ONLY_REPEAT_SAFE,
        ),
        StepDefinition(
            step_id="weather", capability_id="weather_get", operation_id="current",
            dispatch_policy=DispatchPolicy.READ_ONLY_REPEAT_SAFE,
        ),
        StepDefinition(
            step_id="tasks", capability_id="task_context_manage", operation_id="list",
            dispatch_policy=DispatchPolicy.READ_ONLY_REPEAT_SAFE,
        ),
    ),
)

DEEP_RESEARCH_V1 = WorkflowDefinition(
    workflow_id="deep_research",
    version="v1",
    steps=(
        StepDefinition(
            step_id="submit",
            capability_id="growth_research_request",
            operation_id="submit",
            args={"topic": "placeholder - set per invocation"},
            # The real skills-mcp runtime has no invocation-ID tracking or
            # status-by-ID lookup of its own (see
            # docs/poc1-declarative-workflow-implementation-plan.md's
            # "Integration-phase findings"). This step's policy declares
            # SIDE_EFFECTING_RUNTIME_DEDUP on the assumption it's wired to
            # a LedgeredCapabilityRuntime (src/invocation_ledger.py), which
            # supplies the missing dedup guarantee at the runtime boundary
            # without skills-mcp itself needing to change. If this step is
            # ever wired to a plain, unwrapped HTTP call instead, this
            # policy MUST be reverted to SIDE_EFFECTING_NO_DEDUP (the
            # honest, conservative default) - declaring the stronger
            # policy here is only correct in combination with the ledger.
            dispatch_policy=DispatchPolicy.SIDE_EFFECTING_RUNTIME_DEDUP,
        ),
        StepDefinition(
            step_id="status",
            capability_id="research_task_status",
            operation_id="check",
            depends_on=("submit",),
            dispatch_policy=DispatchPolicy.READ_ONLY_REPEAT_SAFE,  # querying status is itself a safe read
        ),
    ),
)
