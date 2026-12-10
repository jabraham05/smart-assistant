"""The Planner's memory interpretation (respond.py memoryQuery) and the
guided second search (context_builder.apply_memory_interpretation).

Pinned here:
- flag off: no extra request, schema and prompt byte-identical;
- flag on: the ACTUAL serialized fast prompt stays under the hard ceiling,
  even with a maximal predicate vocabulary;
- routing: nothing new -> quick reply eligible; new evidence -> the draft is
  discarded and the agent answers from the guided evidence only (never a
  merge of the two result sets); rejected/unavailable -> unchanged;
- ordering: build_context returns (so main.py can send anything) only after
  the guided search has completed;
- the interpretation guides retrieval and is never itself evidence.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import os
from datetime import datetime, timezone

os.environ.setdefault("POSTGRES_PASSWORD", "test")  # load_config() at import

from src import context_builder, memory_client, respond  # noqa: E402
from src.config import load_config  # noqa: E402
from src.memory_client import GuidedSearch, MemorySearchResult  # noqa: E402
from src.respond import (  # noqa: E402
    RESPOND_INSTRUCTIONS,
    AmyResponseOutput,
    TurnOutput,
    memory_query_instructions,
)
from src.system_prompt import SystemPromptInput, build_system_prompt  # noqa: E402

CEILING = 42_500  # tests/test_system_prompt.py
MQ = {
    "fromMemory": True,
    "entities": [],
    "relations": [{"concept": "coach", "predicate": "coached_by", "subject": "user", "object": ""}],
    "time": {"view": "current", "date": ""},
    "includeProposed": False,
}


def _cfg(**kw):
    return dataclasses.replace(load_config(), **kw)


def _mem(content: str, **kw) -> MemorySearchResult:
    base = dict(
        content=content, role="user", session_id="s", domain=None, task_context_id=None, created_at="",
        score=0.5, keyword_overlap_count=1, query_lexeme_count=1, grounding="user_stated",
    )
    base.update(kw)
    return MemorySearchResult(**base)


def _turn(multi_turn=False, response="You are coached by Sam.", mq=MQ, groups=None) -> TurnOutput:
    groups = groups or []
    return TurnOutput(
        response=response, multi_turn=multi_turn, relevant_groups=groups,
        relevant_tools=respond.expand_groups_to_tools(groups) if multi_turn else [],
        planning_needed=False, defer_to_growth=False, knowledge_gap_topic=None, behavior_feedback=None,
        memorable_items=[], is_correction=False, memory_query=mq,
    )


# --- flag off: nothing changes ---------------------------------------------

def test_flag_is_off_by_default_and_only_exact_true_enables_it():
    assert load_config().memory_interpretation_enabled is False
    for raw, want in [("true", True), ("True", False), ("1", False), ("yes", False), ("", False)]:
        os.environ["MEMORY_INTERPRETATION_ENABLED"] = raw
        try:
            assert load_config().memory_interpretation_enabled is want, raw
        finally:
            del os.environ["MEMORY_INTERPRETATION_ENABLED"]


def test_flag_off_never_asks_memory_engine_for_options(monkeypatch):
    called = []
    monkeypatch.setattr(memory_client, "get_interpretation_options", lambda *a: called.append(a))
    assert asyncio.run(context_builder._memory_options(_cfg(), "u1", "hi")) == ("legacy", [], [])
    assert called == []


def test_flag_off_schema_and_search_body_are_unchanged(monkeypatch):
    sent: list[dict] = []

    class _Resp:
        is_success = True

        def raise_for_status(self):
            return None

        def json(self):
            body = {"response": "hi", "multiTurn": False, "toolsNeeded": [], "planningNeeded": False,
                    "deferToGrowth": False, "knowledgeGapTopic": None, "behaviorFeedbackCategory": None,
                    "behaviorFeedbackNote": None, "memorableItems": [], "isCorrection": False}
            return {"message": {"content": json.dumps(body)}, "results": []}

    class _Client:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def post(self, url, json=None, timeout=None):
            sent.append(json)
            return _Resp()

    monkeypatch.setattr(respond.httpx, "AsyncClient", _Client)
    out = asyncio.run(respond.generate_response("http://o", "m", "hi", "sys"))
    assert sent[0]["format"] == AmyResponseOutput.model_json_schema(by_alias=True)
    assert out.memory_query is None
    monkeypatch.setattr(memory_client.httpx, "AsyncClient", _Client)
    asyncio.run(memory_client.search_memory(load_config(), "q", "u1"))
    assert sent[1] == {"query": "q", "topK": 5, "userId": "u1"}, "no interpretation key, ever, on the plain search"


def test_flag_off_fast_prompt_is_byte_identical():
    kw = dict(
        persona_prompt="You are Amy.", user_card=[], user_card_for_amy=[], skills_catalog_text="", memory_results=[],
        knowledge_results=[], open_tasks=[], relevant_goals=[], open_projects=[], open_teaching_session=None,
        knowledge_strong_relevance_score=0.02, budget="fast", planning_needed=False,
    )
    # _build_prompt stamps "now"; compare with the clock frozen.
    real = context_builder.datetime

    class _Frozen(real):
        @classmethod
        def now(cls, tz=None):
            return real(2026, 12, 9, 12, 0, tzinfo=timezone.utc)

    context_builder.datetime = _Frozen
    try:
        assert context_builder._build_prompt(**kw) == context_builder._build_prompt(**kw, memory_query_text="")
    finally:
        context_builder.datetime = real


# --- flag on: the real prompt stays bounded ---------------------------------

def test_enabled_fast_prompt_stays_under_the_ceiling_with_a_maximal_vocabulary():
    worst = [f"p{i:02d}_" + "x" * 60 for i in range(100)]  # 100 predicates of 64 chars: engine's maximum
    names = [f"N{i} " + "y" * 76 for i in range(20)]  # more and longer than the engine ever returns
    mq_text = memory_query_instructions(worst, "2026-12-09", names)
    assert "more not shown" in mq_text
    prompt = build_system_prompt(SystemPromptInput(
        persona_system_prompt="You are Amy.", now=datetime(2026, 12, 9, tzinfo=timezone.utc), budget="fast",
        respond_instructions=RESPOND_INSTRUCTIONS + mq_text,
    ))
    assert "memoryQuery" in prompt and "KNOWN PREDICATES" in prompt
    assert len(prompt) < CEILING, len(prompt)
    base = build_system_prompt(SystemPromptInput(
        persona_system_prompt="You are Amy.", now=datetime(2026, 12, 9, tzinfo=timezone.utc), budget="fast",
        respond_instructions=RESPOND_INSTRUCTIONS,
    ))
    names_cap = respond.MEMORY_QUERY_MAX_NAMES * (respond.MEMORY_QUERY_MAX_NAME_CHARS + 2)
    assert len(prompt) - len(base) <= 1800 + respond.MEMORY_QUERY_MAX_VOCABULARY_CHARS + names_cap


def test_instruction_examples_are_not_benchmark_questions():
    corpus = json.load(open(os.path.join(os.path.dirname(__file__), "../../evaluation/memory-retrieval/v1/queries.json")))
    queries = corpus["queries"] if isinstance(corpus, dict) else corpus
    text = memory_query_instructions([], "2026-12-09").lower()
    for q in queries:
        qt = (q.get("text") or q.get("query") or "").lower().rstrip("?")
        assert qt and qt not in text, f"benchmark question used as an example: {qt!r}"


def test_vocabulary_is_stated_even_when_empty():
    assert "KNOWN PREDICATES: (none)" in memory_query_instructions([], "2026-12-09")
    assert "KNOWN PREDICATES: coached_by, lives_in" in memory_query_instructions(["coached_by", "lives_in"], "2026-12-09")
    assert "NAMED IN THIS MESSAGE: (none)" in memory_query_instructions([], "2026-12-09")
    assert "NAMED IN THIS MESSAGE: Sam Ortiz" in memory_query_instructions([], "2026-12-09", ["Sam Ortiz", "user"])


# --- flag on: the decoding schema enforces the contract's shape -------------

_DEFS = lambda s: s["$defs"]  # noqa: E731


def test_schema_offers_only_the_users_shown_predicates_and_this_messages_names():
    s = respond.memory_query_schema(["coached_by", "lives_in"], ["Sam Ortiz", "Sam Ortiz", " ", "user"])
    rel = _DEFS(s)["MemoryRelationOutput"]["properties"]
    assert rel["predicate"]["enum"] == ["", "coached_by", "lives_in"]
    assert rel["subject"]["enum"] == rel["object"]["enum"] == ["", "user", "Sam Ortiz"]
    assert rel["concept"]["maxLength"] == 60
    q = _DEFS(s)["MemoryQueryOutput"]
    assert q["properties"]["entities"] == {"type": "array", "maxItems": 1, "items": {"type": "string", "enum": ["Sam Ortiz"]}}
    assert q["properties"]["relations"]["maxItems"] == 3 and q["additionalProperties"] is False
    assert s["properties"]["memoryQuery"] == {"$ref": "#/$defs/MemoryQueryOutput"}


def test_schema_with_no_names_allows_no_entities_and_only_user_or_open_endpoints():
    s = respond.memory_query_schema([], [])
    assert _DEFS(s)["MemoryQueryOutput"]["properties"]["entities"]["maxItems"] == 0
    rel = _DEFS(s)["MemoryRelationOutput"]["properties"]
    assert rel["predicate"]["enum"] == [""] and rel["subject"]["enum"] == ["", "user"]


def test_schema_predicate_enum_is_exactly_what_the_prompt_shows():
    worst = [f"p{i:02d}_" + "x" * 60 for i in range(100)]
    enum = _DEFS(respond.memory_query_schema(worst, []))["MemoryRelationOutput"]["properties"]["predicate"]["enum"]
    text = memory_query_instructions(worst, "2026-12-09")
    assert 1 < len(enum) < 101
    assert all(p in text for p in enum[1:]) and not any(p in text for p in worst if p not in enum)


def test_schema_time_is_current_without_a_date_or_temporal_with_a_precision_date():
    import re
    current, temporal = _DEFS(respond.memory_query_schema([], []))["MemoryTimeOutput"]["anyOf"]
    assert current["properties"] == {"view": {"type": "string", "const": "current"}, "date": {"type": "string", "const": ""}}
    assert temporal["properties"]["view"]["enum"] == ["asOf", "knownAt"]
    pat = re.compile(temporal["properties"]["date"]["pattern"])
    for ok in ["2025", "2025-04", "2025-04-17", "2024-02-29"]:
        assert pat.match(ok), ok
    for bad in ["", "2025-13", "2025-00", "2025/04", "2025-4", "2025-04-32", "April 2025", "2025-04-17T10:00"]:
        assert not pat.match(bad), bad


def test_schema_is_built_fresh_and_flag_off_schema_is_untouched():
    respond.memory_query_schema(["coached_by"], ["Sam Ortiz"])
    assert "MemoryQueryOutput" not in AmyResponseOutput.model_json_schema(by_alias=True).get("$defs", {})
    plain = respond.AmyResponseWithMemoryQueryOutput.model_json_schema(by_alias=True)
    assert plain["$defs"]["MemoryRelationOutput"]["properties"]["predicate"] == {"title": "Predicate", "type": "string"}


def test_constrained_output_still_parses_with_the_contract_model():
    body = {"response": "hi", "multiTurn": False, "toolsNeeded": [], "planningNeeded": False,
            "deferToGrowth": False, "knowledgeGapTopic": None, "behaviorFeedbackCategory": None,
            "behaviorFeedbackNote": None, "memorableItems": [], "isCorrection": False,
            "memoryQuery": {"fromMemory": True, "entities": ["Sam Ortiz"],
                            "relations": [{"concept": "coach", "predicate": "coached_by", "subject": "user", "object": ""}],
                            "time": {"view": "asOf", "date": "2025-04"}, "includeProposed": False}}
    parsed = respond.AmyResponseWithMemoryQueryOutput.model_validate_json(json.dumps(body))
    assert parsed.memory_query.time.date == "2025-04"


# --- client: the engine is the authority -----------------------------------

class _JsonResp:
    def __init__(self, status, body):
        self.status_code = status
        self.is_success = 200 <= status < 300
        self._body = body

    def json(self):
        return self._body


def _client_returning(status, body, sent):
    class _Client:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def post(self, url, json=None, timeout=None):
            sent.append(json)
            return _JsonResp(status, body)

        async def get(self, url, params=None, timeout=None):
            sent.append(params)
            return _JsonResp(status, body)

    return _Client


def test_guided_search_records_a_parser_rejection(monkeypatch):
    sent: list = []
    monkeypatch.setattr(memory_client.httpx, "AsyncClient", _client_returning(400, {"error": "invalid interpretation: unknown field"}, sent))
    g = asyncio.run(memory_client.guided_search(load_config(), "q", "u1", MQ))
    assert (g.status, g.results) == ("rejected", [])
    assert g.reason == "invalid interpretation: unknown field"
    assert sent[0] == {"query": "q", "topK": 5, "userId": "u1", "interpretation": MQ}


def test_guided_search_against_a_legacy_engine_is_not_a_guided_search(monkeypatch):
    monkeypatch.setattr(memory_client.httpx, "AsyncClient", _client_returning(200, {"results": [{"content": "x"}]}, []))
    assert asyncio.run(memory_client.guided_search(load_config(), "q", "u1", MQ)).status == "unavailable"


def test_guided_search_results_are_engine_decided_and_facts_are_labelled(monkeypatch):
    body = {"mode": "v2", "interpretation": {"ignored": ["name \"X\": ambiguous"]}, "results": [
        {"content": "the user coached by Sam", "role": "fact", "sessionId": "", "createdAt": None, "score": 1,
         "keywordOverlapCount": 1, "queryLexemeCount": 1, "grounding": "user_stated", "engineDecided": True},
    ]}
    monkeypatch.setattr(memory_client.httpx, "AsyncClient", _client_returning(200, body, []))
    g = asyncio.run(memory_client.guided_search(load_config(), "q", "u1", MQ))
    assert g.status == "ok" and g.applied == body["interpretation"]
    assert g.results[0].engine_decided and g.results[0].kind == "fact"
    assert g.results[0].content == "Recorded fact: the user coached by Sam"
    assert asyncio.run(memory_client.guided_search(load_config(), "q", "", MQ)).status == "unavailable"


def test_options_failure_disables_interpretation(monkeypatch):
    monkeypatch.setattr(memory_client.httpx, "AsyncClient", _client_returning(500, {}, []))
    assert asyncio.run(memory_client.get_interpretation_options(load_config(), "u1", "m")) == ("legacy", [], [])
    sent: list = []
    body = {"mode": "v2", "predicates": ["a", 3], "names": ["Sam Ortiz", None]}
    monkeypatch.setattr(memory_client.httpx, "AsyncClient", _client_returning(200, body, sent))
    assert asyncio.run(memory_client.get_interpretation_options(load_config(), "u1", "m")) == ("v2", ["a"], ["Sam Ortiz"])
    assert asyncio.run(memory_client.get_interpretation_options(load_config(), "", "m")) == ("legacy", [], [])


# --- routing ----------------------------------------------------------------

def _route(monkeypatch, guided: GuidedSearch | None, turn: TurnOutput, relevant, seen):
    calls: list = []

    async def fake(config, query, user_id, interpretation, top_k=5):
        calls.append(interpretation)
        return guided

    monkeypatch.setattr(memory_client, "guided_search", fake)
    out = asyncio.run(context_builder.apply_memory_interpretation(_cfg(), "u1", "who coaches me", turn, relevant, seen))
    return (*out, calls)


def test_not_a_memory_question_changes_nothing_and_searches_nothing(monkeypatch):
    for mq in (None, {**MQ, "fromMemory": False}):
        turn = _turn(mq=mq)
        t, r, route, calls = _route(monkeypatch, None, turn, [_mem("a")], [_mem("a")])
        assert (t, r, route.decision, calls) == (turn, [_mem("a")], "not_memory", [])


def test_rejected_or_unavailable_guided_search_changes_nothing(monkeypatch):
    for status in ("rejected", "unavailable"):
        turn = _turn()
        t, r, route, _ = _route(monkeypatch, GuidedSearch(status=status, reason="why"), turn, [_mem("a")], [_mem("a")])
        assert t == turn and r == [_mem("a")]
        assert (route.decision, route.reason) == (f"guided_{status}", "why")


def test_nothing_new_keeps_the_quick_reply_eligible(monkeypatch):
    turn = _turn()
    seen = [_mem("I'm coached by Sam")]
    guided = GuidedSearch(status="ok", results=[_mem("I'm coached by Sam", engine_decided=True)])
    t, r, route, _ = _route(monkeypatch, guided, turn, seen, seen)
    assert t == turn, "quick reply untouched"
    assert r == seen
    assert route.decision == "quick" and route.new_evidence == 0


def test_new_evidence_discards_the_draft_and_routes_to_the_agent_with_guided_evidence_only(monkeypatch):
    turn = _turn(response="I don't think you have a coach.")
    preliminary = [_mem("unrelated old chat about coaching a team")]
    fact = _mem("Recorded fact: the user coached by Sam Ortiz", engine_decided=True, kind="fact")
    t, r, route, calls = _route(monkeypatch, GuidedSearch(status="ok", results=[fact], applied={"ignored": []}), turn, preliminary, preliminary)
    assert calls == [MQ]
    assert t.multi_turn is True
    assert t.response == context_builder.MEMORY_REROUTE_ACK, "the draft answer is never shown"
    assert "I don't think" not in t.response
    assert "info" in t.relevant_groups and t.relevant_tools
    assert r == [fact], "guided results replace the preliminary ones; never merged"
    assert route.decision == "agent_guided" and route.new_evidence == 1


def test_new_evidence_on_an_agent_turn_keeps_its_status_ack_and_replaces_memory(monkeypatch):
    turn = _turn(multi_turn=True, response="I'll check your calendar.", groups=["scheduling"])
    fact = _mem("Recorded fact: the user coached by Sam Ortiz", engine_decided=True, kind="fact")
    t, r, route, _ = _route(monkeypatch, GuidedSearch(status="ok", results=[fact]), turn, [_mem("x")], [_mem("x")])
    assert t.response == "I'll check your calendar."
    assert set(t.relevant_groups) == {"scheduling", "info"}
    assert r == [fact] and route.decision == "agent_guided"


def test_agent_turn_with_nothing_new_is_unchanged(monkeypatch):
    turn = _turn(multi_turn=True, response="I'll check your calendar.", groups=["scheduling"])
    t, r, route, _ = _route(monkeypatch, GuidedSearch(status="ok", results=[]), turn, [_mem("x")], [_mem("x")])
    assert (t, r, route.decision) == (turn, [_mem("x")], "agent_classifier")


def test_new_evidence_is_measured_against_what_the_quick_reply_actually_saw(monkeypatch):
    # Relevant but cut by the fast budget = never seen by the quick reply.
    turn = _turn()
    in_budget, cut = _mem("seen"), _mem("relevant but over the fast budget")
    guided = GuidedSearch(status="ok", results=[cut])
    t, r, route, _ = _route(monkeypatch, guided, turn, [in_budget, cut], [in_budget])
    assert route.decision == "agent_guided" and t.multi_turn


# --- build_context end to end: ordering, flag on vs off ---------------------

def _stub_context(monkeypatch, *, engine_mode="v2", guided_results=None):
    log: list[str] = []
    cb = context_builder

    async def ret(v):
        return v

    monkeypatch.setattr(cb, "get_persona_system_prompt", lambda c: ret("You are Amy."))
    monkeypatch.setattr(cb, "get_active_instruction_skills", lambda c: ret([]))
    monkeypatch.setattr(cb.skills_discovery, "get_skill_metadata", lambda c: ret({}))
    monkeypatch.setattr(cb.skills_discovery, "discover_relevant_skills", lambda *a: [])
    monkeypatch.setattr(cb.skills_discovery, "render_skills_catalog_text", lambda *a: "")
    monkeypatch.setattr(cb.memory_client, "search_memory", lambda *a: ret([_mem("preliminary: unrelated coaching chat")]))
    monkeypatch.setattr(cb.knowledge_client, "search_knowledge", lambda *a: ret([]))
    monkeypatch.setattr(cb.event_bus_client, "match_task_contexts", lambda *a: ret([]))
    monkeypatch.setattr(cb.event_bus_client, "match_goals", lambda *a: ret([]))
    monkeypatch.setattr(cb.knowledge_client, "list_open_projects", lambda *a: ret([]))
    monkeypatch.setattr(cb.growth_db, "get_open_teaching_session", lambda *a: ret(None))
    monkeypatch.setattr(cb.session_memory, "is_honcho_initialized", lambda *a: ret(True))
    monkeypatch.setattr(cb.honcho_client, "get_user_card", lambda *a: ret([]))
    monkeypatch.setattr(cb.honcho_client, "get_user_card_for_amy", lambda *a: ret([]))

    async def options(config, user_id, message):
        log.append("options")
        return engine_mode, ["coached_by"], ["Sam Ortiz"]

    monkeypatch.setattr(cb.memory_client, "get_interpretation_options", options)
    seen_prompts: list[tuple[str, bool]] = []
    seen_schemas.clear()

    async def classify(host, model, chat_input, system_prompt, recent, open_teaching_session=False, memory_query_schema=None):
        log.append("classify")
        seen_prompts.append((system_prompt, memory_query_schema is not None))
        seen_schemas.append(memory_query_schema)
        return _turn(response="DRAFT ANSWER WITHOUT GUIDED EVIDENCE", mq=MQ if memory_query_schema is not None else None)

    monkeypatch.setattr(cb, "generate_response", classify)

    async def guided(config, query, user_id, interpretation, top_k=5):
        log.append("guided:start")
        await asyncio.sleep(0.01)
        log.append("guided:done")
        return GuidedSearch(status="ok", results=guided_results or [], applied={"ignored": []})

    monkeypatch.setattr(cb.memory_client, "guided_search", guided)
    return log, seen_prompts


seen_schemas: list = []


def test_build_context_flag_off_is_the_old_path(monkeypatch):
    log, prompts = _stub_context(monkeypatch)
    ctx = asyncio.run(context_builder.build_context(_cfg(), "s", "u1", "who coaches me", None))
    assert log == ["classify"], "no vocabulary request, no guided search"
    assert prompts[0][1] is False and "memoryQuery" not in prompts[0][0]
    assert ctx.memory_route is None
    assert ctx.turn_output.response == "DRAFT ANSWER WITHOUT GUIDED EVIDENCE"


def test_build_context_flag_on_but_legacy_engine_is_the_old_path(monkeypatch):
    log, prompts = _stub_context(monkeypatch, engine_mode="legacy")
    ctx = asyncio.run(context_builder.build_context(_cfg(memory_interpretation_enabled=True), "s", "u1", "who coaches me", None))
    assert "guided:start" not in log and prompts[0][1] is False
    assert ctx.memory_route is None


def test_build_context_guided_search_completes_before_any_reply_can_be_sent(monkeypatch):
    fact = _mem("Recorded fact: the user coached by Sam Ortiz", engine_decided=True, kind="fact")
    log, prompts = _stub_context(monkeypatch, guided_results=[fact])
    ctx = asyncio.run(context_builder.build_context(_cfg(memory_interpretation_enabled=True), "s", "u1", "who coaches me", None))
    # build_context's return is the only way main.py gets a reply to send.
    assert log == ["options", "classify", "guided:start", "guided:done"]
    assert prompts[0][1] is True and "KNOWN PREDICATES: coached_by" in prompts[0][0]
    assert "NAMED IN THIS MESSAGE: Sam Ortiz" in prompts[0][0]
    rel = seen_schemas[0]["$defs"]["MemoryRelationOutput"]["properties"]
    assert rel["predicate"]["enum"] == ["", "coached_by"] and rel["object"]["enum"] == ["", "user", "Sam Ortiz"], "the schema matches the prompt's menu"
    assert ctx.memory_route.decision == "agent_guided"
    assert ctx.turn_output.multi_turn and ctx.turn_output.response == context_builder.MEMORY_REROUTE_ACK
    # The agent's prompt carries the guided evidence, not the preliminary
    # result, and not the interpretation itself.
    assert "Recorded fact: the user coached by Sam Ortiz" in ctx.system_prompt
    assert "preliminary: unrelated coaching chat" not in ctx.system_prompt
    assert "coached_by\", \"subject\"" not in ctx.system_prompt and json.dumps(MQ) not in ctx.system_prompt
    assert ctx.relevant_memory_results == [fact]
