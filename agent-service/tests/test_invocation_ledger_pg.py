"""POC 1 integration phase, part 2: AsyncpgInvocationLedger against the
real, live 'events' postgres database
(postgres/init/38-create-invocation-ledger.sql). Same convention as
test_workflow_repository_pg.py - skipped, not failed, when postgres isn't
reachable. This is the second of the two persistence responsibilities
that needed real-database verification (the workflow repository is the
other, tested separately): does claim()'s ON CONFLICT DO NOTHING
actually behave atomically against a real database, and does a claimed-
but-not-completed row survive a simulated process restart exactly as the
in-memory tests assert it should."""

from __future__ import annotations

import os
import uuid

import asyncpg
import pytest

from src.invocation_ledger import AsyncpgInvocationLedger


async def _try_connect() -> asyncpg.Connection | None:
    try:
        conn = await asyncpg.connect(
            host=os.environ.get("POSTGRES_HOST", "localhost"),
            port=int(os.environ.get("POSTGRES_PORT", "5432")),
            database=os.environ.get("EVENTS_DB_NAME", "events"),
            user=os.environ.get("POSTGRES_USER", "assistant"),
            password=os.environ.get("POSTGRES_PASSWORD", "test"),
            timeout=2,
        )
        return conn
    except Exception:
        return None


async def test_postgres_ledger_claim_is_atomic_and_survives_a_simulated_restart():
    conn = await _try_connect()
    if conn is None:
        pytest.skip("live 'events' postgres database not reachable from this environment")
    await conn.close()

    pool = await asyncpg.create_pool(
        host=os.environ.get("POSTGRES_HOST", "localhost"),
        port=int(os.environ.get("POSTGRES_PORT", "5432")),
        database=os.environ.get("EVENTS_DB_NAME", "events"),
        user=os.environ.get("POSTGRES_USER", "assistant"),
        password=os.environ.get("POSTGRES_PASSWORD", "test"),
    )
    invocation_id = str(uuid.uuid4())
    try:
        ledger = AsyncpgInvocationLedger(pool)

        first_claimed, first_entry = await ledger.claim(
            invocation_id, "growth_research_request", "submit", {"topic": "pg integration test"}
        )
        second_claimed, second_entry = await ledger.claim(
            invocation_id, "growth_research_request", "submit", {"topic": "pg integration test"}
        )
        assert first_claimed is True
        assert second_claimed is False  # ON CONFLICT DO NOTHING held - the second caller found the first's row
        assert first_entry.invocation_id == second_entry.invocation_id == invocation_id

        row_count = await pool.fetchval("SELECT count(*) FROM invocation_ledger WHERE invocation_id = $1", invocation_id)
        assert row_count == 1  # confirmed at the database level - no duplicate row from the race

        # Simulate a crash between claim() and the call completing: a fresh
        # pool/ledger instance (simulating a process restart) must see the
        # SAME claimed-but-not-completed row and report it as unknown, not
        # invent a success or a failure.
        fresh_pool = await asyncpg.create_pool(
            host=os.environ.get("POSTGRES_HOST", "localhost"),
            port=int(os.environ.get("POSTGRES_PORT", "5432")),
            database=os.environ.get("EVENTS_DB_NAME", "events"),
            user=os.environ.get("POSTGRES_USER", "assistant"),
            password=os.environ.get("POSTGRES_PASSWORD", "test"),
        )
        try:
            fresh_ledger = AsyncpgInvocationLedger(fresh_pool)
            recovered = await fresh_ledger.get(invocation_id)
            assert recovered is not None
            assert recovered.status == "claimed"  # never advanced past claimed - the "crash before dispatch" case

            # Now complete it through the fresh instance, and confirm a
            # THIRD claim attempt (e.g. a resend arriving after recovery)
            # still finds the completed row rather than re-claiming.
            await fresh_ledger.record_dispatched(invocation_id, "ext-task-99")
            await fresh_ledger.record_completed(invocation_id, {"accepted": True})

            third_claimed, third_entry = await fresh_ledger.claim(
                invocation_id, "growth_research_request", "submit", {"topic": "pg integration test"}
            )
            assert third_claimed is False
            assert third_entry.status == "completed"
            assert third_entry.result == {"accepted": True}
            assert third_entry.external_task_id == "ext-task-99"
        finally:
            await fresh_pool.close()
    finally:
        await pool.execute("DELETE FROM invocation_ledger WHERE invocation_id = $1", invocation_id)
        await pool.close()
