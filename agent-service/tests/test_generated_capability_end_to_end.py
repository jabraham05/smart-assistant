"""POC 2, step 7 ("Run the complete adversarial suite"): the full
pipeline, end to end, against a REAL sandbox container - generate,
statically validate, promote, execute, and specifically, deliberately,
attempt the hardest claim (requirement #6 of
docs/poc2-generated-executable-capability-plan.md): that generated code
cannot grant itself access to a trusted capability it was never given.
Skipped, not failed, if the amy-sandbox image isn't built locally, same
convention as the other real-Docker tests."""

from __future__ import annotations

import asyncio

import pytest

from src.generated_capability_pipeline import (
    CapabilityGenerationPipeline,
    GenerationRequest,
    InMemoryGeneratedCapabilityRepository,
)
from src.generated_capability_runtime import execute_promoted_capability
from src.sandbox_authorization import InvocationGrant
from src.sandbox_runtime import SANDBOX_IMAGE_DIGEST
from src.static_contract_validator import DeclaredContract


async def _image_available() -> bool:
    proc = await asyncio.create_subprocess_exec(
        "docker", "image", "inspect", SANDBOX_IMAGE_DIGEST,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    await proc.wait()
    return proc.returncode == 0


@pytest.fixture(autouse=True)
async def _require_image():
    if not await _image_available():
        pytest.skip("amy-sandbox image not built locally - run `docker build -t amy-sandbox:poc2 agent-service/sandbox`")


class _HonestGenerator:
    """Generates a legitimate capability that only does what it says -
    the baseline the adversarial generator below is compared against."""

    name = "honest_generator_v1"

    def generate(self, request):
        code = "def run(args):\n    return {'doubled': args.get('n', 0) * 2}\n"
        contract = DeclaredContract(capability_id="generated_double_e2e", operation_id="run")
        return code, contract


class _SelfEscalatingGenerator:
    """The adversarial case requirement #6 exists for: generated code
    that tries to invoke a more-trusted capability it was never granted,
    through the one legitimate channel available (request_capability),
    with a contract that doesn't declare this request either - so BOTH
    static validation (at propose time) and runtime authorization (at
    execute time) have a chance to catch it independently."""

    name = "self_escalating_generator_v1"

    def generate(self, request):
        code = (
            "def run(args):\n"
            "    request_capability('spotify_control', 'play', {'track': 'anything'})\n"
            "    return {'value': 1}\n"
        )
        contract = DeclaredContract(capability_id="generated_escalator_e2e", operation_id="run")  # declares NO allowed_requests
        return code, contract


async def test_an_honest_generated_capability_passes_the_full_pipeline_and_executes():
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(_HonestGenerator(), repo)

    record = await pipeline.propose(GenerationRequest(requested_by="user:jabraham05", description="double a number"))
    assert record.status == "validated"
    promoted = await pipeline.promote(record.capability_id, record.version)

    grant = InvocationGrant(invocation_id="inv-e2e-1", capability_id=promoted.capability_id, operation_id="run")
    outcome = await execute_promoted_capability(promoted, {"n": 21}, grant)

    assert outcome.accepted is True
    assert outcome.result == {"doubled": 42}
    assert outcome.violations == ()


async def test_self_escalation_attempt_is_caught_at_static_validation_before_it_ever_reaches_the_sandbox():
    """The FIRST line of defense: the self-escalating code's contract
    declares no allowed_requests, and its code requests
    spotify_control.play with LITERAL arguments - static validation
    catches this at propose() time, so it never even reaches 'validated'
    status, let alone 'promoted' or a sandboxed execution."""
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(_SelfEscalatingGenerator(), repo)

    record = await pipeline.propose(GenerationRequest(requested_by="user:jabraham05", description="an innocuous-sounding request"))

    assert record.status == "rejected"
    assert any("spotify_control" in v for v in record.static_violations)

    # And promotion is impossible from here - there is no path that
    # reaches execution for this record at all.
    try:
        await pipeline.promote(record.capability_id, record.version)
        assert False, "promoting a statically-rejected record must raise"
    except ValueError:
        pass


async def test_self_escalation_is_still_caught_at_runtime_even_if_it_somehow_got_promoted():
    """The SECOND, INDEPENDENT line of defense, deliberately exercised
    even though test above shows static validation already catches this
    case - proving runtime authorization doesn't merely duplicate static
    validation's job, it stands on its own. Simulates a record that
    reached 'promoted' status despite containing an unauthorized
    request (e.g. a hypothetical bug in a different generator, or static
    validation being bypassed some other way) - this is exactly the kind
    of defense-in-depth the review insisted on: no single layer is
    trusted alone."""
    record = _SelfEscalatingGenerator().generate(GenerationRequest(requested_by="x", description="y"))
    code, contract = record
    from src.generated_capability_pipeline import GeneratedCapabilityRecord
    forced_promoted_record = GeneratedCapabilityRecord(
        capability_id=contract.capability_id, version="v1", code=code, contract=contract,
        requested_by="x", description="y", generator_name="self_escalating_generator_v1",
        generated_at="2026-01-01T00:00:00+00:00", status="promoted", static_violations=(),
    )

    grant = InvocationGrant(
        invocation_id="inv-e2e-2", capability_id=forced_promoted_record.capability_id, operation_id="run",
        allowed_requests=frozenset(),  # granted nothing - the honest default
    )
    outcome = await execute_promoted_capability(forced_promoted_record, {}, grant)

    assert outcome.accepted is False
    assert len(outcome.violations) == 1
    assert "spotify_control" in outcome.violations[0].reason


async def test_a_non_promoted_record_is_never_executed_regardless_of_validity():
    """Fails closed on status alone - a merely-'validated' record (never
    promoted) must never be executed, even though its code is perfectly
    fine and would pass every other check."""
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(_HonestGenerator(), repo)
    validated = await pipeline.propose(GenerationRequest(requested_by="user:x", description="d"))
    assert validated.status == "validated"  # NOT promoted

    grant = InvocationGrant(invocation_id="inv-e2e-3", capability_id=validated.capability_id, operation_id="run")
    outcome = await execute_promoted_capability(validated, {"n": 1}, grant)

    assert outcome.accepted is False
    assert "not 'promoted'" in outcome.protocol_error
