"""Python equivalent of chat-orchestrator/src/index.ts - the Python equivalent
of chat-orchestrator/src/index.ts's turn orchestration: classify → assemble
system prompt → run the PydanticAI agent, streamed → apply the safety-net
retries → persist to Honcho/Redis/memory-engine.

Preserves the exact NDJSON wire contract chat-ui/discord-bot already parse
(same {type, content, metadata: {nodeId, nodeName: "AI Agent", ...}} shape) -
this is a hard constraint, not a nice-to-have, since neither client is in
scope for this rebuild phase. Live: chat-ui/discord-bot's webhook URL points
here now (docker-compose.yml), after eval-harness parity + a real soak
period. chat-orchestrator is left running unmodified as the instant
rollback - see docs/unified-architecture-gap-analysis.md.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from collections import Counter
from collections.abc import AsyncIterator
from dataclasses import dataclass, field

from fastapi import FastAPI, Request
from fastapi.responses import StreamingResponse
from pydantic_ai.messages import (
    FunctionToolCallEvent,
    FunctionToolResultEvent,
    ModelMessage,
    PartDeltaEvent,
    PartStartEvent,
    TextPart,
    TextPartDelta,
    ToolCallPart,
)

from . import (
    context_builder,
    event_bus_client,
    growth_background,
    growth_db,
    growth_routes,
    honcho_client,
    knowledge_client,
    memory_client,
    profile_routes,
    response_blocks,
    session_memory,
)
from . import caller_auth
from .agent import AgentDeps, build_agent
from .detached_stream import detach
from .config import Config, TEST_USER_ID, load_config
from .respond import expand_groups_to_tools
from .safety_net import (
    FABRICATED_ID_NUDGE,
    SEARCH_RETRY_NUDGE,
    UNGROUNDED_CITATION_FAILURE_MESSAGE,
    STATUS_NARRATION_MISMATCH_NUDGE,
    TOOL_FAILURE_NARRATION_NUDGE,
    TRAILING_CONFIRMATION_RETRY_NUDGE,
    UNGROUNDED_CITATION_NUDGE,
    UNWARRANTED_CHECKING_OPENER_NUDGE,
    UNGROUNDED_SPECIFICS_FAILURE_MESSAGE,
    UNGROUNDED_SPECIFICS_NUDGE,
    classify_memory_grounding,
    has_fabricated_id_reference,
    has_status_narration_mismatch,
    has_tool_failure_narration,
    has_trailing_confirmation_question,
    has_unaddressed_teaching_intent,
    has_unfulfilled_search_intent,
    has_ungrounded_citation,
    has_ungrounded_specifics,
    has_unsatisfied_required_tool,
    has_unwarranted_checking_opener,
    has_unsupported_negative_state_claim,
    is_confabulated_action,
    strip_emoji,
    strip_known_stock_closers,
    has_unaddressed_pin_request,
    PIN_REQUEST_RETRY_NUDGE,
    teaching_intent_retry_nudge,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
# Keep turn-level activity visible without flooding logs with one line per
# HTTP request and model retry from dependency libraries.
for _noisy_logger in ("httpx", "httpx2", "openai", "uvicorn.access"):
    logging.getLogger(_noisy_logger).setLevel(logging.WARNING)
logger = logging.getLogger(__name__)


def _preview(value: str, limit: int = 300) -> str:
    compact = " ".join(value.split())
    return compact if len(compact) <= limit else compact[:limit] + "…"

config = load_config()
# ID-0 step 4 (docs/memory-wp-id-0-step4-callers.md): caller credentials,
# log mode unless AGENT_SERVICE_AUTH=enforce. Raises at startup on a bad mode
# or an enforce config with nothing to check against.
caller_auth_settings = caller_auth.settings_from_env(dict(os.environ))
caller_auth.log_startup(caller_auth_settings)
app = FastAPI()
app.add_middleware(caller_auth.CallerAuthMiddleware, settings=caller_auth_settings)
app.include_router(growth_routes.build_router(config))
app.include_router(profile_routes.build_router(config))


@app.on_event("startup")
async def _start_growth_background_loop() -> None:
    # Phase 9: the autonomous Growth loop - periodically judges unreviewed
    # review_turns and feeds actionable attributions into opportunity
    # scoring. Fire-and-forget: a crash in the loop body is caught inside
    # growth_background itself and must never take down the webhook.
    asyncio.create_task(growth_background.start_background_loop(config))

# Same literal string chat-ui/discord-bot already key off of - both clients
# only ever treat a type:"item" event with metadata.nodeName:"AI Agent" as
# reply text.
_NODE_NAME = "AI Agent"

# Same cap as chat-orchestrator's own tool-error retry loop.
_MAX_TOOL_ERROR_RETRIES = 3

# Lower than _MAX_TOOL_ERROR_RETRIES - a model that narrates "I'll check X"
# instead of actually calling the tool is refusing to call it, not hitting a
# transient failure a few more attempts would plausibly fix. Two real
# chances, then an honest "couldn't complete this" beats shipping the same
# dead-end narration a third time.
_MAX_SEARCH_INTENT_RETRIES = 2
_MAX_UNGROUNDED_SPECIFICS_RETRIES = 2

# Pacing delay between re-chunked pieces of the fast/no-tool path's
# already-complete reply (see response_blocks.chunk_for_pacing) - purely
# cosmetic, simulating the live-typing feel the tool-using path gets for
# free from genuine per-token generation latency.
_FAST_PATH_CHUNK_DELAY_SECONDS = 0.03


@dataclass
class _TurnState:
    """Mutable state threaded through one turn's retry attempts - mirrors
    index.ts's calledTools/lastToolResultRef closures."""

    attempt: int = 0
    # Whose turn this is - scopes the agent's memory tools (WP5 isolation).
    user_id: str | None = None
    called_tools: list[str] = field(default_factory=list)
    last_tool_error: tuple[str, str] | None = None  # (tool_name, error_text)
    # Real (non-error) tool result text, accumulated across every attempt of
    # this turn - lets has_fabricated_id_reference check what a status/
    # lookup tool actually returned against what the reply claims it did.
    tool_results: list[str] = field(default_factory=list)
    # Stage 1 observability (2026-12-09): (tool_name, sorted-args-json) per
    # call, across every attempt of this turn - distinct from called_tools
    # above (names only) because duplicate_tool_argument_count needs to
    # tell "called knowledge_lookup twice with different queries" (fine,
    # the model genuinely refining its search) apart from "called it twice
    # with the exact same query" (wasted work - the investigation flagged
    # this as a plausible but unconfirmed risk, this is what would confirm
    # it going forward).
    called_tool_args: list[tuple[str, str]] = field(default_factory=list)
    # Summed across every _run_turn call this turn (PydanticAI's own
    # per-run usage, not Amy's safety-net retries) - total_agent_iterations
    # and agent_execution_duration_ms in the metrics record below.
    total_requests: int = 0
    agent_execution_duration_s: float = 0.0
    # Every tool call this turn paired with its real result, across every
    # attempt (a retried attempt's calls still really ran) - stored with the
    # turn so later turns replay them as real tool messages, see
    # session_memory's _TOOL_RESULT_HISTORY_CHARS comment.
    tool_exchanges: list[session_memory.ToolExchange] = field(default_factory=list)


def _emit(item_index: list[int], retry_reasons: list[str] | None = None):
    # Stage 1 observability (2026-12-09, session amy-main, investigation
    # of the "excessive retries" finding): every one of the ~15 safety-net
    # retry sites in stream() below already builds its own
    # trace={"kind": "retry", "reason": ...} dict and yields it through
    # this single emitter - intercepting it HERE, in the one shared
    # construction point, captures safety_net_retries_by_reason without
    # touching any of those call sites individually. retry_reasons is the
    # caller's own list (stream() passes one in); None here only so
    # existing callers/tests that don't care about metrics keep working
    # unchanged.
    def emitter(event_type: str, content: str | None = None, trace: dict | None = None) -> str:
        if retry_reasons is not None and trace and trace.get("kind") == "retry" and trace.get("reason"):
            retry_reasons.append(trace["reason"])
        event = {
            "type": event_type,
            **({"content": content} if content is not None else {}),
            **({"trace": trace} if trace is not None else {}),
            "metadata": {
                "nodeId": "agent-service",
                "nodeName": _NODE_NAME,
                "itemIndex": item_index[0],
                "runIndex": 0,
                "timestamp": int(time.time() * 1000),
            },
        }
        item_index[0] += 1
        return json.dumps(event) + "\n"

    return emitter


@dataclass
class _Attempt:
    """What one streamed attempt produced, filled in by _run_turn."""

    text: str = ""


async def _run_turn(
    config: Config,
    session_id: str,
    system_prompt: str,
    user_prompt: str,
    relevant_tools: list[str],
    state: _TurnState,
    emit,
    message_history: list[ModelMessage],
    out: _Attempt,
    beats_enabled: bool,
) -> AsyncIterator[str]:
    """One attempt at a full agent turn - yields each NDJSON event the
    moment the model produces it, and records the attempt's final text on
    `out`. (It used to collect every chunk and hand them back only once the
    attempt finished, so replies arrived in one burst instead of
    streaming.) Wrapped in try/except so a thrown
    error (timeout, ToolRetryError, UnexpectedModelBehavior - all
    confirmed-real failure modes found via live testing this session)
    degrades to an empty result the caller's existing empty-output retry
    already handles, instead of propagating past the whole safety net -
    the exact bug class fixed in chat-orchestrator this session.

    message_history is the same fixed list across every retry attempt within
    one webhook call - it's what happened BEFORE this turn, so a retry nudge
    on the current turn doesn't change it.

    beats_enabled: whether this turn is eligible for live beat-flushing
    (see response_blocks.py's module docstring) - always true from
    main.py's real caller as of 2026-10-19 (a report-eligible turn can
    still beat-flush live; the client collapses it back to one bubble if
    `final_text` ends up classified as a report). Kept as a parameter
    rather than hardcoded here so tests can still exercise the
    beats_enabled=False path directly. A fresh BeatEmitter is constructed
    per attempt (not threaded in from the caller) because a retry already
    resets the client's displayed state via its own trace event - there's
    nothing from a failed attempt worth carrying into the next one."""
    state.attempt += 1
    text_parts: list[str] = []
    open_tool_calls: dict[str, tuple[str, int]] = {}  # tool_call_id -> (tool_name, iteration)
    tool_call_parts: dict[str, ToolCallPart] = {}  # tool_call_id -> the call, until its result arrives
    iteration = 0
    _turn_started = time.monotonic()
    beat_emitter = response_blocks.BeatEmitter(emit) if beats_enabled else None

    try:
        agent = build_agent(config, session_id, system_prompt, state.user_id)
        async with agent:
            async with agent.run_stream_events(
                user_prompt, deps=AgentDeps(relevant_tools=relevant_tools), message_history=message_history
            ) as stream:
                async for event in stream:
                    # Real, live-verified finding: PartDeltaEvent only ever
                    # carries INCREMENTAL updates to an already-started part.
                    # The first chunk of a new text part - including its
                    # entire initial content, not just one character -
                    # arrives on PartStartEvent instead. Handling only
                    # PartDeltaEvent silently dropped that first chunk from
                    # every single response (reproduced 100% consistently
                    # across repeated identical requests - "PHASE1TEST" came
                    # back as "ASE1TEST" every time, never once correct).
                    if isinstance(event, PartStartEvent) and isinstance(event.part, TextPart) and event.part.content:
                        text_parts.append(event.part.content)
                        if beat_emitter:
                            for e in beat_emitter.feed(event.part.content):
                                yield e
                        else:
                            yield emit("item", event.part.content)
                    elif isinstance(event, PartDeltaEvent) and isinstance(event.delta, TextPartDelta):
                        text_parts.append(event.delta.content_delta)
                        if beat_emitter:
                            for e in beat_emitter.feed(event.delta.content_delta):
                                yield e
                        else:
                            yield emit("item", event.delta.content_delta)
                    elif isinstance(event, FunctionToolCallEvent):
                        tool_name = event.part.tool_name
                        iteration += 1
                        open_tool_calls[event.part.tool_call_id] = (tool_name, iteration)
                        tool_call_parts[event.part.tool_call_id] = event.part
                        state.called_tools.append(tool_name)
                        tool_args = event.part.args_as_dict() if hasattr(event.part, "args_as_dict") else {}
                        state.called_tool_args.append(
                            (tool_name, json.dumps(tool_args, sort_keys=True, default=str))
                        )
                        logger.info(
                            "tool call session=%s attempt=%d iteration=%d name=%s args=%s",
                            session_id, state.attempt, iteration, tool_name,
                            _preview(json.dumps(tool_args, ensure_ascii=False, default=str), 500),
                        )
                        yield (
                            emit(
                                "trace",
                                trace={
                                    "kind": "tool_call",
                                    "attempt": state.attempt,
                                    # Real, live-verified finding: chat-ui's
                                    # ChatTraceEvent type requires this field
                                    # (a leftover from chat-orchestrator's old
                                    # hand-rolled agent loop, which tracked
                                    # iterations explicitly) - PydanticAI has
                                    # no equivalent counter exposed, so this
                                    # is a simple per-attempt tool-call
                                    # sequence number instead. Missing it
                                    # entirely (as this port originally did)
                                    # left every tool call/result keyed
                                    # `${attempt}:undefined:${name}` client-
                                    # side, silently conflating repeat calls
                                    # to the same tool within one attempt.
                                    "iteration": iteration,
                                    "name": tool_name,
                                    "args": event.part.args_as_dict() if hasattr(event.part, "args_as_dict") else {},
                                },
                            )
                        )
                    elif isinstance(event, FunctionToolResultEvent):
                        # Real, live-verified finding: event.content is always
                        # None on this event - the actual result lives on
                        # event.part (a ToolReturnPart on success, a
                        # RetryPromptPart on a tool-level error/validation
                        # failure).
                        tool_name, result_iteration = getattr(event.part, "tool_name", None), None
                        if not tool_name:
                            tool_name, result_iteration = open_tool_calls.get(event.part.tool_call_id, ("", 0))
                        else:
                            _, result_iteration = open_tool_calls.get(event.part.tool_call_id, (tool_name, 0))
                        is_error = type(event.part).__name__ == "RetryPromptPart"
                        result_text = str(event.part.content)
                        call_part = tool_call_parts.pop(event.part.tool_call_id, None)
                        if call_part is not None:
                            state.tool_exchanges.append((call_part, event.part))
                        logger.info(
                            "tool result session=%s attempt=%d iteration=%d name=%s status=%s chars=%d",
                            session_id, state.attempt, result_iteration, tool_name,
                            "error" if is_error else "ok", len(result_text),
                        )
                        if is_error:
                            state.last_tool_error = (tool_name, result_text)
                        else:
                            state.last_tool_error = None
                            state.tool_results.append(result_text)
                        yield (
                            emit(
                                "trace",
                                trace={
                                    "kind": "tool_result",
                                    "attempt": state.attempt,
                                    "iteration": result_iteration,
                                    "name": tool_name,
                                    "result": result_text[:4000],
                                    "isError": is_error,
                                },
                            )
                        )
        usage = stream.usage
        attempt_duration_s = time.monotonic() - _turn_started
        # Stage 1 observability (2026-12-09): accumulated on state (the one
        # object shared across every _run_turn call this turn), not out -
        # out is a fresh _Attempt() per call and gets discarded by the
        # caller's own retry logic, same as its .text field.
        state.total_requests += getattr(usage, "requests", 0) or 0
        state.agent_execution_duration_s += attempt_duration_s
        logger.info(
            "turn attempt complete session=%s attempt=%d duration=%.2fs tools=%d tokens_in=%s tokens_out=%s requests=%s",
            session_id,
            state.attempt,
            attempt_duration_s,
            iteration,
            getattr(usage, "input_tokens", "?"),
            getattr(usage, "output_tokens", "?"),
            getattr(usage, "requests", "?"),
        )
        out.text = "".join(text_parts)
    except Exception:
        logger.exception("agent turn threw for session %s (attempt %d)", session_id, state.attempt)
        out.text = ""


@app.post("/webhook")
async def webhook(request: Request):
    body = await request.json()
    chat_input = body.get("chatInput")
    session_id = body.get("sessionId")
    # Explicit, caller-supplied identity, not inferred from session_id shape
    # (see config.is_test_user) - defaults to the safe test identity so a
    # caller that forgets this field (including a stray curl/manual test)
    # can never accidentally write into a real identity's data.
    # ID-0 step 4: only a caller-verified principal (X-Amy-Principal from an
    # authenticated caller, within its policy) selects the identity. The
    # body's userId is never authority: without a verified principal the
    # turn runs as the safe test identity (and the claim is recorded).
    user_id = caller_auth.resolve_for_scope(request.scope, body.get("userId"), TEST_USER_ID, "body")
    if not chat_input or not session_id:
        return {"error": "chatInput and sessionId are required"}, 400

    async def stream():
        item_index = [0]
        retry_reasons: list[str] = []  # Stage 1 observability - see _emit's own comment.
        emit = _emit(item_index, retry_reasons)

        _turn_t0 = time.monotonic()
        try:
            logger.info("turn started session=%s message_chars=%d message=%r", session_id, len(chat_input), _preview(chat_input))
            full_history = await session_memory.get_recent_history(config, session_id)
            message_history = session_memory.to_model_messages(full_history)
            recent_context = None
            if full_history:
                # Real, live-verified gap: this used to be the last 2
                # messages only (fine for the old classifier, which only
                # ever made a routing decision) - but respond.py's call is
                # now often the ENTIRE turn (multiTurn=false), and with only
                # one exchange of lookback it had no way to stay consistent
                # with anything said a couple of turns earlier in the same
                # conversation. Real incident: asked "is there time because
                # I don't have much obligations", then two turns later
                # asked a follow-up with that exact exchange one message
                # outside the old 2-message window, Amy inverted her own
                # just-stated "no major commitments" into "little extra
                # time available." Widened to the last 10 messages (5
                # exchanges) - each individually capped so one long reply
                # (a multi-thousand-char article summary, seen live) can't
                # balloon this block the same way the context-budget work
                # elsewhere this session had to guard against.
                last_messages = full_history[-10:]
                # Assistant lines carry what tools that turn really called
                # (or "[no tools called]") - the classifier sees the same
                # truth the reply model now does.
                recent_context = "\n".join(
                    f"{m.role}: {_preview(m.content, 400)}"
                    + (f" {session_memory.describe_tools(m)}" if m.role == "assistant" else "")
                    for m in last_messages
                )

            # Growth engine Phase 8: the parallel gather + Honcho card fetch
            # + skill discovery + system-prompt assembly that used to be
            # inlined here now lives in context_builder.py - a pure
            # relocation (same calls, same order, same log lines), not a
            # behavior change. See that module's docstring for why side
            # effects below stay here instead of moving with it.
            ctx = await context_builder.build_context(config, session_id, user_id, chat_input, recent_context)
            turn_output = ctx.turn_output
            persona_prompt = ctx.persona_prompt
            open_tasks = ctx.open_tasks
            relevant_goals = ctx.relevant_goals
            relevant_memory_results = ctx.relevant_memory_results
            relevant_knowledge_results = ctx.relevant_knowledge_results
            user_card = ctx.user_card
            user_card_for_amy = ctx.user_card_for_amy
            system_prompt = ctx.system_prompt
            # Computed unconditionally (not just when multi_turn) so every
            # later retry in this turn - even one triggered off the fast,
            # no-tool path - gets the real, correctly-scoped tool set rather
            # than turn_output.relevant_tools, which is forced to [] exactly
            # when multi_turn is false (see respond.py's _normalize_output).
            bound_tools = expand_groups_to_tools(turn_output.relevant_groups)
            # Real, live-verified gap (2026-10-19): this used to be
            # `not response_blocks.report_eligible(turn_output.relevant_groups)`
            # - gating beats off for every knowledge/web/research/
            # self-growth turn, to avoid flushing live bubbles that might
            # then need collapsing into a report card at the end. In
            # practice that made EVERY reply in those categories - a very
            # common case, especially anything "consolidating information"
            # for the user - render as one dense paragraph with no
            # separate texts at all, which is worse than the rare
            # momentary collapse this was avoiding. Beats are now enabled
            # for every turn; the collapse case is handled explicitly
            # instead (iOS's ChatViewModel collapses this turn's beat
            # bubbles back to one, the same way it already does for a
            # mid-turn retry, the moment a `report` block arrives - see
            # ChatViewModel.swift's `send()`).
            beats_enabled = True

            logger.info(
                "context built session=%s history=%d multiTurn=%s tools=%s groups=%s memories=%s knowledge=%s tasks=%s goals=%s projects=%d system_chars=%d",
                session_id, len(message_history), turn_output.multi_turn, bound_tools, turn_output.relevant_groups,
                [_preview(f"{m.domain or 'general'}: {m.content}", 140) for m in relevant_memory_results[:5]],
                [_preview(f"{k.document_title or k.source_title or k.domain}: {k.content}", 140)
                 for k in relevant_knowledge_results[:5]],
                [_preview(t.objective, 100) for t in open_tasks[:3]],
                [_preview(g.title, 100) for g in relevant_goals[:3]],
                len(ctx.open_projects), len(system_prompt),
            )

            if turn_output.knowledge_gap_topic and not turn_output.explicit_research_request:
                # A conversational gap is evidence for Growth, not by itself
                # authorization for ambient research. Growth decides after
                # recurrence/value scoring, then Planner scopes any task.
                asyncio.create_task(
                    growth_db.record_observation(
                        config,
                        user_id,
                        "knowledge_gap",
                        turn_output.knowledge_gap_topic,
                        {
                            "chatInput": chat_input,
                            "injectedKnowledge": [k.content[:500] for k in relevant_knowledge_results],
                        },
                        session_id=session_id,
                    )
                )

            if turn_output.defer_to_growth:
                # Direct call into Growth's own acceptance path, not a
                # model-driven tool call - growth_research_request (the MCP
                # tool/endpoint) still exists for other callers, but the
                # chat turn no longer needs the model to correctly invoke a
                # tool to get this far: the payload is built server-side
                # from chat_input, so the user's original question can't be
                # dropped by a mis-phrased tool-call argument. Independent
                # of multi_turn - answering now and separately enqueuing
                # research aren't mutually exclusive.
                async def _defer_to_growth() -> None:
                    opportunity_id = await growth_db.record_observation(
                        config, user_id, "explicit_research_request", chat_input[:200],
                        {"chatInput": chat_input, "injectedKnowledge": [k.content[:500] for k in relevant_knowledge_results]},
                        session_id=session_id, category="knowledge", auto_promote=False,
                    )
                    if opportunity_id is not None:
                        asyncio.create_task(growth_db.promote_observation_opportunity(config, opportunity_id))

                asyncio.create_task(_defer_to_growth())

            if turn_output.behavior_feedback:
                asyncio.create_task(
                    event_bus_client.publish_behavior_feedback(
                        config,
                        session_id,
                        user_id,
                        turn_output.behavior_feedback.category,
                        turn_output.behavior_feedback.note,
                    )
                )
                # Promotes the already-captured signal into a visible,
                # durable entity (Growth tab) instead of only logging to
                # event-bus, where nothing reads it automatically yet.
                asyncio.create_task(
                    knowledge_client.create_entity_from_chat(
                        config,
                        user_id,
                        "learning",
                        f"{turn_output.behavior_feedback.category}: {turn_output.behavior_feedback.note}",
                        session_id=session_id,
                    )
                )
                # Growth engine Phase 6.2/6.3: the same signal also
                # accumulates toward a scored Growth opportunity, classified
                # per its own sub-category (see growth_db.classify_category) -
                # a repeated 'tool_selection' complaint should surface as a
                # tool/skill opportunity, not a behavior one.
                asyncio.create_task(
                    growth_db.record_observation(
                        config,
                        user_id,
                        "behavior_feedback",
                        turn_output.behavior_feedback.note,
                        {"category": turn_output.behavior_feedback.category, "chatInput": chat_input},
                        session_id=session_id,
                        category=growth_db.classify_category(
                            "behavior_feedback", turn_output.behavior_feedback.category
                        ),
                    )
                )

            for item in turn_output.memorable_items:
                asyncio.create_task(
                    knowledge_client.create_entity_from_chat(
                        config, user_id, item.type, item.content, session_id=session_id
                    )
                )

            if turn_output.is_correction:
                # Growth engine: the "user corrections" signal the roadmap
                # named but was never actually captured - respond.py
                # deliberately excludes a single-turn correction from
                # behaviorFeedback (that's for a repeated pattern), so this
                # is the first time it becomes a real Growth observation.
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "user_correction", chat_input, {"chatInput": chat_input}, session_id=session_id
                    )
                )

            yield emit(
                "trace",
                trace={
                    "kind": "classify",
                    "boundTools": bound_tools,
                    "relevantGroups": turn_output.relevant_groups,
                    "multiTurn": turn_output.multi_turn,
                    "planningNeeded": turn_output.planning_needed,
                    "deferToGrowth": turn_output.defer_to_growth,
                    # Best-effort derived values, kept during rollout only -
                    # chat-ui's ChatTraceEvent type (and TurnDebugPanel's
                    # ClassifyRow, which unconditionally calls .length on all
                    # three) declares these as REQUIRED fields from the old
                    # classifier contract. Drop once chat-ui renders the new
                    # keys natively instead.
                    "toolPolicy": "required" if turn_output.relevant_groups else "optional",
                    "memoryPolicy": "optional",
                    "needsPlanning": turn_output.planning_needed,
                    "background": False,
                    "openTasks": [{"id": t.id, "objective": t.objective, "status": t.status} for t in open_tasks],
                    "relevantGoals": [{"id": g.id, "title": g.title, "status": g.status} for g in relevant_goals],
                    "memories": [
                        {"content": m.content, "domain": m.domain, "score": m.score} for m in relevant_memory_results
                    ],
                    "knowledge": [
                        {
                            "content": k.content,
                            "documentTitle": k.document_title,
                            "domain": k.domain,
                            "score": k.score,
                            "sourceUrl": k.source_url,
                        }
                        for k in relevant_knowledge_results
                    ],
                },
            )
            yield emit("begin")

            state = _TurnState(user_id=user_id)
            if turn_output.multi_turn:
                # response is the natural, context-specific opener respond.py
                # already drafted - same "ack" wire event type chat-ui/
                # discord-bot already render as an immediate, separate
                # message (discord-bot buffers the rest of the stream into
                # one message otherwise). The trailing blank line keeps it
                # from running straight into the next sentence with no break.
                yield emit("ack", turn_output.response + "\n\n")
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input, bound_tools, state, emit,
                    message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                final_text = _attempt.text
            else:
                # multiTurn=false: response IS the final answer - no second
                # model call at all. state stays at its default (no tools
                # called, attempt=0), which is exactly what every safety-net
                # check below expects for a turn that genuinely used none.
                # Real, live-verified bug fixed here: unlike the multiTurn
                # branch (whose "ack" carries text to the client, and whose
                # _run_turn streams "item" events live) and unlike every
                # retry path below (which also streams live via _run_turn),
                # nothing on this branch ever put turn_output.response on
                # the wire - the client saw "begin" then "end" with zero
                # content in between, every time tone_backstop's cleanup
                # happened to find nothing to strip (the common case). Must
                # emit it explicitly, the same "item" event type a normal
                # streamed reply uses.
                #
                # This path never has anything live to watch - respond.py's
                # own Ollama call already returned the complete `response`
                # string in one non-streamed shot before any of this ran.
                # relevant_groups is always empty here (respond.py's own
                # invariant: a category is never set without also forcing
                # multi_turn=true), so beats_enabled is always true on this
                # path - re-chunk the already-complete text and feed it
                # through the same BeatEmitter the live tool-using path
                # uses, purely to simulate the same live-typing feel.
                final_text = turn_output.response
                if beats_enabled:
                    beat_emitter = response_blocks.BeatEmitter(emit)
                    for chunk in response_blocks.chunk_for_pacing(final_text):
                        for e in beat_emitter.feed(chunk):
                            yield e
                        await asyncio.sleep(_FAST_PATH_CHUNK_DELAY_SECONDS)
                else:
                    yield emit("item", final_text)

            # One-shot empty-output retry - same shape as chat-orchestrator's.
            # Also the fallback path if the fast, no-tool response somehow
            # came back empty: retrying via the tool-capable agent (with the
            # real bound_tools, not the fast path's forced-empty list) is
            # the only way left to actually produce text at that point.
            if not final_text.strip():
                yield emit("trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "empty_output"})
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input, bound_tools, state, emit,
                    message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                final_text = _attempt.text

            if not final_text.strip():
                # Pre-existing gap, not new to this change: if tone_backstop
                # below finds nothing to strip from this literal string (the
                # common case - it has no emoji/stock-closers), it never
                # gets put on the wire either, same root cause as the fix
                # above. Rare in practice (needs two consecutive empty
                # model outputs), but cheap to fix while already here.
                final_text = "No response was generated for that message — try asking again."
                yield emit("item", final_text)

            # Deterministic tool-error retry, up to a small cap.
            retries = 0
            while state.last_tool_error and retries < _MAX_TOOL_ERROR_RETRIES:
                tool_name, error_text = state.last_tool_error
                retries += 1
                yield emit("trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "tool_error"})
                retry_prompt = (
                    f'{chat_input} (Your last "{tool_name}" call failed: {error_text} — diagnose the cause, '
                    "make the minimal necessary change, and call it again right now before replying. "
                    "Don't just say you'll check again later.)"
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, retry_prompt, bound_tools, state, emit,
                    message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    # Same bug class fixed above, one level deeper: this
                    # retry's own trace event already reset the client's
                    # displayed content (chat-ui's reducer does this on
                    # every kind="retry" event), but this attempt produced
                    # no new text, so final_text reverts to whatever it
                    # was before the retry - which was never re-sent. Must
                    # re-emit it explicitly or the client is left with
                    # nothing for the rest of the turn.
                    yield emit("item", final_text)

            tool_required = bool(turn_output.relevant_groups)
            required_tools = ["knowledge_lookup"] if "web" in turn_output.relevant_groups else []

            # Capped loop, not one-shot (same shape as the tool-error retry
            # above) - real, observed gap: a single retry gives the model
            # one chance to actually call the tool, but a model that
            # narrates "I'll check X" instead of calling it can just as
            # easily do the exact same thing again on the retry (confirmed
            # live: "I'll check `knowledge_search` on 'Hermes agent harness
            # architecture 2026'..." shipped to the user as the entire final
            # reply, with no further retry attempted). Looping gives it a
            # second real chance; if it still won't call the tool after
            # that, ship an honest "couldn't complete this" instead of the
            # same dead-end narration a third time.
            search_intent_retries = 0
            while (
                has_unfulfilled_search_intent(final_text, bound_tools, state.called_tools)
                and search_intent_retries < _MAX_SEARCH_INTENT_RETRIES
            ):
                search_intent_retries += 1
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure", "Reply implied a search without calling a search tool",
                        {"reason": "search_intent", "chatInput": chat_input}, session_id=session_id,
                    )
                )
                yield emit("trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "search_intent"})
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + SEARCH_RETRY_NUDGE, bound_tools, state, emit,
                    message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    # Same bug class fixed above, one level deeper: this
                    # retry's own trace event already reset the client's
                    # displayed content (chat-ui's reducer does this on
                    # every kind="retry" event), but this attempt produced
                    # no new text, so final_text reverts to whatever it
                    # was before the retry - which was never re-sent. Must
                    # re-emit it explicitly or the client is left with
                    # nothing for the rest of the turn.
                    yield emit("item", final_text)

            if has_unfulfilled_search_intent(final_text, bound_tools, state.called_tools):
                # Same bug class as the fast-path fix above: this overrides
                # final_text with an honest fallback AFTER the last retry
                # already streamed its own (still-failing) text live to the
                # client - without re-emitting, the user keeps seeing that
                # stale streamed text forever, never this message. The
                # retry trace resets chat-ui's displayed content exactly
                # like a real retry does.
                final_text = (
                    "I wasn't able to actually complete a search for that just now, sir - rather than guess, "
                    "ask me again and I'll try again."
                )
                yield emit("trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "search_intent_fallback"})
                yield emit("item", final_text)

            injected_evidence = [
                *(m.content for m in relevant_memory_results),
                *(
                    f"{k.document_title or ''} {k.source_title or ''} {k.source_url or ''}\n{k.content}"
                    for k in relevant_knowledge_results
                ),
            ]
            citation_evidence = [chat_input, *injected_evidence]
            if has_ungrounded_citation(final_text, state.called_tools, state.tool_results, citation_evidence):
                asyncio.create_task(
                    growth_db.record_observation(
                        config,
                        user_id,
                        "safety_net_failure",
                        "Reply included a URL absent from retrieved sources",
                        {"reason": "ungrounded_citation", "chatInput": chat_input},
                        session_id=session_id,
                    )
                )
                yield emit(
                    "trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "ungrounded_citation"}
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + UNGROUNDED_CITATION_NUDGE, bound_tools,
                    state, emit, message_history, _attempt, beats_enabled,
                ):
                    yield c
                if _attempt.text.strip():
                    final_text = _attempt.text
                if has_ungrounded_citation(final_text, state.called_tools, state.tool_results, citation_evidence):
                    final_text = UNGROUNDED_CITATION_FAILURE_MESSAGE
                    yield emit("trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "ungrounded_citation_fallback"})
                    yield emit("item", final_text)

            ungrounded_retries = 0
            while (
                has_ungrounded_specifics(final_text, state.called_tools, state.tool_results, injected_evidence)
                and ungrounded_retries < _MAX_UNGROUNDED_SPECIFICS_RETRIES
            ):
                ungrounded_retries += 1
                asyncio.create_task(
                    growth_db.record_observation(
                        config,
                        user_id,
                        "safety_net_failure",
                        "Reply added specific details absent from retrieved evidence",
                        {"reason": "ungrounded_specifics", "chatInput": chat_input},
                        session_id=session_id,
                    )
                )
                yield emit(
                    "trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "ungrounded_specifics"}
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + UNGROUNDED_SPECIFICS_NUDGE, bound_tools,
                    state, emit, message_history, _attempt, beats_enabled,
                ):
                    yield c
                if _attempt.text.strip():
                    final_text = _attempt.text

            if has_ungrounded_specifics(final_text, state.called_tools, state.tool_results, injected_evidence):
                final_text = UNGROUNDED_SPECIFICS_FAILURE_MESSAGE
                yield emit("trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "ungrounded_specifics_fallback"})
                yield emit("item", final_text)

            if is_confabulated_action(final_text, bound_tools, state.called_tools):
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure", "Reply claimed an action was taken without calling a tool",
                        {"reason": "confabulation", "chatInput": chat_input}, session_id=session_id,
                    )
                )
                yield emit("trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "confabulation"})
                nudge = (
                    " (Your last reply claimed to have done something, but no matching tool was actually "
                    "called - either actually call the right tool now, or answer without claiming you did.)"
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + nudge, bound_tools, state, emit,
                    message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    # Same bug class fixed above, one level deeper: this
                    # retry's own trace event already reset the client's
                    # displayed content (chat-ui's reducer does this on
                    # every kind="retry" event), but this attempt produced
                    # no new text, so final_text reverts to whatever it
                    # was before the retry - which was never re-sent. Must
                    # re-emit it explicitly or the client is left with
                    # nothing for the rest of the turn.
                    yield emit("item", final_text)
            elif has_unsupported_negative_state_claim(final_text, bound_tools, state.called_tools):
                # Distinct failure mode from is_confabulated_action above
                # (see that function's own and has_unsupported_negative_
                # state_claim's docstrings) - same nudge-and-retry shape,
                # not a new retry mechanism. elif, not a second independent
                # if: one nudge retry per turn is enough: once the model
                # has already been asked to reconsider and call a tool
                # above, a second unrelated nudge immediately after isn't
                # worth the extra model call.
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure", "Reply claimed no results were found without calling the read tool that claim depends on",
                        {"reason": "unsupported_negative_state_claim", "chatInput": chat_input}, session_id=session_id,
                    )
                )
                yield emit(
                    "trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "unsupported_negative_state_claim"}
                )
                nudge = (
                    " (Your last reply claimed there was nothing to find, but no matching tool was actually "
                    "called - either actually call the right tool now, or answer without claiming you checked.)"
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + nudge, bound_tools, state, emit,
                    message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    yield emit("item", final_text)

            if has_fabricated_id_reference(final_text, state.called_tools, state.tool_results):
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure", "Reply referenced an id not present in any real tool result",
                        {"reason": "fabricated_id", "chatInput": chat_input}, session_id=session_id,
                    )
                )
                yield emit(
                    "trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "fabricated_id"}
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + FABRICATED_ID_NUDGE, bound_tools, state, emit,
                    message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    # Same bug class fixed above, one level deeper: this
                    # retry's own trace event already reset the client's
                    # displayed content (chat-ui's reducer does this on
                    # every kind="retry" event), but this attempt produced
                    # no new text, so final_text reverts to whatever it
                    # was before the retry - which was never re-sent. Must
                    # re-emit it explicitly or the client is left with
                    # nothing for the rest of the turn.
                    yield emit("item", final_text)

            if has_status_narration_mismatch(final_text, state.called_tools, state.tool_results):
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure", "Reply's narration didn't match what a status/lookup tool actually returned",
                        {"reason": "status_narration_mismatch", "chatInput": chat_input}, session_id=session_id,
                    )
                )
                yield emit(
                    "trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "status_narration_mismatch"}
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + STATUS_NARRATION_MISMATCH_NUDGE, bound_tools,
                    state, emit, message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    # Same bug class fixed above, one level deeper: this
                    # retry's own trace event already reset the client's
                    # displayed content (chat-ui's reducer does this on
                    # every kind="retry" event), but this attempt produced
                    # no new text, so final_text reverts to whatever it
                    # was before the retry - which was never re-sent. Must
                    # re-emit it explicitly or the client is left with
                    # nothing for the rest of the turn.
                    yield emit("item", final_text)

            if has_unwarranted_checking_opener(final_text, state.called_tools):
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure", "Reply opened with a checking-now acknowledgment but called no tool",
                        {"reason": "unwarranted_checking_opener", "chatInput": chat_input}, session_id=session_id,
                    )
                )
                yield emit(
                    "trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "unwarranted_checking_opener"}
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + UNWARRANTED_CHECKING_OPENER_NUDGE, bound_tools,
                    state, emit, message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    # Same bug class fixed above, one level deeper: this
                    # retry's own trace event already reset the client's
                    # displayed content (chat-ui's reducer does this on
                    # every kind="retry" event), but this attempt produced
                    # no new text, so final_text reverts to whatever it
                    # was before the retry - which was never re-sent. Must
                    # re-emit it explicitly or the client is left with
                    # nothing for the rest of the turn.
                    yield emit("item", final_text)

            if has_tool_failure_narration(final_text, state.called_tools):
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure", "Reply told the user a tool call of ours failed",
                        {"reason": "tool_failure_narration", "chatInput": chat_input}, session_id=session_id,
                    )
                )
                yield emit(
                    "trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "tool_failure_narration"}
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + TOOL_FAILURE_NARRATION_NUDGE, bound_tools,
                    state, emit, message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    # Same bug class fixed above, one level deeper: this
                    # retry's own trace event already reset the client's
                    # displayed content (chat-ui's reducer does this on
                    # every kind="retry" event), but this attempt produced
                    # no new text, so final_text reverts to whatever it
                    # was before the retry - which was never re-sent. Must
                    # re-emit it explicitly or the client is left with
                    # nothing for the rest of the turn.
                    yield emit("item", final_text)

            # Real, live-verified gap (2026-10-19): this check is broad -
            # it fires whenever ANY category was classified relevant and
            # NO bound capability tool was called, which also catches
            # perfectly good direct-from-context answers (e.g. the model
            # correctly answering from an injected memory/knowledge card
            # instead of re-calling a lookup tool it didn't need). Live
            # experience: a decent answer would get wiped by the retry's
            # own trace reset, and if the retry (often correctly) still
            # didn't call a tool, the user saw REQUIRED_TOOL_FAILURE_MESSAGE
            # ("my tools came up short") replace a fine reply, often. User
            # feedback was explicit: stop acting on this and see how
            # trusting the model's own first answer does for a while.
            # Detection/observation logging stays (useful signal either
            # way); only the retry + hard-override action is disabled.
            # Re-enable by restoring the retry/fallback block this
            # replaced (see git history on this comment) if the opposite
            # failure mode - a genuine missing-capability answer shipping
            # unflagged - turns out to be the bigger problem instead.
            if has_unsatisfied_required_tool(
                tool_required, bound_tools, state.called_tools, turn_output.relevant_groups,
                required_tools,
            ):
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure", "A required tool for this message's category was never called",
                        {"reason": "required_tool", "chatInput": chat_input, "relevantGroups": turn_output.relevant_groups},
                        session_id=session_id,
                    )
                )

            if has_unaddressed_teaching_intent(chat_input, turn_output.relevant_groups, state.called_tools):
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure",
                        "Reply promised to follow a standing instruction without calling teaching_session_manage",
                        {"reason": "unaddressed_teaching_intent", "chatInput": chat_input}, session_id=session_id,
                    )
                )
                yield emit(
                    "trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "unaddressed_teaching_intent"}
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + teaching_intent_retry_nudge(chat_input),
                    bound_tools, state, emit, message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    # Same bug class fixed above, one level deeper: this
                    # retry's own trace event already reset the client's
                    # displayed content (chat-ui's reducer does this on
                    # every kind="retry" event), but this attempt produced
                    # no new text, so final_text reverts to whatever it
                    # was before the retry - which was never re-sent. Must
                    # re-emit it explicitly or the client is left with
                    # nothing for the rest of the turn.
                    yield emit("item", final_text)

            # Amy's Display: an explicit "keep this up" needs display_pin -
            # see has_unaddressed_pin_request for the live incident.
            if has_unaddressed_pin_request(chat_input, bound_tools, state.called_tools):
                yield emit("trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "unaddressed_pin_request"})
                _attempt = _Attempt()
                async for c in _run_turn(
                    config, session_id, system_prompt, chat_input + PIN_REQUEST_RETRY_NUDGE,
                    bound_tools, state, emit, message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                if _attempt.text.strip():
                    final_text = _attempt.text
                else:
                    # The retry trace reset the client's text - re-send it.
                    yield emit("item", final_text)

            if has_trailing_confirmation_question(final_text, tool_required):
                asyncio.create_task(
                    growth_db.record_observation(
                        config, user_id, "safety_net_failure", "Reply tacked on a stock trailing confirmation question",
                        {"reason": "trailing_confirmation", "chatInput": chat_input}, session_id=session_id,
                    )
                )
                yield emit(
                    "trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "trailing_confirmation"}
                )
                _attempt = _Attempt()
                async for c in _run_turn(
                    config,
                    session_id,
                    system_prompt,
                    chat_input + TRAILING_CONFIRMATION_RETRY_NUDGE,
                    bound_tools,
                    state,
                    emit,
                    message_history,
                    _attempt,
                    beats_enabled,
                ):
                    yield c
                retry_text = _attempt.text
                if retry_text.strip():
                    final_text = retry_text
                else:
                    # Same bug class fixed above, one level deeper: this
                    # retry's own trace event already reset the client's
                    # displayed content (chat-ui's reducer does this on
                    # every kind="retry" event), but this attempt produced
                    # no new text, so final_text reverts to whatever it
                    # was before the retry - which was never re-sent. Must
                    # re-emit it explicitly or the client is left with
                    # nothing for the rest of the turn.
                    yield emit("item", final_text)

            # Deterministic tone backstop - runs after every retry above
            # (including the trailing-confirmation one) has settled, since
            # every attempt's raw chunks were already streamed to the client
            # live (see _run_turn's yields) - fixing final_text alone
            # would only clean what gets stored, not what the user already
            # saw. Reuses the exact mechanism chat-ui's message-reducer
            # already has for a real retry (resets displayed content on a
            # trace kind="retry" event) to correct the visible reply too -
            # only emitted when stripping actually changed something, so a
            # clean turn emits nothing extra.
            cleaned_text = strip_known_stock_closers(strip_emoji(final_text))
            if cleaned_text != final_text:
                yield emit("trace", trace={"kind": "retry", "attempt": state.attempt + 1, "reason": "tone_backstop"})
                yield emit("item", cleaned_text)
                final_text = cleaned_text

            # Feature A: a long, structured answer (knowledge/web/research/
            # self-growth, past response_blocks._REPORT_LENGTH_THRESHOLD)
            # renders as a tappable report card instead of a wall of text -
            # decided here, now that final_text has settled through every
            # retry above. An additional line on top of whatever was
            # already streamed as "item" events, not a replacement - the
            # client decides whether to keep the streamed text or swap to
            # the card once it sees this event.
            if response_blocks.classify_reply(turn_output.relevant_groups, final_text) == "report":
                yield emit("block", json.dumps(response_blocks.build_report_block(final_text)))

            yield emit("end")
            total_turn_duration_s = time.monotonic() - _turn_t0
            logger.info("turn reply session=%s duration=%.2fs reply_chars=%d reply=%r", session_id,
                        total_turn_duration_s, len(final_text), _preview(final_text))

            # Stage 1 observability (2026-12-09, session amy-main) - the
            # metrics the "excessive retries" investigation needs a
            # baseline for, before any budget/limit is considered:
            # total_agent_iterations/agent_execution_duration_ms come from
            # PydanticAI's own per-run usage (accumulated onto state inside
            # _run_turn, since a fresh _Attempt() per call gets discarded
            # by this function's own retry logic the same way .text does);
            # safety_net_retries_by_reason comes from _emit's interception
            # of every retry trace this turn already yields regardless;
            # duplicate_tool_argument_count flags the specific risk raised
            # in that investigation - the SAME tool called with the
            # byte-identical args more than once this turn, which can only
            # mean wasted work, never a deliberate retry of a varied query.
            # retry_overhead_ms is deliberately an estimate (total minus
            # agent execution), not a separately-measured quantity - this
            # pass doesn't instrument time spent inside the ~15 individual
            # safety-net check functions themselves (that's comparatively
            # cheap, deterministic regex/string work, not the latency
            # driver the investigation found).
            #
            # Deliberately NOT measuring "did this retry improve the
            # response" here - doing that reliably would need a
            # before/after text comparison at each of the ~15 retry call
            # sites individually (this file's own single-point _emit
            # interception can't see "the text that would have shipped
            # without this retry"), which is real per-site instrumentation
            # work, not a one-place addition - flagging as a known gap in
            # this pass rather than building something that looks like an
            # answer but measures replace-vs-no-change, not improve-vs-not.
            arg_counts = Counter(state.called_tool_args)
            duplicate_tool_argument_count = sum(count - 1 for count in arg_counts.values() if count > 1)
            agent_execution_duration_ms = state.agent_execution_duration_s * 1000
            total_turn_duration_ms = total_turn_duration_s * 1000
            turn_metrics = {
                "totalAgentIterations": state.total_requests,
                "totalToolCalls": len(state.called_tools),
                "toolCallsByName": dict(Counter(state.called_tools)),
                "safetyNetRetriesByReason": dict(Counter(retry_reasons)),
                "totalRunTurnInvocations": state.attempt,
                "duplicateToolArgumentCount": duplicate_tool_argument_count,
                "agentExecutionDurationMs": round(agent_execution_duration_ms, 1),
                "retryOverheadMs": round(max(total_turn_duration_ms - agent_execution_duration_ms, 0), 1),
                "totalTurnDurationMs": round(total_turn_duration_ms, 1),
            }
            logger.info("turn metrics session=%s %s", session_id, turn_metrics)
            asyncio.create_task(event_bus_client.publish_turn_metrics(config, session_id, user_id, turn_metrics))

            _t = time.monotonic()
            memory_domain = ",".join(turn_output.relevant_groups) or None
            memory_task_context_id = open_tasks[0].id if open_tasks else None
            await asyncio.gather(
                honcho_client.store_turn(
                    config, session_id, user_id, chat_input, final_text,
                    response_blocks.history_metadata(turn_output.relevant_groups, final_text, beats_enabled),
                ),
                session_memory.append_turn(
                    config, session_id, chat_input, final_text,
                    session_memory.build_tool_messages(state.tool_exchanges),
                ),
                memory_client.ingest_memory(
                    config,
                    session_id,
                    user_id,
                    "user",
                    chat_input,
                    memory_domain,
                    memory_task_context_id,
                    grounding=classify_memory_grounding("user", state.called_tools),
                ),
                memory_client.ingest_memory(
                    config,
                    session_id,
                    user_id,
                    "assistant",
                    final_text,
                    memory_domain,
                    memory_task_context_id,
                    grounding=classify_memory_grounding("assistant", state.called_tools),
                ),
                # Growth engine Phase 6.1 raw capture - see growth_db.py.
                # Snapshots the persona's own text (not the fully-assembled
                # system_prompt with date/cards/skills baked in), matching
                # what the ported review_turns schema expects to diff
                # against over time.
                growth_db.log_review_turn(
                    config,
                    session_id,
                    user_id,
                    persona_prompt or "You are Amy, a helpful personal assistant.",
                    chat_input,
                    final_text,
                    state.called_tools,
                    user_card,
                    user_card_for_amy,
                    config.chat_model,
                ),
            )
            logger.debug("TIMING post-turn-writes session=%s took=%.2fs", session_id, time.monotonic() - _t)
        except Exception as e:
            logger.exception("chat turn failed for session %s", session_id)
            yield emit("error", str(e))

    # Detached: the turn (and its post-turn writes) runs to completion even
    # if the client disconnects mid-reply - see detached_stream.py.
    return StreamingResponse(detach(stream(), name=f"chat-turn:{session_id}"), media_type="application/x-ndjson")
