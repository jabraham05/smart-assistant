"""Unit tests for evidence_registry.py's pure helpers (no Redis)."""

from src.evidence_registry import (
    EvidenceRecord,
    Outcome,
    args_key,
    freshness_ttl_for,
    is_fresh,
)


def test_freshness_ttl_for_known_tool():
    assert freshness_ttl_for("calendar_event") == 60
    assert freshness_ttl_for("knowledge_lookup") == 300
    assert freshness_ttl_for("web_search") == 300


def test_freshness_ttl_for_unknown_tool_uses_default():
    assert freshness_ttl_for("some_future_tool") == 120


def test_args_key_is_stable_regardless_of_key_order():
    a = args_key({"query": "x", "topic": "news"})
    b = args_key({"topic": "news", "query": "x"})
    assert a == b


def test_args_key_differs_for_different_args():
    a = args_key({"query": "x"})
    b = args_key({"query": "y"})
    assert a != b


def _record(tool_name: str, fetched_at: float) -> EvidenceRecord:
    return EvidenceRecord(
        tool_name=tool_name,
        outcome=Outcome.SUCCESS_WITH_RESULTS,
        args={"query": "x"},
        result_summary="some result",
        fetched_at=fetched_at,
        session_id="s1",
        turn_id="t1",
    )


def test_is_fresh_true_within_ttl():
    now = 1000.0
    record = _record("calendar_event", fetched_at=now - 30)  # 30s old, TTL=60
    assert is_fresh(record, now=now) is True


def test_is_fresh_false_past_ttl():
    now = 1000.0
    record = _record("calendar_event", fetched_at=now - 90)  # 90s old, TTL=60
    assert is_fresh(record, now=now) is False


def test_is_fresh_exactly_at_ttl_boundary_counts_as_fresh():
    now = 1000.0
    record = _record("calendar_event", fetched_at=now - 60)  # exactly TTL
    assert is_fresh(record, now=now) is True


def test_evidence_record_json_roundtrip_preserves_all_fields():
    record = EvidenceRecord(
        tool_name="web_search",
        outcome=Outcome.SUCCESS_EMPTY,
        args={"query": "no results query", "topic": "news"},
        result_summary=None,
        fetched_at=1234.5,
        session_id="session-abc",
        turn_id="turn-1",
    )
    restored = EvidenceRecord.from_json(record.to_json())
    assert restored == record


def test_evidence_record_json_roundtrip_with_result_summary():
    record = EvidenceRecord(
        tool_name="calendar_event",
        outcome=Outcome.SUCCESS_WITH_RESULTS,
        args={"action": "list"},
        result_summary="2 events found",
        fetched_at=9999.0,
        session_id="session-xyz",
        turn_id="turn-2",
    )
    restored = EvidenceRecord.from_json(record.to_json())
    assert restored == record
    assert restored.outcome == Outcome.SUCCESS_WITH_RESULTS
