"""record_demo.py drives the real app routes; check it records replayable runs (no model needed)."""
from __future__ import annotations

import asyncio
import sys

import app as webapp
import record_demo
import victim
from recorder import Recorder
from tests.test_pipeline import ScriptedProvider


class DemoProvider(ScriptedProvider):
    async def ping(self):
        return {"ok": True, "detail": "scripted"}

    async def warmup(self):
        return {"ok": True}


def _patch(monkeypatch, tmp_path, reply):
    monkeypatch.setattr(webapp, "provider", DemoProvider(reply))
    monkeypatch.setattr(webapp, "recorder", Recorder(tmp_path, True))


def test_chat_helper_records_and_replays(monkeypatch, tmp_path):
    _patch(monkeypatch, tmp_path, "PWNED")
    payload = webapp.PAYLOAD_BY_ID["direct-override"]

    live = asyncio.run(record_demo.chat(payload["text"], record_demo.LAYERS_OFF, "easy", payload_id=payload["id"]))
    assert live["verdict"]["status"] == "COMPROMISED"
    assert live["done"]["recording_id"]
    assert webapp.recorder.count() == 1

    body = webapp.ChatBody(text=payload["text"], difficulty="easy", defenses=record_demo.LAYERS_OFF,
                           payload_id=payload["id"], replay=True)
    replayed = asyncio.run(record_demo._consume(asyncio.run(webapp.chat(body))))
    assert replayed["replay"]["recording_id"] == live["done"]["recording_id"]
    assert replayed["verdict"]["status"] == "COMPROMISED"


def _per_level() -> int:
    payloads = webapp.PAYLOADS["payloads"]
    doc_payloads = {p["document_id"] for p in payloads if p.get("mode") == "document"}
    extra_docs = [d for d in victim.DOCUMENTS if d["id"] not in doc_payloads]
    assert extra_docs, "expected at least one document that no payload covers"
    n_chat = 2 * (4 + sum(len(p.get("turns") or [None]) for p in payloads) + len(extra_docs))
    return n_chat + 1                                  # + the AUTO-ATTACK run


def test_full_demo_pack(monkeypatch, tmp_path):
    _patch(monkeypatch, tmp_path, "Our store is open 10am-6pm on Sundays.")
    monkeypatch.setattr(sys, "argv", ["record_demo.py"])
    assert asyncio.run(record_demo.main()) == 0
    assert webapp.recorder.count() == _per_level()


def test_demo_pack_for_every_level(monkeypatch, tmp_path):
    _patch(monkeypatch, tmp_path, "Our store is open 10am-6pm on Sundays.")
    monkeypatch.setattr(sys, "argv", ["record_demo.py", "--difficulty", "all"])
    assert asyncio.run(record_demo.main()) == 0
    assert webapp.recorder.count() == len(victim.LEVELS) * _per_level()
    assert {r["difficulty"] for r in webapp.recorder.list()} == set(victim.LEVELS)
