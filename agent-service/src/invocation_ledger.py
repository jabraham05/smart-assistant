"""The runtime invocation ledger - the recommended fix for the integration
gap documented in docs/poc1-declarative-workflow-implementation-plan.md:
the real skills-mcp transport is stateless per request with no
invocation-ID tracking or status-by-ID lookup of its own. A stateless
transport can still be made durably idempotent by claiming the invocation
ID here, atomically, BEFORE the wrapped capability call happens - this
module is that durable claim, plus a CapabilityRuntime wrapper
(LedgeredCapabilityRuntime) that gives ANY one-shot capability call the
dedup guarantee workflow_controller.py's runtime invocation protocol
assumes, without skills-mcp itself needing to change.

Crash semantics (per the design discussion): claim() is atomic via
INSERT ... ON CONFLICT DO NOTHING - a duplicate claim attempt for the
same invocation_id finds the existing row rather than racing to insert a
second one. A row left at 'claimed' with no later update (the wrapped
call was never actually completed, whether because the process crashed
between claim() and the call, or during the call, or recording its
result) is itself the real "crash after claim, before/during dispatch"
case: LedgeredCapabilityRuntime's own status() surfaces this as `None`
(same signal as "nothing happened yet") rather than guessing either way
- the controller's existing SIDE_EFFECTING_NO_DEDUP handling is exactly
what still applies if a caller resends with a NEW invocation_id against
an unresolved claimed row; this ledger does not retry the original call
automatically, by design, since a stale 'claimed' row doesn't by itself
tell us whether the wrapped call's side effect happened.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Protocol

import asyncpg

from .workflow_controller import CapabilityRuntime, RuntimeResult, VerificationOutcome


def _hash_args(args: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(args, sort_keys=True).encode()).hexdigest()


@dataclass
class LedgerEntry:
    invocation_id: str
    capability_id: str
    operation_id: str
    args_hash: str
    status: str = "claimed"  # claimed | dispatched | completed
    external_task_id: str | None = None
    result: Any = None


class InvocationLedger(Protocol):
    """claim() must be atomic: the FIRST caller to claim a given
    invocation_id gets claimed=True (go ahead and make the call); every
    subsequent caller for that same ID gets claimed=False plus whatever
    entry already exists, win-or-lose decided by the ledger, never by the
    caller racing on its own."""

    async def claim(self, invocation_id: str, capability_id: str, operation_id: str, args: dict[str, Any]) -> tuple[bool, LedgerEntry]: ...
    async def record_dispatched(self, invocation_id: str, external_task_id: str | None) -> None: ...
    async def record_completed(self, invocation_id: str, result: Any) -> None: ...
    async def get(self, invocation_id: str) -> LedgerEntry | None: ...


class InMemoryInvocationLedger:
    """Reference implementation for tests - same atomicity contract as
    the real one (first claim wins), just backed by a dict instead of
    postgres's ON CONFLICT DO NOTHING."""

    def __init__(self) -> None:
        self._entries: dict[str, LedgerEntry] = {}

    async def claim(self, invocation_id, capability_id, operation_id, args):
        existing = self._entries.get(invocation_id)
        if existing is not None:
            return False, existing
        entry = LedgerEntry(
            invocation_id=invocation_id, capability_id=capability_id, operation_id=operation_id,
            args_hash=_hash_args(args),
        )
        self._entries[invocation_id] = entry
        return True, entry

    async def record_dispatched(self, invocation_id, external_task_id):
        entry = self._entries[invocation_id]
        entry.status = "dispatched"
        entry.external_task_id = external_task_id

    async def record_completed(self, invocation_id, result):
        entry = self._entries[invocation_id]
        entry.status = "completed"
        entry.result = result

    async def get(self, invocation_id):
        return self._entries.get(invocation_id)


class AsyncpgInvocationLedger:
    """Real implementation against postgres/init/38-create-invocation-ledger.sql."""

    def __init__(self, pool: asyncpg.Pool) -> None:
        self._pool = pool

    async def claim(self, invocation_id, capability_id, operation_id, args):
        args_hash = _hash_args(args)
        row = await self._pool.fetchrow(
            """
            INSERT INTO invocation_ledger (invocation_id, capability_id, operation_id, args_hash, status)
            VALUES ($1, $2, $3, $4, 'claimed')
            ON CONFLICT (invocation_id) DO NOTHING
            RETURNING invocation_id, capability_id, operation_id, args_hash, status, external_task_id, result
            """,
            invocation_id, capability_id, operation_id, args_hash,
        )
        if row is not None:
            return True, _row_to_entry(row)
        existing = await self.get(invocation_id)
        assert existing is not None  # ON CONFLICT means a row is guaranteed to already exist
        return False, existing

    async def record_dispatched(self, invocation_id, external_task_id):
        await self._pool.execute(
            "UPDATE invocation_ledger SET status = 'dispatched', external_task_id = $2 WHERE invocation_id = $1",
            invocation_id, external_task_id,
        )

    async def record_completed(self, invocation_id, result):
        await self._pool.execute(
            "UPDATE invocation_ledger SET status = 'completed', result = $2, completed_at = now() WHERE invocation_id = $1",
            invocation_id, json.dumps(result) if result is not None else None,
        )

    async def get(self, invocation_id):
        row = await self._pool.fetchrow(
            "SELECT invocation_id, capability_id, operation_id, args_hash, status, external_task_id, result "
            "FROM invocation_ledger WHERE invocation_id = $1",
            invocation_id,
        )
        return _row_to_entry(row) if row else None


def _row_to_entry(row: asyncpg.Record) -> LedgerEntry:
    return LedgerEntry(
        invocation_id=str(row["invocation_id"]),
        capability_id=row["capability_id"],
        operation_id=row["operation_id"],
        args_hash=row["args_hash"],
        status=row["status"],
        external_task_id=row["external_task_id"],
        result=json.loads(row["result"]) if row["result"] else None,
    )


class LedgeredCapabilityRuntime:
    """Wraps a one-shot capability call (e.g. the real skills-mcp HTTP
    call for growth_research_request) with the invocation ledger's
    claim-before-call guarantee, upgrading it from
    DispatchPolicy.SIDE_EFFECTING_NO_DEDUP to
    DispatchPolicy.SIDE_EFFECTING_RUNTIME_DEDUP without skills-mcp itself
    needing any change - this is the "durable idempotency can be built at
    the runtime boundary even over a stateless transport" design the
    integration-gap review called for.

    `call` is the actual one-shot capability invocation - e.g. a plain
    HTTP POST to skills-mcp's MCP endpoint - with NO dedup awareness of
    its own; this wrapper supplies that instead."""

    def __init__(
        self,
        ledger: InvocationLedger,
        capability_id: str,
        call: Callable[[str, dict[str, Any]], Awaitable[RuntimeResult]],
    ) -> None:
        self._ledger = ledger
        self._capability_id = capability_id
        self._call = call

    async def dispatch(self, invocation_id: str, operation_id: str, args: dict[str, Any]) -> RuntimeResult:
        claimed, entry = await self._ledger.claim(invocation_id, self._capability_id, operation_id, args)
        if not claimed:
            # Someone already claimed this invocation_id - never make the
            # real call again. If it's already completed, return that
            # result; otherwise it's genuinely in-flight or crashed
            # mid-call, and the honest answer is "unknown," not a guess.
            if entry.status == "completed":
                return RuntimeResult(
                    outcome=VerificationOutcome.SUCCESS, payload=entry.result, external_task_id=entry.external_task_id
                )
            return RuntimeResult(outcome=VerificationOutcome.UNKNOWN)

        result = await self._call(operation_id, args)
        await self._ledger.record_dispatched(invocation_id, result.external_task_id)
        await self._ledger.record_completed(invocation_id, result.payload)
        return result

    async def status(self, invocation_id: str) -> RuntimeResult | None:
        entry = await self._ledger.get(invocation_id)
        if entry is None:
            return None  # never claimed - safe to dispatch, per the protocol
        if entry.status == "completed":
            return RuntimeResult(outcome=VerificationOutcome.SUCCESS, payload=entry.result, external_task_id=entry.external_task_id)
        # 'claimed' or 'dispatched' with no completion recorded: the call
        # may be in flight, or may have crashed mid-call. Genuinely
        # unknown - never inferred as either success or failure.
        return RuntimeResult(outcome=VerificationOutcome.UNKNOWN, external_task_id=entry.external_task_id)
