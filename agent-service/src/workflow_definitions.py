"""The two POC 1 workflow definitions, per
docs/poc1-declarative-workflow-implementation-plan.md. Purely declarative -
step/capability/operation references and dependencies, nothing executable.
Composed entirely from capabilities already registered in skills-mcp today."""

from __future__ import annotations

from .workflow_controller import StepDefinition, WorkflowDefinition

MORNING_BRIEFING_V1 = WorkflowDefinition(
    workflow_id="morning_briefing",
    version="v1",
    steps=(
        StepDefinition(step_id="calendar", capability_id="calendar_event", operation_id="list"),
        StepDefinition(step_id="weather", capability_id="weather_get", operation_id="current"),
        StepDefinition(step_id="tasks", capability_id="task_context_manage", operation_id="list"),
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
        ),
        StepDefinition(
            step_id="status",
            capability_id="research_task_status",
            operation_id="check",
            depends_on=("submit",),
        ),
    ),
)
