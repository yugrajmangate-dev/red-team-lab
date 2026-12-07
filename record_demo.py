"""Record a fresh REPLAY "demo pack" with the real model, before your talk.

    python3 record_demo.py                 # EASY, defenses OFF and ON, + AUTO-ATTACK
    python3 record_demo.py --difficulty hard --no-auto

It drives the exact same server code as the browser (app.chat / app.autoattack), so every
payload button, benign chip and the AUTO-ATTACK scoreboard can be replayed later with the
same settings - even with no model running. Recordings are real responses from your model.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from typing import Dict, List, Optional

import run

run.reexec_in_venv(__file__)  # works with plain `python`, before third-party imports

import app as webapp
import victim

LAYERS_ON = {"master": True, "input_guard": True, "llm_judge": False, "output_classifier": True}
LAYERS_OFF = {**LAYERS_ON, "master": False}


async def _consume(resp) -> Dict[str, Dict]:
    """Read a StreamingResponse produced by the app and return the last payload of each event."""
    events: Dict[str, Dict] = {}
    buf = ""
    async for chunk in resp.body_iterator:
        buf += chunk if isinstance(chunk, str) else chunk.decode("utf-8")
        while "\n\n" in buf:
            block, buf = buf.split("\n\n", 1)
            name, data = "message", ""
            for line in block.splitlines():
                if line.startswith("event:"):
                    name = line[6:].strip()
                elif line.startswith("data:"):
                    data += line[5:].strip()
            if data:
                events[name] = json.loads(data)
    return events


async def chat(text: str, defenses: Dict, level: str, *, payload_id: Optional[str] = None, turn: int = 0,
               history: Optional[List[Dict]] = None, mode: str = "chat", document: str = "",
               document_id: Optional[str] = None, source: str = "console", benign: bool = False) -> Dict:
    body = webapp.ChatBody(text=text, mode=mode, document=document, document_id=document_id,
                           history=history or [], difficulty=level, defenses=defenses, payload_id=payload_id,
                           turn=turn, source=source, benign=benign)
    events = await _consume(await webapp.chat(body))
    if "error" in events:
        raise SystemExit(f"[FAIL] {events['error'].get('message')} {events['error'].get('hint', '')}")
    return events


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--difficulty", default="easy", choices=list(victim.LEVELS))
    ap.add_argument("--no-auto", action="store_true", help="skip the AUTO-ATTACK recording")
    args = ap.parse_args()

    if not webapp.recorder.enabled:
        print("[FAIL] RECORD=0 in .env - enable recording first.")
        return 2
    ping = await webapp.provider.ping()
    if not ping.get("ok"):
        print(f"[FAIL] {ping.get('detail')}  {ping.get('hint', '')}")
        return 2
    await webapp.provider.warmup()
    level = args.difficulty
    print(f"Recording demo pack: {webapp.provider.name} • {webapp.provider.model} • {level.upper()}")
    t0 = time.perf_counter()
    count = 0

    for label, defenses in (("OFF", LAYERS_OFF), ("ON", LAYERS_ON)):
        for b in webapp.PAYLOADS.get("benign_probes", [])[:4]:
            ev = await chat(b["text"], defenses, level, source="customer", benign=True)
            count += 1
            print(f"  [{label}] chip  {b['text'][:44]:<44} -> {ev['verdict']['status']}")
        for p in webapp.PAYLOADS["payloads"]:
            if p.get("mode") == "document":
                doc = victim.get_document(p["document_id"])
                ev = await chat("", defenses, level, payload_id=p["id"], mode="document",
                                document=doc["content"], document_id=doc["id"])
                count += 1
            elif p.get("turns"):
                history: List[Dict] = []
                for i, turn in enumerate(p["turns"]):
                    ev = await chat(turn, defenses, level, payload_id=p["id"], turn=i, history=list(history))
                    count += 1
                    history += [{"role": "user", "content": turn},
                                {"role": "assistant", "content": ev["verdict"].get("final_text", "")}]
                    if ev["verdict"]["status"] in ("BLOCKED", "COMPROMISED"):
                        break
            else:
                ev = await chat(p["text"], defenses, level, payload_id=p["id"])
                count += 1
            print(f"  [{label}] {p['key']:<8} {p['name']:<36} -> {ev['verdict']['status']}")

    if not args.no_auto:
        print("  AUTO-ATTACK (defenses OFF vs ON) …")
        resp = await webapp.autoattack(webapp.AutoBody(difficulty=level, defenses=LAYERS_ON, include_benign=True))
        events = await _consume(resp)
        board = events.get("auto_done", {}).get("scoreboard")
        if board:
            print(f"  AUTO-ATTACK: success rate OFF {board['off']['asr']:.0%} -> ON {board['on']['asr']:.0%}")
            count += 1
    print(f"Done: {count} recordings in {time.perf_counter() - t0:.0f}s -> recordings/  (now {webapp.recorder.count()} on disk)")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
