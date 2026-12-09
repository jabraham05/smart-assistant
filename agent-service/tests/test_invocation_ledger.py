"""Tests for the invocation ledger and LedgeredCapabilityRuntime - the
recommended fix for the real skills-mcp integration gap (stateless
transport, no invocation-ID tracking of its own). Uses InMemoryInvocationLedger,
same testing philosophy as the rest of this suite - no live postgres. The
real AsyncpgInvocationLedger implements the identical atomicity contract
against postgres/init/38-create-invocation-ledger.sql's ON CONFLICT DO
NOTHING, exercised against the live database separately (see
poc1_pg_integration_check.py), not re-verified here."""

from __future__ import annotations

from src.invocation_ledger import InMemoryInvocationLedger, LedgeredCapabilityRuntime
from src.workflow_controller import RuntimeResult, VerificationOutcome


async def test_claim_is_atomic_only_the_first_caller_gets_claimed_true():
    ledger = InMemoryInvocationLedger()
    first_claimed, first_entry = await ledger.claim("inv-1", "growth_research_request", "submit", {"topic": "x"})
    second_claimed, second_entry = await ledger.claim("inv-1", "growth_research_request", "submit", {"topic": "x"})

    assert first_claimed is True
    assert second_claimed is False
    assert first_entry.invocation_id == second_entry.invocation_id == "inv-1"


async def test_ledgered_runtime_never_calls_the_wrapped_function_twice_for_the_same_id():
    ledger = InMemoryInvocationLedger()
    call_count = 0

    async def real_call(operation_id, args):
        nonlocal call_count
        call_count += 1
        return RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload="accepted", external_task_id="opp-99")

    runtime = LedgeredCapabilityRuntime(ledger, "growth_research_request", real_call)

    result1 = await runtime.dispatch("inv-1", "submit", {"topic": "x"})
    # A second dispatch() with the SAME invocation_id - simulating a resend
    # after a lost acknowledgment - must not call the wrapped function again.
    result2 = await runtime.dispatch("inv-1", "submit", {"topic": "x"})

    assert call_count == 1
    assert result1.payload == "accepted"
    assert result2.payload == "accepted"  # the original result, not a fresh call
    assert result2.external_task_id == "opp-99"


async def test_status_returns_none_for_a_never_claimed_invocation_id():
    ledger = InMemoryInvocationLedger()
    runtime = LedgeredCapabilityRuntime(ledger, "growth_research_request", lambda *_: None)
    assert await runtime.status("never-claimed") is None  # safe to dispatch, per the protocol


async def test_status_reports_unknown_for_a_claimed_but_not_yet_completed_invocation():
    """Simulates a crash between claim() and the wrapped call actually
    completing - the ledger row exists (status='claimed') but nothing
    confirms the side effect happened. Must report unknown, never
    success or failure - this is the crash-after-claim case the ledger's
    design discussion calls out explicitly."""
    ledger = InMemoryInvocationLedger()
    await ledger.claim("inv-1", "growth_research_request", "submit", {"topic": "x"})

    runtime = LedgeredCapabilityRuntime(ledger, "growth_research_request", lambda *_: None)
    result = await runtime.status("inv-1")

    assert result is not None
    assert result.outcome == VerificationOutcome.UNKNOWN


async def test_status_reports_success_once_the_wrapped_call_completed():
    ledger = InMemoryInvocationLedger()

    async def real_call(operation_id, args):
        return RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload="accepted", external_task_id="opp-1")

    runtime = LedgeredCapabilityRuntime(ledger, "growth_research_request", real_call)
    await runtime.dispatch("inv-1", "submit", {"topic": "x"})

    result = await runtime.status("inv-1")
    assert result.outcome == VerificationOutcome.SUCCESS
    assert result.payload == "accepted"
    assert result.external_task_id == "opp-1"
