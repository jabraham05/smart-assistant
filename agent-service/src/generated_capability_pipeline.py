"""POC 2, step 5 ("Build generation and provenance"): the minimal
pipeline from "a capability was requested" to "a validated, versioned,
provenance-tracked record, not yet promoted for the controller to
dispatch." Same "controller logic first, then real backend" discipline
POC 1 used for its repository: proven here against a deterministic fake
generator (FakeCodeGenerator) before any real code-generation backend
(an LLM call, Growth-engine-initiated or otherwise) is wired in - that
wiring is explicitly out of scope for this POC
(docs/poc2-generated-executable-capability-plan.md's "No code generation
design here").

This module makes NO execution or authorization decision - it only
decides whether a generated capability's code is *validated* (passes
static_contract_validator.py) and *promotable* (an explicit, separate,
human-gated step). Running a validated capability is sandbox_runtime.py
and sandbox_authorization.py's job, not this module's.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Protocol

from .static_contract_validator import DeclaredContract, validate_static_contract


@dataclass(frozen=True)
class GenerationRequest:
    """Provenance starts here - what requested this, not just that code
    exists. requested_by is a caller identity established outside this
    module (same discipline as sandbox_authorization.py's invocation
    identity), never a field the generator itself gets to set."""

    requested_by: str
    description: str


@dataclass
class GeneratedCapabilityRecord:
    capability_id: str
    version: str
    code: str
    contract: DeclaredContract
    requested_by: str
    description: str
    generator_name: str
    generated_at: str  # ISO-8601 UTC - set once, at creation, never touched again
    # proposed -> validated -> promoted, or -> rejected at validation,
    # or promoted -> retired. Never REVERSES "rejected" into "validated"
    # for the SAME version - a fix means a new version, not an edit.
    status: str = "proposed"
    static_violations: tuple[str, ...] = field(default_factory=tuple)


class CodeGenerator(Protocol):
    """What actually writes the code and declares its contract is
    explicitly out of scope for this POC (see module docstring) - this
    Protocol is only the seam a real generator would plug into later,
    exercised here against a fixed fake."""

    name: str

    def generate(self, request: GenerationRequest) -> tuple[str, DeclaredContract]: ...


class FakeCodeGenerator:
    """Deterministic stand-in - always returns the same minimal, known-
    safe example capability (per the POC's own requirement #1: "simple
    and low-risk by itself, the point is proving the pipeline"). Proves
    the PIPELINE's logic (validation, versioning, provenance, promotion)
    independent of whether any real generation backend exists yet."""

    name = "fake_code_generator_v1"

    def generate(self, request: GenerationRequest) -> tuple[str, DeclaredContract]:
        code = "def run(args):\n    return {'doubled': args.get('n', 0) * 2}\n"
        contract = DeclaredContract(
            capability_id="generated_double_number",
            operation_id="run",
            allowed_imports=frozenset(),
            allowed_requests=frozenset(),
        )
        return code, contract


class GeneratedCapabilityRepository(Protocol):
    async def save(self, record: GeneratedCapabilityRecord) -> None: ...
    async def get(self, capability_id: str, version: str) -> GeneratedCapabilityRecord | None: ...
    async def all_versions(self, capability_id: str) -> list[GeneratedCapabilityRecord]: ...


class InMemoryGeneratedCapabilityRepository:
    def __init__(self) -> None:
        self._records: dict[tuple[str, str], GeneratedCapabilityRecord] = {}

    async def save(self, record: GeneratedCapabilityRecord) -> None:
        key = (record.capability_id, record.version)
        existing = self._records.get(key)
        if existing is not None and existing.code != record.code:
            # Immutable versions: a version already recorded with
            # different code is never silently overwritten - a change
            # to the code is a NEW version, by construction of how
            # propose() below mints version strings, so reaching this
            # would mean something tried to mutate history directly.
            raise ValueError(f"version {record.version} of {record.capability_id} already exists with different code - versions are immutable")
        self._records[key] = record

    async def get(self, capability_id: str, version: str) -> GeneratedCapabilityRecord | None:
        return self._records.get((capability_id, version))

    async def all_versions(self, capability_id: str) -> list[GeneratedCapabilityRecord]:
        return [r for (cid, _), r in self._records.items() if cid == capability_id]


class CapabilityGenerationPipeline:
    def __init__(self, generator: CodeGenerator, repo: GeneratedCapabilityRepository) -> None:
        self._generator = generator
        self._repo = repo

    async def propose(self, request: GenerationRequest) -> GeneratedCapabilityRecord:
        """Generates, validates, and persists exactly one new version.
        Never promotes - see promote() below, a distinct, later,
        explicit step. A rejected record is still saved, not discarded -
        a rejected proposal is itself part of the provenance trail."""
        code, contract = self._generator.generate(request)
        violations = validate_static_contract(code, contract)

        existing_versions = await self._repo.all_versions(contract.capability_id)
        version = f"v{len(existing_versions) + 1}"

        record = GeneratedCapabilityRecord(
            capability_id=contract.capability_id,
            version=version,
            code=code,
            contract=contract,
            requested_by=request.requested_by,
            description=request.description,
            generator_name=self._generator.name,
            generated_at=datetime.now(timezone.utc).isoformat(),
            status="rejected" if violations else "validated",
            static_violations=tuple(v.reason for v in violations),
        )
        await self._repo.save(record)
        return record

    async def promote(self, capability_id: str, version: str) -> GeneratedCapabilityRecord:
        """The distinct, explicit, human-gated step - passing static
        validation is necessary but not sufficient. Only a 'validated'
        record may be promoted; there is no path from 'rejected' or
        'proposed' straight to 'promoted'."""
        record = await self._repo.get(capability_id, version)
        if record is None:
            raise ValueError(f"no such capability version: {capability_id}/{version}")
        if record.status != "validated":
            raise ValueError(f"cannot promote {capability_id}/{version} - status is '{record.status}', not 'validated'")
        record.status = "promoted"
        await self._repo.save(record)
        return record

    async def retire(self, capability_id: str, version: str) -> GeneratedCapabilityRecord:
        """Rollback: demotes a promoted version back out of availability
        WITHOUT deleting or altering its record - any already-completed
        execution that used this version still has an intact, unmodified
        record to point back to, consistent with POC 1's own
        contract-version dispatch boundary."""
        record = await self._repo.get(capability_id, version)
        if record is None:
            raise ValueError(f"no such capability version: {capability_id}/{version}")
        if record.status != "promoted":
            raise ValueError(f"cannot retire {capability_id}/{version} - status is '{record.status}', not 'promoted'")
        record.status = "retired"
        await self._repo.save(record)
        return record
