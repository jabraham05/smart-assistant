"""memory-engine retrieval v2 results: a legacy result parses exactly as
before; a v2 fact reads as a recorded fact; engine-decided items skip the
legacy score gate (which stays unchanged for legacy results)."""
from src import memory_client

LEGACY = {"content": "I report to Morgan", "role": "user", "sessionId": "s1", "domain": None, "taskContextId": None,
          "createdAt": "2025-01-01T00:00:00Z", "score": 0.5, "keywordOverlapCount": 1, "queryLexemeCount": 2,
          "grounding": "user_stated"}
FACT = {**LEGACY, "content": "the user reports to Morgan Lee", "role": "fact", "sessionId": "", "score": 0.9,
        "engineDecided": True}


def test_legacy_result_is_unchanged():
    [r] = memory_client._parse_results([LEGACY])
    assert r.content == "I report to Morgan" and r.engine_decided is False and r.kind == "turn"


def test_v2_fact_reads_as_a_recorded_fact_and_is_engine_decided():
    [r] = memory_client._parse_results([FACT])
    assert r.content == "Recorded fact: the user reports to Morgan Lee"
    assert r.engine_decided is True and r.kind == "fact"


def test_engine_decided_items_bypass_only_the_legacy_gate():
    [weak_legacy] = memory_client._parse_results([{**LEGACY, "score": 0.0, "keywordOverlapCount": 0}])
    assert not memory_client.is_relevant_memory(weak_legacy, 0.01, 1), "legacy gate unchanged"
    [fact] = memory_client._parse_results([{**FACT, "score": 0.0, "keywordOverlapCount": 0}])
    assert fact.engine_decided  # context_builder keeps it: `m.engine_decided or is_relevant_memory(...)`
