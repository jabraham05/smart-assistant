"""WP5 isolation: every memory read carries the acting user."""

from __future__ import annotations

import asyncio
import os

os.environ.setdefault("POSTGRES_PASSWORD", "test")  # load_config() at import

from src import agent as agent_module  # noqa: E402
from src import memory_client  # noqa: E402
from src.config import load_config  # noqa: E402


class _Resp:
    is_success = True

    def json(self):
        return {"results": []}


class _Client:
    calls: list[dict] = []

    def __init__(self, *a, **k):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def post(self, url, json=None, timeout=None):
        _Client.calls.append({"url": url, "json": json})
        return _Resp()


def test_search_memory_sends_user_id(monkeypatch):
    _Client.calls = []
    monkeypatch.setattr(memory_client.httpx, "AsyncClient", _Client)
    asyncio.run(memory_client.search_memory(load_config(), "where do I live", "u-42"))
    assert _Client.calls[0]["json"]["userId"] == "u-42"
    assert _Client.calls[0]["url"].endswith("/search")


def test_search_memory_without_user_never_calls(monkeypatch):
    _Client.calls = []
    monkeypatch.setattr(memory_client.httpx, "AsyncClient", _Client)
    assert asyncio.run(memory_client.search_memory(load_config(), "where do I live", "")) == []
    assert _Client.calls == []


def test_skills_mcp_url_carries_user(monkeypatch):
    seen: list[str] = []

    class _Toolset:
        def __init__(self, url):
            seen.append(url)

        def filtered(self, _pred):
            return self

    monkeypatch.setattr(agent_module, "MCPToolset", _Toolset)
    agent_module.build_skills_mcp_toolset(load_config(), "s 1", "u&2")
    assert seen[0].endswith("/mcp?chatSessionId=s+1&userId=u%262")
    agent_module.build_skills_mcp_toolset(load_config(), "s1")
    assert seen[1].endswith("/mcp?chatSessionId=s1")
