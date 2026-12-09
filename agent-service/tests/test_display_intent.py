from src.respond import DISPLAY_INTENT

SHOULD_MATCH = [
    "Put the system monitoring view on the display for 10 minutes.",
    "Show me what you're working on right now on the screen.",
    "Amy, show me the GPU monitoring dashboard on the display",
    "Put the latest research results on the screen.",
    "Keep the project architecture on the display while I work.",
    "Clear the screen and return to the home display.",
    "clear the display",
    "what's on the screen right now?",
    "can you throw a comparison of those two laptops up on the mirror",
]

SHOULD_NOT_MATCH = [
    "what's the weather tomorrow",
    "my monitor is flickering, any ideas?",
    "show me how to center a div",
    "I bought a new screen protector",
    "the display on my car is broken",
]


def test_display_intent_matches_explicit_display_requests():
    for text in SHOULD_MATCH:
        assert DISPLAY_INTENT.search(text), text


def test_display_intent_ignores_unrelated_mentions():
    for text in SHOULD_NOT_MATCH:
        assert not DISPLAY_INTENT.search(text), text


def test_dashboard_group_always_runs_tools_even_for_follow_ups():
    # Live incident: the follow-up "Add GPU temperature and VRAM usage."
    # has no display noun, came back 'dashboard' + multiTurn=false, and the
    # reply promised an update that never ran.
    from src.respond import _normalize_output
    from tests.test_respond import _output

    out = _normalize_output(
        _output(toolsNeeded=["dashboard"], multiTurn=False),
        "Add GPU temperature and VRAM usage.",
        None,
    )
    assert out.multi_turn is True
    assert "display_update" in out.relevant_tools


def test_display_follow_ups_only_count_after_display_talk():
    from src.respond import _normalize_output
    from tests.test_respond import _output

    display_ctx = "user: show me my PC status on the display\nassistant: The system monitor is on your display now."
    for msg in ["Keep this up while I work.", "leave it there", "pin it", "take that down", "unpin it"]:
        out = _normalize_output(_output(), msg, display_ctx)
        assert "dashboard" in out.relevant_groups and out.multi_turn, msg
    # Same words, unrelated conversation: untouched.
    out = _normalize_output(_output(), "Keep it up, you're doing great", "user: I finished my run\nassistant: Nice work!")
    assert "dashboard" not in out.relevant_groups


def test_display_change_claims_without_a_display_tool_are_confabulations():
    from src.safety_net import is_confabulated_action

    bound = ["display_show", "display_pin", "display_status"]
    claim = "The screen is now pinned - it will stay exactly as-is while you work, sir."
    assert is_confabulated_action(claim, bound, [])
    assert is_confabulated_action(claim, bound, ["display_status"])
    assert not is_confabulated_action(claim, bound, ["display_pin"])
    assert is_confabulated_action("Your PC monitor is now showing on the display.", bound, [])
    kept = "I've kept displaying your PC monitoring screen while you work."
    assert is_confabulated_action(kept, bound, [])
    # Describing the screen after actually checking it is fine.
    assert not is_confabulated_action("The system view is showing on your display right now.", bound, ["display_status"])
    # No display tools bound: unaffected.
    assert not is_confabulated_action(claim, ["weather_get"], [])


def test_pin_requests_require_display_pin():
    from src.safety_net import has_unaddressed_pin_request

    bound = ["display_show", "display_pin"]
    assert has_unaddressed_pin_request("Keep this up while I work.", bound, [])
    assert has_unaddressed_pin_request("pin it", bound, ["display_status"])
    assert not has_unaddressed_pin_request("Keep this up while I work.", bound, ["display_pin"])
    assert not has_unaddressed_pin_request("Keep this up while I work.", ["weather_get"], [])
    assert not has_unaddressed_pin_request("show my agenda on the display", bound, [])
