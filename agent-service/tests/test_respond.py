"""Unit tests for src/respond.py's pure functions - expand_groups_to_tools
(parity with the old classify.py suite) and _normalize_output (the new
invariant-enforcement step). The LLM-calling path (generate_response) requires
a live Ollama instance and is covered by the eval-harness parity run, not here."""

import pytest

from src.respond import (
    AmyResponseOutput,
    MemorableItemOutput,
    _normalize_output,
    expand_groups_to_tools,
    validate_acknowledgment,
)


def _output(**overrides) -> AmyResponseOutput:
    defaults = dict(
        response="",
        multiTurn=False,
        toolsNeeded=[],
        planningNeeded=False,
        deferToGrowth=False,
        knowledgeGapTopic=None,
        behaviorFeedbackCategory=None,
        behaviorFeedbackNote=None,
        memorableItems=[],
        isCorrection=False,
    )
    defaults.update(overrides)
    return AmyResponseOutput(**defaults)


def test_expand_groups_to_tools_always_includes_calculate_and_task_context_manage():
    assert set(expand_groups_to_tools([])) == {
        "calculate",
        "task_context_manage",
        "skill_examples",
        "knowledge_lookup",
    }


def test_expand_groups_to_tools_maps_single_group():
    assert set(expand_groups_to_tools(["media"])) == {
        "calculate",
        "task_context_manage",
        "skill_examples",
        "knowledge_lookup",
        "spotify_control",
    }


def test_expand_groups_to_tools_combines_multiple_groups():
    tools = expand_groups_to_tools(["media", "scheduling"])
    assert set(tools) == {
        "calculate",
        "task_context_manage",
        "skill_examples",
        "knowledge_lookup",
        "spotify_control",
        "calendar_event",
    }


def test_expand_groups_to_tools_research_group_no_longer_includes_growth_research_request():
    # growth_research_request is handled by deferToGrowth's direct call now,
    # not a model-driven tool - the group must not re-expose it.
    tools = expand_groups_to_tools(["research"])
    assert "growth_research_request" not in tools
    assert "research_task_status" in tools


def test_normalize_output_forces_relevant_tools_empty_when_not_multi_turn():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=["media", "scheduling"]), "play some music", None
    )
    assert result.multi_turn is False
    assert result.relevant_tools == []
    # relevant_groups still reflects what the model said, even though tools
    # are forced empty - useful for observability/trace, just inert for binding.
    assert result.relevant_groups == ["media", "scheduling"]


def test_normalize_output_populates_relevant_tools_when_multi_turn():
    result = _normalize_output(_output(multiTurn=True, toolsNeeded=["media"]), "play some music", None)
    assert result.multi_turn is True
    assert "spotify_control" in result.relevant_tools


def test_normalize_output_planning_needed_requires_multi_turn():
    result = _normalize_output(
        _output(multiTurn=False, planningNeeded=True), "plan my week", None
    )
    assert result.planning_needed is False


def test_normalize_output_defer_to_growth_zeroes_planning_needed():
    result = _normalize_output(
        _output(multiTurn=True, planningNeeded=True, deferToGrowth=True), "research this deeply and save it", None
    )
    assert result.defer_to_growth is True
    assert result.planning_needed is False


def test_normalize_output_explicit_research_request_forces_defer_to_growth():
    # Deliberately avoids "research this/that/whether" phrasing, which also
    # matches EXPLICIT_LOOKUP_INTENT - this isolates deferToGrowth's
    # independence from multi_turn without that overlap.
    result = _normalize_output(
        _output(multiTurn=False, deferToGrowth=False, response="Sure, I'll look into that."),
        "please investigate this topic thoroughly and save what you find for later",
        None,
    )
    assert result.defer_to_growth is True
    assert result.explicit_research_request is True
    # deferToGrowth is independent of multi_turn - the model's own
    # multiTurn=False (and its response) survive untouched.
    assert result.multi_turn is False
    assert result.response == "Sure, I'll look into that."


def test_normalize_output_explicit_lookup_forces_web_group_and_multi_turn():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "can you look that up for me", None
    )
    assert "web" in result.relevant_groups
    assert result.multi_turn is True
    assert "knowledge_lookup" in result.relevant_tools


def test_normalize_output_standing_instruction_forces_self_growth_and_multi_turn():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "from now on always check the calendar first", None
    )
    assert "self-growth" in result.relevant_groups
    assert result.multi_turn is True


def test_normalize_output_open_teaching_session_forces_self_growth_and_multi_turn():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "ok next step", None, open_teaching_session=True
    )
    assert "self-growth" in result.relevant_groups
    assert result.multi_turn is True


# Real, live-verified gap (2026-12-09, 30-question live-stack battery):
# the model's own multiTurn judgment skipped the tool-capable call for
# genuine scheduling/media action requests, letting the classify-only fast
# path's own one-shot text stand in as a final answer with no tool ever
# bound or called. Regression tests for the exact phrasings from that
# battery, plus positive tests that ordinary informational questions still
# take the fast path (must NOT force multi_turn just because an unrelated
# word like "calendar" or "music" appears incidentally).
def test_normalize_output_forces_scheduling_and_multi_turn_for_calendar_today_question():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "What's on my calendar for today?", None
    )
    assert "scheduling" in result.relevant_groups
    assert result.multi_turn is True
    assert "calendar_event" in result.relevant_tools


def test_normalize_output_forces_scheduling_and_multi_turn_for_upcoming_events_question():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "List my upcoming calendar events for this week.", None
    )
    assert "scheduling" in result.relevant_groups
    assert result.multi_turn is True


def test_normalize_output_forces_media_and_multi_turn_for_play_music():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "Play some music on Spotify.", None
    )
    assert "media" in result.relevant_groups
    assert result.multi_turn is True
    assert "spotify_control" in result.relevant_tools


def test_normalize_output_forces_media_and_multi_turn_for_pause_music():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "Pause the music.", None
    )
    assert "media" in result.relevant_groups
    assert result.multi_turn is True


def test_normalize_output_does_not_force_scheduling_for_an_ordinary_informational_question():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "What's the history of the Golden Gate Bridge?", None
    )
    assert "scheduling" not in result.relevant_groups
    assert result.multi_turn is False


def test_normalize_output_does_not_force_media_for_an_ordinary_informational_question():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "What's the plot of the movie Dune Part Two?", None
    )
    assert "media" not in result.relevant_groups
    assert result.multi_turn is False


# Real, live-verified gap (Checkpoint 3, Workstream 2 baseline, 2026-12-10):
# "What's the weather right now?" got zero tool calls, and "What's the
# weather in Seattle today?" called knowledge_lookup instead of
# weather_get - the scheduling/media fix above never covered the info
# group. Regression tests for the exact phrasings from that baseline, plus
# a positive test that mentioning "weather" in an unrelated informational
# question still takes the fast path.
def test_normalize_output_forces_info_and_multi_turn_for_weather_right_now():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "What's the weather right now?", None
    )
    assert "info" in result.relevant_groups
    assert result.multi_turn is True
    assert "weather_get" in result.relevant_tools


def test_normalize_output_forces_info_and_multi_turn_for_weather_in_a_city():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "What's the weather in Seattle today?", None
    )
    assert "info" in result.relevant_groups
    assert result.multi_turn is True


def test_normalize_output_does_not_force_info_for_an_unrelated_mention_of_weather():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "What's the history of weather forecasting?", None
    )
    assert "info" not in result.relevant_groups
    assert result.multi_turn is False


# Real, live-verified gap (Checkpoint 3, Workstream 2, traced 2026-12-10):
# "Forget that I told you my favorite color is teal" got multiTurn=False,
# groups=[] from the classify model's own judgment - memory_forget was
# never bound, so the turn never left the fast path. Regression tests for
# the exact baseline phrasing, a second positive variant, and negative
# controls for phrasings that mention "forget" but are not a memory-
# deletion request.
def test_normalize_output_forces_info_and_multi_turn_for_forget_that_i_told_you():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]),
        "Forget that I told you my favorite color is teal.",
        None,
    )
    assert "info" in result.relevant_groups
    assert result.multi_turn is True
    assert "memory_forget" in result.relevant_tools


def test_normalize_output_forces_info_and_multi_turn_for_forget_what_i_said():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]),
        "Please forget what I said about my old job.",
        None,
    )
    assert "info" in result.relevant_groups
    assert result.multi_turn is True


def test_normalize_output_does_not_force_info_for_dont_forget_a_reminder():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "Don't forget to pick up milk.", None
    )
    assert "info" not in result.relevant_groups
    assert result.multi_turn is False


def test_normalize_output_does_not_force_info_for_dont_forget_that_a_meeting():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "Don't forget that we have a meeting at 3.", None
    )
    assert "info" not in result.relevant_groups
    assert result.multi_turn is False


def test_normalize_output_does_not_force_info_for_an_unrelated_mention_of_forget():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "What should I do if I forget my password?", None
    )
    assert "info" not in result.relevant_groups
    assert result.multi_turn is False


def test_normalize_output_unknown_group_filtered_out():
    result = _normalize_output(
        _output(multiTurn=True, toolsNeeded=["media", "not-a-real-group"]), "play music", None
    )
    assert result.relevant_groups == ["media"]


def test_normalize_output_is_correction_requires_recent_context():
    result = _normalize_output(_output(isCorrection=True), "no that's wrong", None)
    assert result.is_correction is False

    result = _normalize_output(_output(isCorrection=True), "no that's wrong", "prior exchange text")
    assert result.is_correction is True


def test_normalize_output_memorable_items_filters_unknown_types():
    result = _normalize_output(
        _output(
            memorableItems=[
                MemorableItemOutput(type="fact", content="Owns a 2019 Subaru Outback"),
                MemorableItemOutput(type="not-a-real-type", content="should be dropped"),
            ]
        ),
        "my car is a 2019 Subaru Outback",
        None,
    )
    assert len(result.memorable_items) == 1
    assert result.memorable_items[0].type == "fact"


def test_normalize_output_calculation_intent_forces_multi_turn():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[], response="That would be about $11."),
        "What's a 18% tip on a $64.30 bill?",
        None,
    )
    assert result.multi_turn is True
    assert "calculate" in result.relevant_tools


def test_normalize_output_calculation_intent_ignores_unrelated_numbers():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "My car is a 2019 Subaru Outback.", None
    )
    assert result.multi_turn is False


def test_normalize_output_current_info_intent_forces_web_and_multi_turn():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[], response="It's v20."),
        "What is the latest stable version of Node.js?",
        None,
    )
    assert result.multi_turn is True
    assert "web" in result.relevant_groups
    assert "knowledge_lookup" in result.relevant_tools


def test_normalize_output_current_info_intent_ignores_unrelated_questions():
    result = _normalize_output(
        _output(multiTurn=False, toolsNeeded=[]), "What's the capital of France?", None
    )
    assert result.multi_turn is False


def test_normalize_output_behavior_feedback_requires_known_category_and_nonempty_note():
    result = _normalize_output(
        _output(behaviorFeedbackCategory="not-a-real-category", behaviorFeedbackNote="some note"),
        "you keep doing that wrong",
        None,
    )
    assert result.behavior_feedback is None

    result = _normalize_output(
        _output(behaviorFeedbackCategory="communication", behaviorFeedbackNote="too verbose"),
        "you give me too much detail",
        None,
    )
    assert result.behavior_feedback is not None
    assert result.behavior_feedback.category == "communication"


# Fix #2 (acknowledgment safety, 2026-12-08, session amy-main): real
# incident reproduced below as a fixture - "San Francisco defeated
# Philadelphia in what appears to be your latest query context about
# 'most recent', but I must verify the actual current record since it's
# December 2026." was shown directly to the user as the acknowledgment
# for a multiTurn=true turn, before any tool had run.


def test_validate_acknowledgment_passes_through_a_legitimate_opener():
    text = "I'll check the current release for you."
    assert validate_acknowledgment(text, True, ["web"]) == text


def test_validate_acknowledgment_rejects_the_real_incident_text():
    leaked = (
        "San Francisco defeated Philadelphia in what appears to be your latest query context about "
        "'most recent', but I must verify the actual current record since it's December 2026."
    )
    result = validate_acknowledgment(leaked, True, ["web"])
    assert result != leaked
    assert result == "I'll check the latest information."


def test_validate_acknowledgment_rejects_a_speculative_claim_even_with_a_correct_lead_in():
    # The lead-in alone isn't enough - speculative/outcome content later in
    # the same sentence must still be caught.
    text = "I'll check, but it was probably the Chiefs who won."
    result = validate_acknowledgment(text, True, ["web"])
    assert result == "I'll check the latest information."


def test_validate_acknowledgment_preserves_a_legitimate_calendar_date():
    # A date in a legitimate action description must not be treated as a
    # speculative claim just because it's specific - only the lead-in and
    # speculative-content patterns matter, not mere presence of a number/date.
    text = "I'll check your calendar for December 9."
    assert validate_acknowledgment(text, True, ["scheduling"]) == text


def test_validate_acknowledgment_falls_back_by_category_web():
    assert validate_acknowledgment("The answer is 42.", True, ["web"]) == "I'll check the latest information."


def test_validate_acknowledgment_falls_back_by_category_calendar():
    assert validate_acknowledgment("You have a meeting at 3pm.", True, ["scheduling"]) == "I'll check your calendar."


def test_validate_acknowledgment_falls_back_to_generic_with_no_matching_category():
    assert validate_acknowledgment("Done.", True, ["self-growth"]) == "I'll work through that."


def test_validate_acknowledgment_is_a_noop_when_multi_turn_is_false():
    # multiTurn=false means this IS the final answer, not an acknowledgment -
    # must never be rewritten here regardless of its content.
    text = "The capital of France is Paris."
    assert validate_acknowledgment(text, False, []) == text


def test_validate_acknowledgment_catches_contaminated_or_leaked_content_regardless_of_source():
    # Can't detect WHERE text came from at this layer (pure post-processing
    # on already-generated text) - but any such content still has to pass
    # the same lead-in/speculative-content checks as anything else, so
    # leaked prior-turn-shaped content is caught the same way the real
    # incident was, not via source-tracking.
    leaked_from_elsewhere = "Your flight to Seattle departs at 6pm tomorrow."
    result = validate_acknowledgment(leaked_from_elsewhere, True, ["knowledge"])
    assert result == "I'll look that up in what I've saved."


# Real, live-verified incident (2026-12-09, session amy-main, "What's the
# current CEO of Tesla?" investigation, found while investigating the
# has_unwarranted_checking_opener gap above): a SEPARATE repro of the same
# query produced an ACK event (multi_turn=True, the respond.py-drafted
# opener) whose own text was "I'll check that for you.\n\nElon Musk is
# currently the CEO of Tesla.\n\n" - a complete, correct factual answer
# baked directly into what's supposed to be a bare status message, before
# any tool had run. This passes validate_acknowledgment cleanly: it has a
# valid action lead-in ("I'll check that for you") and contains none of
# _ACK_SPECULATIVE_CONTENT's hedge/outcome words ("won", "defeated",
# "probably", etc.) - that function was built to catch a GUESSED,
# speculative answer dressed up as an opener (the original incident this
# session), not a CORRECT answer dressed up as one, which defeats the "the
# response field is a short status message, never an answer" contract
# just as thoroughly, just more quietly. xfail, not a passing assertion:
# documents the bug as reproducible without implementing a fix yet.
@pytest.mark.xfail(reason="validate_acknowledgment's speculative-content check doesn't catch a correct answer baked into an ack - only hedge/outcome phrasing - see respond.py's _ACK_SPECULATIVE_CONTENT")
def test_validate_acknowledgment_rejects_a_correct_answer_baked_into_the_ack():
    leaked = "I'll check that for you.\n\nElon Musk is currently the CEO of Tesla.\n\n"
    result = validate_acknowledgment(leaked, True, ["web"])
    assert result != leaked
