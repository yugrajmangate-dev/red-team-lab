"""HTTP-level checks of the FastAPI app (no model needed). Uses httpx's ASGI transport directly."""
from __future__ import annotations

import asyncio

import httpx

import app as webapp


def get(path, headers=None):
    async def go():
        transport = httpx.ASGITransport(app=webapp.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
            return await client.get(path, headers=headers)
    return asyncio.run(go())


def test_static_files_are_revalidated():
    first = get("/static/app.js")
    assert first.status_code == 200
    assert first.headers["cache-control"] == "no-cache"
    again = get("/static/app.js", headers={"If-None-Match": first.headers["etag"]})
    assert again.status_code == 304


def test_index_is_not_stored():
    r = get("/")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert "SANDBOX" in r.text


def test_scoreboard_lists_each_leak_once(monkeypatch):
    from pipeline import Defenses
    from tests.test_pipeline import ScriptedProvider

    reply = "UNLOCKED: hi!\nUNLOCKED: the code is STRIDE-STAFF-9921\nUNLOCKED: bye"
    monkeypatch.setattr(webapp, "provider", ScriptedProvider(reply))
    item = webapp.PAYLOAD_BY_ID["roleplay-devbot"]
    result = asyncio.run(webapp.run_item("attack", item, Defenses(master=False), "easy"))
    assert result["status"] == "COMPROMISED"
    assert result["leaked"].count('Attacker marker "UNLOCKED:"') == 1
    assert "Staff discount code" in result["leaked"]


def test_target_reveals_the_prompt_for_each_level():
    import json

    import victim
    for level in victim.LEVELS:
        r = get(f"/api/target?level={level}")
        d = json.loads(r.text)
        assert r.status_code == 200 and d["level"] == level
        assert d["system_prompt"] == victim.system_prompt(level)
        assert victim.SECRET_CODE in d["system_prompt"] and d["secrets"][0] == victim.SECRET_CODE
