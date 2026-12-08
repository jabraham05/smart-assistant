"""Evidence Registry - the single source of truth for "was this actually
checked, and what came back" (design agreed 2026-12-08). Today, six
separate checks in safety_net.py (has_unfulfilled_search_intent,
has_ungrounded_citation, has_fabricated_id_reference,
has_status_narration_mismatch, has_unsatisfied_required_tool,
is_confabulated_action) each independently infer "was this verified" from
raw called_tools/tool_results lists, built one real incident at a time.
This module is step one toward replacing that fragmentation: a single
place that records what a tool call actually returned, and answers
"do we already have a fresh enough answer to this, or do we genuinely
need to call it."

Phase 1 scope (deliberate): tool-call-sourced evidence only - calendar,
web/knowledge_lookup, file/drive search. Memory results and Honcho peer
cards are unstructured prose today with no provenance metadata at all
(user_card: list[str], injected straight into the system prompt) - folding
them into this registry needs its own retrofit and is phase 2, not here.

This module only RECORDS evidence and answers freshness questions - it
does not enforce anything yet (no forced retry, no blocked response). The
previous required-tool retry was deliberately disabled (see main.py's
comment near has_unsatisfied_required_tool) after it wiped good
context-based answers by firing on cases where the model correctly
answered from already-injected context instead of re-calling a tool it
didn't need. Any enforcement built on top of this registry has to solve
that same precision problem before it's wired to actually block a
response - that's a separate, later change, not phase 1.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from enum import Enum
from typing import Any

import redis.asyncio as redis

from .config import Config


class Outcome(str, Enum):
    """Exactly one of these per tool call. The calendar bug this registry
    exists to prevent was precisely the conflation of "ran, found nothing"
    with "never ran" and with "ran, errored" - keeping them as distinct,
    named values (not a bool, not a free-text string) is the whole point."""

    SUCCESS_WITH_RESULTS = "success_with_results"
    SUCCESS_EMPTY = "success_empty"
    VALIDATION_FAILURE = "validation_failure"
    PERMISSION_DENIED = "permission_denied"
    TIMEOUT = "timeout"
    EXECUTION_FAILURE = "execution_failure"
    UNKNOWN = "unknown"


@dataclass(frozen=True)
class EvidenceRecord:
    tool_name: str
    outcome: Outcome
    args: dict[str, Any]
    # Short, human-readable account of what the tool actually returned -
    # what a safety-net check or the model itself should treat as ground
    # truth, never embellished past. None unless outcome is
    # SUCCESS_WITH_RESULTS or SUCCESS_EMPTY (an empty result is still a
    # real, citable "I checked - nothing there," not an absence of evidence).
    result_summary: str | None
    fetched_at: float  # time.time() when this call completed, not a tool-specific timestamp
    session_id: str
    turn_id: str

    def to_json(self) -> str:
        return json.dumps(
            {
                "tool_name": self.tool_name,
                "outcome": self.outcome.value,
                "args": self.args,
                "result_summary": self.result_summary,
                "fetched_at": self.fetched_at,
                "session_id": self.session_id,
                "turn_id": self.turn_id,
            }
        )

    @staticmethod
    def from_json(raw: str) -> "EvidenceRecord":
        data = json.loads(raw)
        return EvidenceRecord(
            tool_name=data["tool_name"],
            outcome=Outcome(data["outcome"]),
            args=data["args"],
            result_summary=data.get("result_summary"),
            fetched_at=data["fetched_at"],
            session_id=data["session_id"],
            turn_id=data["turn_id"],
        )


# Per-tool freshness window - deliberately not one global TTL. A calendar
# check is only trustworthy for a short window because the underlying
# calendar can change at any moment; a web lookup answering a stable
# factual/historical question is good for much longer than one answering a
# fast-moving topic, but this registry can't tell those apart from the
# tool name alone, so it defaults conservatively. Tune per tool as real
# staleness complaints arrive - same "a real incident sets the number, not
# a guess" convention as context_budget.py's BUDGET_CHARS and respond.py's
# intent regexes.
FRESHNESS_TTL_SECONDS: dict[str, int] = {
    "calendar_event": 60,
    "knowledge_lookup": 300,
    "web_search": 300,
}
DEFAULT_FRESHNESS_TTL_SECONDS = 120


def freshness_ttl_for(tool_name: str) -> int:
    return FRESHNESS_TTL_SECONDS.get(tool_name, DEFAULT_FRESHNESS_TTL_SECONDS)


# Deliberately approximate, documented as such: this phase only passively
# RECORDS what happened, it doesn't act on the distinction yet, so a rough
# but honest classification beats pretending every non-error result is
# SUCCESS_WITH_RESULTS (the exact calendar-bug conflation this registry
# exists to eventually fix). A real per-tool parser (e.g. calendar_event's
# own "no events found" vs skills-mcp's JSON noMatch:true shape) is the
# right long-term fix and belongs in the enforcement phase, not here -
# this is generic text sniffing across every tool's differently-shaped
# result string, nothing more.
_EMPTY_RESULT_MARKERS = ("no events found", '"nomatch": true', "no results found", "nothing found")


def infer_outcome_from_tool_result(result_text: str, is_error: bool) -> Outcome:
    if is_error:
        return Outcome.EXECUTION_FAILURE
    if not result_text.strip():
        return Outcome.SUCCESS_EMPTY
    lowered = result_text.lower()
    if any(marker in lowered for marker in _EMPTY_RESULT_MARKERS):
        return Outcome.SUCCESS_EMPTY
    return Outcome.SUCCESS_WITH_RESULTS


def args_key(args: dict[str, Any]) -> str:
    """Stable cache key for a tool call's arguments - the same tool called
    with the same args within the freshness window is "the same question
    already answered"; different args (even to the same tool) is not, so
    this is never collapsed to just the tool name."""
    return json.dumps(args, sort_keys=True, default=str)


def is_fresh(record: EvidenceRecord, now: float | None = None) -> bool:
    """Pure freshness check, split out from the Redis-backed lookup below
    so the actual threshold logic is directly unit-testable without a
    Redis connection - same split as growth_db.py's compute_score vs its
    DB-touching callers."""
    now = time.time() if now is None else now
    return (now - record.fetched_at) <= freshness_ttl_for(record.tool_name)


_client: redis.Redis | None = None


def _get_client(config: Config) -> redis.Redis:
    global _client
    if _client is None:
        _client = redis.Redis(host=config.redis.host, port=config.redis.port, db=config.redis.db)
    return _client


def _key(session_id: str, tool_name: str, args: dict[str, Any]) -> str:
    return f"agent-service:evidence:{session_id}:{tool_name}:{args_key(args)}"


async def record_evidence(
    config: Config,
    session_id: str,
    turn_id: str,
    tool_name: str,
    outcome: Outcome,
    args: dict[str, Any],
    result_summary: str | None = None,
) -> EvidenceRecord:
    """Call once a tool call has a terminal outcome. Fire-and-forget safe -
    a failure to cache shouldn't fail the turn, same swallow-and-log
    convention honcho_client.py/memory_client.py already use for every
    other best-effort write in the turn's critical path."""
    record = EvidenceRecord(
        tool_name=tool_name,
        outcome=outcome,
        args=args,
        result_summary=result_summary,
        fetched_at=time.time(),
        session_id=session_id,
        turn_id=turn_id,
    )
    try:
        client = _get_client(config)
        await client.set(_key(session_id, tool_name, args), record.to_json(), ex=freshness_ttl_for(tool_name))
    except Exception:
        pass
    return record


async def find_fresh_evidence(
    config: Config, session_id: str, tool_name: str, args: dict[str, Any]
) -> EvidenceRecord | None:
    """Answers "do we already have this" before anything forces a tool
    call - the non-negotiable principle this registry exists to support:
    never repeat an operation just because it wasn't executed through the
    expected path this turn; only execute what's genuinely missing. Redis's
    own TTL (set equal to the tool's freshness window) already expires a
    stale entry, so a hit here is fresh by construction - is_fresh exists
    for callers that already have a record in hand (e.g. one gathered
    earlier in the same turn) and want to check it without a round-trip."""
    try:
        client = _get_client(config)
        raw = await client.get(_key(session_id, tool_name, args))
    except Exception:
        return None
    if raw is None:
        return None
    try:
        return EvidenceRecord.from_json(raw)
    except (json.JSONDecodeError, KeyError, ValueError):
        return None
