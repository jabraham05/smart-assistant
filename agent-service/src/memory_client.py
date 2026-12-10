"""Direct port of chat-orchestrator/src/memory-engine-client.ts. No LLM
anywhere in this path - classification-derived domain tagging + hybrid RRF
ranking do the work of surfacing the right raw snippets. Degrades to an
empty result rather than throwing, same "briefly-unreachable dependency
shouldn't break the chat" pattern as honcho_client.py.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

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
    # gate (is_relevant_memory) must not second-guess it - its thresholds
    # were set for legacy RRF scores, not v2's.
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
                created_at=r["createdAt"],
                score=r["score"],
                keyword_overlap_count=r["keywordOverlapCount"],
                query_lexeme_count=r["queryLexemeCount"],
                grounding=r.get("grounding", "ungrounded"),
                engine_decided=bool(r.get("engineDecided")),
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
