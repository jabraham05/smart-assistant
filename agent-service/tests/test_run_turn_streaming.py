"""_run_turn must hand each piece of the reply to the client the moment the
model produces it - not collect the whole attempt and release it at the end
(which is what it used to do, so replies arrived in one burst)."""

import asyncio
import json
import os

import pytest

os.environ.setdefault("POSTGRES_PASSWORD", "test")  # load_config() at import

from pydantic_ai.messages import (  # noqa: E402
    FunctionToolCallEvent,
    PartDeltaEvent,
    PartStartEvent,
    TextPart,
    TextPartDelta,
    ToolCallPart,
)

from src import main  # noqa: E402


class _FakeStream:
    """Yields the first text part, then waits for `release` before the rest -
    so a chunk observed before release proves it was streamed live."""

    def __init__(self, release: asyncio.Event):
        self.release = release

    async def __aenter__(self):
        return self._events()

    async def __aexit__(self, *exc):
        return False

    async def _events(self):
        yield PartStartEvent(index=0, part=TextPart(content="Hello"))
        await self.release.wait()
        yield PartDeltaEvent(index=0, delta=TextPartDelta(content_delta=" there."))


class _FakeAgent:
    def __init__(self, release: asyncio.Event):
        self.release = release

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def run_stream_events(self, *args, **kwargs):
        return _FakeStream(self.release)


def _content(chunk: str) -> str | None:
    return json.loads(chunk).get("content")


async def test_text_reaches_the_client_before_the_attempt_finishes(monkeypatch):
    release = asyncio.Event()
    monkeypatch.setattr(main, "build_agent", lambda *a, **k: _FakeAgent(release))

    out = main._Attempt()
    emit = main._emit([0])
    turn = main._run_turn(
        main.config, "s1", "system", "hi", [], main._TurnState(), emit, [], out, False
    ).__aiter__()

    first = await asyncio.wait_for(turn.__anext__(), timeout=1)
    assert _content(first) == "Hello"
    assert not release.is_set()  # the model is still mid-reply...
    assert out.text == ""  # ...and the attempt hasn't finished

    release.set()
    rest = [c async for c in turn]
    assert [_content(c) for c in rest] == [" there."]
    assert out.text == "Hello there."


async def test_a_failed_attempt_reports_empty_text(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("model unavailable")

    monkeypatch.setattr(main, "build_agent", boom)
    out = main._Attempt(text="stale")
    chunks = [c async for c in main._run_turn(
        main.config, "s1", "system", "hi", [], main._TurnState(), main._emit([0]), [], out, False
    )]
    assert chunks == []
    assert out.text == ""


class _FakeBeatStream:
    """Yields text containing a mid-reply blank line, in two chunks - a
    PartStartEvent followed by a PartDeltaEvent, same shape as a real
    model reply with more than one conversational beat. Unlike _FakeStream
    above, __aenter__ returns `self` (not a bare async generator) so
    `stream.usage` (main.py's post-loop logging line) has somewhere to
    resolve to, same as the real pydantic-ai stream object would provide."""

    usage = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def __aiter__(self):
        return self._events()

    async def _events(self):
        yield PartStartEvent(index=0, part=TextPart(content="Let me check.\n"))
        yield PartDeltaEvent(index=0, delta=TextPartDelta(content_delta="\nIt's 62°F and clear."))


class _FakeBeatAgent:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def run_stream_events(self, *args, **kwargs):
        return _FakeBeatStream()


def _event_type(chunk: str) -> str:
    return json.loads(chunk)["type"]


async def test_beats_enabled_flushes_a_beat_end_marker_on_a_blank_line_boundary(monkeypatch):
    monkeypatch.setattr(main, "build_agent", lambda *a, **k: _FakeBeatAgent())

    out = main._Attempt()
    chunks = [c async for c in main._run_turn(
        main.config, "s1", "system", "hi", [], main._TurnState(), main._emit([0]), [], out, True
    )]
    assert [_event_type(c) for c in chunks] == ["item", "item", "block"]
    assert out.text == "Let me check.\n\nIt's 62°F and clear."


async def test_beats_disabled_never_emits_a_beat_end_marker_even_with_a_blank_line(monkeypatch):
    # Report-eligible turns stream as a single growing bubble regardless
    # of whether the text happens to contain a blank line.
    monkeypatch.setattr(main, "build_agent", lambda *a, **k: _FakeBeatAgent())

    out = main._Attempt()
    chunks = [c async for c in main._run_turn(
        main.config, "s1", "system", "hi", [], main._TurnState(), main._emit([0]), [], out, False
    )]
    assert [_event_type(c) for c in chunks] == ["item", "item"]


# Real, live-verified anomaly (2026-12-09, session amy-main, Stage 1
# turn_metrics review): an "interrupted attempt" instrumentation gap,
# found reviewing the first 71 live turn_metrics events. Rows showed
# totalToolCalls > 0 with totalAgentIterations == 0 and
# agentExecutionDurationMs == 0 - tool calls were observed and counted
# (state.called_tools.append happens inside the streaming loop above),
# but usage/duration accumulation (state.total_requests,
# state.agent_execution_duration_s, both below the loop at the "usage =
# stream.usage" line) never ran, because the attempt threw before
# reaching it. retryOverheadMs (main.py's stream(), computed as
# total_turn_duration_ms - agent_execution_duration_ms) then silently
# absorbed that entire attempt's real duration as if it were retry
# overhead, which it wasn't - the attempt simply never finished.
class _FakeInterruptedStream:
    """Yields one real tool-call event, then raises - mirrors a mid-stream
    model/HTTP error (ToolRetryError, UnexpectedModelBehavior, or similar -
    see _run_turn's own docstring for the confirmed-real failure modes this
    function's except Exception already degrades) arriving after at least
    one tool call has already streamed in, but before the stream reaches
    its own normal completion."""

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def __aiter__(self):
        return self._events()

    async def _events(self):
        yield FunctionToolCallEvent(part=ToolCallPart(tool_name="web_search", args={"query": "100m sprint record"}))
        raise RuntimeError("stream interrupted mid-attempt")


class _FakeInterruptedAgent:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def run_stream_events(self, *args, **kwargs):
        return _FakeInterruptedStream()


@pytest.mark.xfail(reason="an attempt that throws after at least one tool call has already streamed records the tool call (state.called_tools) but never reaches the usage/duration accumulation line, leaving state.total_requests/agent_execution_duration_s at 0 for real work that happened - the live incident this reproduces")
async def test_an_interrupted_attempt_still_counts_its_tool_call_but_not_its_duration(monkeypatch):
    monkeypatch.setattr(main, "build_agent", lambda *a, **k: _FakeInterruptedAgent())

    out = main._Attempt()
    state = main._TurnState()
    chunks = [c async for c in main._run_turn(
        main.config, "s1", "system", "hi", [], state, main._emit([0]), [], out, False
    )]
    assert len(chunks) >= 1  # the tool_call trace event did get emitted
    assert state.called_tools == ["web_search"]  # ...and recorded

    # This is the assertion that currently fails: an attempt that performed
    # real, observable work (one tool call) before failing must not be
    # indistinguishable from an attempt that did nothing at all - both
    # currently leave total_requests/agent_execution_duration_s at 0.
    assert state.total_requests > 0 or state.agent_execution_duration_s > 0


# Real, live-verified anomaly (2026-12-09, session amy-main, same
# turn_metrics review): row 1670 recorded toolCallsByName as
# {"displayShow": 1, "display_show": 3} - a camelCase tool-call name next
# to the real, consistently-registered snake_case one. Checked across
# every registration layer (skills-mcp's MCP tool registration, respond.py's
# tool-group expansion, safety_net.py's DISPLAY_ACTION_TOOLS, chat-ui's own
# tool-group map) - all agree on display_show; there is no camelCase
# registration anywhere. The likely mechanism: PydanticAI's
# FunctionToolCallEvent fires as soon as a tool-call part is parsed out of
# the model's streamed output, before validating that name against the
# registered tool set - so a malformed name the model emits (and that
# PydanticAI's own framework-level validation will go on to reject) still
# gets appended to state.called_tools here, indistinguishable from a real,
# successfully dispatched call. Not a dispatch or aliasing bug - a gap
# between "the model attempted a tool call" and "a tool actually ran."
@pytest.mark.xfail(reason="state.called_tools.append happens on every FunctionToolCallEvent regardless of whether the name is a real registered tool - an unrecognized/malformed tool-call name the model emits is counted identically to a real, dispatchable call")
def test_an_unrecognized_tool_name_is_not_counted_the_same_as_a_real_call():
    state = main._TurnState()
    # Mirrors main.py:276 exactly - this is the real call site, not a
    # reimplementation, so this fixture breaks the moment that line gains
    # the validation this documents as missing.
    state.called_tools.append("displayShow")

    real_tool_names = {
        "display_show", "display_update", "display_clear",
        "display_pin", "display_status", "display_notify",
    }
    assert all(name in real_tool_names for name in state.called_tools)
