"""Real tool-call history in session memory - see session_memory's
_TOOL_RESULT_HISTORY_CHARS comment for the live incident."""

import json

from pydantic_ai.messages import (
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)

from src import session_memory as sm


def _exchange(i: int, result: str = "Showing the agenda view.", error: bool = False):
    call = ToolCallPart(tool_name="display_show", args={"view": "agenda"}, tool_call_id=f"call-{i}")
    if error:
        return call, ToolReturnPart(tool_name="display_show", content="bad args", tool_call_id=f"call-{i}", outcome="retried")
    return call, ToolReturnPart(tool_name="display_show", content=result, tool_call_id=f"call-{i}")


def test_tool_calls_round_trip_and_replay_in_order():
    stored = sm._serialize_turn("show my agenda", "Your agenda is up.", sm.build_tool_messages([_exchange(1)]))
    user, amy = sm._parse_turn(stored, include_tools=True)
    replay = sm.to_model_messages([user, amy])

    assert isinstance(replay[0], ModelRequest) and isinstance(replay[0].parts[0], UserPromptPart)
    call = replay[1].parts[0]
    assert isinstance(replay[1], ModelResponse) and isinstance(call, ToolCallPart)
    assert call.tool_name == "display_show" and call.args_as_dict() == {"view": "agenda"}
    result = replay[2].parts[0]
    assert isinstance(result, ToolReturnPart) and result.tool_call_id == call.tool_call_id
    assert result.content == "Showing the agenda view."
    assert isinstance(replay[3].parts[0], TextPart) and replay[3].parts[0].content == "Your agenda is up."


def test_old_text_only_turns_still_load():
    old = json.dumps({"user": "hi", "amy": "Hello, sir."})
    user, amy = sm._parse_turn(old, include_tools=True)
    assert amy.tool_messages == ()
    assert len(sm.to_model_messages([user, amy])) == 2


def test_results_are_truncated_and_calls_capped():
    long = "x" * 5000
    messages = sm.build_tool_messages([_exchange(i, long) for i in range(12)])
    assert len(messages) == 2 * sm._MAX_TOOL_CALLS_PER_TURN
    # The last calls are kept - the reply was built on those.
    assert messages[-2].parts[0].tool_call_id == "call-11"
    assert len(messages[1].parts[0].content) < 700


def test_failed_calls_are_kept_as_failures():
    stored = sm._serialize_turn("pin it", "Done.", sm.build_tool_messages([_exchange(1, error=True), _exchange(2)]))
    _, amy = sm._parse_turn(stored, include_tools=True)
    assert amy.tool_messages[1].parts[0].outcome == "retried"
    assert sm.describe_tools(amy) == '[tools: display_show {"view": "agenda"} -> error; display_show {"view": "agenda"} -> ok]'


def test_turns_without_tools_are_marked_for_the_classifier():
    stored = sm._serialize_turn("show my agenda", "Here is your Agenda view.", [])
    _, amy = sm._parse_turn(stored, include_tools=True)
    assert sm.describe_tools(amy) == "[no tools called]"


def test_tools_can_be_left_out_for_older_turns():
    stored = sm._serialize_turn("show my agenda", "Your agenda is up.", sm.build_tool_messages([_exchange(1)]))
    _, amy = sm._parse_turn(stored, include_tools=False)
    assert amy.tool_messages == ()
