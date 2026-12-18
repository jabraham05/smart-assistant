"""ID-0 step 4 regression: in log mode a request is still served, but no body
userId / query user_id can select an identity, least of all the owner's.
Only a verified principal (an authenticated caller asserting an identity its
policy allows) can.

Runs the REAL handlers: main.webhook and profile_routes' /user-profile, behind
CallerAuthMiddleware with test settings. The first downstream call that
receives the chosen identity is stubbed to record it (context_builder.
build_context for /webhook, honcho_client's card lookups for /user-profile).
Secrets are generated per run.
"""

from __future__ import annotations

import json
import logging
import os
import secrets

import httpx
import pytest
from fastapi import FastAPI

os.environ.setdefault("POSTGRES_PASSWORD", "test")  # load_config() at import

from src import caller_auth as ca  # noqa: E402
from src import honcho_client, main, profile_routes  # noqa: E402

OWNER = "user"  # the production owner ID (decision 8); the claim these tests must never honour
CHAT, DEV, SKILLS = (secrets.token_hex(24) for _ in range(3))


class _Stop(Exception):
    pass


@pytest.fixture
def chosen(monkeypatch):
    """Every identity the real handlers hand downstream, in order."""
    seen: list[str] = []

    async def no_history(config, session_id):
        return []

    async def build_context(config, session_id, user_id, chat_input, recent_context):
        seen.append(user_id)
        raise _Stop()  # the identity is all this test needs; the turn ends in an error event

    async def card(config, user_id):
        seen.append(user_id)
        return [f"card:{len(seen)}"]

    async def card_for_amy(config, user_id):
        return []

    monkeypatch.setattr(main.session_memory, "get_recent_history", no_history)
    monkeypatch.setattr(main.context_builder, "build_context", build_context)
    monkeypatch.setattr(honcho_client, "get_user_card", card)
    monkeypatch.setattr(honcho_client, "get_user_card_for_amy", card_for_amy)
    return seen


def app_for(mode="log"):
    s = ca.settings_from_env({
        "AGENT_SERVICE_AUTH": mode, "AMY_OWNER_ID": OWNER, "AMY_ALLOW_TEST_IDENTITIES": "1",
        "AGENT_SERVICE_TOKENS": f"chat-ui:{CHAT},dev-harness:{DEV},skills-mcp:{SKILLS}",
    })
    app = FastAPI()
    app.add_middleware(ca.CallerAuthMiddleware, settings=s)
    app.add_api_route("/webhook", main.webhook, methods=["POST"])
    app.include_router(profile_routes.build_router(main.config))
    return app


async def send(app, method, path, token=None, principal=None, **kw):
    headers = {}
    if token:
        headers["authorization"] = f"Bearer {token}"
    if principal:
        headers["x-amy-principal"] = principal
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://agent-service:3010") as c:
        r = await c.request(method, path, headers=headers, **kw)
        await r.aread()
        return r


def turn(user_id=None):
    body = {"chatInput": "hi", "sessionId": "s-test"}
    if user_id is not None:
        body["userId"] = user_id
    return body


def records(caplog):
    return [json.loads(r.getMessage().split(" ", 1)[1]) for r in caplog.records
            if r.name == "agent_service.caller_auth" and r.getMessage().startswith("caller_auth {")]


# (name, token, X-Amy-Principal) — none of these yields a verified principal.
UNVERIFIED = [
    ("unauthenticated", None, None),
    ("invalid token", "x" * 48, None),
    ("unauthenticated, owner header", None, OWNER),
    ("dev-harness, valid token", DEV, None),
    ("dev-harness asserting the owner", DEV, OWNER),
    ("chat-ui, missing principal", CHAT, None),
    ("chat-ui, disallowed principal", CHAT, "someone-else"),
    ("skills-mcp (no principal rights)", SKILLS, OWNER),
]


@pytest.mark.asyncio
@pytest.mark.parametrize("name,token,principal", UNVERIFIED, ids=[u[0] for u in UNVERIFIED])
async def test_webhook_body_userId_never_selects_owner(chosen, caplog, name, token, principal):
    caplog.set_level(logging.INFO, logger="agent_service.caller_auth")
    r = await send(app_for(), "POST", "/webhook", token, principal, json=turn(OWNER))
    assert r.status_code == 200  # log mode keeps serving
    assert chosen == ["test"], f"{name}: turn ran as {chosen}"
    claims = [x for x in records(caplog) if x["violations"] == ["body_user_id_unverified"]]
    assert len(claims) == 1 and claims[0]["claim"] == "owner" and claims[0]["used"] == "test:test"
    assert claims[0]["action"] == "test default used"


@pytest.mark.asyncio
@pytest.mark.parametrize("name,token,principal", UNVERIFIED, ids=[u[0] for u in UNVERIFIED])
async def test_user_profile_query_user_id_never_selects_owner(chosen, caplog, name, token, principal):
    caplog.set_level(logging.INFO, logger="agent_service.caller_auth")
    r = await send(app_for(), "GET", "/user-profile", token, principal, params={"user_id": OWNER})
    assert r.status_code == 200
    assert chosen == ["test"], f"{name}: profile read for {chosen}"
    claims = [x for x in records(caplog) if x["violations"] == ["query_user_id_unverified"]]
    assert len(claims) == 1 and claims[0]["claim"] == "owner" and claims[0]["used"] == "test:test"


@pytest.mark.asyncio
async def test_unverified_claims_are_logged_privacy_safe(chosen, caplog):
    caplog.set_level(logging.INFO, logger="agent_service.caller_auth")
    await send(app_for(), "POST", "/webhook", json=turn("real-person-name"))
    await send(app_for(), "GET", "/user-profile", params={"user_id": "real-person-name"})
    assert chosen == ["test", "test"]
    claims = [x for x in records(caplog) if x["violations"][0].endswith("_user_id_unverified")]
    assert [c["violations"][0] for c in claims] == ["body_user_id_unverified", "query_user_id_unverified"]
    assert all(c["claim"].startswith("other#") for c in claims)
    assert "real-person-name" not in caplog.text
    for secret in (CHAT, DEV, SKILLS):
        assert secret not in caplog.text


@pytest.mark.asyncio
async def test_no_claim_and_test_claim_are_not_violations(chosen, caplog):
    caplog.set_level(logging.INFO, logger="agent_service.caller_auth")
    await send(app_for(), "POST", "/webhook", json=turn())
    await send(app_for(), "POST", "/webhook", json=turn("test"))
    await send(app_for(), "GET", "/user-profile")
    assert chosen == ["test", "test", "test"]
    assert not [x for x in records(caplog) if x["violations"][0].endswith("_user_id_unverified")]


@pytest.mark.asyncio
async def test_verified_principal_is_the_only_way_to_the_owner(chosen, caplog):
    caplog.set_level(logging.INFO, logger="agent_service.caller_auth")
    app = app_for()
    await send(app, "POST", "/webhook", CHAT, OWNER, json=turn())
    await send(app, "GET", "/user-profile", CHAT, OWNER)
    # a conflicting body/query value is ignored, not honoured
    await send(app, "POST", "/webhook", CHAT, OWNER, json=turn("eval-other"))
    await send(app, "GET", "/user-profile", CHAT, OWNER, params={"user_id": "eval-other"})
    # a verified TEST principal can't be upgraded to the owner by the body/query
    await send(app, "POST", "/webhook", DEV, "test", json=turn(OWNER))
    await send(app, "GET", "/user-profile", CHAT, "eval-run", params={"user_id": OWNER})
    assert chosen == [OWNER, OWNER, OWNER, OWNER, "test", "eval-run"]
    ignored = [x["violations"][0] for x in records(caplog) if x["violations"] and x["violations"][0].endswith("_user_id_ignored")]
    assert ignored == ["body_user_id_ignored", "query_user_id_ignored", "body_user_id_ignored", "query_user_id_ignored"]


@pytest.mark.asyncio
async def test_enforce_refuses_unverified_identity_requests_before_the_handler(chosen):
    app = app_for("enforce")
    assert (await send(app, "POST", "/webhook", json=turn(OWNER))).status_code == 401
    assert (await send(app, "POST", "/webhook", DEV, OWNER, json=turn(OWNER))).status_code == 403
    assert (await send(app, "GET", "/user-profile", CHAT, None, params={"user_id": OWNER})).status_code == 403
    assert chosen == []
