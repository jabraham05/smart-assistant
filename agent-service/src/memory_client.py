"""Direct port of chat-orchestrator/src/memory-engine-client.ts. No LLM
anywhere in this path - classification-derived domain tagging + hybrid RRF
ranking do the work of surfacing the right raw snippets. Degrades to an
empty result rather than throwing, same "briefly-unreachable dependency
shouldn't break the chat" pattern as honcho_client.py.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field

import httpx

from .config import Config, is_test_user

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class MemorySearchResult:
    content: str
    role: str
    session_id: str
    domain: str | None
    task_context_id: int | None
    created_at: str
    score: float
    # A recency-boosted RRF score alone can't tell a genuine match from an
    # unrelated "best of a bad bunch" - keyword_overlap_count/
    # query_lexeme_count let is_relevant_memory check real lexeme overlap.
    keyword_overlap_count: int
    query_lexeme_count: int
    # 'tool_verified' | 'user_stated' | 'ungrounded' - see
    # safety_net.classify_memory_grounding. Defaults to the conservative
    # 'ungrounded' if memory-engine ever omits it (shouldn't happen post-
    # migration, but never trust-by-default on a missing field).
    grounding: str = "ungrounded"
    # memory-engine retrieval v2 already decided this item is relevant
    # (coverage/similarity/status/time/budget, per user). The legacy score
    # gate (is_relevant_memory) must not second-guess it - that gate's
    # thresholds were set for legacy RRF scores, not v2's.
    engine_decided: bool = False
    # 'turn' (a stored conversation turn) | 'fact' (a stored relation,
    # rendered with its status/validity, e.g. "(proposed)").
    kind: str = "turn"


def _parse_results(raw: list[dict]) -> list[MemorySearchResult]:
    out: list[MemorySearchResult] = []
    for r in raw:
        is_fact = r.get("role") == "fact"
        out.append(
            MemorySearchResult(
                # A fact item reads as what it is - a recorded fact, not a
                # chat line - so the model can't mistake it for either side
                # of an old conversation.
                content=f"Recorded fact: {r['content']}" if is_fact else r["content"],
                role=r["role"],
                session_id=r["sessionId"],
                domain=r.get("domain"),
                task_context_id=r.get("taskContextId"),
                created_at=r.get("createdAt") or "",
                score=r["score"],
                keyword_overlap_count=r["keywordOverlapCount"],
                query_lexeme_count=r["queryLexemeCount"],
                grounding=r.get("grounding", "ungrounded"),
                engine_decided=r.get("engineDecided") is True,
                kind="fact" if is_fact else "turn",
            )
        )
    return out


async def search_memory(config: Config, query: str, user_id: str, top_k: int = 5) -> list[MemorySearchResult]:
    """Searches ONLY this user's memory. memory-engine scopes every
    candidate list to the user before ranking (WP5) and refuses a search
    without one, so another user's memory can never reach the prompt."""
    if not user_id:
        return []
    try:
        async with httpx.AsyncClient() as client:
            res = await client.post(
                f"{config.memory_engine_url}/search",
                json={"query": query, "topK": top_k, "userId": user_id},
                timeout=10,
            )
            if not res.is_success:
                return []
            return _parse_results(res.json().get("results") or [])
    except Exception:
        logger.exception("memory-engine search failed")
        return []


@dataclass(frozen=True)
class GuidedSearch:
    """A search guided by the Planner's interpretation (respond.py's
    memoryQuery). status: 'ok' | 'rejected' (memory-engine refused the
    interpretation as malformed - reason says why) | 'unavailable' (no
    user, network/server error). Only 'ok' results may be used; on any
    other status the caller keeps what it already had."""

    status: str
    results: list[MemorySearchResult] = field(default_factory=list)
    # memory-engine's grounding report: the view used, the bridges and
    # entities it accepted, and every part it ignored, with the reason.
    applied: dict | None = None
    reason: str | None = None


async def guided_search(
    config: Config, query: str, user_id: str, interpretation: dict, top_k: int = 5
) -> GuidedSearch:
    if not user_id:
        return GuidedSearch(status="unavailable", reason="no user")
    try:
        async with httpx.AsyncClient() as client:
            res = await client.post(
                f"{config.memory_engine_url}/search",
                json={"query": query, "topK": top_k, "userId": user_id, "interpretation": interpretation},
                timeout=10,
            )
        if res.status_code == 400:
            return GuidedSearch(status="rejected", reason=str(res.json().get("error", "rejected")))
        if not res.is_success:
            return GuidedSearch(status="unavailable", reason=f"HTTP {res.status_code}")
        body = res.json()
        if body.get("mode") != "v2":
            # A legacy engine ignores the interpretation entirely; its
            # results are not a guided search and must not be treated as one.
            return GuidedSearch(status="unavailable", reason="memory-engine is not in retrieval v2")
        return GuidedSearch(status="ok", results=_parse_results(body.get("results") or []), applied=body.get("interpretation"))
    except Exception:
        logger.exception("memory-engine guided search failed")
        return GuidedSearch(status="unavailable", reason="error")


async def get_interpretation_options(config: Config, user_id: str, message: str) -> tuple[str, list[str], list[str]]:
    """(memory-engine's retrieval mode, this user's own predicate
    vocabulary, the names in this message that resolve to exactly one of
    the user's entities) - the bounded menu the Planner's decoding schema
    is built from. ('legacy', [], []) on any failure, which disables
    interpretation for the turn."""
    if not user_id:
        return "legacy", [], []
    try:
        async with httpx.AsyncClient() as client:
            res = await client.post(
                f"{config.memory_engine_url}/interpretation-options",
                json={"userId": user_id, "message": message},
                timeout=5,
            )
        if not res.is_success:
            return "legacy", [], []
        body = res.json()
        predicates = [p for p in body.get("predicates") or [] if isinstance(p, str)]
        names = [n for n in body.get("names") or [] if isinstance(n, str)]
        return ("v2" if body.get("mode") == "v2" else "legacy"), predicates, names
    except Exception:
        logger.exception("memory-engine interpretation options failed")
        return "legacy", [], []


def is_relevant_memory(result: MemorySearchResult, min_score: float, min_keyword_overlap: int) -> bool:
    """Same two-signal gate as knowledge-engine's decideRoute(), for the
    same reason - a plain threshold check, not an LLM call. Skips the
    overlap check entirely when the query has no significant lexemes."""
    if result.score < min_score:
        return False
    if result.query_lexeme_count > 0 and result.keyword_overlap_count < min_keyword_overlap:
        return False
    return True


async def ingest_memory(
    config: Config,
    session_id: str,
    user_id: str,
    role: str,
    content: str,
    domain: str | None = None,
    task_context_id: int | None = None,
    grounding: str = "ungrounded",
) -> None:
    if is_test_user(user_id):
        return
    try:
        async with httpx.AsyncClient() as client:
            await client.post(
                f"{config.memory_engine_url}/ingest",
                json={
                    "sessionId": session_id,
                    "userId": user_id,
                    "role": role,
                    "content": content,
                    "domain": domain,
                    "taskContextId": task_context_id,
                    "grounding": grounding,
                },
                timeout=10,
            )
    except Exception:
        logger.exception("memory-engine ingest failed")
