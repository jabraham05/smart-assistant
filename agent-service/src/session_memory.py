"""Direct port of chat-orchestrator/src/session-memory.ts - replaces n8n's
Postgres Chat Memory node for chat specifically. REDIS_DB (0 prod / 1 test)
keeps the two running instances' session buffers from ever colliding.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, replace

import redis.asyncio as redis
from pydantic_ai.messages import (
    ModelMessage,
    ModelMessagesTypeAdapter,
    ModelRequest,
    ModelResponse,
    RetryPromptPart,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)

from .config import Config

_MAX_TURNS = 15
# 30 days of silence on a session is long past any real "resume this
# conversation" window - matches n8n's Postgres Chat Memory table having no
# TTL of its own in practice (sessions are long-lived) while staying bounded.
_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30

# Real tool-call history (2026-12-09). Until now a stored turn was only
# {user, amy} text, so the model saw its own past replies with every tool
# call stripped out - "Here is your Agenda view" looked identical whether
# display_show had actually run or not. Live (session amy-web): over 16
# display turns Amy claimed a view was up ~9 times without calling any
# tool, getting worse as her own unbacked claims filled the history and
# taught her that saying it was the same as doing it. Each turn now also
# stores its actual tool calls and results (PydanticAI's own ToolCallPart /
# ToolReturnPart / RetryPromptPart, not a reconstruction from text) and
# replays them as real tool messages. Bounded so history can't swamp the
# prompt budget: results are truncated, calls per turn are capped, and
# only the most recent turns carry them (older turns stay text-only).
_TOOL_RESULT_HISTORY_CHARS = 600
_MAX_TOOL_CALLS_PER_TURN = 8
_TOOL_HISTORY_TURNS = 6

logger = logging.getLogger(__name__)

_client: redis.Redis | None = None


def _get_client(config: Config) -> redis.Redis:
    global _client
    if _client is None:
        _client = redis.Redis(host=config.redis.host, port=config.redis.port, db=config.redis.db)
    return _client


def _key(session_id: str) -> str:
    return f"agent-service:session:{session_id}"


def _honcho_init_key(session_id: str) -> str:
    return f"agent-service:honcho-init:{session_id}"


async def is_honcho_initialized(config: Config, session_id: str) -> bool:
    """Real, live-verified finding: ensure_session_exists/set_user_observe_
    config were being re-sent to Honcho's cloud API on EVERY single turn
    with memory_policy != 'none', even though both are idempotent one-time
    session setup - a real, measured ~1-2s of external network round-trips
    paid again on every turn for no benefit after the first. This flag lets
    the caller skip both after the first time for a given session."""
    client = _get_client(config)
    return bool(await client.exists(_honcho_init_key(session_id)))


async def mark_honcho_initialized(config: Config, session_id: str) -> None:
    client = _get_client(config)
    await client.set(_honcho_init_key(session_id), "1", ex=_SESSION_TTL_SECONDS)


@dataclass(frozen=True)
class StoredTurn:
    user: str
    amy: str


@dataclass(frozen=True)
class HistoryMessage:
    role: str  # "user" | "assistant"
    content: str
    # Assistant messages only: the turn's real tool calls and their results,
    # in the order they happened, as PydanticAI messages (see
    # _TOOL_RESULT_HISTORY_CHARS's comment).
    tool_messages: tuple[ModelMessage, ...] = ()


ToolExchange = tuple[ToolCallPart, "ToolReturnPart | RetryPromptPart"]


def _truncate_result(part: ToolReturnPart | RetryPromptPart) -> ToolReturnPart | RetryPromptPart:
    text = part.content if isinstance(part.content, str) else json.dumps(part.content, default=str)
    if len(text) > _TOOL_RESULT_HISTORY_CHARS:
        text = text[:_TOOL_RESULT_HISTORY_CHARS] + "… [truncated]"
    return replace(part, content=text)


def build_tool_messages(exchanges: list[ToolExchange]) -> list[ModelMessage]:
    """The turn's tool calls as a call/result message pair each - every
    ToolCallPart immediately followed by its own result, so the history is
    always valid to replay (a call with no matching result is rejected by
    the model API). Keeps the LAST calls if there were too many: those are
    the ones the final reply was based on."""
    messages: list[ModelMessage] = []
    for call, result in exchanges[-_MAX_TOOL_CALLS_PER_TURN:]:
        messages.append(ModelResponse(parts=[call]))
        messages.append(ModelRequest(parts=[_truncate_result(result)]))
    return messages


def _serialize_turn(user_message: str, amy_message: str, tool_messages: list[ModelMessage] | None) -> str:
    turn: dict = {"user": user_message, "amy": amy_message}
    if tool_messages:
        turn["tools"] = ModelMessagesTypeAdapter.dump_python(tool_messages, mode="json")
    return json.dumps(turn)


def _parse_turn(item: str | bytes, include_tools: bool) -> list[HistoryMessage]:
    try:
        turn = json.loads(item)
    except (json.JSONDecodeError, TypeError):
        return []
    tool_messages: tuple[ModelMessage, ...] = ()
    if include_tools and turn.get("tools"):
        try:
            tool_messages = tuple(ModelMessagesTypeAdapter.validate_python(turn["tools"]))
        except Exception:
            # A stored shape from another PydanticAI version shouldn't take
            # the whole history down - the turn just falls back to text.
            logger.warning("could not parse stored tool history; using text only", exc_info=True)
    return [
        HistoryMessage(role="user", content=turn["user"]),
        HistoryMessage(role="assistant", content=turn["amy"], tool_messages=tool_messages),
    ]


async def append_turn(
    config: Config,
    session_id: str,
    user_message: str,
    amy_message: str,
    tool_messages: list[ModelMessage] | None = None,
) -> None:
    client = _get_client(config)
    turn = _serialize_turn(user_message, amy_message, tool_messages)
    key = _key(session_id)
    await client.rpush(key, turn)
    await client.ltrim(key, -_MAX_TURNS, -1)
    await client.expire(key, _SESSION_TTL_SECONDS)


async def get_recent_history(config: Config, session_id: str) -> list[HistoryMessage]:
    client = _get_client(config)
    raw = await client.lrange(_key(session_id), 0, -1)

    messages: list[HistoryMessage] = []
    for i, item in enumerate(raw):
        messages.extend(_parse_turn(item, include_tools=i >= len(raw) - _TOOL_HISTORY_TURNS))
    return messages


def describe_tools(message: HistoryMessage) -> str:
    """One-line account of a past turn's real tool calls for the respond
    classifier's plain-text recent_context, e.g. "[tools: display_show
    {"view": "agenda"} -> ok]" - or "[no tools called]" for an assistant
    turn that had none, which is exactly what the classifier needs to see
    after a reply that claimed an action."""
    if message.role != "assistant":
        return ""
    calls: list[str] = []
    for msg in message.tool_messages:
        for part in msg.parts:
            if isinstance(part, ToolCallPart):
                args = json.dumps(part.args_as_dict(), ensure_ascii=False, default=str)
                calls.append(f"{part.tool_name} {args[:80]}")
            elif isinstance(part, (ToolReturnPart, RetryPromptPart)) and calls:
                # PydanticAI 2.x reports a failed call as a ToolReturnPart
                # with outcome "retried"/"failed" (RetryPromptPart is
                # deprecated and loads back as one), so go by outcome.
                ok = isinstance(part, ToolReturnPart) and getattr(part, "outcome", "success") == "success"
                calls[-1] = f"{calls[-1]} -> {'ok' if ok else 'error'}"
    return f"[tools: {'; '.join(calls)}]" if calls else "[no tools called]"


def to_model_messages(history: list[HistoryMessage]) -> list[ModelMessage]:
    """Real, live-verified finding: get_recent_history's result used to feed
    only a 1-turn "recent_context" string into the tool classifier - the
    actual reply-generating Agent never received message_history at all, so
    every turn was stateless from the model's own perspective (continuity
    depended entirely on system-prompt injection: Honcho cards, memory-engine
    search, open tasks/goals/projects - none of which is "what did we just
    say"). Confirmed live: a fact stated two messages earlier in the same
    Discord session was completely forgotten. PydanticAI's message_history
    takes ModelRequest (user turn, UserPromptPart) / ModelResponse (assistant
    turn, TextPart) objects directly - no builder utility exists in the
    package for this, this is the documented manual-construction pattern.
    Deliberately excludes SystemPromptPart: the current turn's system prompt
    is already applied fresh via Agent(instructions=...) at construction
    time, so duplicating it here would only make it stale."""
    result: list[ModelMessage] = []
    for m in history:
        if m.role == "user":
            result.append(ModelRequest(parts=[UserPromptPart(m.content)]))
        else:
            # The turn's real tool calls/results, then the reply built on them.
            result.extend(m.tool_messages)
            result.append(ModelResponse(parts=[TextPart(m.content)]))
    return result
