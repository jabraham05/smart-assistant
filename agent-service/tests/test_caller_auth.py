"""ID-0 step 4: caller authentication (src/caller_auth.py).

Secrets here are generated per run (secrets.token_hex), never fixed strings,
and every log assertion checks they don't appear.
"""

from __future__ import annotations

import json
import logging
import secrets

import httpx
import pytest
from fastapi import FastAPI, Request
from fastapi.responses import StreamingResponse

from src import caller_auth as ca

OWNER = "owner-placeholder"
CHAT, DEV, SKILLS, DISCORD = (secrets.token_hex(24) for _ in range(4))


def settings(mode="log", allow_test=True, tokens=None, owner=OWNER):
    raw = tokens if tokens is not None else f"chat-ui:{CHAT},dev-harness:{DEV},skills-mcp:{SKILLS}"
    env = {"AGENT_SERVICE_AUTH": mode, "AGENT_SERVICE_TOKENS": raw, "AMY_OWNER_ID": owner}
    if allow_test:
        env["AMY_ALLOW_TEST_IDENTITIES"] = "1"
    return ca.settings_from_env(env)


def bearer(secret):
    return f"Bearer {secret}"


# --- configuration -------------------------------------------------------

def test_parse_tokens_drops_unknown_short_and_empty():
    t = ca.parse_tokens(f"chat-ui:{CHAT},bogus:{DEV},dev-harness:short,skills-mcp:,  ,nocolon")
    assert t == {CHAT: "chat-ui"}


def test_default_mode_is_log_and_unknown_mode_fails():
    assert ca.settings_from_env({}).mode == "log"
    with pytest.raises(RuntimeError):
        ca.settings_from_env({"AGENT_SERVICE_AUTH": "off"})


def test_enforce_fails_closed_without_tokens_or_owner():
    with pytest.raises(RuntimeError):
        ca.settings_from_env({"AGENT_SERVICE_AUTH": "enforce", "AMY_OWNER_ID": OWNER})
    with pytest.raises(RuntimeError):
        ca.settings_from_env({"AGENT_SERVICE_AUTH": "enforce", "AGENT_SERVICE_TOKENS": f"chat-ui:{CHAT}"})


def test_parse_warning_never_contains_secret(caplog):
    caplog.set_level(logging.WARNING)
    short = "abc123"
    ca.parse_tokens(f"dev-harness:{short},bogus:{CHAT}")
    assert short not in caplog.text and CHAT not in caplog.text


# --- decisions -----------------------------------------------------------

def test_valid_callers():
    s = settings()
    d = ca.decide(s, "POST", "/webhook", bearer(CHAT), OWNER)
    assert (d.caller, d.principal, d.violations, d.refuse_status) == ("chat-ui", OWNER, [], None)
    d = ca.decide(s, "POST", "/webhook", bearer(DEV), "test")
    assert (d.caller, d.principal, d.violations) == ("dev-harness", "test", [])
    d = ca.decide(s, "POST", "/webhook", bearer(DEV), "eval-run1")
    assert d.principal == "eval-run1" and not d.violations
    d = ca.decide(s, "GET", "/growth/proposals", bearer(SKILLS), None)
    assert (d.caller, d.violations) == ("skills-mcp", [])
    d = ca.decide(s, "GET", "/persona", bearer(CHAT), None)
    assert d.violations == []


def test_missing_and_invalid_credentials():
    s = settings()
    assert ca.decide(s, "POST", "/webhook", None, None).violations == ["missing_credential"]
    for auth in (bearer("x" * 48), "Basic abc", "Bearer ", CHAT, bearer(CHAT + "x"), bearer(CHAT[:-1])):
        d = ca.decide(s, "POST", "/webhook", auth, None)
        assert d.violations == ["invalid_credential"] and d.caller is None, auth


def test_identity_spoofing_is_never_honoured():
    s = settings()
    # no credential, claims the owner
    d = ca.decide(s, "POST", "/webhook", None, OWNER)
    assert d.principal is None and d.violations == ["missing_credential", "principal_without_credential"]
    # wrong credential, claims the owner
    d = ca.decide(s, "POST", "/webhook", bearer("y" * 40), OWNER)
    assert d.principal is None and "principal_without_credential" in d.violations
    # dev-harness may never assert the owner (ID-T8)
    d = ca.decide(s, "POST", "/webhook", bearer(DEV), OWNER)
    assert d.principal is None and d.violations == ["principal_not_allowed"]
    # chat-ui may assert only the owner or test identities
    d = ca.decide(s, "POST", "/webhook", bearer(CHAT), "someone-else")
    assert d.principal is None and d.violations == ["principal_not_allowed"]
    # skills-mcp may assert nothing
    d = ca.decide(s, "GET", "/growth/proposals", bearer(SKILLS), OWNER)
    assert d.principal is None and d.violations == ["principal_not_allowed"]


def test_test_identities_need_the_flag():
    s = settings(allow_test=False)
    d = ca.decide(s, "POST", "/webhook", bearer(DEV), "test")
    assert d.principal is None and d.violations == ["principal_not_allowed"]


def test_route_policy_and_missing_principal():
    s = settings()
    assert ca.decide(s, "POST", "/webhook", bearer(SKILLS), None).violations == ["route_not_allowed"]
    assert ca.decide(s, "GET", "/growth/proposals", bearer(DEV), None).violations == ["route_not_allowed"]
    assert ca.decide(s, "GET", "/growthx", bearer(SKILLS), None).violations == ["route_not_allowed"]
    assert ca.decide(s, "POST", "/webhook", bearer(CHAT), None).violations == ["principal_missing"]
    assert ca.decide(s, "GET", "/user-profile", bearer(CHAT), None).violations == ["principal_missing"]


def test_public_paths_need_nothing_but_only_for_get():
    s = settings(mode="enforce")
    for p in ("/", "/docs", "/openapi.json"):
        assert ca.decide(s, "GET", p, None, None).public
    assert not ca.decide(s, "POST", "/", None, None).public


def test_log_mode_refuses_only_disabled_callers():
    s = settings()
    for auth, claim in ((None, OWNER), (bearer("z" * 40), None), (bearer(DEV), OWNER), (bearer(SKILLS), None)):
        assert ca.decide(s, "POST", "/webhook", auth, claim).refuse_status is None
    s = settings(tokens=f"chat-ui:{CHAT},discord-bot:{DISCORD}")
    d = ca.decide(s, "POST", "/webhook", bearer(DISCORD), None)
    assert d.caller == "discord-bot" and d.violations == ["disabled_caller"] and d.refuse_status == 401


def test_enforce_mode_statuses():
    s = settings(mode="enforce")
    assert ca.decide(s, "POST", "/webhook", None, None).refuse_status == 401
    assert ca.decide(s, "POST", "/webhook", bearer("q" * 40), None).refuse_status == 401
    assert ca.decide(s, "POST", "/webhook", bearer(DEV), OWNER).refuse_status == 403
    assert ca.decide(s, "POST", "/webhook", bearer(CHAT), OWNER).refuse_status is None


def test_unknown_caller_name_in_config_never_authenticates():
    s = settings(tokens=f"pi-display:{DEV},chat-ui:{CHAT}")
    assert ca.decide(s, "POST", "/webhook", bearer(DEV), "test").violations[0] == "invalid_credential"


# --- identity resolution -------------------------------------------------

def test_resolve_prefers_verified_principal_and_logs_override(caplog):
    caplog.set_level(logging.INFO)
    s = settings()
    d = ca.decide(s, "POST", "/webhook", bearer(CHAT), OWNER)
    assert ca.resolve_user_id(s, d, "someone-else", "test", "body") == OWNER
    assert "body_user_id_ignored" in caplog.text and "someone-else" not in caplog.text


def test_resolve_never_trusts_the_request_without_a_principal(caplog):
    caplog.set_level(logging.INFO)
    s = settings()
    d = ca.decide(s, "POST", "/webhook", None, OWNER)
    assert ca.resolve_user_id(s, d, OWNER, "test", "body") == "test"  # served, as the test identity
    assert "body_user_id_unverified" in caplog.text
    assert ca.resolve_user_id(s, d, None, "test", "body") == "test"
    assert ca.resolve_user_id(s, None, OWNER, "test", "query") == "test"


def test_describe_identity_never_logs_raw_unknown_ids():
    s = settings()
    assert ca.describe_identity(s, OWNER) == "owner"
    assert ca.describe_identity(s, "test") == "test:test"
    other = ca.describe_identity(s, "real-person-name")
    assert other.startswith("other#") and "real-person" not in other


# --- the middleware on an app --------------------------------------------

def make_app(s):
    app = FastAPI()
    app.add_middleware(ca.CallerAuthMiddleware, settings=s)

    @app.post("/webhook")
    async def webhook(request: Request):
        body = await request.json()
        user = ca.resolve_for_scope(request.scope, body.get("userId"), "test", "body")

        async def gen():
            yield json.dumps({"type": "item", "user": user}) + "\n"
            yield json.dumps({"type": "end"}) + "\n"
        return StreamingResponse(gen(), media_type="application/x-ndjson")

    @app.get("/")
    async def root():
        return {"ok": True}

    return app


async def call(app, method, path, **kw):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://agent-service:3010") as c:
        return await c.request(method, path, **kw)


def records(caplog):
    return [json.loads(r.getMessage().split(" ", 1)[1]) for r in caplog.records
            if r.name == "agent_service.caller_auth" and r.getMessage().startswith("caller_auth {")]


@pytest.mark.asyncio
async def test_log_mode_passes_all_traffic_and_records_it(caplog):
    caplog.set_level(logging.INFO, logger="agent_service.caller_auth")
    app = make_app(settings())
    cases = [
        ({"authorization": bearer(CHAT), "x-amy-principal": OWNER}, {"userId": "spoof"}, OWNER, [], "chat-ui"),
        ({"authorization": bearer(DEV), "x-amy-principal": "test"}, {}, "test", [], "dev-harness"),
        ({}, {"userId": "legacy"}, "test", ["missing_credential"], "-"),
        ({"authorization": bearer("w" * 40), "x-amy-principal": OWNER}, {}, "test", ["invalid_credential", "principal_without_credential"], "-"),
        ({"authorization": bearer(DEV), "x-amy-principal": OWNER}, {}, "test", ["principal_not_allowed"], "dev-harness"),
    ]
    for headers, body, expect_user, expect_violations, expect_caller in cases:
        caplog.clear()
        r = await call(app, "POST", "/webhook", headers=headers, json={"chatInput": "hi", "sessionId": "s", **body})
        assert r.status_code == 200
        lines = [json.loads(x) for x in r.text.splitlines()]
        assert lines[0]["user"] == expect_user and lines[-1]["type"] == "end"
        rec = records(caplog)[0]
        assert rec["violations"] == expect_violations and rec["caller"] == expect_caller
        assert rec["action"] == ("allowed (log only)" if expect_violations else "allowed")
    for secret in (CHAT, DEV, "w" * 40):
        assert secret not in caplog.text


@pytest.mark.asyncio
async def test_public_probe_is_not_logged(caplog):
    caplog.set_level(logging.INFO, logger="agent_service.caller_auth")
    r = await call(make_app(settings(mode="enforce")), "GET", "/")
    assert r.status_code == 200 and records(caplog) == []


@pytest.mark.asyncio
async def test_enforce_mode_blocks_and_disabled_caller_blocked_in_log(caplog):
    r = await call(make_app(settings(mode="enforce")), "POST", "/webhook", json={"chatInput": "hi", "sessionId": "s"})
    assert r.status_code == 401 and r.json() == {"error": "caller_unauthorized"}
    s = settings(tokens=f"chat-ui:{CHAT},discord-bot:{DISCORD}")
    caplog.set_level(logging.INFO, logger="agent_service.caller_auth")
    caplog.clear()
    r = await call(make_app(s), "POST", "/webhook", headers={"authorization": bearer(DISCORD)}, json={"chatInput": "hi", "sessionId": "s"})
    assert r.status_code == 401 and records(caplog)[0]["violations"] == ["disabled_caller"]
    assert DISCORD not in caplog.text
