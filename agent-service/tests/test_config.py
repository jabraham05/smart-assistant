"""Unit tests for src/config.py's pure helpers."""

import pytest

from src.config import agent_service_caller_names, check_discord_boundary, is_test_user, load_config


def test_is_test_user_matches_literal_test_id():
    assert is_test_user("test") is True


def test_is_test_user_does_not_match_real_user_ids():
    assert is_test_user("john") is False
    assert is_test_user("amy-main") is False
    assert is_test_user("discord-746463391039881246") is False


def test_is_test_user_handles_none_and_empty():
    # Safe-by-default: no explicit identity means treated as test, never
    # silently treated as real.
    assert is_test_user(None) is True
    assert is_test_user("") is True


# ---- ID-0 step 2: Discord boundary (ID-T9, startup half). Synthetic values only.
_SECRET = "synthetic-secret-0123456789abcdef"


def test_caller_names_never_include_secrets():
    names = agent_service_caller_names(f"chat-ui:{_SECRET}, dev-harness:{_SECRET}x,malformed,:nameless")
    assert names == {"chat-ui", "dev-harness"}
    assert not any(_SECRET in n for n in names)


def test_discord_token_without_flag_refuses_start():
    with pytest.raises(RuntimeError, match="AMY_DISCORD_ENABLED") as e:
        check_discord_boundary({"AGENT_SERVICE_TOKENS": f"chat-ui:{_SECRET},discord-bot:{_SECRET}"})
    assert _SECRET not in str(e.value)


@pytest.mark.parametrize("flag", [None, "", "0", "true", "yes", " 1"])
def test_only_exact_1_enables_discord(flag):
    env = {"AGENT_SERVICE_TOKENS": f"discord-bot:{_SECRET}"}
    if flag is not None:
        env["AMY_DISCORD_ENABLED"] = flag
    with pytest.raises(RuntimeError):
        check_discord_boundary(env)


def test_discord_token_with_flag_starts():
    check_discord_boundary({"AGENT_SERVICE_TOKENS": f"discord-bot:{_SECRET}", "AMY_DISCORD_ENABLED": "1"})


def test_short_or_empty_discord_secret_still_refuses():
    # fail closed: presence of the caller name is enough
    for raw in ("discord-bot:", "discord-bot:x", f" discord-bot :{_SECRET}"):
        with pytest.raises(RuntimeError):
            check_discord_boundary({"AGENT_SERVICE_TOKENS": raw})


def test_no_tokens_or_no_discord_entry_starts():
    check_discord_boundary({})
    check_discord_boundary({"AGENT_SERVICE_TOKENS": f"chat-ui:{_SECRET},dev-harness:{_SECRET}"})


def test_load_config_enforces_the_boundary():
    with pytest.raises(RuntimeError, match="discord-bot"):
        load_config({"POSTGRES_PASSWORD": "x", "AGENT_SERVICE_TOKENS": f"discord-bot:{_SECRET}"})
    assert load_config({"POSTGRES_PASSWORD": "x"}) is not None
