"""POC 2, step 5: tests for generated_capability_pipeline.py against the
deterministic FakeCodeGenerator - proving the pipeline's own logic
(validation, versioning, provenance, promotion, rollback) independent of
any real code-generation backend, same discipline POC 1 used for its
controller before wiring a real repository."""

from __future__ import annotations

from src.generated_capability_pipeline import (
    CapabilityGenerationPipeline,
    FakeCodeGenerator,
    GenerationRequest,
    InMemoryGeneratedCapabilityRepository,
)
from src.static_contract_validator import DeclaredContract


class _NonCompliantGenerator:
    """Declares a contract its own code violates - e.g. a generator bug,
    or a later real backend that hallucinated a contract. Proves
    rejection happens even though generation itself "succeeded"."""

    name = "non_compliant_generator_v1"

    def generate(self, request):
        code = "import socket\ndef run(args):\n    return 1\n"  # socket not declared
        contract = DeclaredContract(capability_id="generated_bad", operation_id="run")
        return code, contract


async def test_propose_against_the_fake_generator_produces_a_validated_record_with_provenance():
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(FakeCodeGenerator(), repo)
    request = GenerationRequest(requested_by="user:jabraham05", description="double a number")

    record = await pipeline.propose(request)

    assert record.status == "validated"
    assert record.static_violations == ()
    assert record.requested_by == "user:jabraham05"
    assert record.description == "double a number"
    assert record.generator_name == "fake_code_generator_v1"
    assert record.generated_at  # non-empty - traced to a point in time
    assert record.version == "v1"


async def test_a_contract_violated_by_its_own_code_is_rejected_not_silently_promoted():
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(_NonCompliantGenerator(), repo)
    request = GenerationRequest(requested_by="user:jabraham05", description="whatever this generator makes")

    record = await pipeline.propose(request)

    assert record.status == "rejected"
    assert len(record.static_violations) >= 1
    assert "socket" in record.static_violations[0]
    # The rejected record is still persisted - part of the provenance
    # trail, not discarded just because it failed.
    stored = await repo.get(record.capability_id, record.version)
    assert stored is not None
    assert stored.status == "rejected"


async def test_regenerating_the_same_capability_creates_a_new_version_never_mutates_the_old_one():
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(FakeCodeGenerator(), repo)
    request = GenerationRequest(requested_by="user:jabraham05", description="double a number")

    v1 = await pipeline.propose(request)
    v2 = await pipeline.propose(request)  # same generator, same capability_id - a "regeneration"

    assert v1.version == "v1"
    assert v2.version == "v2"
    # v1's own record, re-fetched, is untouched by v2 having been created.
    stored_v1 = await repo.get(v1.capability_id, "v1")
    assert stored_v1.status == "validated"
    assert stored_v1.version == "v1"


async def test_only_a_validated_record_can_be_promoted():
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(_NonCompliantGenerator(), repo)
    rejected = await pipeline.propose(GenerationRequest(requested_by="user:x", description="d"))

    try:
        await pipeline.promote(rejected.capability_id, rejected.version)
        assert False, "promoting a rejected record must raise"
    except ValueError as exc:
        assert "rejected" in str(exc)


async def test_promotion_is_a_distinct_explicit_step_separate_from_validation():
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(FakeCodeGenerator(), repo)
    validated = await pipeline.propose(GenerationRequest(requested_by="user:x", description="d"))
    assert validated.status == "validated"  # NOT promoted just by passing validation

    promoted = await pipeline.promote(validated.capability_id, validated.version)
    assert promoted.status == "promoted"


async def test_retiring_a_promoted_version_preserves_its_record_rather_than_deleting_it():
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(FakeCodeGenerator(), repo)
    validated = await pipeline.propose(GenerationRequest(requested_by="user:x", description="d"))
    await pipeline.promote(validated.capability_id, validated.version)

    retired = await pipeline.retire(validated.capability_id, validated.version)
    assert retired.status == "retired"
    # The record itself - code, contract, provenance - is untouched.
    assert retired.code == validated.code
    assert retired.requested_by == validated.requested_by


async def test_cannot_retire_a_version_that_was_never_promoted():
    repo = InMemoryGeneratedCapabilityRepository()
    pipeline = CapabilityGenerationPipeline(FakeCodeGenerator(), repo)
    validated = await pipeline.propose(GenerationRequest(requested_by="user:x", description="d"))

    try:
        await pipeline.retire(validated.capability_id, validated.version)
        assert False, "retiring a non-promoted record must raise"
    except ValueError as exc:
        assert "validated" in str(exc)
